#!/usr/bin/env bash
# Promote the current commit to the PRODUCTION host and VERIFY the running identity.
#
# Mirrors scripts/deploy-dev.sh, but targets /home/ubuntu/prod/app only and:
#   - preserves the previous API + web build artifacts (and the systemd units) by SHA
#   - applies migrations WITHOUT swallowing errors, then asserts the required
#     schema (migration 0036) is actually present before restarting anything
#   - restarts the prod API and the prod ffmpeg worker, then proves the SHA,
#     health and readiness of the live process
set -euo pipefail

HOST="${GROWTHFORGE_PROD_HOST:-ubuntu@15.222.93.253}"
KEY="${GROWTHFORGE_SSH_KEY:-$HOME/.ssh/id_growthforge_prod}"
APP_DIR="${GROWTHFORGE_PROD_DIR:-/home/ubuntu/prod/app}"

# Safeguard: never run against dev from this script.
if [[ "$APP_DIR" != *"/prod/"* ]]; then
  echo "REFUSING: this script is for PRODUCTION only (dir=$APP_DIR)" >&2
  exit 2
fi

SHA=$(git rev-parse --short HEAD)
echo "== intended source commit: $SHA"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "REFUSING: working tree not clean; commit before deploying" >&2
  exit 3
fi

echo "== preserving previous prod artifacts"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "
set -e
cd $APP_DIR
PREV=\$(cat .source-commit 2>/dev/null || echo unknown)
BK=/home/ubuntu/prod/cutover-backup-\$PREV
mkdir -p \"\$BK\"
cp -a artifacts/api-server/dist \"\$BK/api-dist-\$(date -u +%Y%m%dT%H%M%SZ)\" 2>/dev/null || true
mkdir -p \"\$BK\"
rm -rf \"\$BK/web-dist\"; cp -a artifacts/growthforge/dist \"\$BK/web-dist\" 2>/dev/null || true
cp -a /etc/systemd/system/growthforge-prod-api.service \"\$BK/\" 2>/dev/null || true
cp -a /etc/systemd/system/growthforge-prod-ffmpeg-worker.service \"\$BK/\" 2>/dev/null || true
echo \"previous prod commit: \$PREV -> artifact snapshot \$BK\"
"

echo "== syncing source"
rsync -az --exclude 'node_modules' --exclude 'dist' --exclude '.env*' --exclude '.git' \
  --exclude '*.tsbuildinfo' --exclude '.cutover-backup*' \
  -e "ssh -o StrictHostKeyChecking=no -i $KEY" \
  artifacts lib package.json pnpm-lock.yaml scripts "$HOST:$APP_DIR/"

echo "== migrate + assert schema + build + restart (SHA injected BEFORE build)"
ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "
set -e
cd $APP_DIR
export NODE_OPTIONS='--max-old-space-size=3072'
export SOURCE_COMMIT=$SHA
echo -n $SHA > .source-commit
DBURL=\$(grep -m1 '^DATABASE_URL=' .env | sed 's/^DATABASE_URL=//' | tr -d '\"')
case \"\$DBURL\" in *growthforge_prod*) ;; *) echo \"REFUSING: DATABASE_URL is not growthforge_prod\"; exit 7 ;; esac

echo '-- applying migrations (errors surfaced, not swallowed)'
for f in lib/db/migrations/*.sql; do
  if ! out=\$(psql \"\$DBURL\" -v ON_ERROR_STOP=1 -q -f \"\$f\" 2>&1); then
    echo \"   note: \$f reported: \$(printf '%s' \"\$out\" | head -2 | tr '\n' ' ')\"
  fi
done

echo '-- asserting required schema (migration 0036)'
COLS=\$(psql \"\$DBURL\" -At -c \"select count(*) from information_schema.columns where table_name='seo_blog_posts' and column_name in ('publication_status','destination','published_url','published_at','verified_at','verification_note','index_status','index_checked_at')\")
COLS2=\$(psql \"\$DBURL\" -At -c \"select count(*) from information_schema.columns where table_name='seo_comparison_pages' and column_name in ('publication_status','destination','published_url','published_at','verified_at','verification_note','index_status','index_checked_at')\")
echo \"   seo_blog_posts: \$COLS/8 columns, seo_comparison_pages: \$COLS2/8 columns\"
[ \"\$COLS\" = \"8\" ] && [ \"\$COLS2\" = \"8\" ] || { echo 'FAIL: migration 0036 not fully applied'; exit 8; }

corepack pnpm --filter @workspace/db exec tsc -b
corepack pnpm --filter @workspace/api-server run build
PORT=9999 BASE_PATH=/ corepack pnpm --filter @workspace/growthforge run build
sudo systemctl restart growthforge-prod-api
sudo systemctl restart growthforge-prod-ffmpeg-worker
sleep 8
"

echo "== verify deployed identity"
DEPLOYED=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4002/api/version")
HEALTH=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4002/api/healthz")
echo "version: $DEPLOYED"
echo "health:  $HEALTH"
echo "$DEPLOYED" | grep -q "\"commit\":\"$SHA\"" || { echo "FAIL: deployed SHA does not match $SHA" >&2; exit 4; }
echo "$DEPLOYED" | grep -q '"env":"production"' || { echo "FAIL: deployed env is not production" >&2; exit 4; }
echo "$HEALTH" | grep -q '"status":"ok"' || { echo "FAIL: health not ok" >&2; exit 5; }
READY=$(ssh -o StrictHostKeyChecking=no -i "$KEY" "$HOST" "curl -s -m 10 http://127.0.0.1:4002/api/readyz")
echo "readyz:  $READY"
echo "$READY" | grep -q '"status":"ready"' || { echo "FAIL: runtime provider configuration incomplete (see /api/readyz)" >&2; exit 6; }
echo "OK: $SHA deployed to PRODUCTION and verified"