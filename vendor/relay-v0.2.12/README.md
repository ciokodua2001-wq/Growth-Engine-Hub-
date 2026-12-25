# Relay 0.2.12 - Independent Social Publishing Hub

Standalone Node.js application. No code, database, tokens, or endpoints from the parent platform are required. Relay includes real OAuth connectors and guarded live dispatch, with automated tests using mocked provider responses and real local HTTP tests. In the existing private lab, the owner verified live LinkedIn, Facebook, YouTube and Instagram posts; TikTok OAuth succeeded, and a video upload received a publish ID, but its final status still needs verification. A clean install has no authorized accounts.

## 0.2.12 update for the existing local lab

This version handles a successful TikTok upload response containing JSON null, retains and checks a known TikTok publication receipt without sending a new post, and surfaces recognized TikTok error codes without exposing raw provider responses. The old attempt with no receipt remains unconfirmed. The test suite has 69 passing tests and one optional browser test skipped. Public posting approval, photo hosting and production readiness are separate from the local integration test.

**Existing users:** the archive is a clean source package. Preserve the existing `.env` and `data-local-test` directory (including the encrypted vault, assets and queue). Extract or copy the code into the existing installation only after stopping Relay safely or use its verified local restart. Never replace the existing installation with an empty account store. The local lab has already been patched by the developer if it displays 0.2.12 after reopening `OPEN-RELAY.cmd`.

## Local real publishing test (no public server)

Run LOCAL-LIVE-TEST.cmd to use a separate data-local-test vault and real provider calls. See LOCAL-LIVE-TEST.md. Facebook developer token testing, YouTube local OAuth, and TikTok Desktop OAuth/short MP4 file upload are available subject to provider developer app permissions. Instagram URL-based publishing and TikTok photos still require public media; do not call mocked tests live verification.

## 1. Start the standalone test environment

Requires Node.js 22+ (tested with Node 24.19.0). Extract the archive and double-click OPEN-RELAY.cmd, or run:

    npm start

Open http://127.0.0.1:4317 in your normal Windows browser. With no private .env file the app runs in SIMULATION ONLY mode. Connect five demo accounts, attach a JPEG or MP4, customize captions, review the posts and check each individual queue job. There is no dependency installation required. Run npm test for the automated tests.

The Windows localhost server was verified over real HTTP, including upload and identical-byte retrieval. The ChatGPT in-app browser could not reach Windows localhost during development, so visual browser verification remains outstanding.

### Image upload improvements in 0.2.1

Relay identifies image and video formats from the uploaded bytes, rather than trusting filenames or browser MIME labels. JPEG, PNG, WebP, GIF, BMP and AVIF images can be staged; incompatible destinations request a JPEG delivery copy. Use Create compatible JPEG to convert a browser-decodable image without modifying the original. The copy flattens transparency onto white and uses a single frame for animation. HEIC/HEIF and unknown formats receive a clear rejection; export them to JPEG or PNG first. Byte signatures are checked, not a full image decode. Browser conversion is not covered by automated tests.

## 2. Enable independent real OAuth (no live publication yet)

Double-click SETUP-LIVE.cmd, or run npm run setup. This creates a private .env from the example only if one does not exist, generates a unique 256-bit vault key locally, and leaves HUB_LIVE_PUBLISH=0. SETUP-LIVE.cmd opens .env in Notepad for you. Never paste the contents into a chat, commit to Git or include in a shared archive. Keep the private file and vault key secured on your computer. The vault cannot be recovered if its key is lost.

Use independent developer application credentials you control, not copies of another platform's code, token vault or database. Fill these local variables for one provider at a time:

| Service | Credentials | Developer site |
|---|---|---|
| LinkedIn | LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET | https://www.linkedin.com/developers/apps |
| Instagram Login | INSTAGRAM_CLIENT_ID / INSTAGRAM_CLIENT_SECRET | https://developers.facebook.com/apps/ |
| Facebook Login | FACEBOOK_CLIENT_ID / FACEBOOK_CLIENT_SECRET | https://developers.facebook.com/apps/ |
| TikTok | TIKTOK_CLIENT_ID / TIKTOK_CLIENT_SECRET (client key and secret) | https://developers.tiktok.com/ |
| YouTube | YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET | https://console.cloud.google.com/ |

Register each exact callback URI shown in Relay's Connected accounts screen. Default local origin is http://127.0.0.1:4317; callback paths are /oauth/callback/linkedin, /oauth/callback/instagram, /oauth/callback/facebook, /oauth/callback/tiktok and /oauth/callback/youtube. YouTube and LinkedIn require the exact redirect accepted by the registered developer app; use HTTPS callback if local isn't supported. The hub intentionally requires HTTPS for Facebook, Instagram and TikTok Web OAuth. Use the public callback setup below before enabling those. Restart Relay after editing .env.

Set HUB_MODE=live. Use Connected accounts > Connect OAuth, complete the login/consent in the provider's authorization screen, then select the returned account explicitly. No external publication is sent while HUB_LIVE_PUBLISH=0. OAuth state is random, session-bound, expires after ten minutes and is consumed once. Google uses S256 PKCE. TikTok web uses a confidential client + state. Account metadata is shown without tokens. Tokens are encrypted in an AES-256-GCM vault under data-live/vault.enc.json. Disconnect locally forgets the credential: use the provider security dashboard to revoke the actual authorization if desired.

## 3. Public callback and media ingress

For `relay.usegrowthforge.com`, see HOSTINGER-TEST.md. Run CONFIGURE-RELAY-DOMAIN.cmd to configure the local stack without changing DNS or deploying a server. Port 4318 is a restricted loopback gateway enabled by HUB_GATEWAY_PORT=4318 with identical HTTPS callback/media origins. Configure your trusted HTTPS proxy to this gateway, never private port 4317. It injects the local proxy key and forwards only explicitly allowed paths. The public Host must be preserved. The manual proxy configuration below remains available when not using the restricted gateway.

Relay binds to 127.0.0.1 only. Do NOT expose the entire local server or publicize the private UI. For providers requiring HTTPS callback and media fetch, independently configure a trusted HTTPS reverse proxy under a domain you own with an approved secure tunnel/connection to this local server. This is not provisioned automatically. Register the corresponding callback URLs and (for TikTok) verified domain/prefix. Media URLs are signed per object with an expiry, not public directory links.

Configure:
- HUB_CALLBACK_ORIGIN=https://your-oauth-host (exact origin, no trailing path)
- HUB_MEDIA_ORIGIN=https://your-media-host (or the same HTTPS host)
- HUB_PUBLIC_PROXY_KEY= a separate strong random 32+ character secret found only in .env and your trusted proxy.
- The proxy MUST preserve the configured public Host, restrict publicly forwarded paths to the five exact /oauth/callback/<provider> routes (GET only) and /media/<asset-id>/<expiry>/<signature>.<ext> (GET/HEAD only), and inject X-Relay-Proxy-Key from its own protected configuration. Strip any inbound copy of that header. Do not forward cookies to unrelated services, log OAuth query strings, signed media URLs, tokens or secrets. Never rewrite Host to localhost on these routes. All other public paths should return 404/403. Test from a separate network that '/', '/api/state', '/api/publish' and '/assets/*' cannot be reached through the proxy.
- Media links expire after four hours and resolve only an existing local asset with a valid HMAC. Instagram and TikTok fetch through this bridge. LinkedIn, Facebook and YouTube transmit trusted bytes directly. Confirm the provider can fetch the HTTPS media URL in your controlled environment.
- Strict local UI security guard requires local Host and same-origin writes. In live mode a local browser session cookie is required. This is a single-user local lab; it is not a multi-tenant hosted authentication system.

## 4. Provider products and acceptance tests

| Platform | Live implementation candidate | Permissions/approval |
|---|---|---|
| LinkedIn | Member posts and optional company Page selection; text, single image, MP4; REST Posts, Images and Videos APIs | Sign In with LinkedIn using OpenID Connect (openid, profile), Share on LinkedIn (w_member_social). For companies, enable LINKEDIN_ORGANIZATIONS=1 only after Community Management access and w_organization_social + rw_organization_admin approval. Discover approved ADMINISTRATOR/CONTENT_ADMIN roles. LinkedIn marketing version configurable (LINKEDIN_VERSION). |
| Instagram | Independent Instagram Login professional account; JPEG image or MP4 Reel, container creation, readiness polling, publish | Instagram Login developer app product; instagram_business_basic and instagram_business_content_publish. App review/appropriate access as required; HTTPS public URL for image/video. No dependency on Facebook Login. |
| TikTok | Login Kit and Direct Post single photo or MP4 with fresh creator-info, privacy and commercial/AI disclosure; no added music | user.info.basic + video.publish, Content Posting API access, verified media domain/prefix, Login Kit HTTPS callback. Unreviewed app is restricted in the interface to Only me; set TIKTOK_AUDITED=1 only after approval. Actual creator-specific restrictions still apply. Direct Post requires an approved, provider-compliant export screen; independent personal-only/internal tools may not qualify. TikTok publishing from this hub is immediate only. |
| Facebook | Select an eligible business Page; text, photo bytes, video bytes; Page token from long-lived user grant | pages_show_list, pages_read_engagement, pages_manage_posts; Page task/role allowing content creation, relevant app review. No personal timeline. META_GRAPH_VERSION configurable. |
| YouTube | Explicit channel identity, title, description, visibility and audience; resumable upload (single request after initialization) | YouTube Data API v3, OAuth app, youtube.upload + youtube.readonly scopes, applicable Google OAuth verification/quota. Default no privacy selected; test private first. Shorts classification is controlled by YouTube. |

For each provider:
1. Set up the developer app and approved test account. Reconnect if scopes change.
2. Check that a new authorization returns the exact intended account identity. Try denial, expired state and disconnect.
3. Check a supported test media file, caption and explicit privacy/audience choice; use a test account and private visibility where the provider offers it. After verifying credentials, set HUB_LIVE_PUBLISH=1 and restart.
4. Review the exact accounts and content in Relay and explicitly authorize the publication. Do not submit posts without the account owner's approval. Check the provider's receipt and verify the resulting media, caption, visibility and destination in the actual social platform. Capture the provider ID and any message in a test log.
5. Try disconnect, account mismatch, token expiry, incompatible content, processing, cancel pending jobs, and ambiguous timeout.

The job queue stores individual receipts, distinguishes accepted, processing, processed and unknown outcomes, and does not automatically retry after a live network request whose outcome is unclear. Only preflight failure for the same destination is retryable. LinkedIn and Instagram accepted receipts are not proof of visibility; physically verify the account. TikTok, Facebook video and YouTube have status checks. Only enable sending to a live business after successful provider-specific tests.

## 5. What remains before production

This is an independent, local, single-operator development lab with one selected account per provider, one attached media asset per post, limited discovery pagination and a basic JSON job store. It is not a fully verified SaaS deployment or multi-tenant OAuth host. Live provider credentials, app approvals and public HTTPS ingress have not been supplied and no actual authorization or publication has occurred. Official API versions and permissions must be confirmed against the actual developer apps. Some APIs have write-only scopes so read-back may be restricted. Review the UX against current provider policies, including TikTok's direct-post requirements, and all actual media limits.

Add full media inspection/transcoding, additional content types/carousels where authorized, durable resumable-upload recovery, restart/reconciliation for intermediate asset sessions, reliable receipt correlation and provider webhooks, scoped per-tenant data access, encrypted app secrets in a production vault, deployment ingress protection, database queue transactions, rate limiting and multi-worker coordination before wider rollout. Do not interpret an accepted upload or post ID as guaranteed public visibility. The local JSON state file and vault are separate; never copy working credentials or the key into the distributable archive.

## 6. Standalone integration contract (later)

Keep the parent platform out of the test environment. It may eventually call a secured API to upload the exact generated asset, save/create a canonical draft, obtain a destination-specific preview and authorization, then submit jobs bound to verified account IDs. In the local lab, POST /api/asset?name=file.mp4 with binary Content-Type video/mp4; POST /api/draft with {caption, asset:{id}, variants:{linkedin:{caption}, instagram:{caption}, tiktok:{caption,privacy,disclosure}, facebook:{caption}, youtube:{title,caption,privacy,madeForKids,synthetic}}}. POST /api/publish takes {draft,channels,key,at,confirmed,confirmLive,accountIds}. TikTok requires server-issued creator ticket and explicit consent; use the independent UI. Jobs are independently tracked under GET /api/state. Mutating local calls include X-Hub-Request: local; live mode requires the local session cookie. Do not expose these local APIs to the parent platform directly without adding proper service authentication and tenant isolation.

## 7. Source and tests

- server.mjs: local HTTP routes, gated callback/media routes, draft, upload, queue
- lib/oauth.mjs: independent provider OAuth, identity discovery, selection, expiry and refresh
- lib/vault.mjs: authenticated token encryption and public metadata projection
- lib/live-hub.mjs: receipt-aware live publishing worker, no duplicate automatic creates
- lib/providers.mjs: provider-native content and media request adapters
- lib/media.mjs: MP4 duration extraction and expiring signed media delivery
- lib/hub.mjs: simulated queue and shared post validation
- public/: browser UI and content model
- test/: 46 automated tests, including no-network OAuth/provider mocks and real localhost API integration checks
- SETUP-LIVE.cmd, setup.mjs, .env.example: private setup

## Official developer documentation used

- LinkedIn authorization code flow: https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow
- LinkedIn Posts: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
- LinkedIn Images: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api
- LinkedIn Videos: https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api
- Instagram Login publishing: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/content-publishing
- Facebook Page feed: https://developers.facebook.com/docs/graph-api/reference/page/feed/
- TikTok Login Kit: https://developers.tiktok.com/docs/en/login-kit-web
- TikTok Content Posting API: https://developers.tiktok.com/docs/en/content-posting-api-get-started
- TikTok refresh: https://developers.tiktok.com/docs/en/oauth-refresh-a-user-access-token
- Google OAuth web server: https://developers.google.com/identity/protocols/oauth2/web-server
- YouTube authorization: https://developers.google.com/youtube/data/guides/authentication
- YouTube upload: https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol



