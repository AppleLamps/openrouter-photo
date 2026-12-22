# Adding a model

All models are defined in **`shared/model-catalog.json`**. That file is the single source of truth for:

- Model picker entries (name, provider, type, tier)
- Backend routing (`openrouter`, `xai`, `evolink`, `evolink-video`)
- Settings panel visibility (aspect ratio, resolution, video length, etc.)
- Input image requirements and limits
- Spend-tracker pricing hints

You do **not** edit `js/models.js`, `index.html` model lists, or `api/generate.js` for a typical add. The frontend reads the catalog via `js/model-capabilities.js`; the backend mirrors it in `api/model-catalog.js`.

---

## Quick checklist

1. Find the closest existing model in `shared/model-catalog.json` and copy its pattern.
2. Add a row to the `models` array (and a new `capabilityProfiles` entry only if no profile fits).
3. For a new Evolink API family, add a branch in `api/providers/evolink.js` (image) or `api/providers/evolink-video.js` (video).
4. Run `npm test`.
5. Manual smoke: pick the model in the UI, confirm settings panels, generate once.

---

## Decision tree

```text
New model
    │
    ├─ OpenRouter (FLUX, Gemini, GPT-5, Seedream OR)
    │     └─ Catalog only → reuse openrouter-* profile
    │
    ├─ xAI (Grok image / video)
    │     └─ Catalog only → reuse xai-image or xai-video profile + pricing
    │
    ├─ Evolink image (Seedream, Z Image Turbo, GPT Image 2.5, …)
    │     ├─ Seedream 4.5 / 5 Lite (T2I or edit)? → catalog only → reuse evolink-image or evolink-edit
    │     │     (override `evolink.apiModel` and `ui.resolution` on the model entry when quality tiers differ)
    │     ├─ Another GPT Image route? → catalog only → reuse evolink-gpt-image, override `evolink.apiModel`
    │     └─ New API family (e.g. Z Image Turbo)? → new profile + branch in api/providers/evolink.js
    │
    └─ Evolink video (Seedance 2.0 T2V / I2V, …)
          ├─ Same Seedance contract? → catalog only → reuse evolink-video-seedance2-t2v / -i2v
          └─ New video API family? → new evolink-video profile + branch in api/providers/evolink-video.js
```

**Catalog-only** means: edit `shared/model-catalog.json` only, then test.

**Provider work** means: also touch `api/providers/evolink.js` or `api/providers/evolink-video.js` when the new API needs logic that no existing variant covers.

---

## Catalog structure

### Top-level keys

| Key | Purpose |
| --- | --- |
| `defaultModelId` | Fallback when an unknown model id is requested |
| `defaults.animateModelId` | Model used by the Animate action (an image-to-video model) |
| `picker.hiddenApiKeys` | API keys whose models are hidden from the picker (currently empty) |
| `legacyRedirects` | Map old ids → current ids (aliases, renamed/removed endpoints) |
| `capabilityProfiles` | Reusable capability + UI + backend config |
| `models` | One entry per selectable model |

### Model entry fields

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Exact provider model id (Evolink/OpenRouter slug, etc.) |
| `name` | yes | Display name in the picker |
| `provider` | yes | Brand shown in the picker (e.g. `"Bytedance"`, `"Google"`) |
| `type` | yes | `"image"`, `"edit"`, `"text-to-video"`, or `"image-to-video"` |
| `tier` | yes | `"fast"`, `"balanced"`, or `"quality"` (sort hint) |
| `profile` | yes | Key into `capabilityProfiles` |
| `via` | no | Badge in picker: `"OpenRouter"`, `"Evolink"` |
| `evolink` | no | Overrides profile's `evolink` block (`apiModel`, `variant`, etc.) |
| `capabilities` | no | Deep-merge overrides (e.g. `{ "ui": { "resolution": { "options": ["2K","3K"] } } }`) |
| `pricing` | no | Per-model pricing for spend tracker (see below) |

After adding a model, it appears automatically in the picker (filtered by `type` tab). No HTML or hardcoded list changes.

---

## Capability profiles

Profiles define **backend**, **API key**, **UI controls**, **input rules**, and **output limits**.

### Common `ui` flags

| Flag | Effect |
| --- | --- |
| `aspectRatio: true` | Show aspect ratio dropdown |
| `resolution: { options, default }` | Show resolution dropdown (Gemini, Evolink Seedream, xAI) |
| `quality: { options, default }` | Show rendering-quality dropdown, separate from resolution (GPT Image 2.5 `low`…`max`); sent as `image_quality` |
| `exactSize: { … }` | Allow exact `WxH` pixels; optional `multipleOf` and `maxEdge` add alignment and per-side limits (GPT Image 2.5) |
| `videoLength: { min, max, default }` | Video duration slider/input |
| `videoQuality: { options, default }` | Video resolution dropdown |
| `generateAudio: true` | Toggle for video audio (Seedance) |
| `aspectRatioOptions: { options, default }` | Limit the ratio dropdown to what the model accepts; Evolink/OpenRouter/xAI payloads also drop ratios outside this list |
| `outputFormat: { options }` | Output format dropdown (`png`, `jpeg`, `webp`) |
| `background: { options, default }` | Background dropdown (`auto` / `transparent` / `opaque`); transparent keeps the format on PNG or WebP |
| `webSearch: true` | Web-search toggle (Seedream 5 Lite, Seedance 2.0 T2V, Nano Banana 2.1); `webSearchDefault: false` starts it off |
| `contentFilter: true` | Standard / relaxed content filter toggle (Seedance); pair with `evolink.supportsContentFilter` and `pricing.relaxedContentMultiplier` |
| `extraOptions: [ … ]` | Model-specific settings rendered automatically (see below) |
| `imageToVideoHint: true` | Hint that attachments are used as start/end frames |
| `videoInputHint: true` | Hint that the model takes an attached MP4 (video-to-video) |
| `promptHint: "…"` | Plain-text tip about how to write the prompt or use references (Seedance 2.6 Reference / Edit / Extend) |

### Extra options (`ui.extraOptions`)

Anything a provider accepts that is not one of the shared controls above is declared as an extra option. The settings panel renders it, remembers the value per model, sends it as `extra_options`, and `api/extra-options.js` validates it and writes it to the request field named by `param` (dotted paths nest, e.g. `model_params.thinking_level`). A value equal to `default` is not sent, so the provider's own default applies.

```json
"extraOptions": [
  { "preset": "seed", "max": 4294967295 },
  { "key": "complexity", "type": "select", "label": "Planning depth", "param": "complexity", "default": "high",
    "options": [{ "value": "high", "label": "High" }, { "value": "low", "label": "Low" }], "hint": "No extra cost." },
  { "key": "fast_mode", "type": "toggle", "label": "Fast mode", "param": "prompt_priority",
    "default": false, "onValue": "fast", "offValue": "standard" }
]
```

Types are `number` (with `min` / `max`; blank means "not set"), `toggle` and `select`. Shared definitions live in the top-level `optionPresets` (currently `seed`) and are referenced with `{ "preset": "seed" }`, overriding fields such as `min` / `max` per model. Providers call `applyExtraOptions(payload, caps.ui.extraOptions, ctx.extraOptions)` after building their payload.

### Input rules

```json
"input": { "maxImages": 3, "required": false }
```

- `type: "edit"` or `image-to-video` profiles set `"required": true`.
- Override per model with `"capabilities": { "input": { "maxImages": 10 } }`.
- `"video": { "required", "minSeconds", "maxSeconds", "minPixels", "maxPixels" }` lets the model take one attached MP4. With `"required": false` it is sent only when attached.

### Output rules

```json
"output": { "maxImages": 4, "defaultImages": 2 }
```

- Image profiles currently allow up to four outputs and default to two.
- Video profiles must use `{ "maxImages": 1, "defaultImages": 1 }`; the picker hides the count selector and the API enforces the same limit.
- Override per model only when the provider contract requires a stricter count.

### Existing profiles (reuse before creating new)

| Profile | Backend | Use for |
| --- | --- | --- |
| `openrouter-images` | openrouter | OpenRouter image models via the Image API (`/api/v1/images`). Set `ui` from the model's `supported_parameters` at `https://openrouter.ai/api/v1/images/models`, and `input.maxImages` from `input_references.max` |
| `openrouter-image` / `openrouter-seedream` / `openrouter-gemini` | openrouter | Chat-completions only (kept for models the Image API does not list) |
| `xai-image` | xai | Grok image |
| `xai-video` | xai | Grok video (async, text-to-video) |
| `evolink-image` / `evolink-edit` | evolink | Evolink Seedream (4.5 default; override `apiModel` / resolution per model) |
| `evolink-z-image` | evolink | Evolink Z Image Turbo (aspect ratio only, async) |
| `evolink-gpt-image` | evolink | Evolink GPT Image 2.5 Sunburst / Flare (ratio or exact size, 1K/2K/4K, quality tier, up to 16 references) |
| `evolink-video-seedance2-i2v` | evolink-video | Seedance 2.0 image-to-video (async, 1–2 frames) |
| `evolink-video-seedance2-t2v` | evolink-video | Seedance 2.0 text-to-video (async, web search) |
| `evolink-video-seedance26-t2v` / `-i2v` | evolink-video | Seedance 2.6 (4–30s, up to 4K, content filter off by default; i2v sends no `aspect_ratio`). 2.6 Flash overrides `apiModel`, quality options and turns the content filter field off |
| `evolink-video-seedance26-reference` / `-edit` / `-extend` | evolink-video | Seedance 2.6 reference, edit and extend. `evolink.referenceInput` sends optional images plus one optional video; `evolink.videoInput` needs a video. Set `pricing.billsInputVideo` (and `pricePerSecondWithVideo` for reference) because input seconds are charged |

---

## Examples

### 1. OpenRouter image (catalog only)

Copy an existing entry and change `id`, `name`, and `profile` if needed:

```json
{
  "id": "openai/gpt-5-image-mini",
  "name": "GPT-5 Image Mini",
  "provider": "OpenAI",
  "type": "image",
  "tier": "fast",
  "profile": "openrouter-image"
}
```

Prefer `"profile": "openrouter-images"` and copy the model's accepted values from `https://openrouter.ai/api/v1/images/models` into `capabilities.ui` (aspect ratios, resolution, quality, output format, background, `{ "preset": "seed" }` when `seed` is listed). If the Image API answers 404/405 for a model, the provider falls back to chat completions; give Gemini models `"openrouter": { "gemini": true, "imageConfig": true }` so that fallback still requests images.

### 2. Evolink Seedream — same family, different API model (catalog only)

Seedream 5 Lite reuses the Seedream profiles but overrides the API model and resolution options:

```json
{
  "id": "evolink/doubao-seedream-5.0-lite",
  "name": "Seedream 5 Lite",
  "provider": "Bytedance",
  "type": "image",
  "tier": "fast",
  "via": "Evolink",
  "profile": "evolink-image",
  "evolink": { "variant": "seedream", "apiModel": "doubao-seedream-5.0-lite" },
  "capabilities": { "ui": { "resolution": { "options": ["2K", "3K"], "default": "3K" }, "webSearch": true } }
}
```

Use `"profile": "evolink-edit"` and the same overrides for an edit entry. The provider maps `ui.resolution.options` to Evolink `quality` (`2K`/`4K` for 4.5, `2K`/`3K` for 5 Lite).

### 3. Evolink Z Image Turbo (catalog + provider variant)

Z Image Turbo uses a dedicated profile and async task polling (no batch `n`, no resolution control):

```json
{
  "id": "evolink/z-image-turbo",
  "name": "Z Image Turbo",
  "provider": "Tongyi",
  "type": "image",
  "tier": "fast",
  "via": "Evolink",
  "profile": "evolink-z-image",
  "pricing": { "price": { "type": "flat", "amount": 0.0038 } }
}
```

If a new Evolink image endpoint needs different payload fields or aspect-ratio handling, add a branch in `api/providers/evolink.js` keyed by `evolink.variant` from `getEvolinkConfig()`.

### 4. Evolink video — Seedance 2.0 (catalog only)

Text-to-video and image-to-video share the `evolink-video` backend and `/v1/videos/generations` endpoint, but use separate profiles. The handler in `api/providers/evolink-video.js` branches on the model `type`:

```json
{
  "id": "evolink/seedance-2.0/text-to-video",
  "name": "Seedance 2.0",
  "provider": "Bytedance",
  "type": "text-to-video",
  "tier": "quality",
  "via": "Evolink",
  "profile": "evolink-video-seedance2-t2v",
  "pricing": {
    "pricePerSecond": { "480p": 0.092, "720p": 0.199, "1080p": 0.496 },
    "defaultQuality": "720p"
  }
}
```

```json
{
  "id": "evolink/seedance-2.0/image-to-video",
  "name": "Seedance 2.0",
  "provider": "Bytedance",
  "type": "image-to-video",
  "tier": "quality",
  "via": "Evolink",
  "profile": "evolink-video-seedance2-i2v"
}
```

- **Image-to-video** requires 1–2 attached frames (first frame, optional last frame); the handler uploads them via the Evolink files API and sends `image_urls`.
- **Text-to-video** takes no images and sends `model_params: { web_search: true }` when the web-search toggle is on.
- Both are **async**: generate returns the canonical pending response with `requests[]` plus the legacy top-level `request_id`/`estimated_cost`, and the client polls `/api/generation-status`. `/api/video-status` remains a backward-compatible alias.

Evolink image profiles are async too. One task is created per requested output so the browser can save successes independently and retry only failed placeholders with `num_images: 1`.

### 5. Legacy redirect (alias)

When an old client uses a different id string, or a removed model should map to its replacement:

```json
"legacyRedirects": {
  "grok-imagine-image-quality": "grok-imagine-image-2.0",
  "fal-ai/bytedance/seedance-2.0/image-to-video": "evolink/seedance-2.0/image-to-video",
  "bytedance/seedance-2.0/image-to-video": "evolink/seedance-2.0/image-to-video"
}
```

---

## Pricing (spend tracker)

Add pricing for every non-OpenRouter model. A model with no pricing silently records **$0** in the spend tracker, which is worse than a rough estimate. Shapes used today:

```json
// Flat per image (Evolink)
"pricing": { "price": { "type": "flat", "amount": 0.03 } }

// Per-image with quality tiers, plus per-billable-input-image surcharge
// (Seedream 5.0 Pro bills 1K and 2K differently and bills each reference image)
"pricing": {
  "price": { "type": "byQuality", "amounts": { "1K": 0.03375, "2K": 0.0675 }, "default": "1K" },
  "inputImageCost": 0.00225
}

// Token-billed with a rendering-quality tier at 1K, scaled per resolution tier
// (GPT Image 2.5: `quality` keys the base price, `resolutionMultipliers` scale 2K/4K)
"pricing": {
  "price": { "type": "byQuality", "amounts": { "low": 0.0053, "medium": 0.0119, "high": 0.0474, "xhigh": 0.0843, "max": 0.1896 }, "default": "medium" },
  "resolutionMultipliers": { "1K": 1, "2K": 2, "4K": 2.8 },
  "inputImageCost": 0.011
}

// xAI image
"pricing": { "perImageOutput": 0.02, "inputImageCost": 0.002 }

// Per-second video — flat (xAI) or by resolution (Evolink)
"pricing": { "perSecondOutput": 0.05, "inputImageCost": 0.002 }
"pricing": { "pricePerSecond": { "480p": 0.092, "720p": 0.199 }, "defaultQuality": "720p" }
```

Resolve prices through the catalog helpers rather than reading `pricing` directly, so both
shapes stay supported: `getImageOutputPrice(id, quality, resolution)`, `getInputImagePrice(id)` and
`getVideoPricePerSecond(id, quality)` (exported from `api/model-catalog.js`, mirrored in
`js/model-capabilities.js`). An unknown tier falls back to `default`/`defaultQuality`.

Notes:

- Image spend is recorded from each provider's per-image cost (Evolink/xAI) or live OpenRouter usage.
- Async image/video spend is recorded once when each task completes successfully.
- Evolink bills in credits. `providers.evolink.creditUsd` in the catalog holds the published
  credit → USD rate; `evolinkCreditsToUsd()` uses it to convert `usage.credits_reserved` (returned
  when a task is created) and `usage.credits_used` (returned when it completes). Both beat the
  catalog estimate and are used when present, so Evolink spend reflects what was actually billed.
  Catalog pricing is the fallback for the window before those figures exist.
- OpenRouter models often rely on live usage from the API response instead of catalog pricing.
- Evolink rates change often. See `docs/evolink-pricing.md` for the current table, its sources,
  and how to re-verify.

---

## Testing

```bash
npm test
```

| Test file | What it catches |
| --- | --- |
| `tests/catalog-integrity.test.js` | Model counts, backend/type counts, legacy redirects, edit-model input requirements, no-fal guard |
| `tests/model-catalog.test.js` | Routing, redirects, Evolink config resolution |
| `tests/evolink-payload.test.js` | Evolink Seedream, Z Image Turbo and GPT Image 2.5 payload shape and cost estimates |
| `tests/generate-routing.test.js` | Input image validation, provider resolution |
| `tests/generation-status.test.js` | Generic pending/completed/failed mappings and redacted provider errors |
| `tests/generation-polling.test.js` | Request normalization, transient retries, timeout, and cancellation |
| `tests/pwa-assets.test.js` | Startup import graph, offline manifest, service-worker serving |
| `tests/ui-capabilities.test.js` | Settings panel flags per profile, picker visibility |
| `tests/extra-options.test.js` | Extra options, OpenRouter Image API payloads and fallback, xAI Image 2.0 |
| `tests/readme-models.test.js` | README model tables match the catalog (`npm run models:readme` regenerates them) |

After tests pass, manually verify:

- [ ] Model appears in picker (correct tab: Image / Edit / Video)
- [ ] Settings panel shows only the controls that profile allows
- [ ] Generate succeeds with the correct API key type (OpenRouter / xAI / Evolink)
- [ ] Edit / I2V models reject generation with no attachments
- [ ] Async image/video models poll to completion; mixed outcomes preserve successes and retry only failures
- [ ] Spend pill updates (if pricing is configured)

Use `npx vercel dev` when testing API routes with serverless behavior.

---

## Conventions

- **Copy similar models** — match an existing entry's profile and variant before inventing a new pattern.
- **No scattered id checks** — do not add `if (model === 'evolink/...')` in `generate.js`; use catalog profiles and provider modules.
- **Catalog drives everything** — picker, settings UI, routing, and pricing all read from `shared/model-catalog.json`.

---

## Files touched (typical vs advanced)

| Change | Files |
| --- | --- |
| Most models | `shared/model-catalog.json` only |
| New Evolink image API family | + `api/providers/evolink.js`, `tests/evolink-payload.test.js` |
| New Evolink video API family | + `api/providers/evolink-video.js`, pricing in catalog |
| Legacy alias | `legacyRedirects` in catalog |
| New provider entirely | New file under `api/providers/`, route in `api/generate.js`, mirror in `api/model-catalog.js`, status branch in `api/generation-status.js` for async tasks |

---

## Related docs

- [AGENTS.md](../AGENTS.md) — agent checklist and architecture notes
- [README.md](../README.md) — user-facing overview
- [plan.md](../plan.md) — refactor history (not a living how-to)
