# CONCIERGE_EXECUTION_TRACKER

Last updated: commit 0e5f1fa (continuing). This file is the source of truth for
the concierge/onboarding completion effort. Work resumes from the first
incomplete item below.

## State at a glance
- **DEV only.** Auto-confirm **disabled**. Google Calendar connection **preserved**
  (`onboarding@usegrowthforge.com`, connected). Testco Ltd appointment **preserved**
  (`awaiting_confirmation`, no real Meet event). No live emails/calendar writes/payments.

## Commits (this effort)
- `9e49d6d` customer 3-step booking modal + booking revalidation
- `288965d` fix POST 500 (usersTable.name)
- `7623f69` admin details + contextual actions + overlap interval fix
- `d09b06e` notes persistence, strict Meet-link, durable cancel (retain eventId), admin presentation
- `35f339d` customer-safe serializer + server-authoritative TZ conversion + TZ regression tests
- `0e5f1fa` centralised validated confirmation (bounded Meet-link retry) + server customer times

## Phase 1 - independently verified defects
- [x] 1.1a - reconcile existing eventId before creating (PARTIAL: eventId persisted before retry; no full pre-create reconcile yet - SEE Phase 3)
- [x] 1.1b - bounded conference retry via `getEventMeetLinkWithRetry`
- [x] 1.1c - Meet-link validation `https://meet.google.com/` (auto + manual paths)
- [x] 1.2 - availability query key includes `timezone`; slot cleared on TZ change; server `customerLocalTime`
- [x] 1.3 - status-specific customer result screen; auto-confirm returns persisted `action_required`
- [ ] 1.4 - dedicated regression tests for 1.1-1.3 (TZ + serializer tests exist; idempotency/status tests pending)

## Phase 2 - database-backed reservation integrity (section B) - NOT STARTED
- [ ] transactional booking reservation (advisory lock / partial unique index)
- [ ] concurrent overlapping-slot proof (integration test, exactly-one-wins)
- [ ] daily/weekly capacity under concurrency
- [ ] blocked time ranges
- [ ] idempotent submissions

## Phase 3 - durable calendar sync (section C) - NOT STARTED
- [ ] persistent sync-job table (event create/update/cancel/reconcile)
- [ ] exponential backoff + bounded attempts + worker lock + restart recovery
- [ ] manual retry + admin-visible status/failure history + owner alerts

## Phase 4 - customer self-service + admin reschedule (D + E) - NOT STARTED
- [ ] customer details/reschedule/cancel/accept-proposal/rebook/entitlement restoration
- [ ] admin "Propose Another Time" functional modal (date + slots + message + submit)
- [ ] preserve confirmed appointment until replacement secured

## Phase 5 - admin calendar (F) - NOT STARTED
- [ ] month/week/day views, today + date nav
- [ ] busy + blocked overlays, available windows
- [ ] clickable details, Join Meet / Open Calendar / reschedule / cancel, sync health

## Phase 6 - solo-founder automation (G) - NOT STARTED
- [ ] status-specific confirmation emails, 24h/1h reminders, change/cancel notifications, follow-up
- [ ] reusable onboarding checklist + persisted progress + internal notes + customer next steps
- [ ] deduplicated notification delivery

## Phase 7 - acceptance + evidence (H) - NOT STARTED
- [ ] authenticated browser acceptance, isolated synthetic customers per tier
- [ ] full test matrix + 12 screenshots + paths

## Tests (current)
- `artifacts/api-server/src/__tests__/timezoneConversion.test.ts` - Edmonton/Vancouver/Toronto/Lagos/London (5 pass)
- full suite: **559 passed** / 2 skipped (51 files)

## Next executable action (resume point)
Implement Phase 2: add a DB-level reservation (e.g. a `concierge_booking_slots`
lock table or advisory xact lock keyed on day/week) + a concurrent integration
test proving only one of two same-slot submissions succeeds.
