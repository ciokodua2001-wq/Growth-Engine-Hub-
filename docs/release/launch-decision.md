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
