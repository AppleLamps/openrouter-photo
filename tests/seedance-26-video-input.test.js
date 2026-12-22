const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getInputConstraints, getUiCapabilities, resolveCapabilities } = require('../api/model-catalog');
const { handleEvolinkVideo } = require('../api/providers/evolink-video');
const generateHandler = require('../api/generate');

const VIDEO = 'https://files.evolink.ai/source.mp4';
const IMAGE = 'data:image/jpeg;base64,ref';
const IMAGE_URL = 'https://example.com/ref.jpg';
const FULL = 'evolink/seedance-2.6';
const FLASH = 'evolink/seedance-2.6-flash';
const originalFetch = global.fetch;
let payload;

function makeRes() {
    return {
        statusCode: 200, headers: {}, setHeader() {}, end() { return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

async function run(model, options = {}) {
    const res = makeRes();
    await handleEvolinkVideo({
        res, model, prompt: 'a test', evolinkKey: 'k', normalizedInputImages: [],
        xai_video_length: 5, xai_video_quality: '720p', ...options,
    });
    return res;
}

describe('Seedance 2.6 reference, edit and extend', () => {
    beforeEach(() => {
        payload = null;
        global.fetch = async (url, options) => {
            if (url.includes('/upload/base64')) return { ok: true, json: async () => ({ data: { file_url: IMAGE_URL } }) };
            payload = JSON.parse(options.body);
            return { ok: true, json: async () => ({ id: 'task' }) };
        };
    });
    afterEach(() => { global.fetch = originalFetch; });

    it('edit follows the source video and turns the content filter off by default', async () => {
        const res = await run(`${FULL}/video-edit`, {
            inputVideoUrl: VIDEO, inputVideoDuration: 10, normalizedInputImages: [IMAGE], normalizedAspectRatio: '16:9',
        });
        assert.equal(res.statusCode, 202);
        assert.deepEqual(payload, {
            model: 'seedance-2.6-video-edit', prompt: 'a test', video_urls: [VIDEO], quality: '720p',
            generate_audio: true, content_filter: false, image_urls: [IMAGE_URL],
        });
    });

    it('extend sends a duration', async () => {
        await run(`${FULL}/video-extend`, { inputVideoUrl: VIDEO, inputVideoDuration: 3, xai_video_length: 12, generate_audio_switch: false });
        assert.deepEqual(payload, {
            model: 'seedance-2.6-video-extend', prompt: 'a test', video_urls: [VIDEO], quality: '720p', duration: 12,
            generate_audio: false, content_filter: false,
        });
    });

    it('reference sends images and a video only when attached', async () => {
        const base = {
            model: 'seedance-2.6-reference-to-video', prompt: 'a test', duration: 5, quality: '720p',
            aspect_ratio: 'adaptive', generate_audio: true, content_filter: false,
        };
        assert.equal((await run(`${FULL}/reference-to-video`)).statusCode, 202);
        assert.deepEqual(payload, base);
        await run(`${FULL}/reference-to-video`, { normalizedInputImages: [IMAGE, IMAGE, IMAGE], inputVideoUrl: VIDEO });
        assert.deepEqual(payload, { ...base, image_urls: [IMAGE_URL, IMAGE_URL, IMAGE_URL], video_urls: [VIDEO] });
    });

    it('Flash routes never send content_filter, 4k, or images to extend', async () => {
        const opts = {
            inputVideoUrl: VIDEO, inputVideoDuration: 6, content_filter_switch: false, xai_video_quality: '4k',
            normalizedInputImages: [IMAGE], normalizedAspectRatio: 'adaptive',
        };
        await run(`${FLASH}/video-edit`, opts);
        assert.deepEqual(payload, {
            model: 'seedance-2.6-flash-video-edit', prompt: 'a test', video_urls: [VIDEO], quality: '720p',
            generate_audio: true, image_urls: [IMAGE_URL],
        });
        await run(`${FLASH}/video-extend`, opts);
        assert.deepEqual(payload, {
            model: 'seedance-2.6-flash-video-extend', prompt: 'a test', video_urls: [VIDEO], quality: '720p',
            duration: 5, generate_audio: true,
        });
        await run(`${FLASH}/reference-to-video`, opts);
        assert.deepEqual(payload, {
            model: 'seedance-2.6-flash-reference-to-video', prompt: 'a test', duration: 5, quality: '720p',
            aspect_ratio: '16:9', generate_audio: true, image_urls: [IMAGE_URL], video_urls: [VIDEO],
        });
    });

    it("matches Evolink's own cost estimates", async () => {
        // [model, input seconds, output seconds, quality, filter on, USD from Evolink's estimator]
        const cases = [
            [`${FULL}/video-edit`, 10, 5, '720p', true, 3.5018],
            [`${FULL}/video-edit`, 10, 5, '1080p', true, 8.6677],
            [`${FULL}/video-edit`, 10, 5, '4k', false, 15.7499],
            [`${FULL}/video-extend`, 3, 5, '720p', true, 1.7509],
            [`${FULL}/video-extend`, 20, 5, '720p', true, 4.3772],
            [`${FULL}/reference-to-video`, null, 5, '720p', true, 1.4632],
            [`${FLASH}/video-edit`, 10, 5, '1080p', true, 3.61],
            [`${FLASH}/video-extend`, 20, 5, '720p', true, 2.25625],
            [`${FLASH}/reference-to-video`, 3, 5, '720p', true, 0.9025],
        ];
        for (const [model, input, output, quality, filter, usd] of cases) {
            const res = await run(model, {
                inputVideoUrl: input ? VIDEO : null, inputVideoDuration: input,
                xai_video_length: output, xai_video_quality: quality, content_filter_switch: filter,
            });
            assert.ok(Math.abs(res.body.estimated_cost - usd) < 0.002, `${model} ${res.body.estimated_cost} vs ${usd}`);
        }
    });

    it('requires a video for edit and extend only', async () => {
        for (const base of [FULL, FLASH]) {
            assert.equal((await run(`${base}/video-edit`)).statusCode, 400);
            assert.equal((await run(`${base}/video-extend`)).statusCode, 400);
            assert.equal((await run(`${base}/reference-to-video`)).statusCode, 202);
        }
    });

    it('/api/generate forwards an optional reference video and rejects an unusable link', async () => {
        const post = async (video_url, n) => {
            payload = null;
            const res = makeRes();
            await generateHandler({
                method: 'POST', url: `/api/generate-s26-${n}`, headers: { host: 'localhost', 'x-evolink-api-key': 'k' },
                socket: { remoteAddress: `127.0.9.${n}` },
                body: { prompt: 'x', model: `${FULL}/reference-to-video`, video_url },
            }, res);
            return res.statusCode;
        };
        assert.equal(await post(undefined, 1), 202);
        assert.equal('video_urls' in payload, false);
        assert.equal(await post(VIDEO, 2), 202);
        assert.deepEqual(payload.video_urls, [VIDEO]);
        assert.equal(await post('http://example.com/a.mp4', 3), 400);
    });

    it('exposes the right controls and input limits', async () => {
        const { getVideoInputError } = await import('../js/video-input.js');
        for (const route of ['reference-to-video', 'video-edit', 'video-extend']) {
            assert.equal(getUiCapabilities(`${FULL}/${route}`).contentFilter, true);
            assert.equal(resolveCapabilities(`${FULL}/${route}`).evolink.defaultContentFilter, false);
            assert.equal(getUiCapabilities(`${FLASH}/${route}`).contentFilter, false);
            assert.ok(getUiCapabilities(`${FLASH}/${route}`).promptHint);
        }
        assert.equal(getInputConstraints(`${FLASH}/video-extend`).maxImages, 0);
        const edit = getInputConstraints(`${FULL}/video-edit`).video;
        assert.equal(getVideoInputError({ duration: 4, width: 854, height: 480 }, edit), null);
        assert.equal(getVideoInputError({ duration: 30.1, width: 3840, height: 2160 }, edit), null);
        assert.match(getVideoInputError({ duration: 3, width: 1280, height: 720 }, edit), /at least 4 seconds/);
        assert.match(getVideoInputError({ duration: 5, width: 640, height: 360 }, edit), /480p or larger/);
    });
});
