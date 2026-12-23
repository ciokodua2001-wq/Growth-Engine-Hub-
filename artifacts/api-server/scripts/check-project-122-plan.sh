#!/bin/bash
set -euo pipefail
python3 - <<'PY'
from pathlib import Path
url = None
for line in Path("/home/ubuntu/dev/app/.env").read_text().splitlines():
    if line.startswith("DATABASE_URL="):
        url = line.split("=", 1)[1].strip().strip('"').strip("'")
        break
if not url:
    raise SystemExit("no db")
Path("/tmp/gf-db-url").write_text(url)
print("url_set True")
PY
export DATABASE_URL="$(cat /tmp/gf-db-url)"
rm -f /tmp/gf-db-url
psql -Atc "SELECT p.id || ' ' || p.plan FROM projects p WHERE p.id=122;"
psql -Atc "SELECT u.plan || ' ' || COALESCE(u.subscription_status, 'null') || ' customer=' || (u.stripe_customer_id IS NOT NULL AND length(u.stripe_customer_id)>0) || ' owner=' || COALESCE(u.is_owner,false) FROM projects p JOIN users u ON u.id=p.owner_id WHERE p.id=122;"
