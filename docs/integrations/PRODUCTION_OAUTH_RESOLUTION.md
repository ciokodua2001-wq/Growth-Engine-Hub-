# Production Social OAuth - incident resolution record

Date resolved: 2027-01-01 (UTC)
Scope: Relay / Social Publishing Hub OAuth for **usegrowthforge.com** (production) and **dev.usegrowthforge.com** (DEV)
Commit in production and DEV: `b385a53` (unchanged - no code, migration, deployment or credential change was needed)
This document contains no secrets, tokens, or client secrets - configuration and connection state only.

---

## 1. Symptom

Connecting a social platform from the Publishing Hub on production failed. In every case the
browser left GrowthForge, reached the provider, and never returned to
`/api/relay/oauth/callback/<provider>` - the `relay_oauth_states` rows created by
`POST /api/projects/:id/relay/oauth/start` stayed `consumed_at IS NULL`.

## 2. Root cause

The provider-side OAuth redirect-URI allowlists contained **only the DEV callback URLs**.
Because DEV and production share the same provider clients (`FACEBOOK_CLIENT_ID`,
`INSTAGRAM_CLIENT_ID`, `LINKEDIN_CLIENT_ID`, `YOUTUBE_CLIENT_ID` are identical in both
environments), the allowlist is a single list per app - and it had never been extended with the
production origin.

Provider responses (sanitized, replayed read-only against the authorize endpoints):

| Provider | Redirect URI replayed | Before fix | After fix |
|---|---|---|---|
| LinkedIn | `https://usegrowthforge.com/api/relay/oauth/callback/linkedin` | "Bummer, something went wrong. The redirect_uri does not match the registered value" | Accepted → LinkedIn sign-in |
| Google / YouTube | `https://usegrowthforge.com/api/relay/oauth/callback/youtube` | "Error 400: redirect_uri_mismatch - Access blocked: This app's request is invalid" | Accepted → Google sign-in |
| Meta / Facebook | `https://usegrowthforge.com/api/relay/oauth/callback/facebook` | rejected after login (no callback reached) | Accepted |
| Meta / Instagram | `https://usegrowthforge.com/api/relay/oauth/callback/instagram` | rejected after login (no callback reached) | Accepted |
| LinkedIn (DEV) | `https://dev.usegrowthforge.com/api/relay/oauth/callback/linkedin` | Accepted | Accepted (unchanged) |
| Google / YouTube (DEV) | `https://dev.usegrowthforge.com/api/relay/oauth/callback/youtube` | Accepted | Accepted (unchanged) |

**Not caused by** the Commercial Video Studio deployment: no relay file was touched in
`371c615..b385a53`, prod `.env` was unchanged since 2026-12-31 19:23, migration `0033` is
additive, and `relay_accounts` was already empty in the 2026-12-31 production launch dumps
before the deploy.

## 3. Fix applied (provider consoles only)

Owner added the production callback URLs alongside the existing DEV ones. **Nothing was
removed or replaced**, so both origins are served simultaneously by the same clients.

| Provider console | Redirect URIs now registered |
|---|---|
| LinkedIn → Auth | `https://dev.usegrowthforge.com/api/relay/oauth/callback/linkedin` (existing) + `https://usegrowthforge.com/api/relay/oauth/callback/linkedin` (added) |
| Google Cloud → OAuth client `1093...` | `https://dev.usegrowthforge.com/api/relay/oauth/callback/youtube` (existing) + `https://usegrowthforge.com/api/relay/oauth/callback/youtube` (added) |
| Meta → Facebook Login for Business → Settings → Valid OAuth Redirect URIs | DEV + production `.../callback/facebook` and `.../callback/instagram` |
| Meta → App settings → App Domains | `usegrowthforge.com` present alongside the DEV domain |

No changes to `.env`, code, database, tokens, or the deployment. No rollback was performed.

## 4. Callback contract (unchanged)

```
<RELAY_CALLBACK_ORIGIN>/api/relay/oauth/callback/<provider>
provider ∈ { facebook, instagram, linkedin, tiktok, youtube }
RELAY_CALLBACK_ORIGIN = https://usegrowthforge.com   (production)
RELAY_CALLBACK_ORIGIN = https://dev.usegrowthforge.com (DEV)
```

Callback endpoints verified on both domains: `303 → /projects?provider=<p>&oauth=failed&reason=state`
for an unknown state (route registered, guard working).

Scopes per provider (identical in both environments):

- Facebook - `pages_show_list pages_read_engagement pages_manage_posts`
- Instagram - `instagram_basic instagram_content_publish pages_show_list pages_read_engagement`
- LinkedIn - `openid profile w_member_social`
- YouTube - `youtube.readonly youtube.upload`
- TikTok - `user.info.basic video.publish` (not connected in either environment; separate milestone)

## 5. Production connection state after the fix

Project 149 (`usegrowthforge.com`), connected 2027-01-01 22:54-22:58 UTC, all `status = connected`:

| Provider | Provider account | Connected at (UTC) | Discovered target |
|---|---|---|---|
| linkedin | `fVlZJDrjua` | 22:54:03 | LinkedIn member |
| instagram | `17841463662435650` | 22:54:27 | IG Business account linked to Page `196605143537082` |
| facebook | `196605143537082` | 22:54:47 | Page `196605143537082` (with linked IG business id) |
| youtube | `UC_rju7IPaF4iCpsCS-TXiNA` | 22:58:06 | YouTube channel |

OAuth state rows for all four were created and **consumed** (22:54:03, 22:54:25, 22:54:34, 22:58:06),
i.e. authorize → callback → code exchange → account discovery → token persistence completed.

### Token health (verified by decrypting each stored blob with the env `TOKEN_ENCRYPTION_KEY`; no values printed)

| Provider | Decrypt | Access token | Refresh token | Access expiry | Notes |
|---|---|---|---|---|---|
| facebook | OK | present | n/a | none (long-lived page token) | reconnect only if revoked |
| instagram | OK | present | n/a | none (long-lived page token) | uses the same Page token |
| linkedin | OK | present | not issued by LinkedIn | 2027-03-02 22:54 UTC | 60-day access token - reconnect before that date |
| youtube | OK | present | **present** | 2027-01-01 23:58 UTC | auto-refreshed via `refresh_token` in `lib/relay/live.ts` |

## 6. DEV continuity

DEV was not modified and continues to work:

- `relay_accounts`: 10 rows (facebook 2, instagram 2, linkedin 3, youtube 3), all `connected`,
  newest 2026-12-30.
- All 10 DEV credential blobs decrypt successfully.
- DEV authorize URLs still accepted by LinkedIn and Google (re-probed after the production change).
- DEV callback endpoints unchanged.

## 7. Verification summary

- Authorize-URL replay, production **and** DEV, for LinkedIn and Google: both accepted.
- Production connects recorded end-to-end with consumed OAuth states.
- Credential blobs decrypt with the production `TOKEN_ENCRYPTION_KEY` (4/4 prod, 10/10 DEV).
- Production API log: no error-level or OAuth-failure entries from 2026-12-31 22:50 onward.
- `growthforge-prod-api` and `growthforge-prod-ffmpeg-worker` active; `/api/version` = `b385a53`.
- No test content was published to any platform.

## 8. Open items (separate milestones, not blocking)

- **TikTok** - never connected in either environment (`TIKTOK_AUDITED` unset; publish scope needs app audit).
- **X** - not implemented.
- **LinkedIn** - access token expires 2027-03-02; either reconnect then or add a refresh-token flow.
