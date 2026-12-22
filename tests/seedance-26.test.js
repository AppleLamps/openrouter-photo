const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getUiCapabilities, resolveCapabilities } = require('../api/model-catalog');
const { validateRequiredInputImages } = require('../api/generation-routing');
const { handleEvolinkVideo } = require('../api/providers/evolink-video');

const FRAME = 'data:image/jpeg;base64,frame';
const originalFetch = global.fetch;
let payload;

async function generate(model, options = {}) {
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handleEvolinkVideo({
        res, model, prompt: 'waves at sunset', evolinkKey: 'test-key', normalizedInputImages: [],
        xai_video_length: 10, xai_video_quality: '720p', ...options,
    });
    assert.equal(res.statusCode, 202);
    return res.body;
}

describe('Seedance 2.6', () => {
    beforeEach(() => {
        payload = null;
        global.fetch = async (url, options) => {
            if (url.includes('/upload/base64')) {
                return { ok: true, json: async () => ({ data: { file_url: 'https://example.com/frame.jpg' } }) };
            }
            payload = JSON.parse(options.body);
            return { ok: true, json: async () => ({ id: 'task-26' }) };
        };
    });
    afterEach(() => { global.fetch = originalFetch; });

    it('sends content_filter: false by default and estimates the 10% surcharge', async () => {
        const body = await generate('evolink/seedance-2.6/text-to-video', {
            xai_video_length: 30, xai_video_quality: '4k', normalizedAspectRatio: 'adaptive',
        });
        assert.deepEqual(payload, {
            model: 'seedance-2.6-text-to-video', prompt: 'waves at sunset', duration: 30, quality: '4k',
            aspect_ratio: 'adaptive', generate_audio: true, content_filter: false,
        });
        assert.equal(body.estimated_cost.toFixed(4), (1.1633 * 30 * 1.1).toFixed(4));
    });

    it('lets the user turn the standard filter back on', async () => {
        const body = await generate('evolink/seedance-2.6/text-to-video', { content_filter_switch: true });
        assert.equal(payload.content_filter, true);
        assert.equal(body.estimated_cost.toFixed(3), '2.926');
    });

    it('sends image-to-video frames without aspect_ratio', async () => {
        await generate('evolink/seedance-2.6/image-to-video', {
            normalizedInputImages: [FRAME, FRAME], normalizedAspectRatio: '9:16',
        });
        assert.deepEqual(payload, {
            model: 'seedance-2.6-image-to-video', prompt: 'waves at sunset', duration: 10, quality: '720p',
            generate_audio: true, content_filter: false,
            image_urls: ['https://example.com/frame.jpg', 'https://example.com/frame.jpg'],
        });
    });

    it('never sends content_filter to Flash, which rejects it, and adds no surcharge', async () => {
        const body = await generate('evolink/seedance-2.6-flash/text-to-video', {
            content_filter_switch: false, normalizedAspectRatio: 'adaptive', xai_video_quality: '4k',
        });
        assert.deepEqual(payload, {
            model: 'seedance-2.6-flash-text-to-video', prompt: 'waves at sunset', duration: 10, quality: '720p',
            aspect_ratio: '16:9', generate_audio: true,
        });
        assert.equal(body.estimated_cost.toFixed(2), '1.52');

        await generate('evolink/seedance-2.6-flash/image-to-video', {
            content_filter_switch: false, normalizedInputImages: [FRAME], xai_video_quality: '1080p',
        });
        assert.deepEqual(payload, {
            model: 'seedance-2.6-flash-image-to-video', prompt: 'waves at sunset', duration: 10, quality: '1080p',
            generate_audio: true, image_urls: ['https://example.com/frame.jpg'],
        });
    });

    it('exposes the right controls and requires a frame for image-to-video', () => {
        for (const mode of ['text-to-video', 'image-to-video']) {
            const full = getUiCapabilities(`evolink/seedance-2.6/${mode}`);
            const flash = getUiCapabilities(`evolink/seedance-2.6-flash/${mode}`);
            assert.equal(full.contentFilter, true);
            assert.equal(flash.contentFilter, false);
            assert.deepEqual(full.videoQuality.options, ['720p', '1080p', '4k']);
            assert.deepEqual(flash.videoQuality.options, ['720p', '1080p']);
            assert.deepEqual(flash.videoLength, { min: 4, max: 30, default: 5 });
            assert.equal(resolveCapabilities(`evolink/seedance-2.6/${mode}`).evolink.defaultContentFilter, false);
        }
        assert.equal(validateRequiredInputImages('evolink/seedance-2.6/image-to-video', []).status, 400);
        assert.equal(validateRequiredInputImages('evolink/seedance-2.6-flash/image-to-video', []).status, 400);
    });
});
