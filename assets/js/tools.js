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

    // Bumped on every edit or action, so a slow ungzip can't overwrite newer output
    var currentRun = 0;

    /*======= Transformations =======*/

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

    function encodeBase64(text) {
        var bytes = new TextEncoder().encode(text);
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

    function bytesToText(bytes) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (e) {
            throw new Error('Decoded to ' + bytes.length + ' bytes of binary data, which can\'t be shown as text.');
        }
    }

    function decodeBase64(text) {
        var bytes = base64ToBytes(text);
        if (isGzip(bytes)) {
            throw new Error('The decoded data is gzipped. Use "Base64 decode + ungzip" instead.');
        }
        return bytesToText(bytes);
    }

    async function decodeAndUngzip(text) {
        var bytes = base64ToBytes(text);
        if (!isGzip(bytes)) {
            throw new Error('The input is valid base64, but the decoded data is not gzipped.');
        }
        if (typeof DecompressionStream === 'undefined') {
            throw new Error('This browser can\'t ungzip data. Please try a newer version.');
        }
        var unzipped;
        try {
            var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
            unzipped = await new Response(stream).arrayBuffer();
        } catch (e) {
            throw new Error('The gzip data is corrupt or incomplete.');
        }
        return bytesToText(new Uint8Array(unzipped));
    }

    var actions = {
        pretty: function (text) {
            try {
                return prettyPrint(text);
            } catch (e) {
                throw new Error('The input is not valid JSON. ' + e.message);
            }
        },
        encode: encodeBase64,
        decode: decodeBase64,
        gunzip: decodeAndUngzip
    };

    /*======= Page =======*/

    function show(text, note, isError) {
        output.value = text;
        message.textContent = note || '';
        message.classList.toggle('text-danger', !!isError);
        copyButton.disabled = reuseButton.disabled = !text;
    }

    function onInput() {
        currentRun++;
        var text = input.value;

        byId('word-count').textContent = (text.match(/\S+/g) || []).length.toLocaleString();
        // Counts code points, so an emoji such as a smiley is one character, not two
        byId('char-count').textContent = Array.from(text).length.toLocaleString();

        var status = '-';
        var pretty = '';
        if (text.trim()) {
            try {
                pretty = prettyPrint(text);
                status = 'valid';
            } catch (e) {
                status = 'not valid (' + e.message + ')';
            }
        }
        byId('json-status').textContent = status;

        // Plain numbers and strings are valid JSON too, but there is nothing to format
        if (/^\s*[{\[]/.test(text) && pretty) {
            show(pretty, 'Pretty printed JSON');
        } else {
            show('');
        }
    }

    async function run(button) {
        var id = ++currentRun;
        if (!input.value) {
            show('', 'Enter some text first.', true);
            return;
        }
        try {
            var result = await actions[button.dataset.action](input.value);
            if (id === currentRun) {
                show(result, button.textContent + (result ? '' : ': the result is empty'));
            }
        } catch (e) {
            if (id === currentRun) {
                show('', e.message, true);
            }
        }
    }

    input.addEventListener('input', onInput);

    document.querySelectorAll('[data-action]').forEach(function (button) {
        button.addEventListener('click', function () {
            run(button);
        });
    });

    copyButton.addEventListener('click', async function () {
        try {
            await navigator.clipboard.writeText(output.value);
            message.textContent = 'Copied';
        } catch (e) {
            output.select();
            message.textContent = 'Press Ctrl+C or Cmd+C to copy';
        }
    });

    reuseButton.addEventListener('click', function () {
        input.value = output.value;
        onInput();
        input.focus();
    });

    onInput(); // the browser may have restored earlier text
}());
