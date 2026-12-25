# Relay independent test domain

Public origin: `https://relay.usegrowthforge.com`. The primary GrowthForge application, DNS records, code and credentials are not part of this setup.

## 1. Configure Relay locally

Stop the old Relay process. Extract the new release into the Relay directory (replace program files, but keep `.env`, `data` and `data-live`), then run `CONFIGURE-RELAY-DOMAIN.cmd`. This preserves existing credentials and vault key, generates private random keys where missing, sets the callback/media origin, and locks live publishing. Launch `OPEN-RELAY.cmd`. Continue using the **local** UI at `http://127.0.0.1:4317/`. A restricted loopback gateway runs on 4318; never expose 4317 publicly. Check from Windows PowerShell:

```powershell
curl.exe -i -H "Host: relay.usegrowthforge.com" http://127.0.0.1:4318/relay-health
curl.exe -i -H "Host: relay.usegrowthforge.com" http://127.0.0.1:4318/api/state
```

The first must return 200 and identify the Relay gateway; the second must return 404. The gateway ignores incoming credentials and only forwards exact callback paths and correctly shaped signed media requests. The Relay server verifies every media signature. Public URLs are not valid until HTTPS and the reverse connection work.

## 2. Determine Hostinger hosting type

- **VPS:** DNS `A` record `relay` points to the VPS public IPv4. HTTPS needs a dedicated virtual host on that VPS. Keep existing sites untouched. Hostinger dashboard > VPS > Manage provides the SSH username, IP and Web Console.
- **Managed Web/Cloud:** do not attempt a VPS reverse proxy. This requires a separate hosting-compatible ingress service or dedicated VPS. Do not upload the local UI and token vault as a public web application.

On a VPS, check the active web server and free tunnel port using the Hostinger Web Console (read-only):

```sh
command -v nginx caddy apache2 httpd docker
sudo ss -ltnp | grep -E ':(80|443|14318)\b'
```

Do not replace the existing reverse proxy, SSL configuration, firewall, or DNS records. Do not send passwords, private keys, `.env` or tokens in chat.

## 3. Suggested VPS ingress (after inspection)

Use a dedicated HTTPS virtual host for `relay.usegrowthforge.com` proxying to a **loopback-only** VPS port (proposed 14318). HTTPS must use a trusted certificate for this exact subdomain. The exact configuration depends on Nginx, Caddy, Apache, or a containerized proxy. Disable request logs containing OAuth query strings and signed media URLs for the virtual host; preserve the public Host. Do not expose 14318 or 4317 to the internet. Verify the existing proxy configuration and port availability before changing anything.

After dedicated HTTPS routing is configured and SSH remote forwarding is permitted, run this on Windows, substituting your authorized `SSH_USER` and `VPS_IP`:

```powershell
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:14318:127.0.0.1:4318 SSH_USER@VPS_IP
```

Verify the SSH host key against the Hostinger console before accepting it. Authenticate locally. Keep this connection and Relay open. On the VPS, confirm that the remote listener is bound only to `127.0.0.1`, never `0.0.0.0` or `::`. If the tunnel fails, resolve its conflict without interrupting live services. A limited SSH account is preferable to root.

Public checks before real credentials are used:

- `https://relay.usegrowthforge.com/relay-health` returns service `relay-test-gateway`.
- `/`, `/api/state`, `/api/publish`, `/assets/...` return 404/403, never the private UI or data.
- TLS is valid for `relay.usegrowthforge.com`; do not bypass certificate validation.
- Providers can reach authorized callbacks; media is available only with valid unexpired signatures.

## 4. Register developer apps

Register these exact callback URLs once the gateway is operational:

- `https://relay.usegrowthforge.com/oauth/callback/facebook`
- `https://relay.usegrowthforge.com/oauth/callback/instagram`
- `https://relay.usegrowthforge.com/oauth/callback/linkedin`
- `https://relay.usegrowthforge.com/oauth/callback/tiktok`
- `https://relay.usegrowthforge.com/oauth/callback/youtube`

Enter client IDs and secrets privately in local `.env`. Keep `HUB_LIVE_PUBLISH=0` while testing account identity. Connect a test account from the local workspace and verify the correct identity before enabling real publication. See README for provider permissions. Production onboarding requires applicable provider approvals. DNS alone neither creates a running HTTPS endpoint nor grants social publishing permissions.
