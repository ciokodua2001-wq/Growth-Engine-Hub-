# GrowthForge - Old AWS Account Decommissioning & Cost Comparison

Status: **AWAITING APPROVAL** - nothing has been deleted. The old infrastructure
is frozen (all app/DB/worker/cron services stopped) with only a temporary Caddy
reverse-proxy running on the old instance for the stale-resolver bridge.

---

## Monthly Cost Comparison

| Line item | OLD account (`15.222.206.60`) | NEW account (`15.222.93.253`) |
|---|---|---|
| Lightsail instance (8 GB / 2 vCPU / 160 GB) | $40.00/mo | $40.00/mo |
| Managed PostgreSQL (`ls-78647628...`) | ~$15.00/mo * | **$0** (local PostgreSQL 18 on-instance) |
| Static IP | $0 (attached) | $0 (attached) |
| **Total** | **~$55.00/mo** | **~$40.00/mo** |

**≈ $15/mo saved (~27%)** by eliminating the managed database, in addition to
resolving the old account's billing situation.

\* Managed-DB tier is an estimate (Lightsail "standard"). Confirm the exact plan
and cost in the old AWS console before finalizing the comparison.

---

## Pre-decommissioning Gates (all must be true)

- [x] Authoritative DNS consistent - both Hostinger NS return `15.222.93.253` for all hostnames.
- [x] Wasabi backups current and restorability proven into isolated test DBs.
- [x] New server fully serving the app (dev gate, Coming Soon, API, assets verified).
- [x] Zero old-AWS dependencies in new `.env` / `dist` (no `rds.amazonaws.com`, no old IP, no `ls-...`).
- [ ] Independent resolvers **including TELUS** now return `15.222.93.253`.
- [ ] Legitimate traffic to the old IP has **ceased for ≥48 consecutive hours** (monitor `~/growthforge-monitor/events.log` + old proxy access log).
- [ ] 7-day rollback window elapsed with no rollback needed.

## Decommissioning Checklist (execute in order, only after the gates pass)

| # | Action | Reversible? | Notes |
|---|---|---|---|
| 1 | Remove the temporary reverse-proxy Caddyfile on the old instance (stop `caddy`) | Yes | Do this last, after DNS has fully converged. |
| 2 | **Delete managed DB `ls-78647628...`** | No | Last data-bearing resource - confirm Wasabi backup is intact immediately before this. |
| 3 | **Delete instance `growthforge-box-8gb`** (`ip-172-26-7-71`) | No | Keep until the DB deletion is verified. |
| 4 | **Release static IP `15.222.206.60`** | No | Released IPs cannot be recovered. |
| 5 | Delete any snapshots (check console) | No | | 
| 6 | Verify no GrowthForge resources remain in the old account | - | Final audit pass. |

## Permanent Retained Asset

- **Static IP `15.222.93.253`** is the permanent GrowthForge destination IP - keep
  it for all future eligible server replacements (Lightsail static IPs are free
  while attached to a running instance).

## Safety Constraints (unchanged)

- Do not activate Stripe LIVE.
- Do not run paid AI generations without approval.
- Do not remove the Coming Soon page.
- Decommissioning requires separate, explicit approval for each destructive step.
