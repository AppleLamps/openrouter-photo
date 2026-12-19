const { it } = require('node:test');
const assert = require('node:assert/strict');

it('decodes base64 data URIs to the original bytes', async () => {
    const { dataUriToBlob } = await import('../js/image-utils.js');
    const blob = dataUriToBlob(`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
    assert.equal(blob.type, 'image/png');
    assert.equal(await blob.text(), 'png-bytes');
});

it('decodes non-base64 data URIs instead of throwing', async () => {
    const { dataUriToBlob } = await import('../js/image-utils.js');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#89a"/></svg>';
    const encoded = dataUriToBlob(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`);
    assert.equal(encoded.type, 'image/svg+xml');
    assert.equal(await encoded.text(), svg);

    const plain = dataUriToBlob('data:image/svg+xml,<svg/>');
    assert.equal(plain.type, 'image/svg+xml');
    assert.equal(await plain.text(), '<svg/>');
});

/**
 * Stub just enough DOM for the canvas helpers: an Image that "loads" at the
 * given size, and canvases whose getContext behaves like Safari on iPhone
 * (null above 16,777,216 px) or throws, as chosen by `getContext`.
 */
function withFakeDom({ width, height, getContext }, run) {
    const saved = { Image: global.Image, document: global.document, createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    const canvases = [];
    global.Image = class {
        set src(_value) {
            this.width = width;
            this.height = height;
            queueMicrotask(() => this.onload());
        }
    };
    global.document = {
        createElement: (tag) => {
            assert.equal(tag, 'canvas');
            const canvas = {
                width: 0,
                height: 0,
                getContext() { return getContext(this); },
                toBlob(callback, type) { callback(new Blob(['x'], { type })); },
            };
            canvases.push(canvas);
            return canvas;
        },
    };
    URL.createObjectURL = () => 'blob:fake';
    URL.revokeObjectURL = () => {};
    const restore = () => {
        global.Image = saved.Image;
        global.document = saved.document;
        URL.createObjectURL = saved.createObjectURL;
        URL.revokeObjectURL = saved.revokeObjectURL;
    };
    return run(canvases).finally(restore);
}

const IOS_MAX_CANVAS_PIXELS = 16777216;
const iosGetContext = (canvas) => (canvas.width * canvas.height > IOS_MAX_CANVAS_PIXELS
    ? null
    : { drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }) });

/** Fails the test instead of hanging the run when a promise never settles. */
function settlesWithin(promise, ms = 1000) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms)),
    ]);
}

it('keeps an 8K image as-is when the canvas is refused, as on iPhone, instead of hanging', async () => {
    const { compressFullImage } = await import('../js/image-utils.js');
    const original = new Blob([new Uint8Array(600 * 1024)], { type: 'image/png' });
    await withFakeDom({ width: 8192, height: 8192, getContext: iosGetContext }, async () => {
        assert.equal(await settlesWithin(compressFullImage(original)), original);
    });
});

it('keeps the original when drawing throws, instead of hanging', async () => {
    const { compressFullImage } = await import('../js/image-utils.js');
    const original = new Blob([new Uint8Array(600 * 1024)], { type: 'image/png' });
    const throwing = () => { throw new Error('out of memory'); };
    await withFakeDom({ width: 4096, height: 4096, getContext: throwing }, async () => {
        assert.equal(await settlesWithin(compressFullImage(original)), original);
    });
});

it('thumbnails an 8K image through a small canvas and frees it afterwards', async () => {
    const { generateThumbnail } = await import('../js/image-utils.js');
    const original = new Blob(['png'], { type: 'image/png' });
    await withFakeDom({ width: 8192, height: 4096, getContext: iosGetContext }, async (canvases) => {
        const thumb = await settlesWithin(generateThumbnail(original));
        assert.equal(thumb.type, 'image/webp');
        assert.equal(canvases.length, 1);
        // Released right after encoding so Safari's canvas memory cap is not exhausted.
        assert.equal(canvases[0].width, 0);
        assert.equal(canvases[0].height, 0);
    });
});
