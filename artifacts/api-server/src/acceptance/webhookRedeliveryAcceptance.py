import hmac, hashlib, time, json, urllib.request, subprocess, os, re
env = dict(l.split("=", 1) for l in open("/home/ubuntu/dev/app/.env") if l.strip() and not l.startswith("#") and "=" in l)
SK = env["STRIPE_SECRET_KEY"].strip().strip('"'); WS = env["STRIPE_WEBHOOK_SECRET"].strip().strip('"'); DB = env["DATABASE_URL"].strip().strip('"')
def q(sql):
    return subprocess.run(["psql", DB, "-t", "-A", "-c", sql], capture_output=True, text=True).stdout.strip()
def inv():
    req = urllib.request.Request("https://api.stripe.com/v1/invoices/in_1Upm4pGfF1AjsQ4BbaE3v5Q4")
    req.add_header("Authorization", "Basic " + __import__("base64").b64encode((SK + ":").encode()).decode())
    return json.load(urllib.request.urlopen(req, timeout=25))
print("before wallet:", q("select monthly_video_seconds, monthly_seconds_used, purchased_video_seconds from video_wallets where user_id='acc_695acafa'"))
ev = {"id": "evt_redeliver_1", "object": "event", "type": "invoice.paid", "api_version": "2024-06-20",
      "created": int(time.time()), "data": {"object": inv()}, "livemode": False}
payload = json.dumps(ev, separators=(",", ":"))
for n in (1, 2):
    t = int(time.time()); sig = hmac.new(WS.encode(), f"{t}.{payload}".encode(), hashlib.sha256).hexdigest()
    r = urllib.request.Request("https://dev.usegrowthforge.com/api/stripe/webhook", data=payload.encode(),
        headers={"Content-Type": "application/json", "Stripe-Signature": f"t={t},v1={sig}"})
    try: print("redelivery", n, "http=", urllib.request.urlopen(r, timeout=30).status)
    except Exception as e: print("redelivery", n, "http=ERR", e)
print("after wallet:", q("select monthly_video_seconds, monthly_seconds_used, purchased_video_seconds from video_wallets where user_id='acc_695acafa'"))
print("markers:", q("select count(*) || ' rows / fulfilled=' || count(*) filter (where status='fulfilled') from subscription_renewal_fulfillments where user_id='acc_695acafa'"))
print("resets:", q("select count(*) from video_second_logs where user_id='acc_695acafa' and type='monthly_reset'"))
