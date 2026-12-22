# Environment Topology - GrowthForge (2026-12-22)

## Confirmed DEV (migrated Lightsail)
- Instance name: growthforge-box-8gb
- Hostname: ip-172-26-6-73
- Static IP: 15.222.93.253
- Region: ca-central-1
- SSH user: ubuntu
- Authorized identity: ~/.ssh/id_growthforge_prod (IdentitiesOnly)
- Note: ~/.ssh/id_growthforge is GitHub-only and is rejected by this host (Permission denied publickey)
- Dev app path: /home/ubuntu/dev/app (overlay checkout, not a git working tree)
- Dev service: growthforge-dev-api (systemd, PORT=4001)
- Dev URL: https://dev.usegrowthforge.com
- Overlay builds must set SOURCE_COMMIT or write `.source-commit` so `/api/version` reports the intended SHA
- Prod path: /home/ubuntu/prod/app
- Prod service: growthforge-prod-api (PORT=4002) - do not restart or modify during DEV deploys

## Databases on the Lightsail box (local Postgres 18)
- growthforge_dev - DEV application database (DATABASE_URL / DIRECT_DATABASE_URL)
- growthforge_prod - production database (do not modify during DEV work)
- growthforge_nigeria_staging - staging isolate (do not modify)
- growthforge_test - isolated verification database for migrations/regression (created for this release)

## Session host (not the deploy target)
- Hostname: ip-172-26-2-131 (shared Strap Bank infrastructure)
- Role: agent workspace / source overlay origin only
