#!/usr/bin/env bash
set -uo pipefail
cd /home/ubuntu/dev/app/artifacts/api-server || exit 1

# Safely export the handful of vars the acceptance test needs from the DEV .env.
eval "$(python3 - << 'PY'
import re, shlex
env = open("/home/ubuntu/dev/app/.env").read()
for k in ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "DATABASE_URL", "GROWTHFORGE_ACCEPTANCE_MOCK", "NODE_ENV"]:
    m = re.search(rf"^{k}=(.*)$", env, re.M)
    if m:
        v = m.group(1).strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        print(f"export {k}={shlex.quote(v)}")
print("export STRIPE_ACCEPTANCE=1")
PY
)"

echo "wh_len=${#STRIPE_WEBHOOK_SECRET} sk_prefix=${STRIPE_SECRET_KEY:0:7} mock=${GROWTHFORGE_ACCEPTANCE_MOCK:-unset}"
STRIPE_ACCEPTANCE=1 ./node_modules/.bin/vitest run src/__tests__/stripeSimulatedAccounting.acceptance.test.ts 2>&1 | tail -80
