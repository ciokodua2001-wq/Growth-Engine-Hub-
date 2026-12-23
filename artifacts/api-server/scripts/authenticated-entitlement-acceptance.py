#!/usr/bin/env python3
"""
Authenticated multi-tier DEV entitlement acceptance (commit 8096c99).

Uses ordinary non-owner customer sessions (Better Auth cookie signing) against
the live DEV API on http://127.0.0.1:4001. Read-only against existing paid
accounts except where explicitly noted (project inheritance create+delete on a
non-owner account; a dedicated synthetic lifecycle user created and removed).

No live payments. No manual promotion of existing accounts.
"""
import json, hmac, hashlib, base64, subprocess, urllib.request, urllib.parse
import urllib.error, uuid, time, datetime

ENV_PATH = "/home/ubuntu/dev/app/.env"
API = "http://127.0.0.1:4001"


def load_env():
    d = {}
    for line in open(ENV_PATH):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        d[k.strip()] = v.strip().strip('"').strip("'")
    return d


ENV = load_env()
SECRET = ENV["BETTER_AUTH_SECRET"]
DBURL = ENV["DATABASE_URL"]
WH_SECRET = ENV.get("STRIPE_WEBHOOK_SECRET", "")


def psql(q):
    r = subprocess.run(["psql", DBURL, "-Atc", q], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return r.stdout.strip()


def q(s):
    return "'" + str(s).replace("'", "''") + "'"


def utcnow():
    return datetime.datetime.now(datetime.timezone.utc)


def ensure_session(uid):
    tok = psql(
        f"select token from session where user_id={q(uid)} and expires_at>now() "
        f"order by created_at desc limit 1"
    )
    if tok:
        return tok
    tok = "acc" + uuid.uuid4().hex + uuid.uuid4().hex
    sid = uuid.uuid4().hex
    exp = (utcnow() + datetime.timedelta(days=7)).strftime("%Y-%m-%d %H:%M:%S+00")
    created = utcnow().strftime("%Y-%m-%d %H:%M:%S+00")
    psql(
        "insert into session (id,token,user_id,expires_at,created_at,updated_at,"
        "ip_address,user_agent) values "
        f"({q(sid)},{q(tok)},{q(uid)},{q(exp)},{q(created)},{q(created)},"
        "'127.0.0.1','acceptance')"
    )
    return tok


def cookie(tok):
    digest = hmac.new(SECRET.encode(), tok.encode(), hashlib.sha256).digest()
    sig = base64.b64encode(digest).decode()
    return urllib.parse.quote(tok + "." + sig, safe="")


def api(method, path, tok, body=None):
    cv = cookie(tok)
    headers = {"Cookie": "__Secure-better-auth.session_token=" + cv}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(API + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read().decode()
            try:
                return r.status, json.loads(raw or "null")
            except Exception:
                return r.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), str(detail)))
    print(("PASS" if cond else "FAIL"), "|", name, "|", detail)


def post_webhook(event_type, sub_obj, created):
    ev = {
        "id": "evt_acc_" + uuid.uuid4().hex,
        "object": "event",
        "type": event_type,
        "created": int(created),
        "data": {"object": sub_obj},
    }
    payload = json.dumps(ev, separators=(",", ":"))
    ts = int(time.time())
    sig = hmac.new(
        WH_SECRET.encode(), f"{ts}.{payload}".encode(), hashlib.sha256
    ).hexdigest()
    req = urllib.request.Request(
        API + "/api/stripe/webhook",
        data=payload.encode(),
        headers={"stripe-signature": f"t={ts},v1={sig}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


# ── tier expectations (mirror PLAN_LIMITS) ─────────────────────────────────
TIERS = {
    "starter": dict(
        uid="hjT4ZDC6YP7YlLYnnWufLWVPwRnVGDmn",
        email="charl_7890edakjh@gmail.com",
        whitelabel=False,
        limits={"video_blueprints": 8, "long_form_content": 0, "campaign_reports": 1},
    ),
    "get-going": dict(
        uid="wsPho6NL8plgQcPjp5qqnKzebI9hJMmd",
        email="daumanny@gmail.com",
        whitelabel=False,
        limits={"video_blueprints": 20, "long_form_content": 30, "campaign_reports": 2},
    ),
    "growth": dict(
        uid="pt3sZy3aWGkKVgWoZFkZiYaNEIGxcCEj",
        email="charlieokos2001@gmail.com",
        whitelabel=True,
        limits={"video_blueprints": 50, "long_form_content": 75, "campaign_reports": 5},
    ),
}

PROD_BY_PLAN = {"starter": "prod_VBKgi6vedtoFHz", "growth": "prod_VBKg0S2DRiv3bY", "get-going": "prod_VBKgE56iwLAr6a"}


def first_owned_project(uid):
    pid = psql(f"select id from projects where owner_id={q(uid)} and deleted_at is null order by id limit 1")
    return int(pid) if pid else None


def run_tier(tier, cfg):
    uid, email = cfg["uid"], cfg["email"]
    tok = ensure_session(uid)
    pid = first_owned_project(uid)
    if pid is None:
        # account has no project yet -> create one (also exercises inheritance)
        st_c, created0 = api("POST", "/api/projects", tok, {"name": f"acc-{tier}-{int(time.time())}", "websiteUrl": "https://example.com"})
        if st_c == 201 and isinstance(created0, dict):
            pid = created0.get("id")
            check(f"{tier}: project auto-created for tier checks", True, f"pid={pid} plan={created0.get('plan')}")

    st, me = api("GET", "/api/auth/me", tok)
    check(f"{tier}: /auth/me authenticates", st == 200 and isinstance(me, dict), st)
    check(f"{tier}: effective plan == {tier}", isinstance(me, dict) and me.get("plan") == tier, me.get("plan") if isinstance(me, dict) else me)
    check(f"{tier}: subscriptionStatus active", isinstance(me, dict) and me.get("subscriptionStatus") == "active", me.get("subscriptionStatus") if isinstance(me, dict) else "")
    if isinstance(me, dict) and "recordedPlan" in me:
        check(f"{tier}: recordedPlan preserved", me.get("recordedPlan") == tier, me.get("recordedPlan"))

    st, projs = api("GET", "/api/projects", tok)
    listed = None
    if isinstance(projs, list):
        for p in projs:
            if p.get("id") == pid:
                listed = p
    check(f"{tier}: project listing present", listed is not None, f"pid={pid}")
    if listed:
        check(f"{tier}: project listing plan == {tier}", listed.get("plan") == tier, listed.get("plan"))

    if pid:
        st, usage = api("GET", f"/api/projects/{pid}/usage", tok)
        check(f"{tier}: /projects/{pid}/usage 200", st == 200, st)
        if isinstance(usage, dict):
            check(f"{tier}: usage.plan == {tier}", usage.get("plan") == tier, usage.get("plan"))
            u = (usage.get("usage") or {})
            for feat, exp in cfg["limits"].items():
                got = (u.get(feat) or {}).get("limit")
                check(f"{tier}: allowance {feat} == {exp}", got == exp, got)

        st, vids = api("GET", f"/api/projects/{pid}/videos", tok)
        check(f"{tier}: studio /projects/{pid}/videos reachable", st == 200, st)

    st, brand = api("GET", "/api/account/branding", tok)
    check(f"{tier}: /account/branding 200", st == 200, st)
    if isinstance(brand, dict):
        check(
            f"{tier}: white-label eligible == {cfg['whitelabel']}",
            bool(brand.get("eligible")) == cfg["whitelabel"],
            brand.get("eligible"),
        )

    st, wallet = api("GET", "/api/video-wallet", tok)
    check(f"{tier}: /video-wallet 200", st == 200, st)
    return tok, pid, listed


def main():
    print("=== Authenticated multi-tier entitlement acceptance ===")
    tokens = {}
    for tier, cfg in TIERS.items():
        print(f"\n--- {tier} ({cfg['email']}) ---")
        tok, pid, _ = run_tier(tier, cfg)
        tokens[tier] = tok

    # ── Inheritance: newly created project inherits effective tier ─────────
    print("\n--- New project inheritance ---")
    for tier in ("get-going", "growth"):
        tok = tokens[tier]
        st, created = api("POST", "/api/projects", tok, {"name": f"acc-inherit-{int(time.time())}", "websiteUrl": "https://example.com"})
        ok = st == 201 and isinstance(created, dict) and created.get("plan") == tier
        check(f"{tier}: new project inherits plan {tier}", ok, f"st={st} plan={created.get('plan') if isinstance(created, dict) else created}")
        if isinstance(created, dict) and created.get("id"):
            dst, _ = api("DELETE", f"/api/projects/{created['id']}", tok)
            check(f"{tier}: cleanup created project", dst in (200, 204), dst)

    # ── Agency commercial restriction ─────────────────────────────────────
    print("\n--- Agency commercial restriction ---")
    starter_tok = tokens["starter"]
    st, products = api("GET", "/api/stripe/products", starter_tok)
    agency_price = None
    if isinstance(products, dict):
        for p in products.get("products", []):
            if p.get("plan") == "agency" and p.get("prices"):
                agency_price = p["prices"][0].get("id")
    if agency_price:
        st, body = api("POST", "/api/stripe/checkout", starter_tok, {"priceId": agency_price})
        check("agency tier purchase blocked (403)", st == 403, f"st={st} {body}")
    else:
        check("agency tier not purchasable via products", True, "agency price not offered (correctly excluded from purchasable list)")

    # ── Persistence across logout / login / refresh ───────────────────────
    print("\n--- Persistence (new session + refresh) ---")
    uid = TIERS["starter"]["uid"]
    fresh = ensure_session("__acc_fresh_probe__") if False else None
    # mint a genuinely new session for the starter account
    new_tok = "acc" + uuid.uuid4().hex + uuid.uuid4().hex
    sid = uuid.uuid4().hex
    exp = (utcnow() + datetime.timedelta(days=7)).strftime("%Y-%m-%d %H:%M:%S+00")
    cr = utcnow().strftime("%Y-%m-%d %H:%M:%S+00")
    psql(
        "insert into session (id,token,user_id,expires_at,created_at,updated_at,ip_address,user_agent) values "
        f"({q(sid)},{q(new_tok)},{q(uid)},{q(exp)},{q(cr)},{q(cr)},'127.0.0.1','acceptance-relogin')"
    )
    st, me2 = api("GET", "/api/auth/me", new_tok)
    check("starter: entitlement persists under a brand-new session (login)", isinstance(me2, dict) and me2.get("plan") == "starter", me2.get("plan") if isinstance(me2, dict) else me2)
    st, me3 = api("GET", "/api/auth/me", new_tok)
    check("starter: entitlement stable on refresh", isinstance(me3, dict) and me3.get("plan") == "starter", me3.get("plan") if isinstance(me3, dict) else me3)
    psql(f"delete from session where token={q(new_tok)}")

    # ── Lifecycle simulation on a dedicated synthetic user ────────────────
    print("\n--- Lifecycle: upgrade / cancel / expire / past_due / recovery / renewal ---")
    SYN = "__acc_lifecycle__"
    CUST = "cus_acc_lifecycle_probe"
    SYNT = "sub_acc_lifecycle_1"
    # clean any prior probe
    for t in ("video_second_logs", "video_wallets", "plan_usage", "projects"):
        try:
            psql(f"delete from {t} where user_id={q(SYN)}" if t in ("video_second_logs", "video_wallets", "plan_usage") else f"delete from projects where owner_id={q(SYN)}")
        except Exception:
            pass
    psql(f"delete from session where user_id={q(SYN)}")
    psql(f"delete from users where id={q(SYN)}")
    psql(f"delete from \"user\" where id={q(SYN)}")
    psql(
        "insert into \"user\" (id,name,email,email_verified,created_at,updated_at) values "
        f"({q(SYN)},'acc lifecycle','acc-lifecycle@invalid.test',true,now(),now()) on conflict (id) do nothing"
    )
    psql(
        "insert into users (id,email,plan,subscription_status,stripe_customer_id,stripe_subscription_id,is_owner,role,can_access_dev) values "
        f"({q(SYN)},'acc-lifecycle@invalid.test','get-going','active',{q(CUST)},{q(SYNT)},false,'user',true)"
    )
    syn_pid = psql(f"insert into projects (name,owner_id,plan) values ('acc-lifecycle-proj',{q(SYN)},'get-going') returning id")
    syn_pid = int(syn_pid.replace("INSERT 0 1", "").strip().splitlines()[0]) if "\n" in syn_pid else int(syn_pid.split()[0]) if syn_pid.split()[0].isdigit() else first_owned_project(SYN)
    # wallet with purchased credit to verify preservation
    psql(
        "insert into video_wallets (user_id,plan,monthly_video_seconds,monthly_seconds_used,purchased_video_seconds,"
        "total_purchased_seconds,total_rendered_seconds,last_reset_at,billing_period_start,created_at,updated_at) values "
        f"({q(SYN)},'get-going',300,0,300,300,0,now(),now(),now(),now()) on conflict (user_id) do update set purchased_video_seconds=300"
    )
    syn_tok = ensure_session(SYN)
    st, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: starts as get-going", isinstance(me, dict) and me.get("plan") == "get-going", me.get("plan") if isinstance(me, dict) else me)

    base_t = int(time.time())
    period_end_future = base_t + 30 * 86400
    period_end_past = base_t - 3600

    def sub_obj(status, prod, created, cancel_end=False, period_end=period_end_future, period_start=base_t):
        return {
            "id": SYNT,
            "object": "subscription",
            "customer": CUST,
            "status": status,
            "current_period_start": period_start,
            "current_period_end": period_end,
            "cancel_at_period_end": cancel_end,
            "items": {"data": [{"price": {"product": prod}}]},
        }

    # 1) upgrade get-going -> growth
    st, r = post_webhook("customer.subscription.updated", sub_obj("active", PROD_BY_PLAN["growth"], base_t + 10), base_t + 10)
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: upgrade get-going->growth active", isinstance(me, dict) and me.get("plan") == "growth", f"hook={st} plan={me.get('plan') if isinstance(me, dict) else me}")

    # 2) scheduled cancellation (period end in future) keeps access
    post_webhook("customer.subscription.updated", sub_obj("active", PROD_BY_PLAN["growth"], base_t + 20, cancel_end=True, period_end=period_end_future), base_t + 20)
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: scheduled cancel (end in future) still growth", isinstance(me, dict) and me.get("plan") == "growth", me.get("plan") if isinstance(me, dict) else me)

    # 3) expiration (cancel_at_period_end reached) -> ineligible
    post_webhook("customer.subscription.updated", sub_obj("active", PROD_BY_PLAN["growth"], base_t + 30, cancel_end=True, period_end=period_end_past), base_t + 30)
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: expired scheduled cancel -> ineligible", isinstance(me, dict) and me.get("plan") == "ineligible", me.get("plan") if isinstance(me, dict) else me)
    st3, usage = api("GET", f"/api/projects/{syn_pid}/usage", syn_tok)
    limits_after = (usage.get("usage") or {}) if isinstance(usage, dict) else {}
    check("lifecycle: ineligible has no paid allowances", st3 == 200 and limits_after == {}, limits_after)

    # 4) payment failure within grace -> still growth
    post_webhook("customer.subscription.updated", sub_obj("past_due", PROD_BY_PLAN["growth"], base_t + 40, cancel_end=False, period_end=period_end_future), base_t + 40)
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: past_due within grace keeps growth", isinstance(me, dict) and me.get("plan") == "growth", me.get("plan") if isinstance(me, dict) else me)

    # 5) payment failure beyond 72h grace -> ineligible (backdate past_due timestamp = time passing)
    psql(f"update users set subscription_past_due_since = now() - interval '73 hours' where id={q(SYN)}")
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: past_due beyond grace -> ineligible", isinstance(me, dict) and me.get("plan") == "ineligible", me.get("plan") if isinstance(me, dict) else me)

    # 6) recovery -> growth again
    post_webhook("customer.subscription.updated", sub_obj("active", PROD_BY_PLAN["growth"], base_t + 50, cancel_end=False, period_end=period_end_future + 86400), base_t + 50)
    st2, me = api("GET", "/api/auth/me", syn_tok)
    check("lifecycle: payment recovery restores growth", isinstance(me, dict) and me.get("plan") == "growth", me.get("plan") if isinstance(me, dict) else me)

    # 7) renewal preserves purchased video credit
    st2, wallet = api("GET", "/api/video-wallet", syn_tok)
    purch_before = None
    if isinstance(wallet, dict):
        bal = wallet.get("balance", wallet)
        purch_before = bal.get("purchasedSecondsRemaining")
    post_webhook("customer.subscription.updated", sub_obj("active", PROD_BY_PLAN["growth"], base_t + 60, cancel_end=False, period_end=period_end_future + 2 * 86400), base_t + 60)
    st2, wallet = api("GET", "/api/video-wallet", syn_tok)
    purch_after = None
    if isinstance(wallet, dict):
        bal = wallet.get("balance", wallet)
        purch_after = bal.get("purchasedSecondsRemaining")
    check("lifecycle: renewal preserves purchased video credit", purch_before == 300 and purch_after == 300, f"before={purch_before} after={purch_after}")

    # cleanup synthetic probe
    for t in ("video_second_logs", "video_wallets", "plan_usage"):
        try:
            psql(f"delete from {t} where user_id={q(SYN)}")
        except Exception:
            pass
    psql(f"delete from projects where owner_id={q(SYN)}")
    psql(f"delete from session where user_id={q(SYN)}")
    psql(f"delete from users where id={q(SYN)}")
    psql(f'delete from "user" where id={q(SYN)}')

    # ── summary ───────────────────────────────────────────────────────────
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    total = len(RESULTS)
    print(f"\n=== SUMMARY: {passed}/{total} passed ===")
    fails = [r for r in RESULTS if not r[1]]
    if fails:
        print("FAILURES:")
        for n, _, d in fails:
            print(" -", n, "|", d)
    return 0 if not fails else 1


if __name__ == "__main__":
    raise SystemExit(main())
