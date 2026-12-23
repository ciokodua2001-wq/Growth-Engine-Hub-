# GrowthForge - Launch Checklist

> **Deadline (UTC):** 2026-12-21T05:54:53Z  (countdown started 2026-12-20T19:54:53Z)
> **Time remaining:** ~9h45m at last update.
> **HEAD:** `42903b5` (server-authoritative subscription management + browser acceptance).
> **Last updated:** 2026-12-23 (subscription billing integrity + browser acceptance).

## Status legend
- [x] Done + verified this programme
- [~] Partially done (backend only / no UI)
- [ ] Not started
- [!] Requires owner/third-party action

---


## 0. Commercial GO / NO-GO decision matrix (evidence-based)
> "GO" = backend tested + essential journey verifiable; "NO-GO" = a genuine launch blocker remains.
> Genuine blockers (not optional polish) are marked **BLOCKER**.

| Product | GO / NO-GO | Remaining blockers |
|---|---|---|
| Public website | GO | none identified (landing/pricing/legal pages present) |
| Free Trial | GO (conditional) | full authenticated E2E + screenshots not yet exported |
| Starter | GO (conditional) | video-pack UI + paid-benefit acceptance not yet verified in browser |
| Get-Going | GO (conditional) | paid-benefit acceptance not yet verified in browser |
| Growth | CONDITIONAL GO | concierge manual flow complete; auto-confirm intentionally disabled (safe manual fallback) |
| Agency | NO-GO | white-label settings UI + 4 authenticated PDFs + seat serialization acceptance incomplete — **BLOCKER** for Agency activation |

**Genuine launch blockers (not optional):**
1. Live Stripe keys + webhook endpoint for PROD (owner).
2. PROD domain + SSL cert (currently dev.usegrowthforge.com).
3. PROD database isolation from DEV.
4. Legal pages (Privacy/TOS/Refund) + cancellation flow confirmed live.
5. PROD scheduled workers confirmed enabled.
6. Agency white-label UI + PDF exports + acceptance (before enabling Agency checkout).

**Optional post-launch backlog (do NOT block launch):**
- Advanced calendar visualisation (week/day overlays).
- Sophisticated scheduling automation (auto-confirm, reminders, retry queues).
- Advanced onboarding analytics.
- Nonessential dashboard refinements.

---

## 1. Subscription accounting
- [x] Video wallet: single authoritative billing period, no calendar-month reset, row-locked idempotent reset, DB integration tests (Dec29→Jan1 no reset, Jan29 renewal once, concurrent renewals, purchased preserved, missing-period no reset).
- [x] Plan quotas (`planLimits`): `consumeQuota`/`releaseQuota`/`getQuotaRemaining`/`getQuotaUsage` keyed to `users.subscriptionPeriodStart` (Stripe `current_period_start`), calendar month only as trial/legacy fallback.
- [x] Webhook: sets `subscriptionPeriodStart` with out-of-order guard (older event never overwrites newer period).
- [x] Agency seats: subscription-wide distinct-email count, Better Auth `emailVerified` required, existing-member exclusion (second project = no new seat).
- [x] Out-of-order Stripe events: `users.lastStripeEventAt` monotonic guard — older events can no longer overwrite plan/status/period (`shouldApplyStripeEvent` + tests).
- [x] Cancellation idempotency: `customer.subscription.deleted` now runs AFTER the ordering guard + ignores deletion of a non-current `stripeSubscriptionId` (older cancellation can't disable a newer active sub).
- [x] **Owner-level seat serialization** — pg_advisory_xact_lock scoped to ownerId serializes concurrent acceptances; two racing invites can't both claim the final seat.

## 2. Concierge onboarding
- [x] Concierge backend: server-side entitlements (growth=30m/agency=45m, one COMPLETED session, never replenished/multiplied, duplicate-active guard), GF-ONB-YYYY-XXXXXX reference, lifecycle statuses, owner availability defaults, audit log + grant-session override, cross-device preferences. 5 entitlement tests. Migration 0007.
- [x] Customer interface: premium 3-step booking modal (details -> appointment -> confirm), real availability slots, server-authoritative timezone + customer-local times, status-specific result screen, private-note-safe serializer (no adminNotes/eventId leak).
- [x] Administrator interface: full appointment details (admin+customer local start-end, TZ labels, tier, reference, project, topics-as-badges), contextual action buttons (confirm/propose/decline/join/open/reschedule/cancel/complete/no-show), independent notes persistence, strict Meet-link confirmation, durable cancel (retain eventId + notify).
- [x] Google Calendar & Meet integration (Phase 6): admin-only OAuth with crypto state validation + identity verification + least-privilege scope, AES-256-GCM token storage, appointment confirm/cancel wiring, no-false-confirm guard. OAuth credentials mapped to DEV .env from Toolbox (configured=true verified), CALENDAR_TOKEN_ENCRYPTION_KEY generated, existing keys preserved. READY for owner authorisation at Admin -> Concierge -> Connect Google Calendar.
- [ ] Owner notification recipient verification + delivery/retry/no-false-success.
- [ ] Screenshots.

## 3. White-label reporting
- [x] DB columns + branding API (GET/PUT, server-enforced Growth/Agency, owner-only write, nullable reset) + settings UI (all fields + logo upload/URL + preview + save/reset).
- [x] Shared PDF branding component (`reportBranding`/`reportPdf`/`reportLogo`) + logo upload endpoints (presigned PUT + confirm, internal /objects/ refs accepted).
- [x] Four PDF routes: Website Analysis, Competitor, Strategy, Campaign — all wired to the shared branding resolver.
- [ ] OPEN acceptance: project-specific uploaded-object ownership; actual logo upload + persistence E2E; four downloadable branded PDFs; visual inspection of every page; ordinary-customer entitlement (Growth/Agency/Starter/Get-Going/Trial/unrelated); branding isolation across projects.
- [ ] Screenshots (settings + logo preview + download controls).

## 4. Campaign functionality
- [ ] Transactional quota reservation (durable records + idempotent finalize/release).
- [ ] Reporting-period accuracy (period-restrict query, lifetime vs monthly, real vs estimated).
- [ ] Allowance preview/confirmation UI verification.

## 5. Authenticated customer acceptance testing
- [ ] Provision synthetic accounts (trial/starter/get-going/growth/agency-owner/admin/member/seat-limit/unrelated).
- [ ] Full authenticated workflow matrix (account/billing/core/premium/social).
- [ ] Mocked Meta + AI + email delivery.

## 6. Production readiness (READ-ONLY audit - done this turn)
- [x] Server healthy: disk 154G @ 4%, Postgres 18 running, Caddy HTTPS running.
- [x] Services: `growthforge-dev-api`, `growthforge-prod-api`, `growthforge-ffmpeg-worker`, `caddy`, `postgresql@18`.
- [x] Daily backups (cron): `backup-to-wasabi.sh`, `backup-prod-db.sh`, `backup-dev-db.sh`.
- [x] Env keys present: Stripe, Stripe webhook, Resend, Google OAuth, Meta, Wasabi/object storage, Better Auth, Supabase, Grok/Kling/Fal/Wavespeed providers.
- [!] Confirm PROD Stripe keys are **live** (not test mode).
- [!] Confirm PROD domain + Caddy site + SSL cert (Caddyfile currently shows `dev.usegrowthforge.com`; prod domain needs confirming).
- [!] Confirm PROD database is isolated from DEV (both API services on same host - verify `DATABASE_URL` for prod service points to a separate DB).
- [!] Privacy Policy, Terms of Service, Refund Policy, cancellation flow - confirm live/accurate.
- [!] Confirm scheduled background workers (publisher, concierge reminders, quota reconciliation) are enabled in PROD.

## 7. Final launch preparation
- [ ] Production deployment package.
- [x] Reviewed version-controlled migrations: `0006_stormy_hawkeye.sql` (captured full schema delta) + `0007_plan_usage_backfill.sql` (idempotent user_id backfill + aggregation + period reconciliation).
- [x] Rollback procedure + production smoke-test checklist: `docs/LAUNCH_READINESS.md`.
- [ ] Production smoke-test checklist.
- [x] Subscription structure verified consistent: Starter $39 / Get-Going $99 / Growth $249 / Agency $599; video 120/300/750/1800s; storage 5/15/50/150 GB.

## Video enhancements (this turn)
- [x] `getActiveVideoProvider` default → `minimax` (approved MiniMax H3 Lite / WaveSpeed); no silent fallback to another paid vendor on missing/invalid config.
- [x] `minimaxRenderer.ts` confirmed `MINIMAX_RESOLUTION = "768p"` (generation). Final FFMPEG assembly targets standard 1080p containers (upscale) — generation res is 768p, not misrepresented.
- [x] CREDIT_BUNDLES → Quick Boost(60/$10), Starter Boost(120/$19/−5%), Creator Pack(300/$45/−10%·recommended), Business Pack(600/$85/−15%), Agency Pack(1200/$160/−20%·best value). Backend + `getBundleBySeconds` + tests.
- [x] Video wallet widget: balance (monthly/purchased/total), progress bar, low-balance warning, estimated capacity, authoritative renewal date (billingPeriodStart), purchase history, "Add Video Time" modal with Recommended/Best-Value badges + one-time disclosure + Stripe checkout + success/cancel return handling with auto-refresh.
- [~] Blueprint-allowance vs purchased-seconds reconciliation: still pending (item 4).
- [x] Presenter eye-contact direction: spokespersons hold direct camera eye contact during customer-facing dialogue; two-character scenes stay off-camera.
- [x] Cost-protection (video): reserved-seconds reconciliation + duplicate/concurrent/cross-account payment protection verified in billingIntegrity tests.

## Test suite (last full run)
- **521 passed / 0 failed / 2 skipped** (2 skips = live AI provider benchmarks, out of scope).

## AI Technical Support + Quick Help (this block)
- [x] Backend: supportTickets userId/reference/priority/internalNote/resolvedAt; supportTicketMessages (thread) + supportEmailLog (durable).
- [x] Routes: POST (auth+GF ref+priority+thread+owner notify), GET my-tickets / thread / follow-up (isolated, reopen), PATCH (reply w/o auto-resolve, priority, internalNote, resolve/reopen).
- [x] AI-vs-admin message roles (`ai` vs `admin`); manual escalation uses durable email (no silent failure).
- [x] retryFailedSupportEmails() bounded retry (max 5) + POST /owner/support/retry-emails.
- [x] DEFAULT_SUPPORT_KNOWLEDGE (config-derived) fallback when admin KB row empty.
- [x] Customer Quick Help drawer (4 tabs) mounted globally, deployed to DEV dist.
- [x] Ask AI: dedicated /support/ai-question (no empty-email bug), no ticket/email for routine help; public = general answers only.
- [x] 4-level escalation + detectCritical() deterministic rules; customers can't self-assign critical.
- [x] notifyOwner severity tiers: critical/high -> immediate email+in-app; ordinary -> in-app queue only.
- [x] Email retry: stores original subject/html for faithful resend; startSupportEmailRetry() background worker (5min).
- [x] Context-sensitive Quick Help: article re-ranking by current section.
- [x] Real critical escalation: /support/ai-question auto-creates ticket + GF ref + notifies owner for authenticated critical/human incidents; dedupe 24h; anonymous collects contact first.
- [x] Intent-aware classification (classifyIncident): policy question vs actionable request vs genuine critical.
- [x] Account diagnostics: read-only plan/status/renewal + monthly/remaining/purchased video seconds + storage bytes.
- [x] Admin support dashboard UI: references, priority badges + filter, full-text search, internal private notes, reply-without-resolve, stats (critical/high/escalated/ai/resolved).
- [x] Concierge onboarding routing: Growth/Agency personal-onboarding requests route into concierge workflow (deduped, admin notification).
- [x] Daily consolidated ordinary-support digest (cron at 09:00, normal-priority only).
- [x] Authenticated browser acceptance: admin Support dashboard (references, priority, filters, search, internal note, reply-without-resolve, stats) + customer Quick Help (context articles) + Ask AI (routine question answered, no escalation) + My Tickets (history survives escalation with GF reference) all verified live in DEV.
- [ ] Authenticated browser E2E + screenshots (18-step journey).



## Open blockers (owner/third-party)
1. Live Stripe keys + webhook endpoint for PROD.
2. PROD domain + SSL cert (currently dev.usegrowthforge.com confirmed).
3. PROD DB isolation from DEV.
4. Legal pages (Privacy/TOS/Refund) + cancellation flow live.
5. Confirm PROD scheduled workers enabled.

## Deployment history (this programme)
`46c11bd` wallet idempotency+seats+dialogue → `a0759e2` billing period → `7c6d2c3` Instagram fixture → `4c72e77` remove calendar resets + DB tests → `f0f2bca` Better Auth seats → `697ea0c` period-keyed quotas.


## Subscription billing integrity + browser acceptance (2026-12-23)

### A. Duplicate subscriptions prevented permanently (P0) — DONE
- [x] Per-account DB mutex `subscription_checkout_locks` (atomic claim, TTL, token-checked release) — concurrent Checkout/plan-change requests get 409 instead of creating duplicates.
- [x] `subscription_pending_checkouts` reuses the in-flight Checkout session on repeated clicks/retries; abandoned open sessions are expired.
- [x] Server checks live Stripe subscriptions before creating any Checkout; never creates a second subscription.
- [x] Upgrades/downgrades modify the EXISTING subscription via `POST /stripe/subscription/change` (same `sub_...` id preserved).
- [x] Proration defined + displayed before confirmation (Stripe invoice preview; `plans.tsx` confirmation modal; `create_prorations`, no immediate charge).
- [x] Delayed webhooks/payment retries safe (immediate server reconciliation + idempotent webhook, item-level `current_period_*` support).
- [x] One-time video packs remain `mode: "payment"`, independent of subscriptions.
- [x] Purchased credits preserved on plan change; monthly allowance reconciled (verified 120s purchased kept, monthly -> 750s).
- [x] DB-backed integration tests prove concurrent requests cannot produce duplicate subscriptions (12 cases).
- [x] Prospective evidence on live DEV test-mode: existing Starter -> Growth returns `change_plan` preview (no new subscription); Stripe live subscription count unchanged at 2.

### B. Browser acceptance (authenticated ordinary customers) — DONE
- [x] Starter: project 122 displays Starter; Starter features unlock; Settings/Studio/usage agree.
- [x] Get-Going: campaign creation + social scheduling unlocked (draft post shows "Schedule for later").
- [x] Growth: white-label branding (`/settings/branding`) + reports (`Generate Report`) unlocked.
- [x] No incorrect upgrade prompts (fixed "Start Free Trial" CTA for paid users; active tier shows "Current plan").
- [x] Entitlements persist after logout, login and refresh.
- [x] Dashboard, Settings, Studio, usage indicators agree (`/api/auth/me`, `/api/stripe/subscription`, project plan).
- [x] Existing paid customer upgrading to Growth gets the proration modal — no premature success banner; cancel leaves plan unchanged.

### C. Checkout verification strengthened — DONE
- [x] Requires explicit ownership (`metadata.userId`) — missing -> 400; conflicting -> 403.
- [x] Requires subscription mode, matching Stripe customer, matching subscription id, intended tier.
- [x] Exact purchased price validated against the approved catalogue (`metadata.plan`, active, monthly, USD).
- [x] Access must reflect the applicable subscription status (effective plan == intended tier, subscription active/trialing).

### D. Release closure
- [x] Focused test suite: 12/12 passed.
- [x] Full regression: 708 passed / 3 skipped / 0 failed.
- [x] API + frontend typechecks clean; API + frontend builds clean; DEV deployment at `42903b5`.
- [x] No subscription cancellations, payments, production modifications or test-account deletions performed.
