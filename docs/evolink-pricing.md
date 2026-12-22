# Evolink pricing reference

Rates the spend tracker uses for Evolink models, and where they come from.

**Verified: 2026-08-01** against the Evolink pricing changelog and the per-model route pages
(GPT Image 2.5 rows added and verified 2026-10-04).
The corresponding values live in `shared/model-catalog.json`.

## Credits

Evolink bills in credits at a published rate of **1 credit ≈ $0.0147**
([evolink.ai/pricing](https://evolink.ai/pricing)). The rate is stored once, in
`providers.evolink.creditUsd`.

The API reports credits directly, and those figures are authoritative:

| Field | Where | Meaning |
| --- | --- | --- |
| `usage.credits_reserved` | task-create response | credits held for the task |
| `usage.credits_used` | completed task (`GET /v1/tasks/{id}`) | credits actually charged |

The app prefers `credits_used`, then `credits_reserved`, then the catalog rates below.

## Images (per generated image)

| Model | Catalog id | Price | Credits |
| --- | --- | --- | --- |
| Seedream 5.0 Pro — 1K | `evolink/doubao-seedream-5.0-pro` | $0.03375 | 2.295 |
| Seedream 5.0 Pro — 2K | `evolink/doubao-seedream-5.0-pro` | $0.0675 | 4.59 |
| Seedream 5.0 Pro — input image | `evolink/doubao-seedream-5.0-pro` | $0.00225 each | 0.153 |
| Seedream 5.0 Flash | `evolink/doubao-seedream-5.0-flash` | $0.027 | 1.837 |
| Seedream 5.0 Lite | `evolink/doubao-seedream-5.0-lite` | $0.028 | 1.904 |
| Seedream 4.5 | `evolink/doubao-seedream-4.5` (+ `/edit`) | $0.03 | 2.04 |
| Z Image Turbo | `evolink/z-image-turbo` | $0.0038 | 0.26 |
| GPT Image 2.5 (Sunburst / Flare) — low, 1K | `evolink/gpt-image-2.5-*` | $0.0053 | 0.36 |
| GPT Image 2.5 — medium, 1K (default) | `evolink/gpt-image-2.5-*` | $0.0119 | 0.81 |
| GPT Image 2.5 — high, 1K | `evolink/gpt-image-2.5-*` | $0.0474 | 3.22 |
| GPT Image 2.5 — xhigh, 1K | `evolink/gpt-image-2.5-*` | $0.0843 | 5.73 |
| GPT Image 2.5 — max, 1K | `evolink/gpt-image-2.5-*` | $0.1896 | 12.9 |
| GPT Image 2.5 — input image | `evolink/gpt-image-2.5-*` | ~$0.011 each | 0.75 |

Source: [2026-07-26 pricing changelog](https://evolink.ai/changelog) (Seedream range),
[z-image-turbo route page](https://evolink.ai/z-image-turbo),
[GPT Image 2.5 Sunburst route page](https://evolink.ai/gpt-image-2-5-sunburst) and
[GPT Image 2.5 Flare route page](https://evolink.ai/gpt-image-2-5) (verified 2026-10-04).

Notes:

- Seedream 5.0 Flash's price ($0.027/image, flat across `1K`/`1.5K`/`2K`) could not be verified
  against `evolink.ai` directly in this environment (the domain is unreachable here); it is a
  best-effort estimate slightly below Seedream 5.0 Lite. Re-verify against the live route page and
  update this row plus `shared/model-catalog.json` if it turns out to be wrong.
- Seedream 5.0 Pro is the only model here with tiered output pricing *and* per-input-image
  billing — each reference image is charged on top of the output. When an exact `WxH` size is
  requested the `quality` field is omitted from the payload and Evolink derives the tier from the
  pixel count, so `resolveBilledQuality()` mirrors that (≥ 2,097,152 px bills as 2K).
- GPT Image 2.5 is **token-billed**, not per-image: Evolink charges $0.027 per 1K output image
  tokens (10% under OpenAI's $0.030), $0.0072 per 1K image input tokens and $0.0045 per 1K text
  input tokens. Both `gpt-image-2.5-sunburst` and `gpt-image-2.5-flare` use the same rates and
  parameters. The catalog rows above are the per-image output cost at 1024×1024 for each `quality`
  tier (low 196, medium 439, high 1,756, xhigh 3,122, max 7,024 output tokens). Larger outputs use
  more tokens, so `pricing.resolutionMultipliers` scales the 1K figure by 2× for `2K` and 2.8× for
  `4K` (Evolink's own calculator quotes xhigh 2K at about 2× xhigh 1K). `auto` size is estimated at
  1K; explicit `WxH` sizes pick the tier from their pixel count. The per-input-image figure is the
  observed difference between Evolink's "medium 1K with one reference" and "medium 1K" examples.
  These are only the pre-flight estimate: `credits_reserved` and `credits_used` always win.
- Every Evolink image task creates one image (`n: 1` per task), so per-task cost is per-image cost.

## Video (per second of output)

| Model | Catalog id | 480p | 720p | 1080p | 4K |
| --- | --- | --- | --- | --- | --- |
| Seedance 2.6 (t2v / i2v) | `evolink/seedance-2.6/*` | — | $0.2926 | $0.7204 | $1.1633 |
| Seedance 2.6 Flash (t2v / i2v) | `evolink/seedance-2.6-flash/*` | — | $0.152 | $0.304 | — |
| Seedance 2.6 Reference, no video attached | `evolink/seedance-2.6/reference-to-video` | — | $0.2926 | $0.7204 | $1.1633 |
| Seedance 2.6 Flash Reference, no video attached | `evolink/seedance-2.6-flash/reference-to-video` | — | $0.152 | $0.304 | — |
| Seedance 2.6 with video input (edit / extend / reference) | `evolink/seedance-2.6/*` | — | $0.3502 | $0.8668 | $1.4318 |
| Seedance 2.6 Flash with video input (edit / extend / reference) | `evolink/seedance-2.6-flash/*` | — | $0.1805 | $0.361 | — |
| Seedance 2.0 (t2v / i2v) | `evolink/seedance-2.0/*` | $0.092 | $0.199 | $0.496 | — |
| Seedance 2.0 Mini (t2v) | `evolink/seedance-2.0-mini/text-to-video` | $0.046 | $0.099 | — | — |
| HappyHorse 1.0 (i2v) | `evolink/happyhorse-1.0/image-to-video` | — | $0.1388 | $0.2468 | — |

Source: [Seedance 2.6 route page](https://evolink.ai/seedance-2-6) and
[Seedance 2.6 Flash route page](https://evolink.ai/seedance-2-6-flash) (verified 2026-12-22),
[Seedance 2.0 route page](https://evolink.ai/seedance-2-0),
[Seedance 2.0 Mini route page](https://evolink.ai/seedance-2-0-mini),
[HappyHorse route page](https://evolink.ai/happy-horse).

Notes:

- Seedance 2.0 includes generated audio at no extra charge, so `generate_audio` does not affect cost.
- Seedance 2.6 adds 10% when `content_filter` is `false`, the app's default for it. Seedance 2.6
  Flash has no `content_filter` parameter (Evolink rejects it), so it has no surcharge.
- With a video attached, Seedance 2.6 bills `output + max(input, output)` seconds at half the rates
  above (11.906 / 29.470 / 48.682 credits per second; Flash 6.137 / 12.274). The table and catalog
  hold the doubled figure, which is the true cost per output second whenever the input is no longer
  than the output, as it always is for edits. `getVideoInputBilledSeconds()` adds the rest: extending
  a 20 s clip by 5 s bills 25 s. Checked against Evolink's cost estimator on 2026-12-22.
- Seedance 2.0 Mini adds 10% when `content_filter` is disabled; catalog fallback estimates apply
  `relaxedContentMultiplier: 1.1`, while provider-reported credits remain authoritative.
- HappyHorse is priced in credits (9.4427 cr/s at 720p, 16.7892 cr/s at 1080p); the USD values
  above are those credits at the rate in `providers.evolink.creditUsd`.
- The catalog omits Seedance 2.0's 4K tier because the app's UI does not offer 4K. Add it to
  `pricing.pricePerSecond` if that changes — an unlisted resolution falls back to `defaultQuality`
  and would under-bill.

## Re-verifying

1. Check [evolink.ai/changelog](https://evolink.ai/changelog) for `pricing` entries newer than the
   date at the top of this file — price changes are announced there with an effective date.
2. Cross-check the per-model route page, which shows the live USD and credit figures.
3. Update `shared/model-catalog.json`, the table above, `providers.evolink.pricingVerifiedAt`, and
   the expected values in `tests/model-catalog.test.js`, `tests/evolink-payload.test.js` and
   `tests/evolink-cost.test.js`.

Marketing pages and blog posts lag the changelog and disagree with each other; prefer the
changelog and the route page.
