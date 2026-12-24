# Turnstile activation — GrowthForge DEV (candidate 68c2602)

## Credential discovery (presence only; no values recorded)
- `CLOUDFLARE_TURNSTILE_SECRET` and `CLOUDFLARE_TURNSTILE_SITE_KEY` were found in the local backup env file `.env.bak.qwenfix-20261115-233752` (both present; secret is a 35-char value, not a placeholder; site key equals the owner-verified public key `0x4AAAAAAG7_dn8PpqTpYBpr`).
- They were **not** present in the DEV host `/.env`, the `growthforge-dev-api` systemd unit, the running process environment, shell profiles, AWS SSM Parameter Store or AWS Secrets Manager (all four regions checked, names only).

## Mapping applied to DEV (`/home/ubuntu/dev/app/.env`, backup `.env.pre-turnstile-20261223-234801`)
| Application variable | Source | Notes |
|---|---|---|
| `TURNSTILE_SECRET_KEY` | `CLOUDFLARE_TURNSTILE_SECRET` | server-side only, piped over stdin, never printed |
| `VITE_TURNSTILE_SITE_KEY` | `CLOUDFLARE_TURNSTILE_SITE_KEY` | public value; baked into the web build via root envDir |
| `TURNSTILE_HOSTNAMES` | `dev.usegrowthforge.com` | explicit DEV allowlist |
| `TURNSTILE_ENABLED` | `true` | enabled after rebuild and negative-path testing |

Credentials were never echoed, logged or committed.

## Verification performed
- Secret validity: Cloudflare `siteverify` with a dummy token returned `invalid-input-response` (not `invalid-input-secret`) → the secret is accepted by Cloudflare for a live widget.
- Web build: rebuilt with `PORT=9999 BASE_PATH=/`; the public site key is present in `artifacts/growthforge/dist/public/assets/index-Kh0ytceU.js`.
- Widget bootstrap on `https://dev.usegrowthforge.com/sign-up`: `challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` loads, `window.turnstile` is present, and `turnstile.render` runs (widget host `.cf-turnstile` with `cf-chl-widget-…_response` input is created).
- **Widget rendering (verified 2026-12-24):** the widget DOES render. Its iframe lives in a closed shadow root, so `document.querySelectorAll('iframe')` cannot see it, but Playwright sees the child frame `https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/av0/rch/<id>/0x4AAAAAAG7_dn8PpqTpYBpr/auto` and the 374x75 widget box. OCR of the widget screenshot reads "Verify you are human" (Managed mode checkbox), and the frame URL carries the correct site key — so the key is recognized for the DEV hostname.
- **Interactive verification from this host:** clicking the checkbox triggers Cloudflare's interactive verification, which does not complete in this automated / datacenter browser: the widget moves to "Verifying…" and then "Verification failed / Troubleshoot" (the failure_retry/normal and challenge-pat endpoints respond). No token is issued, so the `callback` never fires, `getResponse()` stays empty and `cf-turnstile-response` stays empty. No numeric error code is exposed to the page DOM (closed shadow); no `error-callback` code was surfaced. This is Cloudflare's verdict on the automated browser/IP, not an application error.
- **CSP:** none. The DEV page returns no Content-Security-Policy / Referrer-Policy / X-Frame-Options headers or meta tags, and no request to `challenges.cloudflare.com` is blocked by the page (all api.js/challenge requests return 200/204, plus the 401 PAT negotiation responses Cloudflare documents as normal).
- **Server-side Siteverify:** direct call with the mapped secret and a dummy token returns `success:false`, `error-codes:['invalid-input-response']` (i.e. secret accepted, widget recognized); no secret or token value is logged. A real token still needs a human browser.

## Live enforcement tests (after `TURNSTILE_ENABLED=true`, API restarted)
All three protected endpoints reject a missing or invalid token with HTTP 400 `{"error":"Bot check failed. Refresh the page and try again."}`:

| Endpoint | Missing token | Invalid token |
|---|---|---|
| `POST /api/auth/sign-in/email` (action `login`) | 400 | 400 |
| `POST /api/auth/sign-up/email` (action `signup`) | 400 | 400 |
| `POST /api/auth/request-password-reset` (action `password-reset`) | 400 | 400 |
| `POST /api/auth/forget-password` (action `password-reset`) | same middleware | same middleware |

Honeypot header rejection (`x-gf-honeypot`) remains active and is checked before Turnstile.

## Positive-path and replay coverage
`artifacts/api-server/src/__tests__/turnstile.test.ts` — 16/16 passing:
- accepts a legitimate token with matching hostname, expected action and fresh `challenge_ts`;
- rejects wrong action, wrong hostname, expired/future `challenge_ts`, empty/oversized tokens, non-success verdicts;
- local single-use replay rejection (`wasTokenRedeemed`) and Cloudflare `timeout-or-duplicate`→`replay`;
- path→action mapping for signup/login/password-reset and default hostname allowlist.

## Required owner step (interactive acceptance from a normal browser)
Cloudflare does not complete interactive verification in this automated/datacenter browser, so the live token test (registration, login, password reset with a real token, and a live replay attempt) must be run from your own browser:
1. Open https://dev.usegrowthforge.com/sign-up in a normal browser. Confirm the Turnstile widget renders (checkbox/spinner) and resolves to success.
2. Register a new account with a disposable email; expect the "Check your email" confirmation screen.
3. Sign out, open `/sign-in`, sign in with the same credentials; expect normal navigation. Backend will log `POST /api/auth/sign-in/email` 200.
4. Open `/forgot-password`, submit the email; expect "reset link sent". Backend will log 200.
5. Report the result. If the widget does **not** render in your browser, tell me immediately and I will flip `TURNSTILE_ENABLED=false` and restart (single command) until Cloudflare's widget/hostname settings are fixed.

## Rollback
`sed -i 's/^TURNSTILE_ENABLED=true/TURNSTILE_ENABLED=false/' /home/ubuntu/dev/app/.env && sudo systemctl restart growthforge-dev-api`
(The web widget stays visible; server simply stops enforcing.)

## Operational note
With enforcement on, scripted API sign-ins that do not carry `x-turnstile-token` are rejected by design. Existing signed-in sessions are unaffected.

## Owner browser acceptance — SUCCESS (2026-12-24, live DEV)

Recorded from the owner's own report: the owner registered a brand-new trial account in a normal browser on `https://dev.usegrowthforge.com`, **passed the Cloudflare Turnstile challenge** and **reached the authenticated dashboard**. That account (`bNVHHIfd…`, address redacted → `owner-alias-F [redacted]`) created **project 141** (`ng.quantivarian.com`) and stayed signed in.

This closes the interactive positive-path gate that the automated datacenter browser could not complete (Cloudflare rejects automated verification there). Enforcement stays `TURNSTILE_ENABLED=true` on DEV.

Scope note: registration + dashboard access confirmed; a separate live password-reset round-trip from a human browser was not re-run in this acceptance.
