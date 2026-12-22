# Project Continuity — GrowthForge (2026-12-22)

## Authoritative Launch Checklist
1. Migration verification through 0020 on correct Supabase instance
2. Backend + frontend typechecks + builds
3. Full regression suite
4. DEV deployment + health checks (systemd + /api/healthz)
5. Four synthetic-logo branded PDF visual inspection
6. Stripe test-mode video-pack acceptance
7. Authenticated multi-tier smoke tests
8. Final evidence-based launch decision

## Key Files
- Approved architecture: docs/APPROVED_ARCHITECTURE.md
- Drift audit: docs/AGENT_DRIFT_AUDIT.md
- Environment topology: docs/ENVIRONMENT_TOPOLOGY.md
- Release decision: docs/release/launch-decision.md

## Pushed Commit
- 9960fb2 — Restore approved WaveSpeed Schnell image billing and exact-once accounting

## Next Agent Instructions
- Always verify the current host matches /home/ubuntu/dev/app before running database or deployment commands.
- Never change approved providers or pricing without explicit owner authorization.
- Preserve unrelated working-tree files when staging GrowthForge changes.
- Run `git push origin main` only after isolating the exact approved slice.


## Confirmed Lightsail SSH (2026-12-22)
```
ssh -o BatchMode=yes -o IdentitiesOnly=yes -i ~/.ssh/id_growthforge_prod ubuntu@15.222.93.253
```
- `id_growthforge` is for GitHub (`github-growthforge`) only.
- Overlay deploy into `/home/ubuntu/dev/app` without replacing `.env`.
- Restart **only** `growthforge-dev-api` for DEV. Never restart `growthforge-prod-api` from a DEV task.
- Apply additive SQL 0017–0020 against isolated `growthforge_test` before touching `growthforge_dev`.
