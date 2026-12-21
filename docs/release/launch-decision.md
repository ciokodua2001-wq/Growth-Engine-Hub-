# GrowthForge launch decision (tier-by-tier)

DEV evidence only. Mocked provider transports. No production, payments, customer communications or billable benchmarking.

## Shared financial controls

- WaveSpeed is an independent accounting provider. Trial text never deducts from Google.
- Trial target `$0.09`, restriction `$0.11`, absolute ceiling `$0.14`.
- Trial website analysis, competitor research, marketing strategy, social, email and Forge chat share the same trial budget.
- Operation keys are account + workspace + kind + content-hash. Replays return completed results. Conflicting reuse is rejected.
- Uncertain billable provider executions are never automatically repeated.

## Trial

**Go, with budget gates.** Website analysis, competitor research, strategy, social, email and Forge chat are allowed. Paid-only Campaign Builder is rejected. Duplicate and concurrent submissions do not double-charge.

## Starter

**Go for core generation.** Social/email/ads generation is paid Gemini routing. Campaign Builder remains Get-Going+.

## Get-Going

**Go for Campaign Builder.** Multi-channel build persists social, email and ads in one transaction. Identical replay returns saved content. Interrupted builds release allowances.

## Growth / Agency

**Go for white-label reporting.** Branded PDF exports for website analysis, strategy, competitor intelligence and campaign performance. Higher allowances; same idempotency.

## Hold items

- Production cutover, real payments and live provider benchmarking are out of scope for this DEV candidate.
- Visual PDF inspection files are written under `artifacts/api-server/tmp-pdfs` after the branded PDF suite runs.

## Social image provider verification (2026-03-08)

- WaveSpeed no longer serves `black-forest-labs/flux-schnell` (model page returns “Model not available”), so it must not be used as the default.
- Candidate defaults to the live `black-forest-labs/flux-3.1-image/text-to-image` endpoint. WaveSpeed's model page exposes a $0.015 1K fast tier; the candidate uses this as its conservative default per image and accepts `WAVESPEED_SOCIAL_IMAGE_COST_USD` only when operators deliberately select a different tier/model.
- The endpoint defaults to the documented quality mode unless the request body explicitly selects `mode: "fast"`; therefore force the billed tier to fast 1K in the provider request before any billable DEV validation. The current candidate must remain blocked until that alignment is implemented and validated with mocked transport. No live API call was made.
- Do not enable the image route until a fresh WaveSpeed credential, DEV storage configuration, deployed migration 0019, authenticated mock-provider smoke test, and provider/accounting reconciliation are confirmed. Never test from production.
- Release assets absent at this workspace audit: user-requested overlay/patch and logo in the expected paths. Do not invent or substitute brand assets; obtain the exact owner-approved files.
- Evidence URLs: https://wavespeed.ai/models/black-forest-labs/flux-schnell/text-to-image (retired/404); https://wavespeed.ai/models/black-forest-labs/flux-3.1-image/text-to-image (live model, 1K fast $0.015).
