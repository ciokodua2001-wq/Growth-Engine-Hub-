import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { encryptToken, decryptToken } from "../tokenCrypto.js";
import { relayProviderConfig } from "./oauth.js";
import { createProviders, ensureFileExtension } from "./providers.js";
import { canUseYoutube } from "../relayFeature.js";
import { readRelayAssetBytes, relayPublicMediaUrl } from "./mediaBridge.js";
import { decodeTikTokTicket } from "./tiktok.js";
import {
  relayChannel, cleanRelayDraft, relayChecks, getRelayAssetRow, loadBatch,
  type RelayProvider, type RelayDraft, type RelayJobRow,
} from "./store.js";

function rows<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? []);
}

interface StoredCredential {
  token: string | null;
  refreshToken?: string | null;
  expiresAt?: number | null;
  scopes?: string[];
  simulated?: boolean;
}

interface LiveAccount {
  provider: RelayProvider;
  providerAccountId: string;
  displayName: string;
  metadata: Record<string, unknown>;
  credential: StoredCredential;
}

const PROVIDER_NAMES: Record<RelayProvider, string> = {
  linkedin: "LinkedIn", instagram: "Instagram", tiktok: "TikTok", facebook: "Facebook", youtube: "YouTube",
};

function sanitizeError(err: unknown): string {
  let message = err instanceof Error ? err.message : "Provider request failed.";
  message = message.replace(/(bearer\s+|token[=: ]+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");
  return message.slice(0, 300);
}

async function loadLiveAccount(projectId: number, provider: RelayProvider): Promise<LiveAccount | null> {
  const row = rows<{
    provider_account_id: string; display_name: string | null;
    account_metadata: Record<string, unknown> | null; encrypted_tokens: { token?: string } | null;
  }>(await db.execute(sql`select provider_account_id, display_name, account_metadata, encrypted_tokens
    from relay_accounts where project_id = ${projectId} and provider = ${provider} and status = 'connected' limit 1`))[0];
  if (!row?.encrypted_tokens?.token) return null;
  let credential: StoredCredential;
  try { credential = JSON.parse(decryptToken(row.encrypted_tokens.token)) as StoredCredential; } catch { return null; }
  if (credential.simulated || !credential.token) return null;
  return {
    provider,
    providerAccountId: row.provider_account_id,
    displayName: row.display_name ?? PROVIDER_NAMES[provider],
    metadata: row.account_metadata ?? {},
    credential,
  };
}

async function saveCredential(projectId: number, provider: RelayProvider, credential: StoredCredential): Promise<void> {
  const encrypted = encryptToken(JSON.stringify({
    token: credential.token,
    refreshToken: credential.refreshToken ?? null,
    expiresAt: credential.expiresAt ?? null,
    scopes: credential.scopes ?? [],
  }));
  await db.execute(sql`update relay_accounts set encrypted_tokens = ${JSON.stringify({ token: encrypted })}::jsonb, updated_at = now()
    where project_id = ${projectId} and provider = ${provider}`);
}

/** Refresh an expiring access token where the provider supports it. */
async function refreshCredential(projectId: number, provider: RelayProvider, credential: StoredCredential): Promise<StoredCredential> {
  const expiresAt = credential.expiresAt ?? null;
  if (!expiresAt || expiresAt > Date.now() + 60_000) return credential;
  const refreshToken = credential.refreshToken;
  if (!refreshToken) return credential; // Let the provider reject and surface a reconnect hint.
  const cfg = relayProviderConfig(provider);
  if (!cfg.configured) return credential;
  let tokenUrl: string;
  let params: URLSearchParams;
  if (provider === "youtube") {
    tokenUrl = "https://oauth2.googleapis.com/token";
    params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret });
  } else if (provider === "tiktok") {
    tokenUrl = "https://open.tiktokapis.com/v2/oauth/token/";
    params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_key: cfg.clientId, client_secret: cfg.clientSecret });
  } else if (provider === "linkedin") {
    tokenUrl = "https://www.linkedin.com/oauth/v2/accessToken";
    params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret });
  } else {
    return credential; // Meta page tokens are long-lived; reconnect if expired.
  }
  const res = await fetch(tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params });
  const t = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || !t.access_token) return credential;
  const updated: StoredCredential = {
    token: String(t.access_token),
    refreshToken: (t.refresh_token as string) ?? refreshToken,
    expiresAt: t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : credential.expiresAt ?? null,
    scopes: credential.scopes ?? [],
  };
  await saveCredential(projectId, provider, updated);
  return updated;
}

async function buildAccount(projectId: number, provider: RelayProvider): Promise<Record<string, unknown>> {
  const live = await loadLiveAccount(projectId, provider);
  if (!live) throw new Error(`Connect ${PROVIDER_NAMES[provider]} before publishing.`);
  const credential = await refreshCredential(projectId, provider, live.credential);
  const token = credential.token!;
  const cfg = relayProviderConfig(provider);
  const metadata = live.metadata;
  if (provider === "linkedin") {
    return {
      id: live.providerAccountId,
      token,
      version: cfg.linkedinVersion,
      author: `urn:li:person:${live.providerAccountId}`,
    };
  }
  if (provider === "instagram") {
    return {
      id: String(metadata.instagramBusinessId ?? live.providerAccountId),
      token,
      graphVersion: cfg.graphVersion,
      loginMode: cfg.loginMode,
      kind: metadata.kind,
    };
  }
  if (provider === "facebook") {
    return {
      id: String(metadata.pageId ?? live.providerAccountId),
      token,
      graphVersion: cfg.graphVersion,
    };
  }
  return { id: live.providerAccountId, token };
}

function extensionFor(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/avif") return "avif";
  if (mime === "image/bmp") return "bmp";
  if (mime === "video/mp4") return "mp4";
  if (mime === "video/quicktime") return "mov";
  if (mime === "video/webm") return "webm";
  return "bin";
}

async function enrichPayload(projectId: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const asset = payload.asset as { id?: string; name?: string; mime?: string; kind?: string } | null | undefined;
  if (!asset?.id) return payload;
  const row = await getRelayAssetRow(projectId, String(asset.id));
  if (!row) throw new Error("Attached media is no longer available. Upload it again.");
  const bytes = await readRelayAssetBytes(projectId, row.id);
  const ext = extensionFor(row.mime);
  // Facebook rejects video bytes whose multipart filename has no real extension (error 352).
  const uploadName = ensureFileExtension(asset.name, row.id, ext);
  const enriched: Record<string, unknown> = {
    ...asset,
    id: row.id,
    name: uploadName,
    mime: row.mime,
    kind: row.kind,
    size: Number(row.size_bytes ?? bytes.length),
    duration: row.duration_seconds ?? undefined,
    bytes,
  };
  // Providers that fetch media by URL (Instagram/TikTok images) get a short-lived signed URL.
  // Video paths use direct byte uploads instead so no public media hosting is required.
  if (row.kind === "image") {
    enriched.publicUrl = relayPublicMediaUrl(row.id, projectId, ext, 1800);
  }
  return { ...payload, asset: enriched };
}

function mediaOrigins(): string[] {
  const origin = (process.env.RELAY_MEDIA_ORIGIN || process.env.PUBLIC_APP_URL || "").trim().replace(/\/$/, "");
  if (!origin) return [];
  try { return [new URL(origin).origin]; } catch { return []; }
}

function providerMessage(provider: RelayProvider, status: string): string {
  if (status === "processing") {
    if (provider === "youtube") return "YouTube accepted the upload and is processing the video.";
    if (provider === "tiktok") return "TikTok accepted the Direct Post and is processing it.";
    if (provider === "facebook") return "Facebook accepted the video and is processing it.";
    return "Provider accepted the upload and is processing it.";
  }
  return `Published to ${PROVIDER_NAMES[provider]}.`;
}

function adapters() {
  return createProviders({ allowLive: true, mediaOrigins: mediaOrigins() });
}

export async function publishRelayLive(projectId: number, userId: string, body: {
  draft?: unknown; channels?: string[]; key?: string; at?: string; confirmed?: boolean; draftRevision?: number; tiktokTicket?: string;
}) {
  const draft = await cleanRelayDraft(projectId, body.draft) as RelayDraft;
  if (body.confirmed !== true) throw new Error("Confirm the destination accounts and content.");
  const key = body.key;
  if (!key || typeof key !== "string" || key.length > 100) throw new Error("A valid idempotency key is required.");
  const ids = body.channels;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !relayChannel(id)) || new Set(ids).size !== ids.length) {
    throw new Error("Select distinct destinations.");
  }
  const input = JSON.stringify({ draft, ids, at: body.at || null, live: true });
  const prior = rows<RelayJobRow>(await db.execute(sql`select * from relay_jobs where project_id = ${projectId} and idempotency_key = ${key} limit 1`))[0];
  if (prior) {
    const priorInput = (prior.content_snapshot as { input?: string }).input;
    if (priorInput !== input) throw new Error("Idempotency key used for different content.");
    return loadBatch(projectId, prior);
  }
  const when = body.at ? Date.parse(body.at) : Date.now();
  if (!Number.isFinite(when) || (body.at && when <= Date.now())) throw new Error("Schedule must be in the future.");

  // Live publishing only uses real, token-backed OAuth accounts. Simulation accounts are rejected.
  const connected: Record<string, boolean> = {};
  const accountIds: Record<string, string> = {};
  for (const id of ids as RelayProvider[]) {
    const live = await loadLiveAccount(projectId, id);
    connected[id] = !!live;
    if (live) accountIds[id] = live.providerAccountId;
  }
  const checks = relayChecks(draft, ids as string[], connected, body.tiktokTicket, projectId);
  if (checks.some(c => c.errors.length)) {
    throw new Error(checks.filter(c => c.errors.length).map(c => `${relayChannel(String(c.id))?.name ?? c.id}: ${c.errors.join(" ")}`).join(" | "));
  }

  const ticket = ids.includes("tiktok") && body.tiktokTicket ? decodeTikTokTicket(body.tiktokTicket) : null;
  const jobId = randomUUID();
  const status = body.at ? "scheduled" : "queued";
  const snapshot = {
    input,
    draft,
    channels: ids,
    at: body.at ?? null,
    jobs: checks.map(c => {
      const payload = { ...(c.payload as Record<string, unknown>) };
      if (c.id === "tiktok") {
        const disclosure = payload.disclosure as Record<string, boolean> | undefined;
        payload.confirmedCreator = payload.confirmedCreator ?? ticket?.u;
        payload.consent = payload.consent === true || !!disclosure?.confirmed;
      }
      return {
        channel: c.id,
        account: { id: accountIds[c.id] ?? `live-${c.id}`, name: PROVIDER_NAMES[c.id as RelayProvider] ?? c.id, mode: "live" },
        payload,
        caption: draft.variants?.[c.id]?.caption ?? draft.caption ?? "",
        dueAt: new Date(when).toISOString(),
      };
    }),
  };
  const created = await db.transaction(async tx => {
    const r = await tx.execute(sql`insert into relay_jobs (id, project_id, mode, status, content_snapshot, idempotency_key, created_by)
      values (${jobId}, ${projectId}, 'live', ${status}, ${JSON.stringify(snapshot)}::jsonb, ${key}, ${userId})
      on conflict (project_id, idempotency_key) do nothing returning *`);
    const inserted = rows<RelayJobRow>(r)[0];
    if (!inserted) return null;
    for (const c of checks) {
      await tx.execute(sql`insert into relay_job_destinations (job_id, project_id, provider, provider_account_id, status, provider_receipt, provider_post_id)
        values (${jobId}, ${projectId}, ${c.id}, ${accountIds[c.id] ?? `live-${c.id}`}, ${status}, ${JSON.stringify({ message: status === "scheduled" ? "Scheduled for live publication." : "Queued for live publication." })}::jsonb, null)`);
    }
    await tx.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${jobId}, 'job.created', ${JSON.stringify({ mode: "live", channels: ids })}::jsonb)`);
    const cur = rows<{ revision: number }>(await tx.execute(sql`select revision from relay_drafts where project_id = ${projectId} for update`))[0];
    if (cur && (body.draftRevision === undefined || body.draftRevision === cur.revision)) {
      await tx.execute(sql`update relay_drafts set state = 'null'::jsonb, revision = revision + 1, updated_at = now() where project_id = ${projectId}`);
    }
    return inserted;
  });
  if (!created) {
    const existing = rows<RelayJobRow>(await db.execute(sql`select * from relay_jobs where project_id = ${projectId} and idempotency_key = ${key} limit 1`))[0]!;
    const priorInput = (existing.content_snapshot as { input?: string }).input;
    if (priorInput !== input) throw new Error("Idempotency key used for different content.");
    return loadBatch(projectId, existing);
  }
  if (!body.at) {
    // Dispatch in the background so the HTTP request returns immediately; the queue shows live status.
    void dispatchJob(projectId, jobId).catch(err => console.error("[relay/live] dispatch crashed", sanitizeError(err)));
  }
  return loadBatch(projectId, created);
}

async function updateDestination(projectId: number, destinationId: number, fields: {
  status: string; provider_post_id?: string | null; provider_receipt?: Record<string, unknown> | null; error_message?: string | null; error_code?: string | null;
}): Promise<void> {
  await db.execute(sql`update relay_job_destinations set
    status = ${fields.status},
    provider_post_id = ${fields.provider_post_id ?? null},
    provider_receipt = ${fields.provider_receipt ? JSON.stringify(fields.provider_receipt) : null}::jsonb,
    error_message = ${fields.error_message ?? null},
    error_code = ${fields.error_code ?? null},
    updated_at = now()
    where id = ${destinationId} and project_id = ${projectId}`);
}

async function dispatchDestination(projectId: number, provider: RelayProvider, payload: Record<string, unknown>, destinationId: number, jobId: string): Promise<boolean> {
  try {
    if (provider === "youtube") {
      // Temporary public-access gate: queued or retried YouTube jobs are only
      // dispatched for internal testers / enabled public rollout.
      const jobRow = rows<{ created_by?: string | null }>(await db.execute(sql`select created_by from relay_jobs where id = ${jobId} and project_id = ${projectId} limit 1`))[0];
      let actorId = jobRow?.created_by ?? null;
      if (!actorId) {
        const projectRow = rows<{ owner_id?: string | null }>(await db.execute(sql`select owner_id from projects where id = ${projectId} limit 1`))[0];
        actorId = projectRow?.owner_id ?? null;
      }
      if (!canUseYoutube(actorId)) {
        const message = "YouTube is coming soon.";
        await updateDestination(projectId, destinationId, { status: "failed", error_message: message, error_code: "youtube_coming_soon", provider_receipt: { message, live: true } });
        await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload)
          values (${projectId}, ${jobId}, 'job.failed', ${JSON.stringify({ provider, error: message })}::jsonb)`);
        return false;
      }
    }
    const account = await buildAccount(projectId, provider);
    const enriched = await enrichPayload(projectId, payload);
    const api = adapters();
    const fn = (api as unknown as Record<string, (a: unknown, p: unknown) => Promise<{ status: string; externalId: string }>>)[provider];
    if (typeof fn !== "function") throw new Error("This destination has no live publishing adapter.");
    const result = await fn(account, enriched);
    const message = providerMessage(provider, result.status);
    await updateDestination(projectId, destinationId, {
      status: result.status === "processing" ? "processing" : "accepted",
      provider_post_id: result.externalId,
      provider_receipt: { message, provider: result.status, live: true, externalId: result.externalId },
    });
    await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload)
      values (${projectId}, ${jobId}, 'job.accepted', ${JSON.stringify({ provider, externalId: result.externalId, status: result.status })}::jsonb)`);
    return true;
  } catch (err) {
    const message = sanitizeError(err);
    await updateDestination(projectId, destinationId, { status: "failed", error_message: message, error_code: "provider_error", provider_receipt: { message, live: true } });
    await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload)
      values (${projectId}, ${jobId}, 'job.failed', ${JSON.stringify({ provider, error: message })}::jsonb)`);
    return false;
  }
}

export async function dispatchJob(projectId: number, jobId: string): Promise<void> {
  const job = rows<RelayJobRow & { mode: string }>(await db.execute(sql`select * from relay_jobs where id = ${jobId} and project_id = ${projectId} limit 1`))[0];
  if (!job || job.mode !== "live") return;
  const snapshot = job.content_snapshot as { jobs?: Array<{ channel: RelayProvider; payload: Record<string, unknown> }> };
  const dests = rows<{ id: number; provider: RelayProvider; status: string }>(await db.execute(sql`select id, provider, status from relay_job_destinations where job_id = ${jobId} and project_id = ${projectId} order by id`));
  let anyOk = false;
  for (const dest of dests) {
    if (dest.status === "canceled") continue;
    const entry = (snapshot.jobs ?? []).find(j => j.channel === dest.provider) ?? (snapshot.jobs ?? [])[dests.indexOf(dest)];
    if (!entry) {
      await updateDestination(projectId, dest.id, { status: "failed", error_message: "Missing prepared content for this destination.", error_code: "missing_payload" });
      continue;
    }
    const ok = await dispatchDestination(projectId, dest.provider, entry.payload, dest.id, jobId);
    anyOk = anyOk || ok;
  }
  await db.execute(sql`update relay_jobs set status = ${anyOk ? "completed" : "failed"}, updated_at = now() where id = ${jobId} and project_id = ${projectId}`);
}

export async function retryRelayLiveDestination(projectId: number, destinationId: number) {
  const dest = rows<{ id: number; job_id: string; provider: RelayProvider; status: string }>(await db.execute(sql`select id, job_id, provider, status from relay_job_destinations where id = ${destinationId} and project_id = ${projectId} limit 1`))[0];
  if (!dest) throw new Error("Job not found.");
  const job = rows<RelayJobRow & { mode: string }>(await db.execute(sql`select * from relay_jobs where id = ${dest.job_id} and project_id = ${projectId} limit 1`))[0];
  if (!job || job.mode !== "live") throw new Error("This job is not a live publication.");
  if (!["failed", "processing", "accepted", "queued"].includes(dest.status)) throw new Error("Only failed or pending jobs can be retried.");
  const snapshot = job.content_snapshot as { jobs?: Array<{ channel: RelayProvider; payload: Record<string, unknown> }> };
  const entry = (snapshot.jobs ?? []).find(j => j.channel === dest.provider);
  if (!entry) throw new Error("Missing prepared content for this destination.");
  await updateDestination(projectId, destinationId, { status: "queued", provider_receipt: { message: "Retrying live publication." }, error_message: null, error_code: null });
  void dispatchDestination(projectId, dest.provider, entry.payload, dest.id, dest.job_id).catch(err => console.error("[relay/live] retry crashed", sanitizeError(err)));
  const r = await db.execute(sql`select * from relay_job_destinations where id = ${destinationId} and project_id = ${projectId} limit 1`);
  return rows<Record<string, unknown>>(r)[0] ?? null;
}

/** Whether a destination belongs to a live-mode job (vs. a simulation job). */
export async function relayDestinationIsLive(projectId: number, destinationId: number): Promise<boolean> {
  const row = rows<{ mode: string }>(await db.execute(sql`select j.mode from relay_job_destinations d
    join relay_jobs j on j.id = d.job_id and j.project_id = d.project_id
    where d.id = ${destinationId} and d.project_id = ${projectId} limit 1`))[0];
  return row?.mode === "live";
}

/**
 * Advance destinations that the provider accepted as "processing" (YouTube,
 * Facebook and TikTok videos) by polling their status endpoints. Called from
 * GET /relay/state so the queue updates as the UI polls; each destination is
 * checked at most every 5 seconds, and transient poll failures leave the post
 * in "processing" rather than marking it failed.
 */
export async function refreshProcessingDestinations(projectId: number): Promise<void> {
  const pending = rows<{ id: number; job_id: string; provider: RelayProvider; provider_post_id: string | null }>(await db.execute(sql`
    select id, job_id, provider, provider_post_id from relay_job_destinations
    where project_id = ${projectId} and status = 'processing' and provider_post_id is not null
      and updated_at < now() - interval '5 seconds' limit 20`));
  if (!pending.length) return;
  const api = adapters();
  for (const d of pending) {
    if (!d.provider_post_id) continue;
    try {
      const account = await buildAccount(projectId, d.provider);
      let result: { status: string; detail: string };
      if (d.provider === "youtube") {
        result = await (api as unknown as { youtubeStatus: (a: unknown, id: string) => Promise<{ status: string; detail: string }> }).youtubeStatus(account, d.provider_post_id);
      } else if (d.provider === "facebook") {
        result = await (api as unknown as { facebookStatus: (a: unknown, id: string) => Promise<{ status: string; detail: string }> }).facebookStatus(account, d.provider_post_id);
      } else if (d.provider === "tiktok") {
        const raw = await api.tiktokStatus(account, d.provider_post_id) as { status?: string; fail_reason?: string };
        result = raw?.status === "PUBLISH_COMPLETE"
          ? { status: "processed", detail: "TikTok reports the post is published." }
          : raw?.status === "FAILED"
            ? { status: "provider_failed", detail: `TikTok failed: ${String(raw?.fail_reason ?? "unknown reason")}` }
            : { status: "processing", detail: "TikTok is still processing the post." };
      } else continue;
      if (result.status === "processed") {
        await updateDestination(projectId, d.id, { status: "published", provider_post_id: d.provider_post_id, provider_receipt: { message: result.detail, live: true, externalId: d.provider_post_id } });
        await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${d.job_id}, 'job.published', ${JSON.stringify({ provider: d.provider, externalId: d.provider_post_id })}::jsonb)`);
      } else if (result.status === "provider_failed") {
        await updateDestination(projectId, d.id, { status: "failed", provider_post_id: d.provider_post_id, provider_receipt: { message: result.detail, live: true, externalId: d.provider_post_id }, error_message: result.detail, error_code: "provider_failed" });
        await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${d.job_id}, 'job.failed', ${JSON.stringify({ provider: d.provider, error: result.detail })}::jsonb)`);
      } else {
        await updateDestination(projectId, d.id, { status: "processing", provider_post_id: d.provider_post_id, provider_receipt: { message: result.detail, live: true, externalId: d.provider_post_id } });
      }
    } catch (err) {
      console.warn("[relay/live] status refresh failed", d.provider, sanitizeError(err));
    }
  }
  await db.execute(sql`update relay_jobs j set status = 'completed', updated_at = now()
    where j.project_id = ${projectId} and j.mode = 'live' and j.status in ('queued', 'processing')
      and not exists (select 1 from relay_job_destinations d where d.job_id = j.id and d.status in ('queued', 'processing'))`);
}
