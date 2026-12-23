#!/usr/bin/env python3
"""Authenticated verification of project 122 entitlement overlay + self-heal on DEV."""
import json, hmac, hashlib, base64, subprocess, urllib.request, urllib.parse

ENV_PATH = "/home/ubuntu/dev/app/.env"
API = "http://127.0.0.1:4001"
UID = "hjT4ZDC6YP7YlLYnnWufLWVPwRnVGDmn"

d = {}
for line in open(ENV_PATH):
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    d[k.strip()] = v.strip().strip('"').strip("'")

secret = d["BETTER_AUTH_SECRET"]
dburl = d["DATABASE_URL"]

token = subprocess.run(
    ["psql", dburl, "-Atc",
     "SELECT token FROM session WHERE user_id='%s' ORDER BY created_at DESC LIMIT 1" % UID],
    capture_output=True, text=True).stdout.strip()

# better-call signCookieValue: token + "." + btoa(hmac_sha256(secret, token)),
# then encodeURIComponent the whole value.
digest = hmac.new(secret.encode(), token.encode(), hashlib.sha256).digest()
sig = base64.b64encode(digest).decode()
cookie_val = urllib.parse.quote(token + "." + sig, safe="")


def get(path):
    for cname in ("__Secure-better-auth.session_token", "better-auth.session_token"):
        cookie = "%s=%s" % (cname, cookie_val)
        req = urllib.request.Request(API + path, headers={"Cookie": cookie})
        try:
            r = urllib.request.urlopen(req)
            return r.status, json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            body = e.read().decode()
            if "Unauthorized" not in body:
                return e.code, body
    return 401, "Unauthorized"


print("token length:", len(token))

for path in ("/api/auth/me", "/api/projects", "/api/projects/122"):
    status, body = get(path)
    print("=== %s -> %s ===" % (path, status))
    if path == "/api/auth/me" and isinstance(body, dict):
        print(json.dumps({k: body.get(k) for k in ("id", "plan", "subscriptionStatus")}, indent=2))
    elif path == "/api/projects" and isinstance(body, list):
        for p in body:
            if p.get("id") == 122:
                print(json.dumps({k: p.get(k) for k in ("id", "plan", "isOwner", "isShared", "name")}, indent=2))
        print("(total projects:", len(body), ")")
    elif path == "/api/projects/122" and isinstance(body, dict):
        print(json.dumps({k: body.get(k) for k in ("id", "plan", "name", "status")}, indent=2))
    else:
        print(body)
