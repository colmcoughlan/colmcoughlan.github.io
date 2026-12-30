(function () {
    'use strict';

    function byId(id) {
        return document.getElementById(id);
    }

    var input = byId('tool-input');
    var output = byId('tool-output');
    var message = byId('tool-message');
    var copyButton = byId('copy-output');
    var reuseButton = byId('reuse-output');
    var actionButtons = document.querySelectorAll('[data-action]');

    // Bumped on every edit or action, so a slow result can't overwrite newer output
    var currentRun = 0;

    /*======= JSON =======*/

    // Re-indents the original text rather than using JSON.stringify, which would
    // round large numbers and drop duplicate keys
    function prettyPrint(text) {
        JSON.parse(text); // throws if invalid

        var tokens = text.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g);
        var result = '';
        var depth = 0;

        function newline() {
            return '\n' + '  '.repeat(depth);
        }

        tokens.forEach(function (token, i) {
            var previous = tokens[i - 1];
            if (token === '{' || token === '[') {
                depth++;
                result += token;
                if (tokens[i + 1] !== '}' && tokens[i + 1] !== ']') {
                    result += newline();
                }
            } else if (token === '}' || token === ']') {
                depth--;
                result += (previous === '{' || previous === '[' ? '' : newline()) + token;
            } else if (token === ',') {
                result += token + newline();
            } else if (token === ':') {
                result += ': ';
            } else {
                result += token;
            }
        });
        return result;
    }

    /*======= Base64, gzip and hashes =======*/

    function textToBytes(text) {
        return new TextEncoder().encode(text);
    }

    function bytesToText(bytes) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
            throw new Error('Decoded to ' + bytes.length + ' bytes of binary data, which can\'t be shown as text.');
        }
    }

    function bytesToBase64(bytes) {
        var binary = '';
        for (var i = 0; i < bytes.length; i += 8192) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        }
        return btoa(binary);
    }

    // Accepts line breaks, missing padding and the URL-safe alphabet
    function base64ToBytes(text) {
        var binary;
        try {
            binary = atob(text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/'));
        } catch (e) {
            throw new Error('The input is not valid base64.');
        }
        return Uint8Array.from(binary, function (c) {
            return c.charCodeAt(0);
        });
    }

    function isGzip(bytes) {
        return bytes[0] === 0x1f && bytes[1] === 0x8b;
    }

    async function pipeBytes(bytes, transform) {
        var stream = new Blob([bytes]).stream().pipeThrough(transform);
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    function requireGzipSupport() {
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('This browser doesn\'t support gzip. Please try a newer version.');
        }
    }

    function decodeBase64(text) {
        var bytes = base64ToBytes(text);
        if (isGzip(bytes)) {
            throw new Error('The decoded data is gzipped. Use "Decode + ungzip" instead.');
        }
        return bytesToText(bytes);
    }

    async function gzipAndEncode(text) {
        requireGzipSupport();
        return bytesToBase64(await pipeBytes(textToBytes(text), new CompressionStream('gzip')));
    }

    async function decodeAndUngzip(text) {
        requireGzipSupport();
        var bytes = base64ToBytes(text);
        if (!isGzip(bytes)) {
            throw new Error('The input is valid base64, but the decoded data is not gzipped.');
        }
        var unzipped;
        try {
            unzipped = await pipeBytes(bytes, new DecompressionStream('gzip'));
        } catch (e) {
            throw new Error('The gzip data is corrupt or incomplete.');
        }
        return bytesToText(unzipped);
    }

    async function hash(algorithm, text) {
        var digest = await crypto.subtle.digest(algorithm, textToBytes(text));
        return Array.from(new Uint8Array(digest), function (b) {
            return b.toString(16).padStart(2, '0');
        }).join('');
    }

    /*======= Dates =======*/

    function relativeTime(date) {
        var seconds = (date.getTime() - Date.now()) / 1000;
        var units = [['year', 31557600], ['month', 2629800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
        var unit = units.find(function (u) {
            return Math.abs(seconds) >= u[1];
        }) || units[units.length - 1];
        return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(Math.trunc(seconds / unit[1]), unit[0]);
    }

    // Returns {date, note} for a Unix timestamp or ISO 8601 date, or null for anything else
    function parseTimestamp(text) {
        text = text.trim();
        var date, note, match;

        if (/^-?\d{9,20}$/.test(text)) {
            var digits = text.replace('-', '').length;
            if (digits <= 11) {
                date = new Date(Number(text) * 1000);
                note = 'Read as Unix seconds';
            } else if (digits <= 14) {
                date = new Date(Number(text));
                note = 'Read as Unix milliseconds';
            } else if (digits <= 17) {
                date = new Date(Number(text.slice(0, -3)));
                note = 'Read as Unix microseconds, cut to milliseconds';
            } else {
                date = new Date(Number(text.slice(0, -6)));
                note = 'Read as Unix nanoseconds, cut to milliseconds';
            }
        } else {
            match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(text);
            if (!match) {
                return null;
            }
            // Browsers may roll 30 February over into March, so check the day exists
            if (new Date(Date.UTC(match[1], match[2] - 1, match[3])).getUTCDate() !== Number(match[3])) {
                return null;
            }
            var zone = (match[5] || '').toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
            date = new Date(match.slice(1, 4).join('-') + (match[4] ? 'T' + match[4] + zone : ''));
            note = !match[4] ? 'Read as midnight UTC' : zone ? 'Read as an ISO 8601 date' : 'No time zone given, so read as your local time';
        }
        return isNaN(date) ? null : { date: date, note: note };
    }

    function describeDate(date) {
        var local = date.toLocaleString('en-IE', {
            weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short'
        });
        return [
            'UTC:          ' + date.toISOString(),
            'Local:        ' + local,
            'Relative:     ' + relativeTime(date),
            'Seconds:      ' + Math.floor(date.getTime() / 1000),
            'Milliseconds: ' + date.getTime()
        ].join('\n');
    }

    /*======= JWT =======*/

    // Returns {text, note}. Decodes only: checking the signature would need the key
    function decodeJwt(text) {
        var parts = text.trim().replace(/^Bearer\s+/i, '').split('.');
        if (parts.length === 5) {
            throw new Error('This is an encrypted JWT (JWE), which can\'t be read without its key.');
        }
        var header, payload, claims;
        try {
            header = bytesToText(base64ToBytes(parts[0]));
            payload = bytesToText(base64ToBytes(parts[1]));
            claims = JSON.parse(payload);
            if (parts.length !== 3 || !JSON.parse(header).alg || !claims || typeof claims !== 'object') {
                throw new Error();
            }
        } catch (e) {
            throw new Error('The input is not a valid JWT.');
        }

        var notes = ['Decoded JWT. The signature has not been checked.'];
        [['iat', 'Issued'], ['nbf', 'Not valid before'], ['exp', 'Expires']].forEach(function (claim) {
            var date = new Date(claims[claim[0]] * 1000);
            if (typeof claims[claim[0]] === 'number' && !isNaN(date)) {
                var label = claim[0] === 'exp' && date < new Date() ? 'Expired' : claim[1];
                notes.push(label + ': ' + date.toISOString().replace('.000Z', 'Z') + ' (' + relativeTime(date) + ')');
            }
        });
        return {
            text: prettyPrint('{"header":' + header + ',"payload":' + payload + '}'),
            note: notes.join('\n')
        };
    }

    /*======= Page =======*/

    // Each returns the output text, or {text, note}
    var actions = {
        pretty: function (text) {
            try {
                return prettyPrint(text);
            } catch (e) {
                throw new Error('The input is not valid JSON.');
            }
        },
        jwt: decodeJwt,
        encode: function (text) {
            return bytesToBase64(textToBytes(text));
        },
        decode: decodeBase64,
        gzip: gzipAndEncode,
        gunzip: decodeAndUngzip,
        sha256: hash.bind(null, 'SHA-256'),
        sha512: hash.bind(null, 'SHA-512')
    };

    // Highlights the action that produced the output, if any
    function show(text, note, action) {
        output.value = text;
        message.textContent = note || '';
        message.classList.remove('text-danger');
        copyButton.disabled = reuseButton.disabled = !text;
        byId('output-stats').hidden = !text;
        showCount('output', countCharacters(text));
        actionButtons.forEach(function (button) {
            button.classList.toggle('active', button.dataset.action === action);
        });
    }

    function showError(text) {
        show('', text);
        message.classList.add('text-danger');
    }

    // Returns what the input was recognised as, if anything
    function showAutomaticOutput(text, prettyJson) {
        if (prettyJson) {
            show(prettyJson, '', 'pretty');
            return 'Valid JSON';
        }
        if (/^\s*(Bearer\s+)?eyJ[\w-]*\.[\w-]+\.[\w-]*\s*$/i.test(text)) {
            try {
                var jwt = decodeJwt(text);
                show(jwt.text, jwt.note, 'jwt');
                return 'JWT';
            } catch (e) {
                // Only looked like a JWT
            }
        }
        var timestamp = parseTimestamp(text);
        if (timestamp) {
            show(describeDate(timestamp.date), timestamp.note);
            return 'Timestamp';
        }
        show('');
        return '';
    }

    var countLabels = { word: 'word', char: 'character', output: 'character' };

    // Counts code points, so an emoji such as a smiley is one character, not two
    function countCharacters(text) {
        return Array.from(text).length;
    }

    function showCount(type, count) {
        byId(type + '-count').textContent = count.toLocaleString();
        byId(type + '-label').textContent = countLabels[type] + (count === 1 ? '' : 's');
    }

    function onInput() {
        currentRun++;
        var text = input.value;

        showCount('word', (text.match(/\S+/g) || []).length);
        showCount('char', countCharacters(text));

        var isJson = false;
        var error = '';
        var pretty = '';
        // Plain numbers and strings are valid JSON too, but there is nothing to format
        var isObjectLike = /^\s*[{\[]/.test(text);
        try {
            pretty = prettyPrint(text);
            isJson = true;
        } catch (e) {
            error = e.message;
        }

        var recognised = showAutomaticOutput(text, isObjectLike ? pretty : '') || (isJson ? 'Valid JSON' : '');

        var status = byId('input-status');
        status.hidden = !text.trim();
        status.textContent = recognised || (isObjectLike ? 'Invalid JSON' : 'Not JSON');
        status.classList.toggle('invalid', !recognised && isObjectLike);
        status.classList.toggle('neutral', !recognised && !isObjectLike);
        byId('json-error').textContent = isJson || !isObjectLike ? '' : error;
    }

    async function run(action) {
        var id = ++currentRun;
        if (!input.value) {
            showError('Enter some text first.');
            return;
        }
        try {
            var result = await actions[action](input.value);
            if (id === currentRun) {
                if (typeof result === 'string') {
                    result = { text: result, note: result ? '' : 'The result is empty.' };
                }
                show(result.text, result.note, action);
            }
        } catch (e) {
            if (id === currentRun) {
                showError(e.message);
            }
        }
    }

    async function copy(text, button) {
        var label;
        try {
            await navigator.clipboard.writeText(text);
            label = 'Copied';
        } catch (e) {
            label = 'Failed';
        }
        button.textContent = label;
        clearTimeout(button.resetTimer);
        button.resetTimer = setTimeout(function () {
            button.textContent = 'Copy';
        }, 1500);
    }

    function updateClock() {
        byId('clock-value').textContent = Date.now();
    }

    input.addEventListener('input', onInput);

    actionButtons.forEach(function (button) {
        button.addEventListener('click', function () {
            run(button.dataset.action);
        });
    });

    copyButton.addEventListener('click', function () {
        copy(output.value, copyButton);
    });

    byId('copy-time').addEventListener('click', function () {
        copy(String(Date.now()), byId('copy-time'));
    });

    reuseButton.addEventListener('click', function () {
        input.value = output.value;
        onInput();
        input.focus();
    });

    updateClock();
    setInterval(updateClock, 100);
    onInput(); // the browser may have restored earlier text
}());
