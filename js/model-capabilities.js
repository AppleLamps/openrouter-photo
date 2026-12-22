/**
 * Model capability resolution — shared logic for UI and API routing.
 * Data lives in ../shared/model-catalog.json.
 */

import catalog from '../shared/model-catalog.json' with { type: 'json' };

const { capabilityProfiles, models, legacyRedirects, defaultModelId, defaults, picker: pickerConfig, optionPresets } = catalog;

const PICKER_HIDDEN_API_KEYS = new Set(pickerConfig?.hiddenApiKeys || []);

function deepMerge(base, override) {
    if (!override) return base ? { ...base } : {};
    const out = base ? { ...base } : {};
    for (const key of Object.keys(override)) {
        const value = override[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            out[key] = deepMerge(out[key] || {}, value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

/**
 * Model-specific extra settings (seed, planning depth, thinking level, ...).
 * Catalog entries may reference a shared preset: `{ "preset": "seed", "max": 4294967295 }`.
 */
function expandExtraOptions(options) {
    if (!Array.isArray(options)) return [];
    return options
        .map((option) => (option?.preset ? { ...(optionPresets?.[option.preset] || {}), ...option } : option))
        .filter((option) => option && typeof option.key === 'string' && typeof option.param === 'string');
}

export function findModel(id) {
    if (!id || typeof id !== 'string') return null;
    return models.find((m) => m.id === id) || null;
}

export function normalizeModelId(id) {
    if (!id || typeof id !== 'string') return defaultModelId;
    const redirected = legacyRedirects[id] || id;
    return findModel(redirected) ? redirected : defaultModelId;
}

export function resolveCapabilities(modelId) {
    const id = normalizeModelId(modelId);
    const entry = findModel(id);
    if (!entry) {
        return {
            apiKey: 'openrouter',
            backend: 'openrouter',
            ui: {},
            input: { maxImages: 3, required: false },
        };
    }

    const profile = capabilityProfiles[entry.profile] || {};
    const merged = deepMerge(profile, entry.capabilities || {});

    if (entry.evolink) {
        merged.evolink = deepMerge(merged.evolink || {}, entry.evolink);
    }

    if (entry.pricing) {
        merged.pricing = { ...(profile.pricing || {}), ...entry.pricing };
    } else if (profile.pricing) {
        merged.pricing = profile.pricing;
    }

    if (merged.ui?.extraOptions) {
        merged.ui = { ...merged.ui, extraOptions: expandExtraOptions(merged.ui.extraOptions) };
    }

    merged.modelId = id;
    merged.type = entry.type;
    return merged;
}

export function getApiKey(modelId) {
    return resolveCapabilities(modelId).apiKey;
}

/** Whether the model should appear in the model picker (catalog entries remain for routing). */
export function isVisibleInPicker(modelId) {
    const entry = findModel(normalizeModelId(modelId));
    if (!entry) return false;
    if (entry.pickerHidden === true) return false;
    if (entry.pickerVisible === true) return true;
    return !PICKER_HIDDEN_API_KEYS.has(getApiKey(entry.id));
}

export function getBackend(modelId) {
    return resolveCapabilities(modelId).backend;
}

export function getMaxInputImages(modelId) {
    return resolveCapabilities(modelId).input?.maxImages ?? 3;
}

export function requiresInputImage(modelId) {
    return Boolean(resolveCapabilities(modelId).input?.required);
}

export function getInputConstraints(modelId) {
    return resolveCapabilities(modelId).input || {};
}

export function getOutputConstraints(modelId) {
    const output = resolveCapabilities(modelId).output || {};
    return {
        maxImages: Number.isInteger(output.maxImages) ? output.maxImages : 4,
        defaultImages: Number.isInteger(output.defaultImages) ? output.defaultImages : 2,
    };
}

export function isAsyncModel(modelId) {
    return Boolean(resolveCapabilities(modelId).async);
}

export function isXaiModel(modelId) {
    return getBackend(modelId) === 'xai';
}

export function isEvolinkModel(modelId) {
    return getBackend(modelId) === 'evolink';
}

export function isEvolinkVideoModel(modelId) {
    return getBackend(modelId) === 'evolink-video';
}

export function isOpenRouterModel(modelId) {
    return getBackend(modelId) === 'openrouter';
}

export function getOpenRouterConfig(modelId) {
    const caps = resolveCapabilities(modelId);
    if (caps.backend !== 'openrouter') return {};
    return caps.openrouter || {};
}

export function getModelPricing(modelId) {
    const caps = resolveCapabilities(modelId);
    return caps.pricing || {};
}

function pickTieredAmount(amounts, tier, fallbackTier) {
    if (!amounts || typeof amounts !== 'object') return null;
    for (const key of [tier, fallbackTier, ...Object.keys(amounts)]) {
        const amount = Number(amounts[key]);
        if (Number.isFinite(amount) && amount >= 0) return amount;
    }
    return null;
}

/** Resolution-tier factor for token-billed models (see api/model-catalog.js). */
export function getResolutionMultiplier(modelId, resolution) {
    const multipliers = getModelPricing(modelId).resolutionMultipliers;
    if (!multipliers || typeof multipliers !== 'object') return 1;
    const factor = Number(multipliers[resolution]);
    return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

/** Price of one generated image in USD; supports flat and per-quality tiers. */
export function getImageOutputPrice(modelId, quality, resolution) {
    const price = getModelPricing(modelId).price;
    if (!price) return 0;
    if (price.type === 'byQuality') {
        const base = pickTieredAmount(price.amounts, quality, price.default) ?? 0;
        return base * getResolutionMultiplier(modelId, resolution);
    }
    if (price.type === 'flat' && Number.isFinite(price.amount)) return price.amount;
    return 0;
}

/** Price per second of generated video in USD; supports flat and per-quality tiers. */
export function getVideoPricePerSecond(modelId, quality) {
    const pricing = getModelPricing(modelId);
    const perSecond = pricing.pricePerSecond ?? pricing.perSecondOutput;
    if (Number.isFinite(perSecond)) return perSecond;
    return pickTieredAmount(perSecond, quality, pricing.defaultQuality) ?? 0;
}

export function getUiCapabilities(modelId) {
    const ui = resolveCapabilities(modelId).ui || {};
    return {
        aspectRatio: Boolean(ui.aspectRatio),
        aspectRatioOptions: ui.aspectRatioOptions || null,
        exactSize: ui.exactSize || null,
        resolution: ui.resolution || null,
        resolutionRequiresRatio: Boolean(ui.resolutionRequiresRatio),
        quality: ui.quality || null,
        outputFormat: ui.outputFormat || null,
        videoLength: ui.videoLength || null,
        videoQuality: ui.videoQuality || null,
        generateAudio: Boolean(ui.generateAudio),
        contentFilter: Boolean(ui.contentFilter),
        webSearch: Boolean(ui.webSearch),
        // Models that bill per search (Nano Banana 2.1) start with search off.
        webSearchDefault: ui.webSearchDefault !== false,
        background: ui.background || null,
        extraOptions: Array.isArray(ui.extraOptions) ? ui.extraOptions : [],
        flashhead: Boolean(ui.flashhead),
        imageToVideoHint: Boolean(ui.imageToVideoHint),
        videoInputHint: Boolean(ui.videoInputHint),
        promptHint: typeof ui.promptHint === 'string' ? ui.promptHint : '',
    };
}

/**
 * Whether a WIDTHxHEIGHT pair satisfies a model's `ui.exactSize` limits.
 * Mirrors `normalizeExactImageSize` in api/generation-routing.js: documented
 * presets always pass; otherwise the pixel budget, aspect-ratio range and the
 * optional `multipleOf` alignment and `maxEdge` cap all have to hold.
 */
export function isExactSizeAllowed(exactSize, width, height) {
    if (!exactSize || typeof exactSize !== 'object') return false;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return false;

    const multipleOf = Number(exactSize.multipleOf);
    if (Number.isInteger(multipleOf) && multipleOf > 1 && (width % multipleOf !== 0 || height % multipleOf !== 0)) return false;
    const maxEdge = Number(exactSize.maxEdge);
    if (Number.isInteger(maxEdge) && maxEdge > 0 && (width > maxEdge || height > maxEdge)) return false;

    const aspectRatio = width / height;
    if (aspectRatio < exactSize.minAspectRatio || aspectRatio > exactSize.maxAspectRatio) return false;

    if (Array.isArray(exactSize.presets) && exactSize.presets.includes(`${width}x${height}`)) return true;
    const pixels = width * height;
    return pixels >= exactSize.minPixels && pixels <= exactSize.maxPixels;
}

export const DEFAULT_MODEL_ID = defaultModelId;
export const LEGACY_MODEL_REDIRECTS = legacyRedirects;
export const ANIMATE_MODEL_ID = defaults?.animateModelId || 'evolink/seedance-2.0/image-to-video';
export const VIDEO_EDIT_MODEL_ID = defaults?.videoEditModelId || 'evolink/gemini-omni-1.2-flash/video-edit';
export const CATALOG_MODELS = models;
