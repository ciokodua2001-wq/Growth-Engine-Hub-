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

## Social image provider correction and release verification (2026-03-08)

- Correction: the prior audit identified the wrong model and caused an unnecessary fivefold price assumption. The approved model is WaveSpeed `wavespeed-ai/flux-schnell`, endpoint base `https://api.wavespeed.ai/api/v3`, unit cost `$0.003`. Request uses `size`, `num_images: 1`, and supported `output_format: "jpeg"`; FLUX 3.1 resolution/mode parameters are not used. No fal.ai fallback is permitted.
- Source defaults and mocked request assertions now target the approved model and cost. Trial budget defaults remain `$0.09` target, `$0.11` restriction, `$0.14` hard ceiling. Trial reservation/replay controls remain in place; successful generations write an idempotent WaveSpeed credit transaction in the same database transaction as image completion.
- Release decision: **HOLD / NOT VERIFIED**. This checkout is on a production-configured EC2 host, not the authorized DEV environment. Its root filesystem is 100% utilized (about 49 MB available at last check). No cleanup, migration, database tests, build, deployment, restart, provider call, Stripe payment, or customer communication was performed here.
- Outstanding exact gates: connect to the intended DEV host with sufficient disposable disk; verify migrations through 0019 on its database and apply/verify additive 0020 credit guard; run backend and actual GrowthForge frontend typechecks/builds and full regression suite; visually inspect four synthetic-logo branded PDF exports; complete Stripe **test-mode** video-pack acceptance; deploy/health-check DEV; update launch decision from captured evidence. Existing PDFs are present but were not visually inspected in this turn.
- Official model references: https://wavespeed.ai/models/wavespeed-ai/flux-schnell and https://wavespeed.ai/docs/docs-api/wavespeed-ai/flux-schnell. No real provider expenditure or live payment was made.
