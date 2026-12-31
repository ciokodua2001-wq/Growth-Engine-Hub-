import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { CHANNELS, validate, route, youtubeSettingsErrors } from "./model.js";
import { validateTikTokTicket } from "./tiktok.js";

export const RELAY_BUILD_VERSION = "0.2.12";
export type RelayProvider = "linkedin" | "instagram" | "tiktok" | "facebook" | "youtube";
export const RELAY_PROVIDERS: RelayProvider[] = ["linkedin", "instagram", "tiktok", "facebook", "youtube"];
export function relayChannel(id: string): { name: string; kinds: string[]; max: number } | undefined {
  return (CHANNELS as Record<string, { name: string; kinds: string[]; max: number }>)[id];
}

export interface RelayAssetMeta {
  id: string;
  name: string;
  mime: string;
  kind: "image" | "video";
  size: number;
  duration?: number | null;
  derivedFrom?: string;
  jpegCopy?: RelayAssetMeta;
}

export interface RelayDraft {
  caption: string;
  variants: Record<string, Record<string, unknown>>;
  asset?: RelayAssetMeta;
}

function rows<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

// ── Draft cleaning (ported from vendor server.mjs `clean`) ────────────────────
export async function cleanRelayDraft(projectId: number, d: unknown): Promise<RelayDraft> {
  if (!d || typeof d !== "object" || typeof (d as { caption?: unknown }).caption !== "string" || (d as { caption: string }).caption.length > 64000) {
    throw new Error("Invalid draft.");
  }
  const input = d as { caption: string; variants?: Record<string, Record<string, unknown>>; asset?: { id?: string } };
  const out: RelayDraft = { caption: input.caption, variants: {} };
  for (const id of Object.keys(CHANNELS)) {
    const v = input.variants?.[id];
    if (!v) continue;
    if (typeof v !== "object" || (v.caption !== undefined && (typeof v.caption !== "string" || (v.caption as string).length > 64000))) {
      throw new Error("Invalid variant.");
    }
    const r: Record<string, unknown> = {};
    if (v.caption !== undefined) r.caption = v.caption;
    if (id === "linkedin" && v.title !== undefined) {
      if (typeof v.title !== "string" || v.title.length > 100) throw new Error("LinkedIn video title must be 100 characters or fewer.");
      r.title = v.title;
    }
    if (id === "youtube") {
      if (typeof v.title === "string") r.title = v.title;
      if (typeof v.privacy === "string") r.privacy = v.privacy;
      if (typeof v.madeForKids === "boolean") r.madeForKids = v.madeForKids;
      r.synthetic = v.synthetic === true;
      for (const key of ["tags", "category", "language", "license", "paidPromotion", "embeddable", "notifySubscribers"]) {
        if (v[key] !== undefined) r[key] = v[key];
      }
      if (v.thumbnail !== undefined) {
        const thumbId = (v.thumbnail as { id?: string })?.id;
        const thumb = thumbId ? await getRelayAsset(projectId, thumbId) : null;
        if (!thumb) throw new Error("Upload a YouTube thumbnail first.");
        r.thumbnail = thumb;
      }
      const errors = youtubeSettingsErrors(r);
      if (errors.length) throw new Error(errors.join(" "));
    }
    if (id === "tiktok") {
      if (typeof v.privacy === "string") r.privacy = v.privacy;
      if (v.disclosure && typeof v.disclosure === "object") {
        const dis = v.disclosure as Record<string, unknown>;
        r.disclosure = { own: dis.own === true, paid: dis.paid === true, ai: dis.ai === true, confirmed: dis.confirmed === true };
      }
      for (const key of ["allowComment", "allowDuet", "allowStitch"]) r[key] = v[key] === true;
    }
    out.variants[id] = r;
  }
  const assetId = input.asset?.id;
  if (assetId) {
    const a = await getRelayAsset(projectId, assetId);
    if (!a) throw new Error("Upload media first.");
    out.asset = a;
  }
  return out;
}

// ── Assets ────────────────────────────────────────────────────────────────────
interface AssetRow {
  id: string;
  project_id: number;
  mime: string;
  size_bytes: string | number;
  kind: string;
  duration_seconds: number | null;
  derived_from: string | null;
}

function toAssetMeta(row: AssetRow): RelayAssetMeta {
  return {
    id: row.id,
    name: row.id,
    mime: row.mime,
    kind: row.kind === "video" ? "video" : "image",
    size: Number(row.size_bytes),
    duration: row.duration_seconds ?? undefined,
    ...(row.derived_from ? { derivedFrom: row.derived_from } : {}),
  };
}

export async function getRelayAssetRow(projectId: number, assetId: string): Promise<AssetRow | null> {
  const r = await db.execute(sql`select * from relay_assets where id = ${assetId} and project_id = ${projectId} limit 1`);
  return rows<AssetRow>(r)[0] ?? null;
}

export async function getRelayAsset(projectId: number, assetId: string): Promise<RelayAssetMeta | null> {
  const row = await getRelayAssetRow(projectId, assetId);
  if (!row) return null;
  const meta = toAssetMeta(row);
  // Attach the compatible JPEG copy, if one was derived from this original.
  const child = rows<AssetRow>(await db.execute(sql`select * from relay_assets where project_id = ${projectId} and derived_from = ${assetId} and mime = 'image/jpeg' limit 1`))[0];
  if (child) meta.jpegCopy = toAssetMeta(child);
  return meta;
}

export async function listRelayAssets(projectId: number): Promise<Record<string, RelayAssetMeta>> {
  const all = rows<AssetRow>(await db.execute(sql`select * from relay_assets where project_id = ${projectId} order by created_at asc`));
  const out: Record<string, RelayAssetMeta> = {};
  for (const row of all) out[row.id] = toAssetMeta(row);
  for (const row of all) {
    if (row.derived_from && out[row.derived_from]) out[row.derived_from]!.jpegCopy = toAssetMeta(row);
  }
  return out;
}

export async function insertRelayAsset(projectId: number, a: {
  id: string; mime: string; kind: string; size: number; duration?: number | null; derivedFrom?: string | null; storageKey: string;
}): Promise<RelayAssetMeta> {
  await db.execute(sql`insert into relay_assets (id, project_id, mime, size_bytes, kind, duration_seconds, storage_key, derived_from)
    values (${a.id}, ${projectId}, ${a.mime}, ${a.size}, ${a.kind}, ${a.duration ?? null}, ${a.storageKey}, ${a.derivedFrom ?? null})`);
  return toAssetMeta({
    id: a.id, project_id: projectId, mime: a.mime, size_bytes: a.size, kind: a.kind,
    duration_seconds: a.duration ?? null, derived_from: a.derivedFrom ?? null,
  });
}

// ── Accounts (connected via OAuth in a later slice; read-only here) ──────────
export interface RelayAccountRow {
  id: number;
  project_id: number;
  provider: RelayProvider;
  provider_account_id: string;
  display_name: string | null;
  account_metadata: Record<string, unknown>;
  status: string;
}

export async function listRelayAccounts(projectId: number): Promise<RelayAccountRow[]> {
  return rows<RelayAccountRow>(await db.execute(sql`select * from relay_accounts where project_id = ${projectId} order by provider`));
}

export async function deleteRelayAccount(projectId: number, provider: RelayProvider): Promise<boolean> {
  const r = await db.execute(sql`delete from relay_accounts where project_id = ${projectId} and provider = ${provider} returning id`);
  await db.execute(sql`update relay_oauth_states set expires_at = now() where project_id = ${projectId} and provider = ${provider} and consumed_at is null`);
  return rows<{ id: number }>(r).length > 0;
}

// ── Draft ─────────────────────────────────────────────────────────────────────
/**
 * Coerce a stored draft row into the shape the API contract promises
 * (`{ caption: string, variants: {...} }`). A row written by an older schema
 * or a selective data migration may hold `{}` or a partial object with no
 * `variants` map; returning that verbatim makes clients dereference
 * `draft.variants[...]` and crash the Publishing Hub render. Anything
 * unusable becomes `null` (same as "no draft saved"), anything salvageable is
 * completed with an empty `variants` map so the stored caption is not lost.
 */
export function normalizeRelayDraftState(raw: unknown): RelayDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.caption !== "string") return null;
  const variants =
    r.variants && typeof r.variants === "object" && !Array.isArray(r.variants)
      ? (r.variants as Record<string, Record<string, unknown>>)
      : {};
  const base: RelayDraft = { caption: r.caption, variants };
  if (r.asset && typeof r.asset === "object") base.asset = r.asset as RelayAssetMeta;
  return base;
}

export async function getRelayDraft(projectId: number): Promise<{ draft: RelayDraft | null; revision: number }> {
  const row = rows<{ state: RelayDraft | null; revision: number }>(await db.execute(sql`select state, revision from relay_drafts where project_id = ${projectId} limit 1`))[0];
  return { draft: normalizeRelayDraftState(row?.state), revision: row?.revision ?? 0 };
}

export async function saveRelayDraft(projectId: number, userId: string, raw: unknown): Promise<RelayDraft & { draftRevision: number }> {
  const draft = await cleanRelayDraft(projectId, raw);
  const r = await db.execute(sql`insert into relay_drafts (project_id, state, revision, updated_by, updated_at)
    values (${projectId}, ${JSON.stringify(draft)}::jsonb, 1, ${userId}, now())
    on conflict (project_id) do update set state = excluded.state, revision = relay_drafts.revision + 1, updated_by = excluded.updated_by, updated_at = now()
    returning revision`);
  const revision = rows<{ revision: number }>(r)[0]?.revision ?? 1;
  return { ...draft, draftRevision: revision };
}

// ── Batches / jobs ────────────────────────────────────────────────────────────
export interface RelayDestination {
  id: number;
  job_id: string;
  provider: RelayProvider;
  status: string;
  provider_receipt: Record<string, unknown> | null;
  provider_post_id: string | null;
  error_message: string | null;
  updated_at: string;
}

export interface RelayJobRow {
  id: string;
  project_id: number;
  mode: string;
  status: string;
  content_snapshot: Record<string, unknown>;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
}

export async function loadBatch(projectId: number, job: RelayJobRow) {
  const dests = rows<RelayDestination & { provider_account_id: string | null; provider?: string }>(
    await db.execute(sql`select * from relay_job_destinations where job_id = ${job.id} and project_id = ${projectId} order by id`),
  );
  const snapshot = job.content_snapshot as {
    draft?: RelayDraft; channels?: RelayProvider[]; at?: string | null; key?: string; input?: string;
    jobs?: Array<{ channel: RelayProvider; account?: { id?: string; name?: string; mode?: string }; payload?: unknown; caption?: string; dueAt?: string }>;
  };
  return {
    id: job.id,
    key: job.idempotency_key,
    input: snapshot.input ?? "",
    createdAt: job.created_at,
    mode: job.mode,
    jobs: (snapshot.jobs ?? []).map((j, i) => {
      const dest = dests[i];
      const live = job.mode === "live";
      return {
        id: dest ? String(dest.id) : `${job.id}:${j.channel}`,
        channel: j.channel,
        account: j.account
          ? live
            ? { id: j.account.id ?? dest?.provider_account_id ?? `live-${j.channel}`, name: j.account.name ?? relayChannel(String(j.channel))?.name ?? String(j.channel), mode: "live" }
            : { id: `demo-${j.channel}`, name: `Demo ${relayChannel(String(j.channel))?.name ?? j.channel} account`, mode: "simulation" }
          : null,
        payload: j.payload,
        caption: j.caption ?? "",
        dueAt: j.dueAt ?? job.created_at,
        status: dest?.status ?? job.status,
        attempts: 1,
        externalId: dest?.provider_post_id ?? null,
        error: dest?.error_message ?? null,
        events: [{ at: dest?.updated_at ?? job.updated_at, message: dest?.provider_receipt?.["message"] ?? (live ? "Awaiting provider dispatch." : "Simulated provider accepted content; nothing posted externally.") }],
      };
    }),
  };
}

export async function listRelayBatches(projectId: number) {
  const jobs = rows<RelayJobRow>(await db.execute(sql`select * from relay_jobs where project_id = ${projectId} order by created_at desc limit 100`));
  return Promise.all(jobs.map(j => loadBatch(projectId, j)));
}

export function relayChecks(draft: RelayDraft, ids: string[], connected: Record<string, boolean>, tiktokTicket?: string, projectId?: number) {
  return ids.map(id => {
    const errors: string[] = [...validate(draft, id, !!(connected as Record<string, boolean | undefined>)[id])];
    if (id === "tiktok" && typeof projectId === "number") errors.push(...validateTikTokTicket(projectId, draft, tiktokTicket));
    return { id, errors, payload: route(draft, id) };
  });
}

export async function publishRelaySimulation(projectId: number, userId: string, body: {
  draft?: unknown; channels?: string[]; key?: string; at?: string; confirmed?: boolean; draftRevision?: number; tiktokTicket?: string;
}) {
  const draft = await cleanRelayDraft(projectId, body.draft);
  if (body.confirmed !== true) throw new Error("Confirm the destination accounts and content.");
  const key = body.key;
  if (!key || typeof key !== "string" || key.length > 100) throw new Error("A valid idempotency key is required.");
  const ids = body.channels;
  if (!Array.isArray(ids) || !ids.length || ids.some(id => !relayChannel(id)) || new Set(ids).size !== ids.length) {
    throw new Error("Select distinct destinations.");
  }
  const input = JSON.stringify({ draft, ids, at: body.at || null });
  const prior = rows<RelayJobRow>(await db.execute(sql`select * from relay_jobs where project_id = ${projectId} and idempotency_key = ${key} limit 1`))[0];
  if (prior) {
    const priorInput = (prior.content_snapshot as { input?: string }).input;
    if (priorInput !== input) throw new Error("Idempotency key used for different content.");
    return loadBatch(projectId, prior);
  }
  const when = body.at ? Date.parse(body.at) : Date.now();
  if (!Number.isFinite(when) || (body.at && when <= Date.now())) throw new Error("Schedule must be in the future.");

  const accounts = await listRelayAccounts(projectId);
  const connected: Record<string, boolean> = {};
  for (const a of accounts) connected[a.provider] = a.status === "connected";
  // Simulation mode: every destination is treated as a demo account so the
  // composer/queue can be exercised without provider credentials.
  for (const id of ids) connected[id] = true;
  const checks = relayChecks(draft, ids as string[], connected, body.tiktokTicket, projectId);
  if (checks.some(c => c.errors.length)) {
    throw new Error(checks.filter(c => c.errors.length).map(c => `${relayChannel(String(c.id))?.name ?? c.id}: ${c.errors.join(" ")}`).join(" | "));
  }

  const jobId = randomUUID();
  const status = body.at ? "scheduled" : "simulated";
  const snapshot = {
    input,
    draft,
    channels: ids,
    at: body.at ?? null,
    jobs: checks.map(c => ({
      channel: c.id,
      account: { id: `demo-${c.id}`, name: `Demo ${relayChannel(String(c.id))?.name ?? c.id} account`, mode: "simulation" },
      payload: c.payload,
      caption: draft.variants?.[c.id]?.caption ?? draft.caption ?? "",
      dueAt: new Date(when).toISOString(),
    })),
  };
  const created = await db.transaction(async tx => {
    const r = await tx.execute(sql`insert into relay_jobs (id, project_id, mode, status, content_snapshot, idempotency_key, created_by)
      values (${jobId}, ${projectId}, 'simulation', ${status}, ${JSON.stringify(snapshot)}::jsonb, ${key}, ${userId})
      on conflict (project_id, idempotency_key) do nothing returning *`);
    const inserted = rows<RelayJobRow>(r)[0];
    if (!inserted) return null;
    for (const c of checks) {
      const simulated = status === "simulated";
      const receipt = simulated ? { simulated: true, message: "Simulated provider accepted content; nothing posted externally." } : null;
      await tx.execute(sql`insert into relay_job_destinations (job_id, project_id, provider, provider_account_id, status, provider_receipt, provider_post_id)
        values (${jobId}, ${projectId}, ${c.id}, ${`demo-${c.id}`}, ${simulated ? "simulated" : "scheduled"}, ${receipt ? JSON.stringify(receipt) : null}::jsonb, ${simulated ? `demo:${jobId}:${c.id}` : null})`);
    }
    await tx.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${jobId}, 'job.created', ${JSON.stringify({ mode: "simulation", channels: ids })}::jsonb)`);
    // Queue owns an immutable copy; clear the draft only if the revision matches.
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
  return loadBatch(projectId, created);
}

export async function getRelayDestination(projectId: number, destinationId: number) {
  return rows<RelayDestination>(await db.execute(sql`select * from relay_job_destinations where id = ${destinationId} and project_id = ${projectId} limit 1`))[0] ?? null;
}

export async function retryRelayJob(projectId: number, destinationId: number) {
  const dest = await getRelayDestination(projectId, destinationId);
  if (!dest) throw new Error("Job not found.");
  if (dest.status !== "failed") throw new Error("Only failed jobs can be retried.");
  await db.execute(sql`update relay_job_destinations set status = 'simulated', error_code = null, error_message = null,
    provider_receipt = ${JSON.stringify({ simulated: true, message: "Simulated retry accepted; nothing posted externally." })}::jsonb,
    provider_post_id = ${`demo:${dest.job_id}:${dest.provider}`}, updated_at = now() where id = ${destinationId} and project_id = ${projectId}`);
  await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${dest.job_id}, 'job.retried', ${JSON.stringify({ provider: dest.provider })}::jsonb)`);
  return getRelayDestination(projectId, destinationId);
}

export async function cancelRelayJob(projectId: number, destinationId: number) {
  const dest = await getRelayDestination(projectId, destinationId);
  if (!dest) throw new Error("Job not found.");
  if (!["queued", "scheduled"].includes(dest.status)) throw new Error("Only pending jobs can be canceled.");
  await db.execute(sql`update relay_job_destinations set status = 'canceled', updated_at = now() where id = ${destinationId} and project_id = ${projectId}`);
  await db.execute(sql`insert into relay_events (project_id, job_id, event_type, payload) values (${projectId}, ${dest.job_id}, 'job.canceled', ${JSON.stringify({ provider: dest.provider })}::jsonb)`);
  return getRelayDestination(projectId, destinationId);
}

export async function relayState(projectId: number, options: { livePublish: boolean; enabled: boolean }) {
  const [draftRow, assets, accounts, batches] = await Promise.all([
    getRelayDraft(projectId),
    listRelayAssets(projectId),
    listRelayAccounts(projectId),
    listRelayBatches(projectId),
  ]);
  const accountsMap: Record<string, unknown> = {};
  for (const a of accounts) {
    accountsMap[a.provider] = { id: a.provider_account_id, name: a.display_name ?? a.provider, mode: "live", ...a.account_metadata };
  }
  return {
    buildVersion: RELAY_BUILD_VERSION,
    mode: options.livePublish ? "live" : "simulation",
    livePublish: options.livePublish,
    livePublishConfigured: options.livePublish,
    enabled: options.enabled,
    channels: CHANNELS,
    accounts: accountsMap,
    draft: draftRow.draft,
    draftRevision: draftRow.revision,
    batches,
    assets,
    providerConfig: {},
    choices: {},
    publicMedia: false,
  };
}

export { CHANNELS, validate, route };
