#!/usr/bin/env python3
import os
import subprocess
from pathlib import Path

def load_env(path: Path, env: dict) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        env[key.strip()] = val.strip().strip("\"'")

env = os.environ.copy()
load_env(Path("/tmp/gf-test.env"), env)
load_env(Path("/home/ubuntu/dev/app/.env"), env)
env["STRIPE_ACCEPTANCE"] = "1"
env["NODE_OPTIONS"] = "--max-old-space-size=4096"
for k in ("RESEND_API_KEY", "RESEND_KEY"):
    env.pop(k, None)
key = env.get("STRIPE_SECRET_KEY", "")
print(f"stripe_prefix={key[:7]} webhook_len={len(env.get('STRIPE_WEBHOOK_SECRET',''))} accept={env.get('STRIPE_ACCEPTANCE')}")
raise SystemExit(
    subprocess.call(
        ["npx", "vitest", "run", "src/__tests__/stripeSimulatedAccounting.acceptance.test.ts", "--reporter=verbose"],
        cwd="/home/ubuntu/dev/app/artifacts/api-server",
        env=env,
    )
)
