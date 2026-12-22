/**
 * Image/video generation flow, prompt attachments, and settings restore
 */

import { generateImage, hasEvolinkApiKey, pollGenerationStatus, uploadVideoToEvolink } from './api.js';
import {
    VIDEO_ATTACHMENT_MAX_BYTES,
    getVideoInputError,
    isMp4File,
    readVideoMetadata,
    resolveVideoInputUrl,
} from './video-input.js';
import {
    PROMPT_ATTACHMENTS_MAX,
    PROMPT_ATTACHMENT_MAX_BYTES,
    PROMPT_ATTACHMENT_MAX_DIMENSION,
    PROMPT_ATTACHMENT_JPEG_QUALITY,
} from './config.js';
import { state } from './state.js';
import { generateId } from './utils.js';
import {
    showPlaceholder,
    removePlaceholder,
    showErrorCard,
} from './gallery.js';
import { DEFAULT_MODEL_ID, getOutputConstraints, getUiCapabilities, isExactSizeAllowed, normalizeModelId, resolveCapabilities } from './models.js';
import {
    applyExtraOptionValues,
    readExtraOptionValues,
    syncModelDropdownUI,
    syncNumImagesDropdownUI,
    updateSettingsForModel,
} from './model-picker.js';
import { recordSpend } from './spend-tracker.js';
import {
    PENDING_GENERATION_MAX_RESUME_FAILURES,
    markPendingGenerationResumeFailure,
    pendingTaskKey,
    prunePendingGenerations,
    savePendingGeneration,
    removePendingGeneration,
} from './pending-generations.js';
import { showApiKeyPopupForCode } from './settings-keys.js';
import {
    buildAsyncSpendMeta,
    isTaskGoneError,
    normalizePendingRequests,
    pollGenerationRequest,
    resolveAsyncCost,
} from './generation-polling.js';

/**
 * Resumed tasks were already given the full polling window when they were
 * started, so a reload only waits a few more minutes before asking the user.
 */
const RESUME_POLL_MAX_ELAPSED_MS = 180000;

/** @type {string[]} */
let promptImageDataUrls = [];

/**
 * The one video attached for models that take a video. See video-input.js for its shape.
 * @type {object|null}
 */
let promptVideo = null;

/** @type {boolean} */
let isGenerating = false;

/** @type {AbortController|null} */
let generationAbortController = null;
let isProcessingAttachments = false;

/** @type {Map<string, {prompt: string, settings: Object}>} */
let placeholderMetadata = new Map();
const recoveringTasks = new Set();
/** Journal entries for the generation currently in flight, so Cancel can drop them. */
let activePendingEntries = [];

async function recoverPendingGeneration(entry, placeholderId = entry.id) {
    const key = pendingTaskKey(entry.request);
    if (recoveringTasks.has(key)) return;
    recoveringTasks.add(key);
    showPlaceholder(placeholderId, entry.folderId, { label: 'Resuming', ariaLabel: 'Resuming an unfinished generation' });
    const forget = () => removePendingGeneration(entry.request);
    const startOver = () => retryGeneration(entry.prompt, entry.settings, entry.folderId);
    const checkAgain = () => recoverPendingGeneration(entry, placeholderId);
    try {
        const outcome = entry.result ? { status: 'completed', result: entry.result }
            : await pollGenerationRequest(entry.request, pollGenerationStatus, null, { maxElapsed: RESUME_POLL_MAX_ELAPSED_MS });
        if (outcome.status !== 'completed') {
            if (!outcome.recoverable) {
                forget();
                showErrorCard(placeholderId, outcome.error, entry.prompt, startOver);
                return;
            }
            const failures = markPendingGenerationResumeFailure(entry.request);
            if (failures >= PENDING_GENERATION_MAX_RESUME_FAILURES) {
                forget();
                showErrorCard(placeholderId,
                    'This generation never finished and will not be resumed again. Retry starts a new generation.',
                    entry.prompt, startOver);
                return;
            }
            showErrorCard(placeholderId, `${outcome.error} Retry checks the existing generation.`, entry.prompt, checkAgain, forget);
            return;
        }
        const { usage } = resolveAsyncCost(entry.request, outcome.result);
        entry.result = outcome.result;
        savePendingGeneration(entry);
        let saved = { persisted: true };
        if (state.getImage(entry.id) && !state.useFallback && !await state.storage.getFullImageBlob(entry.id)) {
            await state.removeImage(entry.id);
        }
        if (!state.getImage(entry.id)) {
            saved = await state.addImage({
                id: entry.id, prompt: entry.prompt, settings: entry.settings,
                folderId: entry.folderId, createdAt: entry.createdAt,
                url: outcome.result.url, sourceUrl: outcome.result.source_url || null,
                mediaType: outcome.result.media_type || entry.request.media_type,
                generation: { model: entry.request.model, provider: entry.request.provider, cost: usage },
            });
        }
        recordSpend({ ...buildAsyncSpendMeta(entry.request, outcome.result), recovery_key: key }, 1);
        if (saved.persisted) removePendingGeneration(entry.request);
        else deps.showError('Recovered media could not be saved. Download it before closing this page.');
        removePlaceholder(placeholderId);
    } catch (error) {
        if (isTaskGoneError(error)) {
            forget();
            showErrorCard(placeholderId,
                `${error.message}. The provider no longer has this task, so Retry starts a new generation.`,
                entry.prompt, startOver);
            return;
        }
        showErrorCard(placeholderId, `${error.message}. Retry checks the existing generation.`, entry.prompt, checkAgain, forget);
    } finally {
        recoveringTasks.delete(key);
    }
}

/** @type {{ showError: Function, showInfo: Function, shakeElement: Function, autoResizeTextarea: Function }} */
let deps = {
    showError: () => {},
    showInfo: () => {},
    shakeElement: () => {},
    autoResizeTextarea: () => {},
};

export function renderPromptAttachments() {
    const container = document.getElementById('prompt-attachments');
    if (!container) return;

    container.innerHTML = '';

    if (promptVideo) {
        const wrap = document.createElement('div');
        wrap.className = 'input-bar__attachment input-bar__attachment--video';

        const video = document.createElement('video');
        video.src = promptVideo.previewUrl;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.setAttribute('aria-label', `Attached video: ${promptVideo.name}`);

        const badge = document.createElement('span');
        badge.className = 'input-bar__attachment-badge';
        badge.textContent = Number.isFinite(promptVideo.duration) ? `${Math.round(promptVideo.duration)}s` : 'Video';

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'input-bar__attachment-remove';
        remove.setAttribute('aria-label', 'Remove attached video');
        remove.textContent = '✕';
        remove.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            setPromptVideo(null);
        });

        wrap.appendChild(video);
        wrap.appendChild(badge);
        wrap.appendChild(remove);
        container.appendChild(wrap);
    }

    promptImageDataUrls.forEach((url, index) => {
        const wrap = document.createElement('div');
        wrap.className = 'input-bar__attachment';

        const img = document.createElement('img');
        img.src = url;
        img.alt = `Attached image ${index + 1}`;

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'input-bar__attachment-remove';
        remove.setAttribute('aria-label', 'Remove attached image');
        remove.textContent = '✕';
        remove.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            promptImageDataUrls.splice(index, 1);
            renderPromptAttachments();
        });

        wrap.appendChild(img);
        wrap.appendChild(remove);
        container.appendChild(wrap);
    });
}

export async function compressImageForUpload(file) {
    const MAX_SIZE = PROMPT_ATTACHMENT_MAX_DIMENSION;
    const QUALITY = PROMPT_ATTACHMENT_JPEG_QUALITY;

    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);

        img.onload = () => {
            URL.revokeObjectURL(url);

            let { width, height } = img;

            if (width > MAX_SIZE || height > MAX_SIZE) {
                if (width > height) {
                    height = Math.round((height * MAX_SIZE) / width);
                    width = MAX_SIZE;
                } else {
                    width = Math.round((width * MAX_SIZE) / height);
                    height = MAX_SIZE;
                }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;

            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            const dataUrl = canvas.toDataURL('image/jpeg', QUALITY);
            resolve(dataUrl);
        };

        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Failed to load image for compression'));
        };

        img.src = url;
    });
}

function getImageDimensions(source) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
        img.onerror = () => reject(new Error('Image could not be decoded'));
        img.src = source;
    });
}

function getImageConstraintError({ width, height }, constraints) {
    if (!constraints) return null;
    if (width < constraints.minWidth || height < constraints.minHeight) {
        return `Image dimensions must be at least ${constraints.minWidth}x${constraints.minHeight} pixels.`;
    }
    if (width > constraints.maxWidth || height > constraints.maxHeight) {
        return `Image dimensions must not exceed ${constraints.maxWidth}x${constraints.maxHeight} pixels.`;
    }
    const aspectRatio = width / height;
    if (aspectRatio < constraints.minAspectRatio || aspectRatio > constraints.maxAspectRatio) {
        const narrowest = Number((1 / constraints.minAspectRatio).toFixed(2));
        return `Image aspect ratio must be between 1:${narrowest} and ${constraints.maxAspectRatio}:1.`;
    }
    return null;
}

async function addPromptImageFiles(files) {
    const all = Array.from(files || []);
    const videoFile = all.find(isMp4File);
    if (videoFile && !isProcessingAttachments) {
        await attachVideoFile(videoFile);
    } else if (!videoFile && all.some((f) => f?.type?.startsWith('video/'))) {
        deps.showError('Only MP4 videos can be attached.');
    }
    const list = all.filter((f) => f && f.type && f.type.startsWith('image/'));
    if (list.length === 0 || isProcessingAttachments) return;

    const button = document.getElementById('prompt-image-btn');
    const status = document.getElementById('prompt-attachment-status');
    isProcessingAttachments = true;
    if (button instanceof HTMLButtonElement) {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
    }

    try {
        for (const [index, file] of list.entries()) {
            const progress = `Processing ${index + 1} of ${list.length}`;
            if (status) status.textContent = progress;
            if (button instanceof HTMLButtonElement) button.setAttribute('aria-label', progress);
            const attachmentLimit = getAttachmentLimit();
            if (promptImageDataUrls.length >= attachmentLimit) {
                deps.showError(`Maximum ${attachmentLimit} images can be attached for this model.`);
                break;
            }
            if (file.size > PROMPT_ATTACHMENT_MAX_BYTES) {
                deps.showError(`Image "${file.name}" is too large (max 8MB).`);
                continue;
            }

            try {
                const model = normalizeModelId(document.getElementById('setting-model')?.value || DEFAULT_MODEL_ID);
                const constraints = resolveCapabilities(model).input?.imageConstraints;
                const dataUrl = await compressImageForUpload(file);
                const dimensions = await getImageDimensions(dataUrl);
                const constraintError = getImageConstraintError(dimensions, constraints);
                if (constraintError) {
                    deps.showError(`${file.name}: ${constraintError}`);
                    continue;
                }
                if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
                    promptImageDataUrls.push(dataUrl);
                    renderPromptAttachments();
                }
            } catch (error) {
                console.error('Failed to compress image:', error);
                deps.showError(`Failed to process "${file.name}".`);
            }
        }
    } finally {
        isProcessingAttachments = false;
        if (status) status.textContent = '';
        if (button instanceof HTMLButtonElement) {
            button.disabled = false;
            button.removeAttribute('aria-busy');
            updateSettingsForModel(normalizeModelId(document.getElementById('setting-model')?.value || DEFAULT_MODEL_ID));
        }
    }
}

/**
 * Clear the composer after a successful generation, but only if the user has
 * not started a new prompt or changed the attachments while it was running.
 */
function clearComposerIfUnchanged(input, prompt, attachmentsAtStart, videoAtStart = null) {
    if (input.value.trim() === prompt) {
        input.value = '';
        deps.autoResizeTextarea(input);
    }
    const attachmentsUnchanged = promptImageDataUrls.length === attachmentsAtStart.length
        && promptImageDataUrls.every((url, index) => url === attachmentsAtStart[index]);
    if (attachmentsUnchanged) clearPromptAttachments();
    if (videoAtStart && promptVideo === videoAtStart) setPromptVideo(null);
}

function clearPromptAttachments() {
    promptImageDataUrls = [];
    const input = document.getElementById('prompt-image-input');
    if (input instanceof HTMLInputElement) input.value = '';
    renderPromptAttachments();
}

export function setPromptAttachments(urls) {
    promptImageDataUrls = Array.isArray(urls) ? urls.filter((u) => typeof u === 'string') : [];
    renderPromptAttachments();
}

/** Replace (or clear, with null) the attached video. */
export function setPromptVideo(attachment) {
    if (promptVideo?.ownsPreviewUrl && promptVideo.previewUrl !== attachment?.previewUrl) {
        URL.revokeObjectURL(promptVideo.previewUrl);
    }
    promptVideo = attachment || null;
    renderPromptAttachments();
}

export function getPromptVideo() {
    return promptVideo;
}

async function buildVideoAttachment({ blob = null, remoteUrl = null, remoteCreatedAt = null, name }) {
    const ownsPreviewUrl = Boolean(blob);
    const previewUrl = blob ? URL.createObjectURL(blob) : remoteUrl;
    if (!previewUrl) throw new Error('This video has no playable source.');
    try {
        const meta = await readVideoMetadata(previewUrl);
        return {
            blob, remoteUrl, remoteCreatedAt, uploadedUrl: null, uploadedAt: null,
            previewUrl, ownsPreviewUrl, name, ...meta,
        };
    } catch (error) {
        if (ownsPreviewUrl) URL.revokeObjectURL(previewUrl);
        throw error;
    }
}

/** Attach an MP4 the user picked. */
export async function attachVideoFile(file) {
    if (!isMp4File(file)) {
        deps.showError('Only MP4 videos can be attached.');
        return false;
    }
    if (file.size > VIDEO_ATTACHMENT_MAX_BYTES) {
        deps.showError(`Video "${file.name}" is too large (max ${Math.round(VIDEO_ATTACHMENT_MAX_BYTES / (1024 * 1024))}MB).`);
        return false;
    }
    try {
        setPromptVideo(await buildVideoAttachment({ blob: file, name: file.name || 'video.mp4' }));
        return true;
    } catch (error) {
        deps.showError(error.message || 'This video could not be read.');
        return false;
    }
}

/**
 * Attach a gallery video. Prefers the copy saved in this browser, so it still
 * works after the provider's link has expired.
 */
export async function attachGalleryVideo(item) {
    if (!item) return false;
    try {
        const blob = !state.useFallback ? await state.storage.getFullImageBlob(item.id) : null;
        const remoteUrl = typeof item.sourceUrl === 'string' && /^https:\/\//i.test(item.sourceUrl) ? item.sourceUrl : null;
        setPromptVideo(await buildVideoAttachment({
            blob: blob instanceof Blob ? blob : null,
            remoteUrl,
            remoteCreatedAt: Number.isFinite(item.createdAt) ? item.createdAt : null,
            name: 'Gallery video',
        }));
        return true;
    } catch (error) {
        deps.showError(error.message || 'This video could not be attached.');
        return false;
    }
}

/**
 * How many images the composer accepts for the selected model. The global
 * cap is a floor so no model loses attachments it accepts today; models that
 * document more references (Seedream 4.5: 14, GPT Image 2.5: 16) get theirs.
 */
export function getAttachmentLimit(model = normalizeModelId(document.getElementById('setting-model')?.value || DEFAULT_MODEL_ID)) {
    const modelMax = resolveCapabilities(model).input?.maxImages;
    return Number.isInteger(modelMax) && modelMax > PROMPT_ATTACHMENTS_MAX ? modelMax : PROMPT_ATTACHMENTS_MAX;
}

export function getAttachedImageUrls(limit = getAttachmentLimit()) {
    const images = promptImageDataUrls
        .filter((url) => typeof url === 'string' && url.startsWith('data:image/'));

    return Array.from(new Set(images)).slice(0, limit);
}

function getGenerationSettings() {
    const modelSelect = document.getElementById('setting-model');
    const numImagesSelect = document.getElementById('setting-num-images');
    const aspectRatioSelect = document.getElementById('setting-aspect-ratio');
    const resolutionSelect = document.getElementById('setting-resolution');
    const imageQualitySelect = document.getElementById('setting-image-quality');
    const outputFormatSelect = document.getElementById('setting-output-format');
    const sizeModeSelect = document.getElementById('setting-size-mode');
    const exactWidthInput = document.getElementById('setting-exact-width');
    const exactHeightInput = document.getElementById('setting-exact-height');
    const xaiVideoLengthInput = document.getElementById('setting-xai-video-length');
    const xaiVideoQualitySelect = document.getElementById('setting-xai-video-quality');
    const generateAudioSwitch = document.getElementById('setting-generate-audio-switch');
    const contentFilterSwitch = document.getElementById('setting-content-filter-switch');
    const webSearchSwitch = document.getElementById('setting-web-search-switch');
    const flashheadVoiceSelect = document.getElementById('setting-flashhead-voice');
    const flashheadStabilityInput = document.getElementById('setting-flashhead-stability');

    const model = normalizeModelId(modelSelect?.value || DEFAULT_MODEL_ID);
    const ui = getUiCapabilities(model);
    const exactSize = ui.exactSize;
    const useExactSize = Boolean(exactSize)
        && sizeModeSelect instanceof HTMLSelectElement
        && sizeModeSelect.value === 'exact';

    const parsedXaiVideoLength = parseInt(xaiVideoLengthInput?.value || 10, 10);
    const xaiVideoLength = Number.isFinite(parsedXaiVideoLength) ? parsedXaiVideoLength : 10;
    const parsedFlashHeadStability = parseFloat(flashheadStabilityInput?.value || 0.5);
    const flashheadStability = Number.isFinite(parsedFlashHeadStability)
        ? Math.min(Math.max(parsedFlashHeadStability, 0), 1)
        : 0.5;

    const output = getOutputConstraints(model);
    const parsedNumImages = parseInt(numImagesSelect?.value || output.defaultImages, 10);
    return {
        model,
        num_images: Math.min(Math.max(Number.isInteger(parsedNumImages) ? parsedNumImages : output.defaultImages, 1), output.maxImages),
        aspect_ratio: aspectRatioSelect?.value || '3:4',
        ...(useExactSize ? {
            image_size: `${exactWidthInput?.value || exactSize.defaultWidth}x${exactHeightInput?.value || exactSize.defaultHeight}`,
        } : {}),
        resolution: resolutionSelect?.value || '1K',
        ...(ui.quality ? { image_quality: imageQualitySelect?.value || undefined } : {}),
        output_format: outputFormatSelect?.value || undefined,
        ...(ui.background ? { background: document.getElementById('setting-background')?.value || undefined } : {}),
        ...(ui.extraOptions.length > 0 ? { extra_options: readExtraOptionValues(model) } : {}),
        xai_video_length: xaiVideoLength,
        xai_video_quality: xaiVideoQualitySelect?.value || '720p',
        generate_audio_switch: generateAudioSwitch instanceof HTMLInputElement ? generateAudioSwitch.checked : true,
        content_filter_switch: contentFilterSwitch instanceof HTMLInputElement
            ? contentFilterSwitch.checked
            : resolveCapabilities(model).evolink?.defaultContentFilter !== false,
        enable_web_search: webSearchSwitch instanceof HTMLInputElement ? webSearchSwitch.checked : false,
        flashhead_voice: flashheadVoiceSelect?.value || 'Aria',
        flashhead_stability: flashheadStability,
    };
}

export function restoreSettings(settings) {
    if (!settings || typeof settings !== 'object') return;

    const modelSelect = document.getElementById('setting-model');
    const model = normalizeModelId(settings.model || modelSelect?.value || DEFAULT_MODEL_ID);
    if (modelSelect && settings.model) {
        modelSelect.value = model;
        syncModelDropdownUI();
        updateSettingsForModel(model);
    }

    const ui = getUiCapabilities(model);
    const videoAspectRatios = resolveCapabilities(model).evolink?.aspectRatios || null;
    const aspectRatioOptions = ui.aspectRatioOptions?.options || videoAspectRatios;

    const hasSelectOption = (select, value) =>
        select instanceof HTMLSelectElement
        && typeof value === 'string'
        && Array.from(select.options).some((option) => option.value === value);

    const setSelectIfValid = (select, value, allowedValues = null) => {
        if (!(select instanceof HTMLSelectElement) || typeof value !== 'string') return;
        if (Array.isArray(allowedValues) && !allowedValues.includes(value)) return;
        if (!hasSelectOption(select, value)) return;
        select.value = value;
    };

    const getBoundedNumber = (value, fallback, min, max) => {
        const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.min(Math.max(parsed, min), max);
    };

    const setNumberInput = (input, value, fallback, min, max) => {
        if (!(input instanceof HTMLInputElement)) return;
        input.value = String(getBoundedNumber(value, fallback, min, max));
    };

    const aspectRatioSelect = document.getElementById('setting-aspect-ratio');
    setSelectIfValid(aspectRatioSelect, settings.aspect_ratio, aspectRatioOptions);

    const resolutionSelect = document.getElementById('setting-resolution');
    setSelectIfValid(resolutionSelect, settings.resolution, ui.resolution?.options || null);

    const imageQualitySelect = document.getElementById('setting-image-quality');
    setSelectIfValid(imageQualitySelect, settings.image_quality, ui.quality?.options || null);

    const outputFormatSelect = document.getElementById('setting-output-format');
    setSelectIfValid(outputFormatSelect, settings.output_format, ui.outputFormat?.options || null);

    if (settings.extra_options) applyExtraOptionValues(model, settings.extra_options);

    const backgroundSelect = document.getElementById('setting-background');
    if (ui.background && backgroundSelect instanceof HTMLSelectElement) {
        setSelectIfValid(backgroundSelect, settings.background, ui.background.options);
        // Re-applies the PNG lock for a restored transparent background.
        backgroundSelect.dispatchEvent(new Event('change'));
    }

    const exactMatch = typeof settings.image_size === 'string' && settings.image_size.match(/^(\d+)x(\d+)$/);
    const sizeModeSelect = document.getElementById('setting-size-mode');
    // A saved size can fall outside limits the model has since tightened; restore
    // the aspect-ratio mode instead so the request is not rejected with a 400.
    const exactAllowed = exactMatch && isExactSizeAllowed(ui.exactSize, Number(exactMatch[1]), Number(exactMatch[2]));
    if (ui.exactSize && sizeModeSelect instanceof HTMLSelectElement) {
        sizeModeSelect.value = exactAllowed ? 'exact' : 'ratio';
        if (exactAllowed) {
            setNumberInput(document.getElementById('setting-exact-width'), exactMatch[1], ui.exactSize.defaultWidth, 1, Number.MAX_SAFE_INTEGER);
            setNumberInput(document.getElementById('setting-exact-height'), exactMatch[2], ui.exactSize.defaultHeight, 1, Number.MAX_SAFE_INTEGER);
        }
        sizeModeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const xaiVideoLengthInput = document.getElementById('setting-xai-video-length');
    const videoLength = ui.videoLength || {};
    const videoLengthDefault = videoLength.default ?? Number.parseFloat(xaiVideoLengthInput?.value || '10');
    const videoLengthMin = videoLength.min ?? Number.parseFloat(xaiVideoLengthInput?.min || '1');
    const videoLengthMax = videoLength.max ?? Number.parseFloat(xaiVideoLengthInput?.max || '15');
    setNumberInput(xaiVideoLengthInput, settings.xai_video_length, videoLengthDefault, videoLengthMin, videoLengthMax);

    const xaiVideoQualitySelect = document.getElementById('setting-xai-video-quality');
    setSelectIfValid(xaiVideoQualitySelect, settings.xai_video_quality, ui.videoQuality?.options || null);

    const generateAudioSwitch = document.getElementById('setting-generate-audio-switch');
    if (generateAudioSwitch instanceof HTMLInputElement && typeof settings.generate_audio_switch === 'boolean') {
        generateAudioSwitch.checked = settings.generate_audio_switch;
    }

    const contentFilterSwitch = document.getElementById('setting-content-filter-switch');
    if (contentFilterSwitch instanceof HTMLInputElement && typeof settings.content_filter_switch === 'boolean') {
        contentFilterSwitch.checked = settings.content_filter_switch;
    }

    const webSearchSwitch = document.getElementById('setting-web-search-switch');
    if (webSearchSwitch instanceof HTMLInputElement && typeof settings.enable_web_search === 'boolean') {
        webSearchSwitch.checked = settings.enable_web_search;
    }

    const flashheadVoiceSelect = document.getElementById('setting-flashhead-voice');
    setSelectIfValid(flashheadVoiceSelect, settings.flashhead_voice);

    const flashheadStabilityInput = document.getElementById('setting-flashhead-stability');
    setNumberInput(flashheadStabilityInput, settings.flashhead_stability, 0.5, 0, 1);

    const numImagesSelect = document.getElementById('setting-num-images');
    if (numImagesSelect && settings.num_images !== undefined) {
        const parsedNumImages = Number.parseInt(settings.num_images, 10);
        const output = getOutputConstraints(model);
        numImagesSelect.value = String(Math.min(Math.max(
            Number.isInteger(parsedNumImages) ? parsedNumImages : output.defaultImages,
            1,
        ), output.maxImages));
        syncNumImagesDropdownUI();
    }
}

function setLoading(input, button, isLoading) {
    button.disabled = isLoading;

    const sendIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4 20-7Z"/><path d="M22 2 11 13"/></svg>`;
    const loadingIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin-icon"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;

    const cancelBtn = document.getElementById('cancel-btn');

    if (isLoading) {
        button.classList.add('input-bar__button--loading');
        button.innerHTML = loadingIcon;
        button.style.display = 'none';
        if (cancelBtn) {
            cancelBtn.style.display = 'flex';
        }
    } else {
        button.classList.remove('input-bar__button--loading');
        button.innerHTML = sendIcon;
        button.style.display = 'flex';
        if (cancelBtn) {
            cancelBtn.style.display = 'none';
        }
    }
}

async function handleGenerate(input, button, retryOptions = null) {
    if (isGenerating || button.disabled) return;
    // Pasted images are still compressing, or Enhance is rewriting the prompt:
    // generating now would bill a request with stale inputs.
    if (isProcessingAttachments || input.disabled) {
        deps.showInfo('Still preparing your prompt. Try again in a moment.');
        return;
    }
    isGenerating = true;
    const attachmentsAtStart = [...promptImageDataUrls];
    const videoAtStart = promptVideo;

    const retrySettings = retryOptions?.settings && typeof retryOptions.settings === 'object'
        ? { ...retryOptions.settings }
        : null;
    const settings = retrySettings || getGenerationSettings();
    const numImages = settings.num_images;
    const inputConstraints = resolveCapabilities(settings.model).input || {};

    // Upscale takes no prompt; keep a label so the gallery item has a caption.
    const prompt = input.value.trim() || (inputConstraints.promptOptional ? inputConstraints.defaultPrompt || 'Video' : '');

    if (!prompt) {
        isGenerating = false;
        input.focus();
        deps.shakeElement(input);
        return;
    }

    // Video-to-video models need the attached video (or, on retry, the URL it was sent as).
    // Reference models use one when it is there; a retry repeats what was sent the first time.
    const retryVideoUrl = typeof retrySettings?.video_url === 'string' ? retrySettings.video_url : null;
    const usesVideo = inputConstraints.video?.required || retryVideoUrl || (!retrySettings && promptVideo);
    const videoConstraints = usesVideo ? inputConstraints.video || null : null;
    if (videoConstraints && !retryVideoUrl) {
        const videoError = promptVideo
            ? getVideoInputError(promptVideo, videoConstraints, settings.xai_video_quality)
            : 'Attach an MP4 video for this model, or open a gallery video and choose Edit video.';
        if (videoError) {
            isGenerating = false;
            deps.showError(videoError);
            return;
        }
    }
    if (Number.isInteger(inputConstraints.promptMaxLength) && Array.from(prompt).length > inputConstraints.promptMaxLength) {
        isGenerating = false;
        deps.showError(`Prompt must be ${inputConstraints.promptMaxLength} characters or fewer for this model.`);
        input.focus();
        return;
    }
    if (Number.isInteger(inputConstraints.promptMaxBytes)
        && new TextEncoder().encode(prompt).length > inputConstraints.promptMaxBytes) {
        isGenerating = false;
        deps.showError(`Prompt must be ${inputConstraints.promptMaxBytes.toLocaleString('en-US')} bytes or fewer when UTF-8 encoded for this model.`);
        input.focus();
        return;
    }

    const selectedFolderInputAtStart = document.getElementById('selected-folder');
    const generationFolderId = retryOptions && 'folderId' in retryOptions
        ? retryOptions.folderId || null
        : selectedFolderInputAtStart?.value || null;

    const abortController = new AbortController();
    const abortSignal = abortController.signal;
    generationAbortController = abortController;
    setLoading(input, button, true);

    const attachedImageUrls = Array.isArray(retryOptions?.imageUrls)
        ? retryOptions.imageUrls
        : getAttachedImageUrls();

    const placeholderIds = [];

    try {
        for (const imageUrl of attachedImageUrls) {
            let dimensions;
            try {
                dimensions = await getImageDimensions(imageUrl);
            } catch {
                if (abortSignal.aborted) return;
                deps.showError('An attached image could not be validated. Remove it and try again.');
                return;
            }
            if (abortSignal.aborted) return;

            const constraintError = getImageConstraintError(dimensions, inputConstraints.imageConstraints);
            if (constraintError) {
                deps.showError(constraintError);
                return;
            }
        }

        let videoFields = {};
        if (videoConstraints) {
            if (retryVideoUrl) {
                videoFields = { video_url: retryVideoUrl, video_duration: retrySettings.video_duration };
            } else {
                deps.showInfo('Preparing your video…');
                const videoUrl = await resolveVideoInputUrl(promptVideo, {
                    upload: uploadVideoToEvolink,
                    canUpload: hasEvolinkApiKey(),
                    signal: abortSignal,
                });
                if (abortSignal.aborted) return;
                videoFields = {
                    video_url: videoUrl,
                    ...(Number.isFinite(promptVideo.duration) ? { video_duration: Math.ceil(promptVideo.duration) } : {}),
                };
            }
        }

        const requestSettings = {
            ...settings,
            ...(attachedImageUrls.length > 0
                ? { image_urls: attachedImageUrls }
                : {}),
            ...videoFields,
        };

        for (let i = 0; i < numImages; i++) {
            const placeholderId = generateId();
            placeholderIds.push(placeholderId);
            showPlaceholder(placeholderId, generationFolderId);
            placeholderMetadata.set(placeholderId, { prompt, settings: requestSettings, folderId: generationFolderId });
        }

        let response = await generateImage(prompt, requestSettings, abortSignal);

        if (abortSignal.aborted && response.status !== 'pending') {
            placeholderIds.forEach(id => removePlaceholder(id));
            placeholderIds.forEach(id => placeholderMetadata.delete(id));
            return;
        }

        const storableSettings = { ...settings };
        delete storableSettings.image_url;
        delete storableSettings.image_urls;
        delete storableSettings.video_url;
        delete storableSettings.video_duration;
        const generationCreatedAt = Date.now();
        const saveGeneratedImage = async (image, index, id = generateId()) => {
                const mediaType = image.media_type || image.mediaType || 'image';
                const result = await state.addImage({
                    id,
                    url: image.url,
                    prompt: prompt,
                    createdAt: generationCreatedAt + index,
                    settings: storableSettings,
                    folderId: generationFolderId,
                    mediaType,
                    sourceUrl: image.source_url || image.sourceUrl || null,
                    generation: {
                        model: image.model || null,
                        cost: image.cost || 0,
                        provider: image.provider || null
                    }
                });

                if (placeholderIds[index]) {
                    removePlaceholder(placeholderIds[index]);
                    placeholderMetadata.delete(placeholderIds[index]);
                }
                return result;
        };
        const showTaskFailure = (index, message) => {
            const placeholderId = placeholderIds[index];
            const metadata = placeholderMetadata.get(placeholderId);
            if (!placeholderId || !metadata) return;
            const retrySettings = { ...metadata.settings, num_images: 1 };
            showErrorCard(
                placeholderId,
                message || 'Generation failed. Please try again.',
                metadata.prompt,
                () => retryGeneration(metadata.prompt, retrySettings, metadata.folderId),
            );
            placeholderMetadata.delete(placeholderId);
        };

        if (response.status === 'pending') {
            const requests = normalizePendingRequests(response);
            const initialErrors = Array.isArray(response.errors) ? response.errors : [];
            const handledIndexes = new Set();
            let successCount = 0;
            let failureCount = 0;
            let persistenceWarning = false;

            initialErrors.forEach((entry) => {
                const index = Number.isInteger(entry?.index) ? entry.index : requests.length + failureCount;
                handledIndexes.add(index);
                failureCount += 1;
                showTaskFailure(index, entry?.error || 'Failed to start generation task.');
            });

            let persistenceQueue = Promise.resolve();
            const pendingEntries = requests.map(request => ({
                request, id: generateId(), prompt, settings: storableSettings,
                folderId: generationFolderId, createdAt: generationCreatedAt,
            }));
            for (const entry of pendingEntries) {
                if (!savePendingGeneration(entry)) deps.showError('This browser could not save the pending task. Keep this page open until generation finishes.');
            }
            activePendingEntries = pendingEntries;
            const pollPromises = requests.map(async (request, requestIndex) => {
                const entry = pendingEntries[requestIndex];
                const index = Number.isInteger(request.index) ? request.index : requestIndex;
                handledIndexes.add(index);
                let outcome;
                try {
                    outcome = await pollGenerationRequest(request, pollGenerationStatus, abortSignal);
                } catch (error) {
                    if (error?.name === 'AbortError') return { aborted: true, error, request, index };
                    // A task the provider no longer knows about can never be
                    // resumed, so do not keep it in the journal for a retry.
                    const recoverable = !isTaskGoneError(error);
                    outcome = { status: 'failed', recoverable, request, error: error?.message || 'Generation failed.' };
                }

                if (outcome.status === 'failed') {
                    failureCount += 1;
                    if (outcome.recoverable) {
                        showErrorCard(placeholderIds[index], `${outcome.error} Retry checks the existing generation.`, prompt,
                            () => recoverPendingGeneration(entry, placeholderIds[index]), () => removePendingGeneration(request));
                    } else {
                        removePendingGeneration(request);
                        showTaskFailure(index, outcome.error);
                    }
                    return { outcome, request, index };
                }

                const { usage: actualCost } = resolveAsyncCost(request, outcome.result);
                entry.result = outcome.result;
                savePendingGeneration(entry);
                const image = {
                    url: outcome.result.url,
                    source_url: outcome.result.source_url || null,
                    media_type: outcome.result.media_type || request.media_type,
                    model: request.model,
                    cost: actualCost,
                    provider: request.provider,
                };
                const savePromise = persistenceQueue.then(() => saveGeneratedImage(image, index, entry.id));
                persistenceQueue = savePromise.catch(() => {});
                const result = await savePromise;
                persistenceWarning ||= result?.persisted === false;
                recordSpend({ ...buildAsyncSpendMeta(request, outcome.result), recovery_key: pendingTaskKey(request) }, 1);
                if (result?.persisted) removePendingGeneration(request);
                successCount += 1;
                return { outcome, request, index };
            });
            const polledTasks = await Promise.all(pollPromises);
            const outcomes = polledTasks
                .filter((task) => !task.aborted)
                .map((task) => task.outcome);
            if (polledTasks.some((task) => task.aborted)) {
                placeholderIds.forEach((id) => {
                    removePlaceholder(id);
                    placeholderMetadata.delete(id);
                });
                return;
            }

            placeholderIds.forEach((id, index) => {
                if (!handledIndexes.has(index)) {
                    removePlaceholder(id);
                    placeholderMetadata.delete(id);
                }
            });
            if (persistenceWarning) {
                deps.showError('Generated media is visible now, but could not be saved for reload. Download anything important.');
            }
            if (failureCount > 0 && successCount > 0) {
                deps.showError(`${successCount} generation${successCount === 1 ? '' : 's'} completed; ${failureCount} failed. Successful results were kept.`);
            }
            if (successCount > 0) {
                clearComposerIfUnchanged(input, prompt, attachmentsAtStart, videoAtStart);
            }
            if (outcomes.length === 0 && failureCount === 0) {
                throw new Error('Generation did not return any task IDs.');
            }
            return;
        }

        if (response.images && response.images.length > 0) {
            recordSpend(response.meta, response.images.length);
            const saveResults = [];
            for (let index = 0; index < response.images.length; index++) {
                saveResults.push(await saveGeneratedImage(response.images[index], index));
                await new Promise((resolve) => {
                    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(resolve);
                    else setTimeout(resolve, 0);
                });
            }

            if (saveResults.some((result) => result && result.persisted === false)) {
                deps.showError('Generated media is visible now, but could not be saved for reload. Download anything important.');
            }

            placeholderIds.slice(response.images.length).forEach(id => {
                removePlaceholder(id);
                placeholderMetadata.delete(id);
            });

            clearComposerIfUnchanged(input, prompt, attachmentsAtStart, videoAtStart);

        } else {
            placeholderIds.forEach(id => {
                const metadata = placeholderMetadata.get(id);
                if (metadata) {
                    showErrorCard(
                        id,
                        'No images were generated. Please try again.',
                        metadata.prompt,
                        () => retryGeneration(metadata.prompt, metadata.settings, metadata.folderId)
                    );
                    placeholderMetadata.delete(id);
                }
            });
        }
    } catch (error) {
        console.error('Generation failed:', error);

        if (error.name === 'AbortError') {
            placeholderIds.forEach(id => {
                removePlaceholder(id);
                placeholderMetadata.delete(id);
            });
            return;
        }

        placeholderIds.forEach(id => {
            const metadata = placeholderMetadata.get(id);
            if (metadata) {
                showErrorCard(
                    id,
                    error.message || 'Failed to generate image. Please try again.',
                    metadata.prompt,
                    () => retryGeneration(metadata.prompt, metadata.settings, metadata.folderId)
                );
                placeholderMetadata.delete(id);
            }
        });

        if (showApiKeyPopupForCode(error?.code, error?.help)) {
            return;
        }
        if (error?.code === 'XAI_API_KEY_REQUIRED') {
            deps.showError(error?.message || 'xAI API key required.');
            return;
        }
        deps.showError(error.message || 'Failed to generate image. Please try again.');
    } finally {
        if (generationAbortController === abortController) {
            isGenerating = false;
            generationAbortController = null;
            activePendingEntries = [];
            setLoading(input, button, false);
        }
    }
}

/**
 * @returns {boolean} false when the retry was refused, so callers can keep the error card.
 */
function retryGeneration(prompt, settings, folderId = null) {
    const input = document.getElementById('prompt-input');
    const button = document.getElementById('generate-btn');

    // Check before touching the composer: overwriting the prompt, settings and
    // attachments only to have handleGenerate bail out would lose the user's draft.
    if (isGenerating) {
        deps.showInfo('Finish or cancel the current generation before retrying.');
        return false;
    }

    if (input && button) {
        const retrySettings = settings && typeof settings === 'object' ? { ...settings } : {};
        const retryImageUrls = Array.isArray(retrySettings.image_urls)
            ? retrySettings.image_urls.filter((url) => typeof url === 'string' && url.startsWith('data:image/'))
            : [];

        input.value = prompt;
        restoreSettings(retrySettings);
        setPromptAttachments(retryImageUrls);
        deps.autoResizeTextarea(input);
        handleGenerate(input, button, {
            settings: retrySettings,
            imageUrls: retryImageUrls,
            folderId,
        }).catch((error) => console.error('Retry failed:', error));
    }
    return true;
}

function handleCancelGeneration() {
    if (generationAbortController) {
        generationAbortController.abort();
        generationAbortController = null;
    }
    // The user chose to abandon these tasks: forget them so they do not come
    // back as "Resuming" placeholders on the next page load.
    if (activePendingEntries.length > 0) {
        activePendingEntries.forEach((entry) => removePendingGeneration(entry.request));
        activePendingEntries = [];
        deps.showInfo('Generation cancelled. Tasks the provider already accepted may still be billed.');
    }
    isGenerating = false;

    const input = document.getElementById('prompt-input');
    const button = document.getElementById('generate-btn');
    if (input && button) {
        setLoading(input, button, false);
    }
}

export function initGenerationController(controllerDeps) {
    deps = { ...deps, ...controllerDeps };
    state.ready.then(async () => {
        const { kept: queue, discarded } = prunePendingGenerations();
        if (discarded > 0) {
            deps.showInfo(`Dropped ${discarded} unfinished generation${discarded === 1 ? '' : 's'} that could no longer be resumed.`);
        }
        if (queue.length > 0) {
            deps.showInfo(`Resuming ${queue.length} unfinished generation${queue.length === 1 ? '' : 's'} from your last visit.`);
        }
        await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
            while (queue.length) await recoverPendingGeneration(queue.shift());
        }));
    }).catch(error => deps.showError(`Could not restore pending generations: ${error.message}`));

    const promptInput = document.getElementById('prompt-input');
    const promptImageBtn = document.getElementById('prompt-image-btn');
    const promptImageInput = document.getElementById('prompt-image-input');
    const generateBtn = document.getElementById('generate-btn');
    const cancelBtn = document.getElementById('cancel-btn');

    if (generateBtn && promptInput) {
        generateBtn.addEventListener('click', () => handleGenerate(promptInput, generateBtn));

        promptInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                handleGenerate(promptInput, generateBtn);
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                handleGenerate(promptInput, generateBtn);
            }
            if (e.key === 'Escape' && isGenerating) {
                e.preventDefault();
                handleCancelGeneration();
            }
        });

        promptInput.addEventListener('input', () => deps.autoResizeTextarea(promptInput));

        promptInput.addEventListener('paste', async (e) => {
            const items = Array.from(e.clipboardData?.items || []);
            const imageFiles = items
                .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
                .map((it) => it.getAsFile())
                .filter(Boolean);
            if (imageFiles.length > 0) {
                e.preventDefault();
                await addPromptImageFiles(imageFiles);
            }
        });
    }

    if (cancelBtn) {
        cancelBtn.addEventListener('click', handleCancelGeneration);
    }

    if (promptImageBtn && promptImageInput) {
        promptImageBtn.addEventListener('click', () => {
            promptImageInput.click();
        });

        promptImageInput.addEventListener('change', async (e) => {
            const files = e.target?.files;
            await addPromptImageFiles(files);
        });
    }
}
