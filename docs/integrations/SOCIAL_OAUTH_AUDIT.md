# Social Media OAuth & Publishing Integration Audit

Date: 2026-12-24
Scope: GrowthForge (`artifacts/api-server`, `lib/db`, `lib/api-zod`) - read-only audit at commit `d763567` (DEV).
Audience: engineers integrating the existing OAuth infrastructure into a standalone Social Publishing Hub.
**This document contains no credentials, tokens or secrets - configuration status only.**

---

## 1. Platform summary

| | **Facebook** | **Instagram** | **LinkedIn** | **TikTok** | **YouTube** |
|---|---|---|---|---|---|
| Live OAuth implemented | Yes (Meta Graph v24.0) | Yes - same Meta app, IG Business Account linked to a connected Facebook Page | No | No | No (Google OAuth exists for Login / Ads / Calendar only) |
| Developer app configured | Yes: `META_APP_ID` + `META_APP_SECRET` set on DEV | Same app | Not found anywhere in the workspace | Not found | Not found (no YouTube Data API scopes or upload endpoint) |
| Scopes requested | `public_profile`, `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish` | same (single Meta consent) | - | - | - |
| Token storage | AES-256-GCM encrypted Page access token in `meta_connections.page_access_token` (`TOKEN_ENCRYPTION_KEY` set on DEV) | via Page token | - | - | - |
| Refresh / expiry | short-lived → long-lived user token (60 days) → never-expiring **Page** token via `/me/accounts`; no refresh flow needed; live validity check via Graph `/me` | same | - | - | - |
| Users connect own business accounts | Yes (`/api/auth/meta/start` per project; HMAC-signed state, nonce, 5-min TTL; page picker for multiple pages) | Yes (auto-detected `instagram_business_account` on page connect) | No | No | No |
| Direct publishing | Text (`/{pageId}/feed`) + Image (`/{pageId}/photos`) | Image only, two-step `/{igAccountId}/media` → `/media_publish` | Manual only (share link / reminder) | Manual only | Manual only |
| Video publishing | None | None (no Reels/video) | None | None | None |
| Carousel / multi-asset | None | None | None | None | None |
| Test coverage | `src/__tests__/publishRoute.test.ts` (8 tests), `metaOAuth.integration.test.ts`, `lib/__tests__/{metaApiSchemas,tokenCrypto,stuckPublishRecovery}.test.ts` | same | - | - | - |

DEV DB evidence (read-only): `meta_connections` has 2 rows; `social_posts` has drafts across facebook (8), instagram (10), linkedin (6), tiktok (6); no published rows on DEV.

---

## 2. Meta developer application - status verification

- **Configured on DEV:** `META_APP_ID` (set), `META_APP_SECRET` (set), `META_SCOPES=public_profile,pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish`, `META_BUSINESS_ID` (set), `TOKEN_ENCRYPTION_KEY` (set). `META_REDIRECT_URI` and `META_PAGE_BUSINESS_IDS` are not set.
- **App Review / Live mode / Business Verification / Access level (Standard vs Advanced):** **not verifiable from the repository.** These are only visible in the Meta App Dashboard (developers.facebook.com → App → App Review / Permissions and Features / Business Verification). The Strapli browser profile is not signed in to Meta, so the dashboard could not be inspected in this pass. Sign in to Meta in the Strapli browser to confirm:
  1. App → App Review → Permissions and Features: status of `pages_manage_posts`, `instagram_content_publish`, `pages_read_engagement`, `instagram_basic`, `pages_show_list` (granted/advanced access vs standard).
  2. App → Settings → Basic: App Mode (Development/Live), Business Verification status, Data Use Checkup.
  3. App → Roles: test users / pages authorized.
- **Code-level evidence that consent currently works:** OAuth + publish flow is fully implemented and integration-tested with mocked Graph; DEV holds 2 real `meta_connections` rows (page connections obtained through the real OAuth flow). Until App Review grants Advanced Access, only accounts with a role on the app / test pages can connect - expected for Development mode.
- No approved long-lived publishing permission can be assumed for arbitrary public customers until the dashboard confirms Advanced Access + Live mode.

---

## 3. Exact endpoints, schemas, callbacks and source files

Base URL: `https://<origin>/api` (DEV origin `https://dev.usegrowthforge.com`). All endpoints require the normal authenticated session cookie. Project-scoped endpoints enforce project ownership (`requireProjectOwnershipParam` / `loadOwnedProject`).

### OAuth / connection lifecycle (Facebook + Instagram)

| Method & path | Purpose | Request | Response |
|---|---|---|---|
| `GET /api/auth/meta/start` | Begin Meta OAuth (requires active subscription) | Query: `projectId`, `platform` (`facebook`\|`instagram`) | `302` redirect to `https://www.facebook.com/v24.0/dialog/oauth` with `client_id`, `redirect_uri`, `scope`, `state`, `response_type=code` |
| `GET /api/auth/meta/callback` | OAuth callback: code → long-lived user token → Page tokens | Query: `code`, `state`, (optional `error`) | `302` to `/projects/:id/social?meta_result=connected\|cancelled\|failed\|no_pages` or `?meta_pages=<pickerToken>` |
| `GET /api/auth/meta/pages` | List Pages for a pending picker session (id + name only, never tokens) | Query: `token` (picker session) | `{ projectId: number, pages: [{ id, name }] }` |
| `POST /api/auth/meta/select-page` | Commit selected Page | Body `SelectMetaPageBody`: `{ token: string, pageId: string }` | `{ connected, pageId, pageName, instagramAccountId, connectedAt }` |
| `GET /api/projects/:id/meta/status` | Token present + decryptable (no live call) | Path `id` | `{ connected: boolean, decryptable: boolean }` |
| `GET /api/projects/:id/meta-connection` | Live Graph check of connection + IG link | Path `id` | `{ connected, facebookConnected, facebookInvalid, instagramInvalid, pageId, pageName, instagramName, instagramAccountId, connectedAt }` |
| `DELETE /api/projects/:id/meta-connection` | Disconnect Facebook and/or Instagram (independent flags) | Path `id` (+ optional platform) | `204/void` |
| `GET /api/admin/meta/token-health`, `POST /api/admin/meta/re-encrypt-tokens` | Admin token diagnostics and re-encryption | admin auth | diagnostics JSON |

### Publishing

| Method & path | Purpose | Request | Response |
|---|---|---|---|
| `POST /api/projects/:id/social-posts/:postId/publish` | Publish an existing social post to Facebook or Instagram | Body `PublishSocialPostBody`: `{ platform: "facebook" \| "instagram" }` | `PublishSocialPostResponse` (social post row incl. `status`, `externalPostId`, `publishedAt`) or errors (`400/403/404/409/500/502`) |
| `PATCH /api/projects/:id/social-posts/:postId/schedule` | Schedule (Get-Going+); Meta auto-published by `lib/scheduledPublisher.ts`; non-Meta kept as reminder | Body `{ scheduledAt: ISO string }` | social post row |
| `DELETE /api/projects/:id/social-posts/:postId/schedule` | Clear schedule | - | social post row |
| `POST /api/projects/:id/social-posts/:postId/share-link` | Manual share link for non-Meta platforms | - | `{ url }` |
| `GET /api/share/social-post/:postId` (+ `/image`) | Public share page | - | HTML/image |
| `GET /api/projects/:id/social-posts/:postId/stats` | Engagement stats for published post | - | `{ postId, externalPostId, likes, comments, reach, statsUpdatedAt }` |
| `GET/PUT /api/projects/:id/social-handles` | Manual social handles | handles object | handles object |

### Meta Ads OAuth (separate flow, not publishing)

- `GET /api/projects/:id/meta-ads/auth-url`, `GET /api/auth/meta-ads/callback`, `POST /api/projects/:id/meta-ads/sync`, `DELETE /api/projects/:id/meta-ads/disconnect`.

### Callback URLs

- OAuth callback: `https://<app-origin>/api/auth/meta/callback` (env override `META_REDIRECT_URI`; otherwise built by `oauthRedirectUri(req, "/api/auth/meta/callback")` from `lib/appOrigin.ts`, i.e. dev `https://dev.usegrowthforge.com/api/auth/meta/callback`, prod `https://usegrowthforge.com/api/auth/meta/callback`).
- Meta Ads callback: `https://<app-origin>/api/auth/meta-ads/callback` (env override `META_ADS_REDIRECT_URI`).
- Redirect URI must be registered in the Meta app's Facebook Login → Valid OAuth Redirect URIs.

### Source files

- `artifacts/api-server/src/routes/auth-meta.ts` - OAuth start/callback/pages/select; scope config; token exchange; page connection; `connectPage()` IG detection (`instagram_business_account` field).
- `artifacts/api-server/src/routes/content.ts` - meta status/connection/disconnect, publish route (guards, atomic claim, rollback, cross-platform eligibility, token migration), schedule, share-link, stats, handles.
- `artifacts/api-server/src/lib/metaPublisher.ts` - Graph API publishing (`publishPostToMeta`).
- `artifacts/api-server/src/lib/tokenCrypto.ts` - AES-256-GCM `encryptToken`/`decryptToken`, `isEncryptedFormat`, `signState`/`verifyState`.
- `artifacts/api-server/src/lib/metaApiSchemas.ts` - Graph response schema validation.
- `artifacts/api-server/src/lib/scheduledPublisher.ts` - scheduled publishing loop (Meta only).
- `artifacts/api-server/src/lib/appOrigin.ts` - `oauthRedirectUri`, app origin resolution.
- `artifacts/api-server/src/lib/socialSharePage.ts` - manual share page.
- `lib/db/src/schema/meta.ts` - `meta_connections` (unique per project), `meta_page_sessions`.
- `lib/api-zod/src/generated/api.ts` - request/response schemas (`PublishSocialPostBody`, `SelectMetaPageBody`, `GetMetaConnectionResponse`, ...).
- Tests: `artifacts/api-server/src/__tests__/publishRoute.test.ts`, `metaOAuth.integration.test.ts`, `lib/__tests__/metaApiSchemas.test.ts`, `lib/__tests__/tokenCrypto.test.ts`, `lib/__tests__/stuckPublishRecovery.test.ts`.

### Environment variables

`META_APP_ID`, `META_APP_SECRET`, `META_SCOPES`, `META_BUSINESS_ID`, `META_PAGE_BUSINESS_IDS`, `META_REDIRECT_URI`, `META_ADS_REDIRECT_URI`, `TOKEN_ENCRYPTION_KEY` (64-hex 32 bytes; falls back to `SESSION_SECRET` with a warning), `APP_ORIGIN`/`APP_URL` (for callback origin). No LinkedIn / TikTok / YouTube variables exist.

---

## 4. How publishing services retrieve the encrypted token for a user's business workspace

1. **Ownership gate.** The publish route is mounted under `/projects/:id/...` with `router.param("id", requireProjectOwnershipParam())`; the authenticated user id comes from `requireUserId`. So the project id already proves the workspace belongs to the caller.
2. **Connection lookup.** `const [conn] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId, projectId));` - `meta_connections` has a unique index on `project_id`, one Meta Page connection per project workspace. Row fields: `projectId`, `pageId`, `pageName`, `pageAccessToken`, `facebookEnabled`, `instagramAccountId`, `connectedAt`.
3. **Eligibility checks.** Platform-specific: Facebook requires `conn.facebookEnabled`; Instagram requires `conn.instagramAccountId` (else 400). Cross-platform publish eligibility: a post created for one platform may be published to the other connected platform (guard restored to pre-regression behaviour).
4. **Decrypt.**
   - If `isEncryptedFormat(conn.pageAccessToken)` (value starts with the encryption envelope prefix, AES-256-GCM with random IV) → `pageToken = decryptToken(conn.pageAccessToken)` using `TOKEN_ENCRYPTION_KEY`. Decryption failure → rollback to draft and `500` "credentials could not be read. Please reconnect".
   - Legacy plaintext rows → used for that request and re-encrypted back to `meta_connections` in place (migration on first read).
5. **Pass to publisher.** `publishPostToMeta({ postId, platform, content, pageToken, pageId: conn.pageId, instagramAccountId, imageUrl }, req.log)` - token is only used in the Graph request body/`access_token` param for `/feed`, `/photos`, `/media`, `/media_publish`, never logged or returned.
6. **Scheduled publisher** independently repeats lookup → decrypt → migrate (`lib/scheduledPublisher.ts` lines ~70-90) for due posts, using the same `meta_connections` row per project.
7. **Status/health** checks (`GET .../meta-connection`) decrypt and call `GET /v24.0/me?fields=id,name` to confirm the token still identifies the stored `pageId`; Graph error codes 190/102/10/200 mark invalid rather than unavailable.

All other stored secrets (pending page picker tokens `meta_page_sessions.pages_encrypted`, OAuth state nonces) use the same `tokenCrypto` encryption and short TTLs (picker session 5 minutes).

---

## 5. What is missing for Facebook video, Instagram Reels/video, and carousel posts

Current publisher (`lib/metaPublisher.ts`) supports only:
- Facebook: text → `POST /v24.0/{pageId}/feed`; image → `POST /v24.0/{pageId}/photos` with `image_url` param.
- Instagram: `POST /v24.0/{igAccountId}/media` with `{ caption, image_url, media_type: "IMAGE", access_token }` → `POST /v24.0/{igAccountId}/media_publish` with `creation_id`.

Missing pieces:

**Facebook video**
- `POST /v24.0/{pageId}/videos` (hosted file upload or `file_url` fetch) instead of `/feed` or `/photos`; need a public/local video source (existing video render pipeline produces files in object storage - need a signed/`file_url` access).
- New scope consideration: `publish_video` (Facebook Login permission) in addition to `pages_manage_posts`.
- Optional async upload status (`POST /v24.0/{videoId}` with `upload_phase=finish`), resumable upload for large files, thumbnail param.
- Post model needs a video asset reference (currently `social_posts.imageUrl` only).

**Instagram video / Reels**
- Create container with `media_type=REELS` + `video_url` (public HTTPS) - or `media_type=VIDEO` for feed video - instead of `IMAGE` + `image_url`.
- For Reels with custom cover: `cover_url`/`thumb_offset`.
- **Container polling required:** IG video containers are asynchronous - poll `GET /v24.0/{creationId}?fields=status_code` until `FINISHED` before `media_publish` (images can also be polled but usually are immediate). Current code publishes immediately after container creation, which works for IMAGE only.
- Rate limit / 24-hour container expiry handling; captions limit checks.
- Reels require the IG account to be a professional (Business/Creator) account (already enforced: `instagram_business_account` on linked Page).
- Scope: `instagram_content_publish` already requested; no new scope for Reels/video (subject to App Review).

**Carousel posts (Instagram)**
- Create child containers first: one per item (`media_type=IMAGE|VIDEO`, `image_url`/`video_url`, `is_carousel_item=true`), poll each VIDEO child until `FINISHED`.
- Then parent container: `media_type=CAROUSEL`, `children=<comma-separated child ids>`, `caption`.
- Then `media_publish` with the parent container id (up to 10 items per carousel).
- For Facebook carousels: not supported via simple Page feed post - nearest equivalent is a multi-photo post (attach multiple photos then publish a feed post with `attached_media` ids), or `multi-link` page post; would need a design decision.
- Post model needs multiple media URLs (`social_posts` currently has a single `imageUrl`); asset relation required.

**Common gaps to close for all of the above**
- `PublishSocialPostBody` currently restricts platform to `["facebook","instagram"]`; add media-type awareness.
- Idempotent guards, rollback, `externalPostId`, stuck-publish recovery are generic and can be reused; publisher response schema validation (`metaApiSchemas.ts`) needs new shapes for video containers.
- Object-storage URL is currently a signed Wasabi URL (7-day presign for social images). IG/FB media fetchers can be picky about presigned URLs/redirects - test public reachability or proxy.

---

## 6. Calling the existing integrations from an independent Social Publishing Hub

Goal: reuse OAuth + encrypted token storage without duplicating them.

**Options (in order of least change):**

1. **Shared internal API (recommended first step).** The Hub calls the existing GrowthForge API (server-to-server) for connection status and publishing rather than reimplementing OAuth:
   - Connection: `GET /api/projects/:id/meta-connection`; OAuth start returns redirect URL; callback stays in GrowthForge (same registered redirect URI).
   - Publishing: `POST /api/projects/:id/social-posts/:postId/publish` with a service credential, or extract `metaPublisher.ts` + `tokenCrypto.ts` into a shared workspace package (`@workspace/meta-publishing`) imported by both services - same DB row, same key, no token duplication.
   - Token custody remains in `meta_connections`, encrypted with the same `TOKEN_ENCRYPTION_KEY` (must be shared/rotated centrally).
2. **Extract shared library** (if Hub must be standalone): move `tokenCrypto.ts`, `metaPublisher.ts`, `metaApiSchemas.ts`, `appOrigin.ts` into a lib package (e.g. `lib/integrations-meta`), expose a service interface: `getConnection(projectId/userId)`, `ensureValidToken`, `publishPost(...)`. The Hub uses the same Postgres `meta_connections` table (or a hub-owned table using the same crypto format).
3. **Do not duplicate** OAuth flow: the Meta app has a fixed set of Valid OAuth Redirect URIs - adding `/api/auth/meta/callback` for the Hub origin is possible but two OAuth apps/consent flows would fragment tokens. Prefer one app + shared package.
4. **Contract to preserve:** encrypted envelope format, `TOKEN_ENCRYPTION_KEY` source, Graph version `v24.0`, state signing (HMAC + nonce + TTL), ownership check before decrypt, token never logged, plaintext → encrypted migration.

Sanitized examples:

```http
GET /api/projects/144/meta-connection HTTP/1.1
Host: dev.usegrowthforge.com
Cookie: better-auth.session_token=<redacted>
```
```json
{
  "connected": true,
  "facebookConnected": true,
  "facebookInvalid": false,
  "instagramInvalid": false,
  "pageId": "1029384756",
  "pageName": "Example Business",
  "instagramName": "example_business",
  "instagramAccountId": "17890123456789",
  "connectedAt": "2026-12-24T05:00:00.000Z"
}
```

```http
POST /api/projects/144/social-posts/77/publish HTTP/1.1
Content-Type: application/json
Cookie: better-auth.session_token=<redacted>

{ "platform": "instagram" }
```
```json
{
  "id": 77,
  "projectId": 144,
  "platform": "instagram",
  "caption": "Spring promo: fresh pastries every morning",
  "hashtags": "#bakery #local",
  "cta": "Visit us today",
  "imageUrl": "https://<storage>/images/social-posts/2026-12-24/<uuid>.jpg",
  "status": "published",
  "scheduledAt": null,
  "publishedAt": "2026-12-24T05:10:00.000Z",
  "externalPostId": "17890123456789_987654321"
}
```

```http
GET /api/auth/meta/start?projectId=144&platform=instagram HTTP/1.1
```
```http
HTTP/1.1 302 Found
Location: https://www.facebook.com/v24.0/dialog/oauth?client_id=<app-id>&redirect_uri=https%3A%2F%2Fdev.usegrowthforge.com%2Fapi%2Fauth%2Fmeta%2Fcallback&scope=public_profile%2Cpages_show_list%2Cpages_read_engagement%2Cpages_manage_posts%2Cinstagram_basic%2Cinstagram_content_publish&state=<signed-state>&response_type=code
```

Error examples (sanitized):
- `403 { "error": "Trial limit reached: social post generation isn't included in your free trial. Upgrade your plan to continue." }`
- `400 { "error": "No Instagram Business Account linked to the connected Facebook Page." }`
- `409 { "error": "A publish is already in progress for this post" }`

---

## 7. Registered LinkedIn / TikTok / Google-YouTube developer applications

- **GrowthForge / Strapli DEV & production config:** no `LINKEDIN_*`, `TIKTOK_*`, `YOUTUBE_*` environment variables; no LinkedIn/TikTok/YouTube OAuth code or client libraries.
- **Workspace-wide search (all 22 registered projects, 5000 files):** no matches for `LINKEDIN_CLIENT_ID`, `TIKTOK_CLIENT_KEY`, `YOUTUBE_CLIENT_ID`, `linkedin.com/oauth`, `open.tiktokapis.com`, `googleapis.com/upload/youtube`.
- **Google Cloud OAuth apps that do exist** (GrowthForge DEV `.env`, set): `GOOGLE_CLIENT_ID/SECRET` (Google Sign-In via Better Auth), `GOOGLE_ADS_CLIENT_ID/SECRET` (+ developer token), `GOOGLE_CALENDAR_CLIENT_ID/SECRET`. These are Google Cloud OAuth credentials in the GrowthForge project; **YouTube Data API is not enabled or scoped anywhere in code**, though a Google Cloud project capable of enabling it already exists for the platform's other Google integrations.
- **Conclusion:** no LinkedIn or TikTok developer apps registered (they would also require new company/developer verification: LinkedIn Community Management API app review; TikTok for Developers app + Content Posting API audit). Google side: same Google Cloud project could potentially add YouTube Data API once a consent screen scope + verification (`youtube.upload`) is added and approved - no code exists yet.

---

## 8. Known gaps summary

1. LinkedIn, TikTok, YouTube: **no integration at all** (manual share/reminder only).
2. Video publishing (all platforms) and Instagram Reels/carousel: **not implemented** (image-only publisher, no async container polling, single-media post model).
3. Meta App Review / Live mode / Advanced Access / Business Verification: **needs dashboard confirmation** (not verifiable from repo; Meta login required in browser).
4. Meta Graph pinned to `v24.0`; no token-invalid notification (health only on status check / publish).
5. Public reachability of signed object-storage URLs for IG media fetch should be validated before adding video/reels.
