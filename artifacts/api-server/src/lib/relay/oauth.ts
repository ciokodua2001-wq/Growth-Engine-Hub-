import { randomBytes, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { encryptToken, decryptToken } from "../tokenCrypto.js";
import { RELAY_PROVIDERS, type RelayProvider } from "./store.js";

/**
 * Relay v0.2.12 Web OAuth flows adapted from vendor/relay-v0.2.12/lib/oauth.mjs.
 * Differences required for GrowthForge SaaS: explicit canonical origin (never
 * derived from request headers), single-use DB state bound to user + project,
 * PKCE for Google, encrypted tokens/candidates in Postgres via tokenCrypto.
 */

export interface RelayProviderConfig {
  provider: RelayProvider;
  configured: boolean;
  reason: string | null;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
  loginMode: "instagram" | "facebook";
  configId: string | null;
  graphVersion: string;
  facebookOAuthVersion: string;
  linkedinVersion: string;
}

function envFirst(...keys: string[]): string {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  return "";
}

/** Explicit allowlisted public origin for callback + UI redirects (never headers). */
export function relayAppOrigin(): string {
  const raw = envFirst("RELAY_CALLBACK_ORIGIN", "PUBLIC_APP_URL") ||
    (process.env.APP_ENV === "production" ? "https://usegrowthforge.com" : "https://dev.usegrowthforge.com");
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.pathname !== "/" || u.search || u.hash) {
    throw new Error("RELAY_CALLBACK_ORIGIN must be a bare HTTPS origin.");
  }
  return u.origin;
}

export function relayRedirectUri(provider: RelayProvider): string {
  return `${relayAppOrigin()}/api/relay/oauth/callback/${provider}`;
}

function graphVersion(): string {
  const v = process.env.META_GRAPH_VERSION || "v24.0";
  if (!/^v\d+\.\d+$/.test(v)) throw new Error("Invalid Meta Graph version.");
  return v;
}
function fbOAuthVersion(): string {
  const v = process.env.FACEBOOK_OAUTH_VERSION || graphVersion();
  if (!/^v\d+\.\d+$/.test(v)) throw new Error("Invalid Facebook OAuth version.");
  return v;
}
function linkedinVersion(): string {
  const v = process.env.LINKEDIN_VERSION || "202610";
  if (!/^\d{6}$/.test(v)) throw new Error("Invalid LinkedIn version.");
  return v;
}

export function relayProviderConfig(provider: RelayProvider): RelayProviderConfig {
  const loginMode = (process.env.INSTAGRAM_LOGIN_MODE || "instagram") === "facebook" ? "facebook" : "instagram";
  const viaFacebook = provider === "facebook" || (provider === "instagram" && loginMode === "facebook");
  let clientId = envFirst(`${provider.toUpperCase()}_CLIENT_ID`);
  let clientSecret = envFirst(`${provider.toUpperCase()}_CLIENT_SECRET`);
  // Reuse the existing Meta Ads/Login app credentials ONLY on explicit opt-in
  // (RELAY_META_FALLBACK=1) once its products/scopes are confirmed to match.
  const metaFallback = process.env.RELAY_META_FALLBACK === "1";
  if (viaFacebook && provider === "instagram") {
    clientId = clientId || envFirst("FACEBOOK_CLIENT_ID", ...(metaFallback ? ["META_APP_ID"] : []));
    clientSecret = clientSecret || envFirst("FACEBOOK_CLIENT_SECRET", ...(metaFallback ? ["META_APP_SECRET"] : []));
  }
  if (provider === "facebook") {
    clientId = clientId || envFirst("FACEBOOK_CLIENT_ID", ...(metaFallback ? ["META_APP_ID"] : []));
    clientSecret = clientSecret || envFirst("FACEBOOK_CLIENT_SECRET", ...(metaFallback ? ["META_APP_SECRET"] : []));
  }
  const scopes = provider === "linkedin"
    ? ["openid", "profile", "w_member_social", ...(process.env.LINKEDIN_ORGANIZATIONS === "1" ? ["w_organization_social", "rw_organization_admin"] : [])]
    : provider === "instagram"
      ? (loginMode === "facebook"
        ? ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"]
        : ["instagram_business_basic", "instagram_business_content_publish"])
      : provider === "tiktok"
        ? ["user.info.basic", "video.publish"]
        : provider === "facebook"
          ? ["pages_show_list", "pages_read_engagement", "pages_manage_posts"]
          : ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"];
  const rawConfigId = provider === "facebook"
    ? envFirst("FACEBOOK_CONFIG_ID")
    : provider === "instagram" && loginMode === "facebook" ? envFirst("INSTAGRAM_FACEBOOK_CONFIG_ID") : "";
  if (rawConfigId && !/^\d{3,30}$/.test(rawConfigId)) throw new Error("Facebook Login for Business configuration ID must be numeric.");
  const requiredOk = provider === "instagram" && loginMode === "facebook" ? !!(clientId && clientSecret && rawConfigId) : !!(clientId && clientSecret);
  return {
    provider, configured: requiredOk,
    reason: requiredOk ? null : "Provider app credentials are not configured on this environment.",
    clientId, clientSecret, redirectUri: relayRedirectUri(provider), scopes,
    loginMode, configId: rawConfigId || null,
    graphVersion: graphVersion(), facebookOAuthVersion: fbOAuthVersion(), linkedinVersion: linkedinVersion(),
  };
}

/** Safe, public provider configuration for the UI (never includes secrets). */
export function relayPublicProviderConfig() {
  const out: Record<string, { configured: boolean; reason: string | null; loginMode?: string }> = {};
  for (const p of RELAY_PROVIDERS) {
    try {
      const c = relayProviderConfig(p);
      out[p] = { configured: c.configured, reason: c.reason, ...(p === "instagram" ? { loginMode: c.loginMode } : {}) };
    } catch {
      out[p] = { configured: false, reason: "Provider configuration is invalid." };
    }
  }
  return out;
}

// ── Safe error reasons (no raw provider messages / secrets) ──────────────────
function sanitizeReason(status: number | null, body: unknown): string {
  const s = typeof body === "string" ? body : JSON.stringify(body ?? "");
  if (/redirect[ _-]?uri|redirect url/i.test(s)) return "redirect";
  if (/invalid (?:client|app)[ _-]?id|application id/i.test(s)) return "client";
  if (/(?:invalid|incorrect|wrong).{0,24}secret/i.test(s)) return "secret";
  if (/code.{0,40}(?:expired|used|invalid)/i.test(s)) return "code";
  if (/scope|permission/i.test(s)) return "scopes";
  if (status === 429) return "rate-limited";
  if (status && status >= 500) return "provider-unavailable";
  return "exchange";
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

// ── State lifecycle ──────────────────────────────────────────────────────────
const STATE_TTL_MS = 10 * 60 * 1000;

export async function beginRelayOAuth(projectId: number, userId: string, provider: string): Promise<{ url: string }> {
  if (!RELAY_PROVIDERS.includes(provider as RelayProvider)) throw new Error("Unknown destination.");
  const p = provider as RelayProvider;
  const cfg = relayProviderConfig(p);
  if (!cfg.configured) throw new Error(cfg.reason ?? "Provider is not configured.");
  const state = randomBytes(24).toString("base64url");
  const verifier = p === "youtube" ? randomBytes(48).toString("base64url") : null;
  await db.execute(sql`insert into relay_oauth_states (id, project_id, user_id, provider, code_verifier, redirect_context, expires_at)
    values (${state}, ${projectId}, ${userId}, ${p}, ${verifier}, '{}'::jsonb, ${new Date(Date.now() + STATE_TTL_MS).toISOString()})`);
  let url: string;
  if (p === "linkedin") {
    const u = new URL("https://www.linkedin.com/oauth/v2/authorization");
    u.search = new URLSearchParams({ response_type: "code", client_id: cfg.clientId, redirect_uri: cfg.redirectUri, state, scope: cfg.scopes.join(" ") }).toString();
    url = u.href;
  } else if (p === "instagram" && cfg.loginMode === "instagram") {
    const u = new URL("https://www.instagram.com/oauth/authorize");
    u.search = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: cfg.redirectUri, response_type: "code", scope: cfg.scopes.join(","), state }).toString();
    url = u.href;
  } else if (p === "facebook" || (p === "instagram" && cfg.loginMode === "facebook")) {
    const u = new URL(`https://www.facebook.com/${cfg.facebookOAuthVersion}/dialog/oauth`);
    const params: Record<string, string> = { client_id: cfg.clientId, redirect_uri: cfg.redirectUri, state, response_type: "code", scope: cfg.scopes.join(",") };
    if (cfg.configId) params.config_id = cfg.configId;
    u.search = new URLSearchParams(params).toString();
    url = u.href;
  } else if (p === "tiktok") {
    const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
    u.search = new URLSearchParams({ client_key: cfg.clientId, scope: cfg.scopes.join(","), response_type: "code", redirect_uri: cfg.redirectUri, state }).toString();
    url = u.href;
  } else {
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    const challenge = createHash("sha256").update(verifier!).digest("base64url");
    u.search = new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: cfg.redirectUri, response_type: "code",
      scope: cfg.scopes.join(" "), access_type: "offline", prompt: p === "youtube" ? "consent select_account" : "consent", state,
      code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    url = u.href;
  }
  return { url };
}

interface Candidate {
  id: string;
  name: string;
  token: string;
  refreshToken?: string | null;
  expiresAt?: number | null;
  scopes?: string[];
  kind?: string;
  metadata?: Record<string, unknown>;
}

async function exchangeCode(p: RelayProvider, cfg: RelayProviderConfig, code: string, verifier: string | null): Promise<Candidate[]> {
  const fail = (status: number, body: unknown): never => { const e = new Error("oauth_" + sanitizeReason(status, body)) as Error & { safeReason?: string }; e.safeReason = sanitizeReason(status, body); throw e; };
  if (p === "linkedin") {
    const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, client_id: cfg.clientId, client_secret: cfg.clientSecret }),
    });
    const t = (await readJson(res)) as Record<string, unknown>;
    if (!res.ok || !t.access_token) return fail(res.status, t);
    const infoRes = await fetch("https://api.linkedin.com/v2/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` } });
    const info = (await readJson(infoRes)) as Record<string, unknown>;
    if (!infoRes.ok || !info.sub) return fail(infoRes.status, info);
    return [{ id: String(info.sub), name: String(info.name ?? info.given_name ?? "LinkedIn member"), token: String(t.access_token), refreshToken: (t.refresh_token as string) ?? null, expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null, scopes: t.scope ? String(t.scope).split(/[, ]+/) : cfg.scopes }];
  }
  if (p === "instagram" && cfg.loginMode === "instagram") {
    const res = await fetch("https://api.instagram.com/oauth/access_token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: "authorization_code", redirect_uri: cfg.redirectUri, code }),
    });
    const t = (await readJson(res)) as Record<string, unknown>;
    if (!res.ok || !t.access_token) return fail(res.status, t);
    const longRes = await fetch(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: cfg.clientSecret, access_token: String(t.access_token) })}`);
    const long = (await readJson(longRes)) as Record<string, unknown>;
    const token = longRes.ok && long.access_token ? String(long.access_token) : String(t.access_token);
    const expiresAt = longRes.ok && long.expires_in ? Date.now() + Number(long.expires_in) * 1000 : null;
    const meRes = await fetch(`https://graph.instagram.com/me?${new URLSearchParams({ fields: "id,username", access_token: token })}`);
    const me = (await readJson(meRes)) as Record<string, unknown>;
    if (!meRes.ok || !me.id) return fail(meRes.status, me);
    return [{ id: String(me.id), name: String(me.username ?? "Instagram account"), token, expiresAt, scopes: cfg.scopes }];
  }
  if (p === "facebook" || p === "instagram") {
    const tokenUrl = new URL(`https://graph.facebook.com/${cfg.graphVersion}/oauth/access_token`);
    tokenUrl.search = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, code }).toString();
    const shortRes = await fetch(tokenUrl.href);
    const short = (await readJson(shortRes)) as Record<string, unknown>;
    if (!shortRes.ok || !short.access_token) return fail(shortRes.status, short);
    const longUrl = new URL(`https://graph.facebook.com/${cfg.graphVersion}/oauth/access_token`);
    longUrl.search = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: cfg.clientId, client_secret: cfg.clientSecret, fb_exchange_token: String(short.access_token) }).toString();
    const longRes = await fetch(longUrl.href);
    const long = (await readJson(longRes)) as Record<string, unknown>;
    const userToken = longRes.ok && long.access_token ? String(long.access_token) : String(short.access_token);
    const expiresAt = longRes.ok && long.expires_in ? Date.now() + Number(long.expires_in) * 1000 : null;

    // Verify granted permissions before discovering destinations.
    const permsRes = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/me/permissions?${new URLSearchParams({ access_token: userToken })}`);
    const perms = (await readJson(permsRes)) as { data?: Array<{ permission: string; status: string }> };
    if (!permsRes.ok) return fail(permsRes.status, perms);
    const granted = new Set((perms.data ?? []).filter(x => x.status === "granted").map(x => x.permission));
    const required = p === "facebook" ? ["pages_show_list", "pages_read_engagement", "pages_manage_posts"] : ["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"];
    if (required.some(s => !granted.has(s))) {
      const e = new Error("oauth_scopes") as Error & { safeReason?: string }; e.safeReason = "scopes"; throw e;
    }
    const pagesRes = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/me/accounts?${new URLSearchParams({ fields: "id,name,access_token,instagram_business_account", access_token: userToken })}`);
    const pages = (await readJson(pagesRes)) as { data?: Array<{ id: string; name: string; access_token: string; instagram_business_account?: { id: string } }> };
    if (!pagesRes.ok) return fail(pagesRes.status, pages);
    if (p === "facebook") {
      return (pages.data ?? []).map(pg => ({
        id: pg.id, name: pg.name, token: pg.access_token, expiresAt, scopes: cfg.scopes, kind: "page",
        metadata: { pageId: pg.id, ...(pg.instagram_business_account ? { instagramBusinessId: pg.instagram_business_account.id } : {}) },
      }));
    }
    return (pages.data ?? []).filter(pg => pg.instagram_business_account).map(pg => ({
      id: pg.instagram_business_account!.id, name: pg.name, token: pg.access_token, expiresAt, scopes: cfg.scopes, kind: "instagram_business",
      metadata: { pageId: pg.id, instagramBusinessId: pg.instagram_business_account!.id },
    }));
  }
  if (p === "tiktok") {
    const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_key: cfg.clientId, client_secret: cfg.clientSecret, code, grant_type: "authorization_code", redirect_uri: cfg.redirectUri }),
    });
    const t = (await readJson(res)) as Record<string, unknown>;
    if (!res.ok || !t.access_token) return fail(res.status, t);
    const infoRes = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url", { headers: { Authorization: `Bearer ${t.access_token}` } });
    const info = (await readJson(infoRes)) as { data?: { user?: { open_id?: string; display_name?: string } } };
    const user = info.data?.user;
    if (!infoRes.ok || !user?.open_id) return fail(infoRes.status, info);
    return [{ id: user.open_id, name: user.display_name ?? "TikTok creator", token: String(t.access_token), refreshToken: (t.refresh_token as string) ?? null, expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null, scopes: t.scope ? String(t.scope).split(",") : cfg.scopes }];
  }
  // YouTube
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: "authorization_code", ...(verifier ? { code_verifier: verifier } : {}) }),
  });
  const t = (await readJson(res)) as Record<string, unknown>;
  if (!res.ok || !t.access_token) return fail(res.status, t);
  const chRes = await fetch(`https://www.googleapis.com/youtube/v3/channels?${new URLSearchParams({ part: "snippet", mine: "true" })}`, { headers: { Authorization: `Bearer ${t.access_token}` } });
  const ch = (await readJson(chRes)) as { items?: Array<{ id: string; snippet?: { title?: string } }> };
  if (!chRes.ok) return fail(chRes.status, ch);
  if (!(ch.items ?? []).length) {
    const errInfo = (ch as { error?: { message?: string; errors?: Array<{ reason?: string }> } }).error;
    console.warn("[relay/oauth] youtube_channels_empty", JSON.stringify({
      status: chRes.status,
      errorReason: errInfo?.errors?.[0]?.reason ?? null,
      errorMessage: errInfo?.message ?? null,
      grantedScopes: typeof t.scope === "string" ? t.scope : null,
      requestedScopes: cfg.scopes,
      hasReadonly: typeof t.scope === "string" && t.scope.includes("youtube.readonly"),
    }));
    const e = new Error("youtube_no_channel") as Error & { safeReason?: string };
    e.safeReason = "no-channel"; throw e;
  }
  return (ch.items ?? []).map(item => ({
    id: item.id, name: item.snippet?.title ?? "YouTube channel", token: String(t.access_token),
    refreshToken: (t.refresh_token as string) ?? null,
    expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null,
    scopes: t.scope ? String(t.scope).split(" ") : cfg.scopes, kind: "channel",
  }));
}

async function upsertAccount(projectId: number, provider: RelayProvider, candidate: Candidate): Promise<{ id: string; name: string; mode: string }> {
  const encrypted = encryptToken(JSON.stringify({
    token: candidate.token,
    refreshToken: candidate.refreshToken ?? null,
    expiresAt: candidate.expiresAt ?? null,
    scopes: candidate.scopes ?? [],
  }));
  await db.execute(sql`insert into relay_accounts (project_id, provider, provider_account_id, display_name, account_metadata, encrypted_tokens, scopes, status, updated_at)
    values (${projectId}, ${provider}, ${candidate.id}, ${candidate.name}, ${JSON.stringify(candidate.metadata ?? {})}::jsonb, ${JSON.stringify({ token: encrypted })}::jsonb, ${(candidate.scopes ?? []).join(" ")}, 'connected', now())
    on conflict (project_id, provider) do update set provider_account_id = excluded.provider_account_id, display_name = excluded.display_name,
      account_metadata = excluded.account_metadata, encrypted_tokens = excluded.encrypted_tokens, scopes = excluded.scopes, status = 'connected', updated_at = now()`);
  return { id: candidate.id, name: candidate.name, mode: "live", ...(candidate.metadata ?? {}) };
}

const SIM_DESTINATIONS: Record<RelayProvider, { name: string; kind: string }> = {
  linkedin: { name: "Charles Okodua", kind: "Member" },
  instagram: { name: "@officialmolife", kind: "Professional account" },
  tiktok: { name: "usegrowthforge", kind: "Creator profile" },
  facebook: { name: "Alberta & BC Property Insurance", kind: "Business Page" },
  youtube: { name: "GrowthForge AI", kind: "Channel" },
};

/**
 * Simulation-mode connection/reconnection. Only allowed while the provider has
 * no OAuth credentials configured, so a simulated account can never shadow a
 * real connection. Stored with mode=simulation and never used for live posting.
 */
export async function simulateRelayConnect(projectId: number, provider: RelayProvider, actingUserId: string): Promise<Record<string, unknown>> {
  if (!RELAY_PROVIDERS.includes(provider)) throw new Error("Unknown destination.");
  if (relayProviderConfig(provider).configured) throw new Error("Provider is configured; use the OAuth authorization flow.");
  const demo = SIM_DESTINATIONS[provider];
  const accountId = `sim_${provider}_demo`;
  const metadata = { kind: demo.kind, mode: "simulation", simulated: true, connectedBy: actingUserId };
  const encrypted = encryptToken(JSON.stringify({ token: null, refreshToken: null, simulated: true }));
  await db.execute(sql`insert into relay_accounts (project_id, provider, provider_account_id, display_name, account_metadata, encrypted_tokens, scopes, status, updated_at)
    values (${projectId}, ${provider}, ${accountId}, ${demo.name}, ${JSON.stringify(metadata)}::jsonb, ${JSON.stringify({ token: encrypted })}::jsonb, '', 'connected', now())
    on conflict (project_id, provider) do update set provider_account_id = excluded.provider_account_id, display_name = excluded.display_name,
      account_metadata = excluded.account_metadata, encrypted_tokens = excluded.encrypted_tokens, scopes = excluded.scopes, status = 'connected', updated_at = now()`);
  return { id: accountId, name: demo.name, mode: "simulation", kind: demo.kind };
}

export interface CallbackResult {
  /** Relative frontend path (never an external URL). */
  path: string;
  ok: boolean;
}

/** GET callback: validates and consumes state atomically, then completes OAuth. */
export async function handleRelayOAuthCallback(provider: string, query: URLSearchParams): Promise<CallbackResult> {
  if (!RELAY_PROVIDERS.includes(provider as RelayProvider)) return { ok: false, path: "/projects?oauth=failed" };
  const p = provider as RelayProvider;
  const back = (projectId: number, params: Record<string, string>) => {
    const ok = params.oauth === "ready" || params.oauth === "select";
    if (!projectId) return { ok: false, path: `/projects?${new URLSearchParams({ provider: p, ...params })}` };
    return { ok, path: `/projects/${projectId}/social?${new URLSearchParams({ provider: p, ...params })}` };
  };

  const state = query.get("state") ?? "";
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(state)) return back(0, { oauth: "failed", reason: "state" });
  const consumed = await db.execute(sql`update relay_oauth_states set consumed_at = now()
    where id = ${state} and provider = ${p} and consumed_at is null and expires_at > now()
    returning project_id, user_id, code_verifier, redirect_context`);
  const row = ((consumed as unknown as { rows?: Array<{ project_id: number; user_id: string; code_verifier: string | null; redirect_context: Record<string, unknown> }> }).rows ?? [])[0];
  if (!row) return back(0, { oauth: "failed", reason: "state" });

  const { isRelayPublishingEnabled } = await import("../relayFeature.js");
  if (!isRelayPublishingEnabled(row.user_id)) return back(row.project_id, { oauth: "failed", reason: "state" });
  const { canUseYoutube } = await import("../relayFeature.js");
  if (p === "youtube" && !canUseYoutube(row.user_id)) return back(row.project_id, { oauth: "failed", reason: "youtube-coming-soon" });

  const providerError = query.get("error");
  if (providerError) {
    return back(row.project_id, { oauth: "failed", reason: providerError === "access_denied" ? "access-denied" : "consent" });
  }
  const code = query.get("code") ?? "";
  if (!code) return back(row.project_id, { oauth: "failed", reason: "code" });

  try {
    const cfg = relayProviderConfig(p);
    if (!cfg.configured) return back(row.project_id, { oauth: "failed", reason: "config" });
    const candidates = await exchangeCode(p, cfg, code, row.code_verifier);
    if (!candidates.length) return back(row.project_id, { oauth: "failed", reason: "no-destinations" });
    if (candidates.length === 1) {
      await upsertAccount(row.project_id, p, candidates[0]!);
      return back(row.project_id, { oauth: "ready" });
    }
    // Multiple destinations: keep encrypted candidates bound to this state for explicit selection.
    const encryptedCandidates = encryptToken(JSON.stringify(candidates));
    await db.execute(sql`update relay_oauth_states set redirect_context = ${JSON.stringify({ candidates: encryptedCandidates, selected: false })}::jsonb
      where id = ${state} and project_id = ${row.project_id}`);
    return back(row.project_id, { oauth: "select", select: state });
  } catch (err) {
    const reason = (err as { safeReason?: string }).safeReason ?? "exchange";
    return back(row.project_id, { oauth: "failed", reason });
  }
}

export async function listRelayOAuthSelection(projectId: number, userId: string, provider: string, state: string) {
  if (!RELAY_PROVIDERS.includes(provider as RelayProvider)) throw new Error("Unknown destination.");
  const r = await db.execute(sql`select redirect_context, expires_at from relay_oauth_states
    where id = ${state} and project_id = ${projectId} and user_id = ${userId} and provider = ${provider} and consumed_at is not null and expires_at > now() limit 1`);
  const row = ((r as unknown as { rows?: Array<{ redirect_context: { candidates?: string; selected?: boolean }; expires_at: string }> }).rows ?? [])[0];
  if (!row?.redirect_context?.candidates || row.redirect_context.selected) throw new Error("OAuth selection is no longer valid. Start again.");
  const candidates = JSON.parse(decryptToken(row.redirect_context.candidates)) as Candidate[];
  return candidates.map(c => ({ id: c.id, name: c.name, ...(c.metadata ?? {}) }));
}

export async function selectRelayOAuthDestination(projectId: number, userId: string, provider: string, accountId: string, state: string) {
  if (!RELAY_PROVIDERS.includes(provider as RelayProvider)) throw new Error("Unknown destination.");
  const read = await db.execute(sql`select redirect_context from relay_oauth_states
    where id = ${state} and project_id = ${projectId} and user_id = ${userId} and provider = ${provider}
      and consumed_at is not null and expires_at > now() and coalesce((redirect_context->>'selected')::boolean, false) = false limit 1`);
  const pending = ((read as unknown as { rows?: Array<{ redirect_context: { candidates?: string } }> }).rows ?? [])[0];
  if (!pending?.redirect_context?.candidates) throw new Error("OAuth selection is no longer valid. Start again.");
  const candidates = JSON.parse(decryptToken(pending.redirect_context.candidates)) as Candidate[];
  const chosen = candidates.find(c => c.id === String(accountId));
  // Validate the chosen destination BEFORE consuming the pending selection.
  if (!chosen) throw new Error("Selected destination is not available for this authorization.");
  const claimed = await db.execute(sql`update relay_oauth_states set redirect_context = redirect_context || '{"selected":true}'::jsonb
    where id = ${state} and project_id = ${projectId} and user_id = ${userId} and provider = ${provider}
      and consumed_at is not null and expires_at > now() and coalesce((redirect_context->>'selected')::boolean, false) = false
    returning id`);
  const claimedRow = ((claimed as unknown as { rows?: Array<{ id: string }> }).rows ?? [])[0];
  if (!claimedRow) throw new Error("OAuth selection is no longer valid. Start again.");
  return upsertAccount(projectId, provider as RelayProvider, chosen);
}

/** Decrypt the stored token payload for a project's connected provider (server-side only). */
export async function loadRelayCredential(projectId: number, provider: RelayProvider): Promise<{ id: string; token: string; refreshToken: string | null; expiresAt: number | null; scopes: string[] } | null> {
  const r = await db.execute(sql`select provider_account_id, encrypted_tokens from relay_accounts where project_id = ${projectId} and provider = ${provider} and status = 'connected' limit 1`);
  const row = ((r as unknown as { rows?: Array<{ provider_account_id: string; encrypted_tokens: { token?: string } }> }).rows ?? [])[0];
  if (!row?.encrypted_tokens?.token) return null;
  const t = JSON.parse(decryptToken(row.encrypted_tokens.token)) as { token: string; refreshToken: string | null; expiresAt: number | null; scopes: string[] };
  return { id: row.provider_account_id, ...t };
}
