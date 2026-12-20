# GrowthForge - Launch Readiness & Rollback (DEV-verified)

Last updated: 2026-12-20. HEAD: `6cb1843`.

## Rollback procedure
1. **Code rollback**: `git revert <bad-sha>` on `main`; `git push`; re-run the per-service build (`node ./build.mjs` in `artifacts/api-server` and `artifacts/growthforge`) and `sudo systemctl restart growthforge-dev-api` (or `growthforge-prod-api`).
2. **DB rollback**: migrations are additive + versioned in `lib/db/migrations/` (`0000`-`0006`). Reverse an accidental schema change by `npx drizzle-kit generate` against the reverted schema (drops the added columns/tables), or restore the nightly Wasabi/daily DB backup and re-apply migrations.
3. **Webhook/idempotency guard**: `users.lastStripeEventAt` prevents older Stripe events from overwriting newer state after a rollback replay.

## Production smoke-test checklist (run on PROD before go-live)
- [ ] `GET /api/healthz` → 200; DB, Caddy, Postgres 18 all healthy.
- [ ] Sign-up → trial account created; `canAccessDev`/approval gate is OFF for prod.
- [ ] Stripe: subscribe via test-mode card → `subscriptionPeriodStart`/`End` + `cancelAtPeriodEnd` populated; `customer.subscription.deleted` cancels without breaking a newer sub.
- [ ] Video wallet: purchase seconds → balance reflects; billing-period reset only on renewal (no calendar-month wipe).
- [ ] Agency seats: 2 concurrent acceptances of the last seat → exactly one succeeds.
- [ ] Support: routine question → AI answer, no ticket/email; "I was charged twice" → critical ticket + owner email; "speak to someone" → normal-priority queue (dashboard + daily digest only).
- [ ] Admin `/admin/support` → references, priority filter, internal note, reply-without-resolve all render.
- [ ] Email: Resend delivers owner notification + daily digest; failed send retried ≤5× with original subject/html.

## Readiness by subscription tier
| Tier | Billing/quota | Seats | Video | Support | Concierge | White-label | Verdict |
|---|---|---|---|---|---|---|---|
| **Trial** | ✅ period-keyed | - | ✅ | ✅ AI + queue | - | - | **Ready** |
| **Starter** $39 | ✅ | - | ✅ | ✅ | - | - | **Ready** |
| **Get-Going** $99 | ✅ | - | ✅ | ✅ | - | - | **Ready** |
| **Growth** $249 | ✅ | - | ✅ | ✅ | ✅ routing (no customer UI yet) | - | **Ready** (concierge UI pending) |
| **Agency** $599 | ✅ | ✅ serialized | ✅ | ✅ | ✅ routing | ⚠️ settings UI pending | **Ready** (2 UI gaps) |

## Remaining non-blocking UI gaps (backend complete)
1. Concierge customer interface + admin Concierge Requests section (backend `baddd11` + support routing complete).
2. White-label branding settings UI (DB columns + PDF footer complete).
3. Frontend video-pack UI + low-balance + "Add Video Time" CTA (backend `CREDIT_BUNDLES` + `getBundleBySeconds` complete).
4. Cost-protection audit + presenter eye-contact prompt (video).

## Blockers requiring owner/third-party action (unchanged)
1. PROD live Stripe keys + webhook.
2. PROD domain + SSL cert.
3. PROD DB isolation from DEV.
4. Legal pages + cancellation flow live.
5. Confirm PROD scheduled workers enabled.
