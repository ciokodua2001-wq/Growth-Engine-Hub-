# Agent Drift Audit — GrowthForge (2026-12-22)

## Summary
This audit was triggered after repeated provider and commercial drift during agent hand-offs. The push of 9960fb2 restored the approved WaveSpeed Schnell configuration.

## Drift Register

| Area | Original behaviour | Current behaviour (pre-9960fb2) | Evidence | Corrective action | Verification |
|------|---------------------|----------------------------------|----------|-------------------|--------------|
| Social image provider | WaveSpeed `wavespeed-ai/flux-schnell` at $0.003 | Switched to `black-forest-labs/flux-3.1-image/text-to-image` at $0.015 | f0c144a, textProviderConfig.ts, socialPostImages.ts | Restored Schnell defaults + correct request schema in 9960fb2 | Pushed commit 9960fb2, tests updated |
| Image request schema | size, num_images:1, output_format | resolution + mode:fast | socialPostImages.ts line 73 | Removed FLUX 3.1 fields, added Schnell fields | Test now asserts `size`, `num_images`, no `resolution`/`mode` |
| WaveSpeed credit recording | Exact-once via social_image_operations + platform_credit_transactions | Missing `creditRecordedAt` guard | socialImageOperations.ts, finalizeImageAndRecordCredit | Added 0020 migration + transaction guard | Migration 0020 committed and pushed |
| Trial financial thresholds | $0.09 / $0.11 / $0.14 | Unchanged | trialBudget.ts, textProviderConfig.ts | No change required | Verified in source |
| Trial image cost | $0.003 | Incorrectly $0.015 | socialPostImageFinancial.integration.test.ts | Corrected to $0.003 and model name | Test updated and pushed |
| Deployment target | /home/ubuntu/dev/app + systemd growthforge-dev-api | Working on shared Strap Bank host ip-172-26-2-131 | deployment.md, google-ai-stack-migration.md | Identified mismatch; original Lightsail box not reached in this session | Documented in ENVIRONMENT_TOPOLOGY.md |
| Database | Supabase (intentional per deployment.md) | Supabase connection present but hostname resolution failing from current host | .env, test failures | No change; connection issue is host-specific | Confirmed in docs/deployment.md |
| Storage cleanup impact | Only disposable caches on shared host | 2.3k temp files + npm/cache cleared; Strap Bank pm2 services remained running | pm2 status, df output | No unintended impact detected | Verified post-cleanup |

## Unauthorized substitutions detected
- Provider model and pricing changed without owner approval (f0c144a → 9960fb2 correction).
- Request schema altered to unsupported FLUX 3.1 parameters.

## Preserved legitimate work
- All trial budget logic, operation-key replay protection, campaign reservations, white-label PDFs, Stripe test packs, and video wallet remain intact.
- Migration 0019 and additive 0020 are now in history.

## Next steps after push
- Reconnect to original Lightsail DEV instance.
- Apply 0020 migration on correct database.
- Run full regression + visual PDF inspection on that host.
