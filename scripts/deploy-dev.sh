#!/usr/bin/env bash
# Deploy the current commit to the DEV host and VERIFY the running identity.
#
# The order here is deliberate: the intended source commit is established and
# injected BEFORE the build, because the API bakes the SHA into /api/version at
# build time. Writing it afterwards produced a version string one commit behind
# the code that was actually running.
set -euo pipefail

HOST="${GROWTHFORGE_DEV_HOST:-ubuntu@15.222.93.253}"
KEY="${GROWTHFORGE_SSH_KEY:-$HOME/.ssh/id_growthforge_prod}"
APP_DIR="${GROWTHFORGE_DEV_DIR:-/home/ubuntu/dev/app}"

# Safeguard: never run against production from this script.
if [[ "$HOST" == *prod* ]] || [[ "$APP_DIR" == *prod* ]]; then
  echo "REFUSING: this script is for DEV only (host=$HOST dir=$APP_DIR)" >&2
  exit 2
fi

SHA=$(git rev-parse --short HEAD)
echo "== intended source commit: $SHA"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "REFUSING: working tree not clean; commit before deploying" >&2
  exit 3
fi

echo "== syncing source"
rsync -az --exclude 'node_modules' --exclude 'dist' --exclude '.env*' --exclude '.git' \
  --exclude '*.tsbuildinfo' --exclude '.cutover-backup*' \
  -e "ssh -o StrictHostKeyChecking=no -i $KEY" \
  artifacts lib package.json pnpm-lock.yaml scripts "$HOST:$APP_DIR/"

echo "== migrate + build + restart (SHA injected BEFORE build)"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "
set -e
cd $APP_DIR
export NODE_OPTIONS='--max-old-space-size=3072'
export SOURCE_COMMIT=$SHA
echo -n $SHA > .source-commit
DBURL=\$(grep -m1 '^DATABASE_URL=' .env | sed 's/^DATABASE_URL=//' | tr -d '\"')
for f in lib/db/migrations/*.sql; do psql \"\$DBURL\" -q -f \"\$f\" >/dev/null 2>&1 || true; done
corepack pnpm --filter @workspace/db exec tsc -b
corepack pnpm --filter @workspace/api-server run build
PORT=9999 BASE_PATH=/ corepack pnpm --filter @workspace/growthforge run build
sudo systemctl restart growthforge-dev-api
# The FFmpeg assembly worker is a SEPARATE process that owns the commercial
# assembly (and end card) code path - restarting only the API left it running
# a stale build, so new assembler code never actually went live.
sudo systemctl restart growthforge-ffmpeg-worker
sleep 8
"
echo "== verify deployed identity"
DEPLOYED=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4001/api/version")
HEALTH=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4001/api/healthz")
echo "version: $DEPLOYED"
echo "health:  $HEALTH"
echo "$DEPLOYED" | grep -q "\"commit\":\"$SHA\"" || { echo "FAIL: deployed SHA does not match $SHA" >&2; exit 4; }
echo "$HEALTH" | grep -q '"status":"ok"' || { echo "FAIL: health not ok" >&2; exit 5; }
READY=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4001/api/readyz")
echo "readyz:  $READY"
echo "$READY" | grep -q '"status":"ready"' || { echo "FAIL: runtime provider configuration incomplete (see /api/readyz)" >&2; exit 6; }
WORKER=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "systemctl is-active growthforge-ffmpeg-worker")
echo "worker:  $WORKER"
echo "$WORKER" | grep -q '^active$' || { echo "FAIL: ffmpeg assembly worker is not active" >&2; exit 7; }
git ls-remote origin -h "refs/heads/$(git rev-parse --abbrev-ref HEAD)" | grep -q "$(git rev-parse HEAD)" \
  || echo "WARN: local HEAD not yet pushed to origin"
echo "OK: $SHA deployed and verified"
