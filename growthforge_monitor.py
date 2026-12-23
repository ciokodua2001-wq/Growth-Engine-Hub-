#!/usr/bin/env python3
"""External monitor for GrowthForge - checks BOTH the old proxy IP and the new
destination IP every run, verifying TLS validity, HTTP status, and response
content. Sends proactive email (Resend) on FAILURE / RECOVERY transitions.

Runs from a host OTHER than the GrowthForge servers. Exit code 0 = all OK.
"""
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone

OLD_IP = "15.222.206.60"
NEW_IP = "15.222.93.253"
HOSTS = ["usegrowthforge.com", "www.usegrowthforge.com",
         "dev.usegrowthforge.com", "ng.dev.usegrowthforge.com"]

# (name, host, path, expected_status, content_marker or None)
TARGETS = [
    ("prod.coming-soon", "usegrowthforge.com", "/", 200, "Coming Soon"),
    ("www.redirect",     "www.usegrowthforge.com", "/", 301, None),
    ("dev.gate",         "dev.usegrowthforge.com", "/", 401, None),
    ("dev.api.health",   "dev.usegrowthforge.com", "/api/healthz", 200, '"status":"ok"'),
    ("ngdev.gate",       "ng.dev.usegrowthforge.com", "/", 401, None),
]

OUT = os.path.expanduser("~/growthforge-monitor")
ALERT_ENV = os.path.join(OUT, "alert.env")
os.makedirs(OUT, exist_ok=True)


def http_check(host, path, ip):
    """curl through a specific IP (SNI = host), returning status + tls + body."""
    t0 = time.time()
    bodyfile = "/tmp/gf_body_%d.txt" % os.getpid()
    cmd = ["curl", "-sS", "-o", bodyfile,
           "-w", "%{http_code}|%{ssl_verify_result}|%{time_total}",
           "--resolve", f"{host}:443:{ip}", "--max-time", "12",
           f"https://{host}{path}"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=16)
        out = r.stdout.strip().split("|")
        status = int(out[0]) if len(out) > 0 and out[0].isdigit() else 0
        ssl_ok = (out[1] == "0") if len(out) > 1 else False
        body = ""
        if os.path.exists(bodyfile):
            try:
                body = open(bodyfile, "r", errors="ignore").read()
            except Exception:
                body = ""
        return {"status": status, "ssl_ok": ssl_ok, "ms": round((time.time() - t0) * 1000), "body": body}
    except Exception as e:
        return {"status": 0, "ssl_ok": False, "ms": round((time.time() - t0) * 1000), "body": "", "error": str(e)[:120]}


def dns_check(host):
    try:
        ips = sorted({a[4][0] for a in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)})
        return {"ok": NEW_IP in ips and OLD_IP not in ips, "ips": ips}
    except Exception as e:
        return {"ok": False, "ips": [], "error": str(e)[:120]}


def ssl_expiry_check(host, timeout=10):
    """Days until cert expiry for the hostname (resolves to NEW)."""
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, 443), timeout=timeout) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as ss:
                not_after = ss.getpeercert()["notAfter"]
        exp = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        days = (exp - datetime.now(timezone.utc)).days
        return {"ok": days > 7, "days": days}
    except Exception as e:
        return {"ok": False, "days": None, "error": str(e)[:120]}


def send_email(subject, text):
    if not os.path.exists(ALERT_ENV):
        return False
    env = {}
    for line in open(ALERT_ENV):
        line = line.strip()
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            env[k] = v
    key, to, frm = env.get("RESEND_API_KEY"), env.get("ALERT_TO"), env.get("ALERT_FROM")
    if not (key and to):
        return False
    payload = json.dumps({"from": f"GrowthForge Monitor <{frm}>", "to": [to],
                          "subject": subject, "text": text})
    req = urllib.request.Request("https://api.resend.com/emails", data=payload.encode(),
                                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=12)
        return True
    except Exception:
        return False


def load_prev():
    p = os.path.join(OUT, "status.json")
    if os.path.exists(p):
        try:
            return json.load(open(p)).get("results", {})
        except Exception:
            return {}
    return {}


def run():
    now = datetime.now(timezone.utc)
    results = {}
    prev = load_prev()
    events = []

    for name, host, path, expect, marker in TARGETS:
        for label, ip in (("old", OLD_IP), ("new", NEW_IP)):
            key = f"{name}.{label}"
            r = http_check(host, path, ip)
            content_ok = True
            if marker and r.get("status") == 200:
                content_ok = marker in r.get("body", "")
            ok = (r.get("status") == expect) and r.get("ssl_ok") and content_ok
            results[key] = {"ok": ok, "status": r.get("status"), "ssl_ok": r.get("ssl_ok"),
                            "content_ok": content_ok, "ms": r.get("ms"), "error": r.get("error")}

    for host in HOSTS:
        results[f"dns.{host}"] = dns_check(host)
        results[f"ssl.expiry.{host}"] = ssl_expiry_check(host)

    for k, v in results.items():
        prev_ok = bool(prev.get(k, {}).get("ok"))
        if v.get("ok") and not prev_ok and k in prev:
            events.append(f"RECOVERY {k}")
        elif not v.get("ok") and prev_ok and k in prev:
            events.append(f"FAILURE {k}")

    json.dump({"ts": now.isoformat(), "results": results},
              open(os.path.join(OUT, "status.json"), "w"), indent=2)

    failed = [k for k, v in results.items() if not v.get("ok")]
    with open(os.path.join(OUT, "checks.log"), "a") as f:
        f.write(f"{now.isoformat()} {'OK' if not failed else 'FAIL:' + ','.join(failed)}\n")

    if events:
        with open(os.path.join(OUT, "events.log"), "a") as f:
            for e in events:
                f.write(f"{now.isoformat()} {e}\n")
        failures = [e for e in events if e.startswith("FAILURE")]
        recoveries = [e for e in events if e.startswith("RECOVERY")]
        if failures:
            detail = {k.split(' ', 1)[1]: results.get(k.split(' ', 1)[1], {}) for k in failures}
            send_email("[GrowthForge Monitor] FAILURE detected",
                       "Checks failed:\n" + "\n".join(failures) + "\n\n" + json.dumps(detail, indent=2))
        if recoveries:
            send_email("[GrowthForge Monitor] RECOVERY",
                       "Checks recovered:\n" + "\n".join(recoveries))

    print(f"[{now.isoformat()}] status={'OK' if not failed else 'FAIL'} ({len(results)} checks)")
    for name, host, path, expect, marker in TARGETS:
        for label in ("old", "new"):
            k = f"{name}.{label}"
            r = results[k]
            flag = "OK" if r["ok"] else "FAIL"
            print(f"  {k:28s} -> {r.get('status')} (expect {expect}) ssl={'ok' if r['ssl_ok'] else 'BAD'} content={'ok' if r['content_ok'] else 'BAD'} {r.get('ms')}ms {flag}")
    for host in HOSTS:
        d = results[f"dns.{host}"]
        s = results[f"ssl.expiry.{host}"]
        print(f"  dns.{host:22s} -> {','.join(d.get('ips', []))} {'OK' if d['ok'] else 'FAIL'}")
        print(f"  ssl.expiry.{host:17s} -> {s.get('days')}d {'OK' if s['ok'] else 'FAIL'}")
    if events:
        print("  EVENTS: " + "; ".join(events))

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(run())
