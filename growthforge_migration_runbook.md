# GrowthForge - Permanent Migration Runbook

This is the canonical procedure for migrating a GrowthForge-style deployment
(Lightsail instance + managed PostgreSQL) to a new instance with a **local**
PostgreSQL 18. It captures what worked on the 2026-12-20 cutover and the
failure modes we hit, so the next migration is low-risk and non-disruptive.

---

## 1. Reduce DNS TTL before cutover

- **Well in advance (≥24h):** lower the TTL on every record you will move to
  **60 seconds** (or 120s if the registrar minimum is higher).
  - GrowthForge DNS is managed in Hostinger (authoritative NS `orbit.dns-parking.com`).
- Verify TTL actually dropped before proceeding:
  ```
  dig +short @orbit.dns-parking.com dev.usegrowthforge.com A
  dig +noall +answer dev.usegrowthforge.com A   # note the TTL field
  ```
- Keep the old record set in place until destination readiness is confirmed.

## 2. Destination readiness before any DNS change

Confirm ALL of the following on the new box **before** touching DNS:

- [ ] OS is updated and reboot-required is clear: `[ ! -f /var/run/reboot-required ]`
- [ ] App binaries restored and byte-identical to source (`sha256sum` the `dist` trees).
- [ ] `DATABASE_URL` / `DIRECT_DATABASE_URL` point at the **local** Postgres - no
      `rds.amazonaws.com`, no old private IP.
- [ ] DB roles/databases created and app can connect: `psql "$DATABASE_URL" -c "SELECT 1"`.
- [ ] Caddy config validates: `sudo caddy validate --config /etc/caddy/Caddyfile`.
- [ ] Firewall allows TCP 80/443 (and UDP 443 **only if** HTTP/3 is enabled - we
      keep HTTP/3 **disabled**, so TCP-only is correct).
- [ ] Static IP is attached and stable; note the final IP.
- [ ] Backup scripts + cron + object-storage creds are present and tested once.

## 3. Final database synchronization

1. Freeze writes (see §4) on the source.
2. Dump each database with a version-matched `pg_dump` (server 18 ⇒ use
   `/usr/lib/postgresql/18/bin/pg_dump`; use the newest available):
   ```
   pg_dump "$URL" --no-owner --no-privileges -Fc -f /tmp/final_<db>.dump
   ```
3. Transfer to destination, make readable by `postgres` (`chmod 644`).
4. Drop + recreate + restore into the local databases:
   ```
   DROP DATABASE IF EXISTS "<db>"; CREATE DATABASE "<db>" OWNER "<role>";
   /usr/lib/postgresql/18/bin/pg_restore -U postgres -d <db> -O -x --role=<role> <dump>
   ```
5. Restart app services and verify health + row counts match the source.

## 4. Write protection + data reconciliation

- **Freeze the source before the final dump** so no writes happen after it:
  - `systemctl disable --now` the API + worker services.
  - Set `AUTONOMOUS_OPTIMIZER_ENABLED=false`.
  - Clear backup/scheduled cron entries.
- **Reconcile** old vs new by comparing live row counts on key tables
  (`projects`, plus `SELECT COALESCE(sum(n_live_tup),0) FROM pg_stat_user_tables`).
  Matching counts + an old `max(updated_at)` earlier than the dump time ⇒ no drift.
- If drift is found, re-dump the changed tables only (or re-run the full sync).

## 5. Safe handling of clients still reaching the old IP

This was the single biggest outage source (stale DNS + Chrome connection reuse):

- **Do NOT** leave the old server half-running. Once the API is stopped, a stale
  client gets a broken page ("sign-in failed", 502) but no clear signal.
- **Stop Caddy on the old server too** once the app is frozen, so stale clients
  get a clean `connection refused` instead of a half-rendered page.
- Expect some clients to hold the old IP for up to a full DNS TTL **plus**
  Chrome's persistent HTTP/2 connection reuse (can outlive TTL). The fix is
  client-side: fully quit the browser + `ipconfig /flushdns` (Windows) /
  `dscacheutil -flushcache` (macOS), or switch DNS resolver.
- Keep HTTP/3 **disabled** on the new Caddy (`servers { protocols h1 h2 }`) so
  no client ever tries QUIC (see the `ERR_QUIC_PROTOCOL_ERROR` incident).

## 6. Monitoring during DNS propagation

- Verify propagation from multiple public resolvers:
  ```
  for r in 1.1.1.1 8.8.8.8 9.9.9.9; do dig +short @$r dev.usegrowthforge.com A; done
  ```
- The external monitor (`/home/ubuntu/growthforge-monitor/growthforge_monitor.py`,
  cron every 60s) checks HTTP status (accounting for 401 auth gates and the
  Coming Soon 200), DNS resolution, SSL expiry, and response times, and appends
  `FAILURE` / `RECOVERY` transitions to `events.log`.
- Watch `events.log` for the first hours after cutover; alert on any FAILURE.

## 7. Rollback without losing new database writes

- Keep the old instance + managed DB **intact and reachable** for a rollback
  window (7 days recommended).
- To roll back:
  1. Re-point DNS at the old IP (TTL is already 60s, so fast).
  2. Re-enable old services: `systemctl enable --now` the API/worker/Caddy units.
  3. Re-enable optimizer + re-add cron.
- **If the new server accepted writes** during the window, re-sync them back to
  the old managed DB before going live on it (targeted `pg_dump`/`pg_restore` of
  changed tables, or full re-import) so no new data is lost.
- Do not delete the old infrastructure until the rollback window has passed
  **and** backups are confirmed restorable.

## 8. Infrastructure decommissioning

Sequence (each step reversible until the next):

1. Confirm Wasabi backups are current **and** restore into isolated test DBs.
2. Re-confirm zero old-AWS dependencies (`rds.amazonaws.com`, old IP, `ls-...`).
3. Delete the managed DB `ls-78647628...` (last data-bearing resource).
4. Delete the old instance (`growthforge-box-8gb` / `ip-172-26-7-71`).
5. Release the static IP (`15.222.206.60`).
6. Delete any snapshots (check console).
7. Verify no other GrowthForge resources remain in the old account.

---

### Non-negotiables
- Never expose DB passwords / secrets in logs or reports.
- Validate Caddy before reload: `sudo caddy validate --config /etc/caddy/Caddyfile`.
- Never activate Stripe LIVE, run paid AI generations, or remove the Coming Soon
  page without explicit owner approval.

---

## 9. Reverse-Proxy Transition (stale-resolver bridge)

When a cutover leaves a stale resolver (e.g. one ISP caching the old IP past TTL),
bridge the old IP to the new server with a transparent reverse proxy instead of
asking customers to change DNS or browsers.

1. Confirm old server still holds valid certs for the hostnames (they can't be
   renewed once DNS points elsewhere, so this bridge is temporary — retire it
   before cert expiry).
2. Back up the old Caddyfile, then replace it with per-hostname `reverse_proxy`
   blocks **to the new server's IP literal** (never the hostname — that loops).
3. **Preserve the Host header** — this is the critical line, because Caddy
   rewrites `Host` to the upstream by default (it silently broke everything until
   fixed):
   ```
   reverse_proxy https://15.222.93.253 {
       header_up Host {http.request.host}
       transport http {
           tls
           tls_server_name usegrowthforge.com   # per-hostname SNI
       }
   }
   ```
4. Keep HTTP/3 off (`servers { protocols h1 h2 }`), keep old app/DB/workers/cron
   **inactive**, and validate before reloading (`caddy validate`).
5. **Trust the proxy IP in the app** so rate limiting / client-IP logic sees the
   real customer, not the proxy (Better Auth: `advanced.ipAddress.trustedProxies`
   + `ipAddressHeaders: ["x-forwarded-for"]`).
6. Verify both IPs return identical results (`curl --resolve host:443:IP`), then
   monitor both IPs every 60s (status + TLS + response content) with email alerts.
7. Retire the proxy after authoritative DNS is consistent, every resolver
   (including the stale one) has updated, and the old IP sees **no legitimate
   traffic for 48 consecutive hours**.

