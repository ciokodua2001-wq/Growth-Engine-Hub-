import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import express from "express";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, videosTable, assetsTable, socialPostsTable, adCreativesTable } from "@workspace/db";
import { refreshSignedObjectURL, signObjectURL } from "../lib/objectStorage.js";
import { requireProjectOwnershipParam } from "../lib/authz.js";
import { getAuth } from "../lib/supabaseAuth.js";
import { isRelayPublishingEnabled, isRelayLivePublishEnabled, canUseYoutube, isYoutubePublicEnabled, isYoutubeTester } from "../lib/relayFeature.js";
import { identifyUpload } from "../lib/relay/media-types.js";
import { mp4Duration } from "../lib/relay/media.js";
import {
  CHANNELS, RELAY_PROVIDERS, relayChannel, type RelayProvider,
  relayState, saveRelayDraft, cleanRelayDraft, relayChecks, publishRelaySimulation,
  listRelayAccounts, deleteRelayAccount, getRelayAssetRow, insertRelayAsset, listRelayAssets,
  retryRelayJob, cancelRelayJob,
} from "../lib/relay/store.js";
import { refreshTikTokCreator } from "../lib/relay/tiktok.js";
import { simulateRelayConnect } from "../lib/relay/oauth.js";
import { publishRelayLive, retryRelayLiveDestination, relayDestinationIsLive, refreshProcessingDestinations } from "../lib/relay/live.js";
import { saveRelayAssetBytes, readRelayAssetBytes, verifyRelayMediaSignature, relayMediaPath } from "../lib/relay/mediaBridge.js";
import {
  beginRelayOAuth, handleRelayOAuthCallback, listRelayOAuthSelection, selectRelayOAuthDestination,
  relayPublicProviderConfig, relayAppOrigin,
} from "../lib/relay/oauth.js";

const router: IRouter = Router();
router.param("projectId", requireProjectOwnershipParam());

/** Relay is off unless explicitly enabled for this user (DEV tester allowlist). */
function requireRelayEnabled(req: Request, res: Response, next: NextFunction): void {
  const userId = getAuth(req).userId;
  if (!userId) { res.status(401).json({ error: "Sign in to use the Publishing Hub." }); return; }
  if (!isRelayPublishingEnabled(userId)) { res.status(404).json({ error: "Not found" }); return; }
  next();
}
router.use("/projects/:projectId/relay", requireRelayEnabled);
router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });

function fail(res: Response, err: unknown, status = 400): void {
  const message = err instanceof Error ? err.message : "Request failed";
  res.status(status).json({ error: message });
}

function projectIdOf(req: Request): number {
  return Number(req.params.projectId);
}

function denyYoutubeIfBlocked(req: Request, res: Response, provider: string): boolean {
  if (provider !== "youtube" || canUseYoutube(getAuth(req).userId)) return false;
  res.status(403).json({ error: "YouTube is coming soon." });
  return true;
}

function includesYoutube(channels: unknown): boolean {
  return Array.isArray(channels) && channels.includes("youtube");
}

/** GET /api/projects/:projectId/relay/state */
router.get("/projects/:projectId/relay/state", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId;
    await refreshProcessingDestinations(projectIdOf(req));
    const state = await relayState(projectIdOf(req), {
      livePublish: isRelayLivePublishEnabled(),
      enabled: !!userId,
    });
    res.json({
      ...state,
      youtubeAccess: { publicEnabled: isYoutubePublicEnabled(), tester: isYoutubeTester(userId), allowed: canUseYoutube(userId) },
      providerConfig: relayPublicProviderConfig(),
    });
  } catch (err) { fail(res, err, 500); }
});

/** POST /api/projects/:projectId/relay/draft */
router.post("/projects/:projectId/relay/draft", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    const saved = await saveRelayDraft(projectIdOf(req), userId, req.body);
    res.json(saved);
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/asset?name=&derivedFrom= (raw binary body, <=100 MB) */
router.post(
  "/projects/:projectId/relay/asset",
  express.raw({ type: () => true, limit: "100mb" }),
  async (req, res): Promise<void> => {
    try {
      const projectId = projectIdOf(req);
      const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!bytes.length) { res.status(400).json({ error: "Upload media first." }); return; }
      const identified = identifyUpload(bytes, req.headers["content-type"], String(req.query.name ?? ""));
      const id = randomUUID();
      const duration = identified.mime === "video/mp4" ? mp4Duration(bytes) : null;
      const sourceId = typeof req.query.derivedFrom === "string" ? req.query.derivedFrom : null;
      let source = null;
      if (sourceId) {
        const sourceRow = await getRelayAssetRow(projectId, sourceId);
        if (!sourceRow || sourceRow.kind !== "image" || sourceRow.derived_from || identified.mime !== "image/jpeg") {
          throw new Error("A compatible copy must be a JPEG derived from an existing original image.");
        }
        source = sourceRow.id;
      }
      await saveRelayAssetBytes(projectId, id, bytes, identified.mime);
      const asset = await insertRelayAsset(projectId, {
        id, mime: identified.mime, kind: identified.kind, size: identified.size,
        duration: Number.isFinite(duration) ? duration : null,
        derivedFrom: source,
        storageKey: relayMediaPath(projectId, id),
      });
      if (source) {
        const assets = await listRelayAssets(projectId);
        res.status(201).json({ asset, original: assets[source] ?? null });
        return;
      }
      res.status(201).json({ ...asset, url: `/api/projects/${projectId}/relay/assets/${id}` });
    } catch (err) { fail(res, err); }
  },
);

/** POST /api/projects/:projectId/relay/asset/from-library - copy an Asset Library image/video into Relay media */
router.post("/projects/:projectId/relay/asset/from-library", async (req, res): Promise<void> => {
  try {
    const projectId = projectIdOf(req);
    const sourceModule = String(req.body?.sourceModule ?? "");
    const id = Number(req.body?.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Choose an image or video from the Asset Library.");
    let sourceUrl: string | null | undefined = null;
    let title = "asset";
    if (sourceModule === "videos") {
      const [row] = await db.select().from(videosTable).where(and(eq(videosTable.id, id), eq(videosTable.projectId, projectId)));
      sourceUrl = row?.videoUrl; title = row?.title || `video-${id}`;
    } else if (sourceModule === "assets") {
      const [row] = await db.select().from(assetsTable).where(and(eq(assetsTable.id, id), eq(assetsTable.projectId, projectId)));
      sourceUrl = row?.url; title = row?.name || `asset-${id}`;
    } else if (sourceModule === "social") {
      const [row] = await db.select().from(socialPostsTable).where(and(eq(socialPostsTable.id, id), eq(socialPostsTable.projectId, projectId)));
      sourceUrl = row?.imageUrl; title = `social-${id}`;
    } else if (sourceModule === "ads") {
      const [row] = await db.select().from(adCreativesTable).where(and(eq(adCreativesTable.id, id), eq(adCreativesTable.projectId, projectId)));
      sourceUrl = row?.imageUrl; title = row?.headline || `ad-${id}`;
    } else {
      throw new Error("That Asset Library item cannot be attached.");
    }
    if (!sourceUrl) throw new Error("That Asset Library item has no downloadable image or video.");
    let fetchUrl: string;
    if (sourceUrl.startsWith("grok-object://")) {
      // Rendered videos persist stable object references instead of HTTP URLs.
      const ref = sourceUrl.slice("grok-object://".length);
      const slash = ref.indexOf("/");
      if (slash <= 0) throw new Error("Stored video reference is invalid.");
      const bucketName = decodeURIComponent(ref.slice(0, slash));
      const objectName = ref.slice(slash + 1).split("/").map(decodeURIComponent).join("/");
      if (!bucketName || !objectName) throw new Error("Stored video reference is invalid.");
      fetchUrl = await signObjectURL({ bucketName, objectName, method: "GET", ttlSec: 300 });
    } else if (sourceUrl.startsWith("http")) {
      try { fetchUrl = await refreshSignedObjectURL(sourceUrl); } catch { fetchUrl = sourceUrl; }
    } else {
      throw new Error("Unsupported Asset Library media URL.");
    }
    const url = new URL(fetchUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Unsupported Asset Library media URL.");
    const upstream = await fetch(url.href, { redirect: "follow", signal: AbortSignal.timeout(90000) });
    if (!upstream.ok) throw new Error(`Could not download that Asset Library item (HTTP ${upstream.status}).`);
    const declaredLength = Number(upstream.headers.get("content-length") ?? 0);
    if (declaredLength > 100 * 1024 * 1024) throw new Error("Asset Library media must be 100 MB or smaller.");
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (!bytes.length) throw new Error("That Asset Library item is empty.");
    if (bytes.length > 100 * 1024 * 1024) throw new Error("Asset Library media must be 100 MB or smaller.");
    const identified = identifyUpload(bytes, upstream.headers.get("content-type") ?? "", title);
    const assetId = randomUUID();
    const duration = identified.mime === "video/mp4" ? mp4Duration(bytes) : null;
    await saveRelayAssetBytes(projectId, assetId, bytes, identified.mime);
    const asset = await insertRelayAsset(projectId, {
      id: assetId, mime: identified.mime, kind: identified.kind, size: identified.size,
      duration: Number.isFinite(duration) ? duration : null,
      derivedFrom: null, storageKey: relayMediaPath(projectId, assetId),
    });
    res.status(201).json({ ...asset, name: identified.name, url: `/api/projects/${projectId}/relay/assets/${assetId}` });
  } catch (err) { fail(res, err); }
});

/** GET/HEAD /api/projects/:projectId/relay/assets/:assetId - authenticated, tenant-owned bytes */
router.get("/projects/:projectId/relay/assets/:assetId", async (req, res): Promise<void> => {
  try {
    const projectId = projectIdOf(req);
    const row = await getRelayAssetRow(projectId, String(req.params.assetId));
    if (!row) { res.status(404).json({ error: "Not found" }); return; }
    const bytes = await readRelayAssetBytes(projectId, row.id);
    res.setHeader("Content-Type", row.mime);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Length", String(bytes.length));
    if (req.method === "HEAD") { res.end(); return; }
    res.end(bytes);
  } catch (err) { fail(res, err, 404); }
});

/** POST /api/projects/:projectId/relay/check */
router.post("/projects/:projectId/relay/check", async (req, res): Promise<void> => {
  try {
    const projectId = projectIdOf(req);
    const draft = await cleanRelayDraft(projectId, req.body?.draft);
    if (includesYoutube(req.body?.channels) && denyYoutubeIfBlocked(req, res, "youtube")) return;
    const ids = Array.isArray(req.body?.channels) ? req.body.channels.filter((id: string) => !!relayChannel(id)) : [];
    const accounts = await listRelayAccounts(projectId);
    const connected: Record<string, boolean> = {};
    const liveOnly = isRelayLivePublishEnabled();
    for (const a of accounts) connected[a.provider] = a.status === "connected" && (!liveOnly || (a.account_metadata as { mode?: string } | null)?.mode !== "simulation");
    // In live mode only real connected accounts count; simulation previews all destinations.
    if (!isRelayLivePublishEnabled()) for (const id of ids) connected[id] = true;
    res.json(relayChecks(draft, ids, connected, typeof req.body?.tiktokTicket === "string" ? req.body.tiktokTicket : undefined, projectId));
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/publish - live when RELAY_LIVE_PUBLISH is enabled, otherwise simulation. */
router.post("/projects/:projectId/relay/publish", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    if (includesYoutube(req.body?.channels) && denyYoutubeIfBlocked(req, res, "youtube")) return;
    if (isRelayLivePublishEnabled()) {
      const batch = await publishRelayLive(projectIdOf(req), userId, req.body ?? {});
      res.status(201).json(batch);
      return;
    }
    if (req.body?.confirmLive === true) {
      res.status(409).json({ error: "Live publishing is not enabled. Simulation mode only." });
      return;
    }
    const batch = await publishRelaySimulation(projectIdOf(req), userId, req.body ?? {});
    res.status(201).json(batch);
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/oauth/start - returns provider authorization URL */
router.post("/projects/:projectId/relay/oauth/start", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    const provider = String(req.body?.id ?? "");
    if (denyYoutubeIfBlocked(req, res, provider)) return;
    const result = await beginRelayOAuth(projectIdOf(req), userId, provider);
    res.json(result);
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/oauth/connect - simulation-only connect/reconnect when provider creds are absent */
router.post("/projects/:projectId/relay/oauth/connect", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    const provider = String(req.body?.id ?? "") as RelayProvider;
    if (denyYoutubeIfBlocked(req, res, provider)) return;
    const account = await simulateRelayConnect(projectIdOf(req), provider, userId);
    res.status(201).json(account);
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/oauth/choices - list pending destination candidates */
router.post("/projects/:projectId/relay/oauth/choices", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    const provider = String(req.body?.id ?? "");
    if (denyYoutubeIfBlocked(req, res, provider)) return;
    const choices = await listRelayOAuthSelection(projectIdOf(req), userId, provider, String(req.body?.select ?? ""));
    res.json({ choices });
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/oauth/select - bind an exact destination account */
router.post("/projects/:projectId/relay/oauth/select", async (req, res): Promise<void> => {
  try {
    const userId = getAuth(req).userId!;
    const provider = String(req.body?.id ?? "");
    if (denyYoutubeIfBlocked(req, res, provider)) return;
    const account = await selectRelayOAuthDestination(projectIdOf(req), userId, provider, String(req.body?.accountId ?? ""), String(req.body?.select ?? ""));
    res.json(account);
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/tiktok/creator - load creator identity, privacy options and a short-lived publish ticket */
router.post("/projects/:projectId/relay/tiktok/creator", async (req, res): Promise<void> => {
  try {
    res.json(await refreshTikTokCreator(projectIdOf(req)));
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/retry */
router.post("/projects/:projectId/relay/retry", async (req, res): Promise<void> => {
  try {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) { res.status(400).json({ error: "Job not found." }); return; }
    const destResult = await db.execute(sql`select provider from relay_job_destinations where id = ${id} and project_id = ${projectIdOf(req)} limit 1`);
    const destProvider = ((destResult as unknown as { rows?: Array<{ provider: string }> }).rows ?? [])[0]?.provider ?? "";
    if (denyYoutubeIfBlocked(req, res, destProvider)) return;
    if (await relayDestinationIsLive(projectIdOf(req), id)) {
      res.json(await retryRelayLiveDestination(projectIdOf(req), id));
      return;
    }
    res.json(await retryRelayJob(projectIdOf(req), id));
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/cancel */
router.post("/projects/:projectId/relay/cancel", async (req, res): Promise<void> => {
  try {
    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) { res.status(400).json({ error: "Job not found." }); return; }
    res.json(await cancelRelayJob(projectIdOf(req), id));
  } catch (err) { fail(res, err); }
});

/** POST /api/projects/:projectId/relay/disconnect */
router.post("/projects/:projectId/relay/disconnect", async (req, res): Promise<void> => {
  try {
    const provider = String(req.body?.id ?? "") as RelayProvider;
    if (!RELAY_PROVIDERS.includes(provider)) { res.status(400).json({ error: "Unknown destination." }); return; }
    await deleteRelayAccount(projectIdOf(req), provider);
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

/**
 * Public, signed media route for providers (no session): signature binds asset,
 * owning project, expiry and extension. Mounted at /api/relay/media/...
 */
export const relayMediaRouter: IRouter = Router();
/** Public OAuth callback: state resolves the authoritative project/user server-side. */
relayMediaRouter.get("/relay/oauth/callback/:provider", async (req, res): Promise<void> => {
  let origin: string;
  try { origin = relayAppOrigin(); } catch { res.status(500).json({ error: "OAuth callback origin is not configured." }); return; }
  try {
    const result = await handleRelayOAuthCallback(String(req.params.provider), new URLSearchParams(req.originalUrl.split("?")[1] ?? ""));
    res.setHeader("Cache-Control", "no-store");
    const target = result.path.startsWith("/projects?") ? `${origin}${result.path}` : `${origin}${result.path}`;
    res.redirect(303, target);
  } catch {
    res.redirect(303, `${origin}/projects?oauth=failed&reason=state`);
  }
});

const serveSignedRelayMedia = async (req: Request, res: Response): Promise<void> => {
  try {
    const assetId = String(req.params.assetId);
    const expiry = Number(req.params.expiry);
    const signed = String(req.params.signed);
    const dot = signed.lastIndexOf(".");
    if (dot <= 0) { res.status(404).json({ error: "Media link invalid or expired." }); return; }
    const signature = signed.slice(0, dot);
    const ext = signed.slice(dot + 1);
    if (!/^[a-z0-9]{2,5}$/i.test(ext) || !/^[0-9a-f]{64}$/.test(signature)) {
      res.status(404).json({ error: "Media link invalid or expired." }); return;
    }
    // Resolve the owning project from metadata, then verify the signed tenant.
    const { db } = await import("@workspace/db");
    const { sql } = await import("drizzle-orm");
    const result = await db.execute(sql`select project_id, mime from relay_assets where id = ${assetId} limit 1`);
    const row = ((result as unknown as { rows?: Array<{ project_id: number; mime: string }> }).rows ?? [])[0];
    if (!row || !verifyRelayMediaSignature(assetId, row.project_id, expiry, ext, signature)) {
      res.status(404).json({ error: "Media link invalid or expired." }); return;
    }
    const bytes = await readRelayAssetBytes(row.project_id, assetId);
    res.setHeader("Content-Type", row.mime);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Length", String(bytes.length));
    if (req.method === "HEAD") { res.end(); return; }
    res.end(bytes);
  } catch {
    res.status(404).json({ error: "Media link invalid or expired." });
  }
};
relayMediaRouter.get("/relay/media/:assetId/:expiry/:signed", serveSignedRelayMedia);
relayMediaRouter.head("/relay/media/:assetId/:expiry/:signed", serveSignedRelayMedia);

export default router;
