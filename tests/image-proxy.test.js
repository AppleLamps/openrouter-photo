const { afterEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../api/image-proxy');
const { isAllowedImageProxyUrl, MAX_IMAGE_PROXY_BYTES } = handler;

const originalFetch = global.fetch;

function makeReq(url) {
    return {
        method: 'GET',
        url: `/api/image-proxy-${Math.random()}`,
        query: { url },
        headers: { host: 'localhost' },
        socket: { remoteAddress: '127.0.0.1' },
    };
}

function makeRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        setHeader(name, value) {
            this.headers[name.toLowerCase()] = value;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(value) {
            this.body = value;
            return this;
        },
        send(value) {
            this.body = value;
            return this;
        },
        end() {
            return this;
        },
    };
}

afterEach(() => {
    global.fetch = originalFetch;
});

describe('image proxy allowlist', () => {
    it('allows Evolink Volcengine object storage image URLs', () => {
        assert.equal(isAllowedImageProxyUrl('https://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/out.jpeg'), true);
    });

    it('rejects non-image-proxy hosts and non-https URLs', () => {
        assert.equal(isAllowedImageProxyUrl('http://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/out.jpeg'), false);
        assert.equal(isAllowedImageProxyUrl('https://example.com/out.jpeg'), false);
    });

    it('proxies allowed images through the app origin', async () => {
        const imageUrl = 'https://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/out.jpeg';
        global.fetch = async (url, options) => {
            assert.equal(url, imageUrl);
            assert.equal(options.redirect, 'manual');
            return {
                ok: true,
                status: 200,
                headers: {
                    get(name) {
                        if (name.toLowerCase() === 'content-type') return 'image/jpeg';
                        if (name.toLowerCase() === 'content-length') return String(Buffer.byteLength('jpeg-bytes'));
                        return null;
                    },
                },
                arrayBuffer: async () => Buffer.from('jpeg-bytes'),
            };
        };

        const res = makeRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'image/jpeg');
        assert.equal(Buffer.isBuffer(res.body), true);
        assert.equal(res.body.toString(), 'jpeg-bytes');
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.match(res.headers['content-security-policy'], /sandbox/);
    });

    it('refuses SVG and other non-raster content so scripts cannot run on the app origin', async () => {
        const imageUrl = 'https://attacker.tos-ap-southeast-1.volces.com/x.svg';
        let cancelled = false;
        global.fetch = async () => ({
            ok: true,
            status: 200,
            headers: {
                get(name) {
                    return name.toLowerCase() === 'content-type' ? 'image/svg+xml' : null;
                },
            },
            body: { cancel: async () => { cancelled = true; } },
        });

        const res = makeRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 415);
        assert.equal(cancelled, true);
        assert.equal(handler.isAllowedImageContentType('image/png; charset=binary'), true);
        assert.equal(handler.isAllowedImageContentType('image/svg+xml'), false);
        assert.equal(handler.isAllowedImageContentType('text/html'), false);
    });

    it('blocks redirects that leave the image host allowlist', async () => {
        const imageUrl = 'https://files-api.evolink.ai/redirect.jpeg';
        let calls = 0;
        global.fetch = async () => {
            calls += 1;
            return {
                ok: false,
                status: 302,
                headers: {
                    get(name) {
                        return name.toLowerCase() === 'location'
                            ? 'http://169.254.169.254/latest/meta-data/'
                            : null;
                    },
                },
            };
        };

        const res = makeRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { error: 'Unsupported image redirect host' });
        assert.equal(calls, 1);
    });

    it('revalidates and follows redirects that remain on allowed hosts', async () => {
        const firstUrl = 'https://files-api.evolink.ai/redirect.jpeg';
        const finalUrl = 'https://cdn.evolink.ai/final.jpeg';
        const seen = [];
        global.fetch = async (url) => {
            seen.push(url);
            if (url === firstUrl) {
                return {
                    ok: false,
                    status: 302,
                    headers: {
                        get(name) {
                            return name.toLowerCase() === 'location' ? finalUrl : null;
                        },
                    },
                };
            }
            return {
                ok: true,
                status: 200,
                headers: {
                    get(name) {
                        if (name.toLowerCase() === 'content-type') return 'image/jpeg';
                        if (name.toLowerCase() === 'content-length') return '5';
                        return null;
                    },
                },
                arrayBuffer: async () => Buffer.from('image'),
            };
        };

        const res = makeRes();
        await handler(makeReq(firstUrl), res);

        assert.equal(res.statusCode, 200);
        assert.deepEqual(seen, [firstUrl, finalUrl]);
        assert.equal(res.body.toString(), 'image');
    });

    it('rejects images above the size cap from content-length', async () => {
        const imageUrl = 'https://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/large.jpeg';
        let bodyRead = false;
        global.fetch = async () => ({
            ok: true,
            status: 200,
            headers: {
                get(name) {
                    if (name.toLowerCase() === 'content-type') return 'image/jpeg';
                    if (name.toLowerCase() === 'content-length') return String(MAX_IMAGE_PROXY_BYTES + 1);
                    return null;
                },
            },
            arrayBuffer: async () => {
                bodyRead = true;
                return Buffer.alloc(1);
            },
        });

        const res = makeRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 413);
        assert.equal(bodyRead, false);
    });

    it('rejects images above the size cap after download when content-length is missing', async () => {
        const imageUrl = 'https://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/large-no-length.jpeg';
        global.fetch = async () => ({
            ok: true,
            status: 200,
            headers: {
                get(name) {
                    return name.toLowerCase() === 'content-type' ? 'image/jpeg' : null;
                },
            },
            arrayBuffer: async () => Buffer.alloc(MAX_IMAGE_PROXY_BYTES + 1),
        });

        const res = makeRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 413);
    });
});

describe('image proxy streaming', () => {
    const imageUrl = 'https://ark-content-generation-v2-ap-southeast-1.tos-ap-southeast-1.volces.com/seedream/big.png';

    function streamingUpstream(chunks) {
        return {
            ok: true,
            status: 200,
            headers: {
                get(name) {
                    return name.toLowerCase() === 'content-type' ? 'image/png' : null;
                },
            },
            body: new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(chunk);
                    controller.close();
                },
            }),
        };
    }

    function makeStreamingRes() {
        const res = makeRes();
        res.written = [];
        res.headersSent = false;
        res.ended = false;
        res.destroyed = false;
        res.write = function write(chunk) {
            this.headersSent = true;
            this.written.push(Buffer.from(chunk));
            return true;
        };
        res.end = function end() {
            this.ended = true;
            return this;
        };
        res.destroy = function destroy() {
            this.destroyed = true;
        };
        res.removeHeader = function removeHeader(name) {
            delete this.headers[name.toLowerCase()];
        };
        return res;
    }

    it('streams the body in chunks instead of buffering it, so large PNGs pass Vercel limits', async () => {
        const chunks = [new Uint8Array(3 * 1024 * 1024).fill(1), new Uint8Array(3 * 1024 * 1024).fill(2)];
        global.fetch = async () => streamingUpstream(chunks);

        const res = makeStreamingRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'image/png');
        assert.equal(res.body, null, 'should not buffer through res.send');
        assert.equal(res.written.length, 2);
        assert.equal(Buffer.concat(res.written).byteLength, 6 * 1024 * 1024);
        assert.equal(res.ended, true);
    });

    it('returns 413 when a stream with no content-length goes over the limit before any bytes are sent', async () => {
        global.fetch = async () => streamingUpstream([new Uint8Array(MAX_IMAGE_PROXY_BYTES + 1)]);

        const res = makeStreamingRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.statusCode, 413);
        assert.equal(res.written.length, 0);
        assert.equal(res.headers['content-type'], undefined);
    });

    it('cuts the connection when the limit is crossed after bytes were already sent', async () => {
        global.fetch = async () => streamingUpstream([
            new Uint8Array(MAX_IMAGE_PROXY_BYTES - 10),
            new Uint8Array(20),
        ]);

        const res = makeStreamingRes();
        await handler(makeReq(imageUrl), res);

        assert.equal(res.destroyed, true);
        assert.equal(res.ended, false);
    });
});
