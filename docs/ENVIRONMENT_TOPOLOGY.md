# Environment Topology — GrowthForge (2026-12-22)

## Verified Original DEV
- Host: AWS Lightsail instance (ca-central-1)
- Dev app path: /home/ubuntu/dev/app
- Dev service: growthforge-dev-api (systemd)
- Dev URL: https://dev.usegrowthforge.com
- Deployment method: git clone + tar+scp overlay + pnpm install + build + systemd restart
- Database: Supabase (same project for dev/prod until launch)

## Current Session Host
- Hostname: ip-172-26-2-131
- Type: Shared Strap Bank infrastructure
- Status: Not the authorized GrowthForge DEV box
- Database connection from this host: failing (ENOTFOUND on pooler hostname)
- Cleanup performed: only disposable npm/.cache + /tmp artifacts (no impact on running pm2 services)

## Production Boundaries
- Prod path: /home/ubuntu/prod/app
- Prod service: growthforge-prod-api
- Public URL: usegrowthforge.com (pre-launch: static Coming Soon page)

## Outstanding Connection
- The Supabase hostname in .env resolves from the original Lightsail box but not from the current shared host.
- Next action: reconnect to the Lightsail instance before running DB-backed tests or deployment.
