/**
 * Relay v0.2.12 backend adapter integration tests (simulation mode).
 * Real Postgres + real authz middleware; only auth identity, object storage and
 * provider network are stubbed. No paid or live provider calls are made.
 */
import { describe, it, expect, afterAll, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, usersTable, projectsTable } from "@workspace/db";

const { USER_A, USER_B } = vi.hoisted(() => ({ USER_A: "__relay_user_a__", USER_B: "__relay_user_b__" }));
let currentUser = USER_A;

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: () => ({ userId: currentUser, sessionClaims: null }),
  supabaseAuthMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const assetStore = new Map<string, Buffer>();
vi.mock("../lib/relay/mediaBridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/relay/mediaBridge.js")>();
  return {
    ...actual,
    saveRelayAssetBytes: async (projectId: number, assetId: string, bytes: Buffer) => { assetStore.set(`${projectId}/${assetId}`, bytes); },
    readRelayAssetBytes: async (projectId: number, assetId: string) => assetStore.get(`${projectId}/${assetId}`) ?? Buffer.alloc(0),
  };
});

const { default: relayRouter, relayMediaRouter } = await import("../routes/relay.js");
const { dispatchJob } = await import("../lib/relay/live.js");
const { signRelayMedia } = await import("../lib/relay/mediaBridge.js");

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", relayMediaRouter);
app.use("/api", relayRouter);

const createdUsers: string[] = [];
async function makeUserAndProject(id: string, name: string) {
  await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "agency", subscriptionStatus: "active" });
  createdUsers.push(id);
  const [p] = await db.insert(projectsTable).values({ name, ownerId: id, status: "active", plan: "agency" }).returning();
  return p!.id;
}
let projectA = 0;
let projectB = 0;

beforeEach(async () => {
  process.env.RELAY_PUBLISHING_ENABLED = "true";
  process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(64);
  process.env.RELAY_YOUTUBE_TESTER_IDS = `${USER_A},${USER_B}`;
  delete process.env.RELAY_YOUTUBE_PUBLIC_ENABLED;
  currentUser = USER_A;
  if (!projectA) {
    projectA = await makeUserAndProject(USER_A, "Relay Project A");
    projectB = await makeUserAndProject(USER_B, "Relay Project B");
  }
});
afterAll(async () => {
  for (const id of createdUsers) {
    await db.execute(sql`delete from relay_accounts where project_id in (select id from projects where owner_id = ${id})`);
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
  delete process.env.RELAY_PUBLISHING_ENABLED;
  delete process.env.RELAY_YOUTUBE_TESTER_IDS;
});

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(16)]);

describe("Relay backend gate and state", () => {
  it("is hidden (404) when the feature flag is off", async () => {
    delete process.env.RELAY_PUBLISHING_ENABLED;
    const res = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(res.status).toBe(404);
  });

  it("returns simulation state with all five channels and no secrets", async () => {
    const res = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe("simulation");
    expect(res.body.livePublish).toBe(false);
    expect(Object.keys(res.body.channels).sort()).toEqual(["facebook", "instagram", "linkedin", "tiktok", "youtube"]);
    expect(JSON.stringify(res.body)).not.toMatch(/encrypted_tokens|access_token|client_secret/i);
  });
});

describe("Relay drafts, checks and assets", () => {
  it("saves, restores and validates a draft (persists across requests)", async () => {
    const draft = { caption: "Launch day for Acme", variants: { linkedin: { caption: "LinkedIn version" } } };
    const saved = await request(app).post(`/api/projects/${projectA}/relay/draft`).send(draft);
    expect(saved.status).toBe(200);
    expect(saved.body.draftRevision).toBeGreaterThan(0);
    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.body.draft.caption).toBe("Launch day for Acme");
    expect(state.body.draft.variants.linkedin.caption).toBe("LinkedIn version");

    const check = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["linkedin", "instagram"] });
    expect(check.status).toBe(200);
    const byId = Object.fromEntries(check.body.map((c: { id: string }) => [c.id, c]));
    expect(byId.linkedin.errors).toEqual([]);
    expect(byId.instagram.errors.length).toBeGreaterThan(0); // Instagram requires media
  });

  it("uploads a verified asset, serves it only to the owning project, and rejects derived copies of non-images", async () => {
    const up = await request(app)
      .post(`/api/projects/${projectA}/relay/asset?name=photo.png`)
      .set("Content-Type", "application/octet-stream")
      .send(PNG);
    expect(up.status).toBe(201);
    expect(up.body.mime).toBe("image/png");
    expect(up.body.kind).toBe("image");

    // Forged content is rejected
    const bad = await request(app)
      .post(`/api/projects/${projectA}/relay/asset?name=fake.png`)
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("not an image"));
    expect(bad.status).toBe(400);

    // Owner can download; other tenant gets 404
    const own = await request(app).get(`/api/projects/${projectA}/relay/assets/${up.body.id}`).buffer(true);
    expect(own.status).toBe(200);
    expect(Buffer.from(own.body).equals(PNG)).toBe(true);
    currentUser = USER_B;
    const other = await request(app).get(`/api/projects/${projectA}/relay/assets/${up.body.id}`);
    expect(other.status).toBe(404);
    currentUser = USER_A;
  });
});

describe("Relay simulation publishing, idempotency, retry and cancel", () => {
  const validTextDraft = { caption: "Big news from Acme", variants: {} };

  it("publishes a confirmed multi-destination batch in simulation mode and is idempotent", async () => {
    const body = { draft: validTextDraft, channels: ["linkedin", "facebook"], key: "idem-1", confirmed: true, draftRevision: 99999 };
    const first = await request(app).post(`/api/projects/${projectA}/relay/publish`).send(body);
    expect(first.status).toBe(201);
    expect(first.body.jobs.length).toBe(2);
    for (const j of first.body.jobs) {
      expect(j.status).toBe("simulated");
      expect(j.externalId).toMatch(/^demo:/);
    }
    // Same key + same content → same batch (no duplicate)
    const again = await request(app).post(`/api/projects/${projectA}/relay/publish`).send(body);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    // Same key + different content → rejected
    const changed = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ ...body, draft: { caption: "Different", variants: {} } });
    expect(changed.status).toBe(400);

    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.body.batches.some((b: { id: string }) => b.id === first.body.id)).toBe(true);
  });

  it("requires explicit confirmation and refuses live publishing", async () => {
    const unconfirmed = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft: validTextDraft, channels: ["linkedin"], key: "idem-2" });
    expect(unconfirmed.status).toBe(400);
    const live = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft: validTextDraft, channels: ["linkedin"], key: "idem-3", confirmed: true, confirmLive: true });
    expect(live.status).toBe(409);
  });

  it("schedules future jobs and cancels only pending ones", async () => {
    const at = new Date(Date.now() + 3600_000).toISOString();
    const res = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft: validTextDraft, channels: ["linkedin"], key: "idem-sched", at, confirmed: true });
    expect(res.status).toBe(201);
    const job = res.body.jobs[0];
    expect(job.status).toBe("scheduled");
    const canceled = await request(app).post(`/api/projects/${projectA}/relay/cancel`).send({ id: Number(job.id) });
    expect(canceled.status).toBe(200);
    expect(canceled.body.status).toBe("canceled");
    // Cancel again refused (already terminal)
    const again = await request(app).post(`/api/projects/${projectA}/relay/cancel`).send({ id: Number(job.id) });
    expect(again.status).toBe(400);
  });

  it("retries only failed simulated destinations", async () => {
    const res = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft: validTextDraft, channels: ["facebook"], key: "idem-retry", confirmed: true });
    const destId = Number(res.body.jobs[0].id);
    // Retrying a succeeded destination is refused
    const refuse = await request(app).post(`/api/projects/${projectA}/relay/retry`).send({ id: destId });
    expect(refuse.status).toBe(400);
    await db.execute(sql`update relay_job_destinations set status = 'failed', error_message = 'Simulated transient provider failure.' where id = ${destId}`);
    const retried = await request(app).post(`/api/projects/${projectA}/relay/retry`).send({ id: destId });
    expect(retried.status).toBe(200);
    expect(retried.body.status).toBe("simulated");
  });

  it("isolates tenants: another user cannot touch this project's relay routes", async () => {
    currentUser = USER_B;
    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.status).toBe(404);
    const draft = await request(app).post(`/api/projects/${projectA}/relay/draft`).send({ caption: "hijack", variants: {} });
    expect(draft.status).toBe(404);
    const publish = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft: validTextDraft, channels: ["linkedin"], key: "hijack", confirmed: true });
    expect(publish.status).toBe(404);
    currentUser = USER_A;
  });
});

describe("Relay disconnect and signed media", () => {
  it("disconnects a connected account for the owning project only", async () => {
    await db.execute(sql`insert into relay_accounts (project_id, provider, provider_account_id, display_name)
      values (${projectB}, 'linkedin', 'acc-b', 'B LinkedIn')`);
    currentUser = USER_A;
    // A cannot disconnect B's account (B's project is unreachable)
    const wrongTenant = await request(app).post(`/api/projects/${projectB}/relay/disconnect`).send({ id: "linkedin" });
    expect(wrongTenant.status).toBe(404);
    currentUser = USER_B;
    const ok = await request(app).post(`/api/projects/${projectB}/relay/disconnect`).send({ id: "linkedin" });
    expect(ok.status).toBe(200);
    const state = await request(app).get(`/api/projects/${projectB}/relay/state`);
    expect(state.body.accounts.linkedin).toBeUndefined();
  });

  it("serves signed provider media only with a valid unexpired tenant-bound signature", async () => {
    currentUser = USER_A;
    const up = await request(app).post(`/api/projects/${projectA}/relay/asset?name=photo.png`).set("Content-Type", "application/octet-stream").send(PNG);
    const assetId = up.body.id as string;
    const expiry = Math.floor(Date.now() / 1000) + 600;
    const goodSig = signRelayMedia(assetId, projectA, expiry, "png");
    const good = await request(app).get(`/api/relay/media/${assetId}/${expiry}/${goodSig}.png`);
    expect(good.status).toBe(200);
    // Signature for a different project must not work
    const wrongTenantSig = signRelayMedia(assetId, projectB, expiry, "png");
    const wrongTenant = await request(app).get(`/api/relay/media/${assetId}/${expiry}/${wrongTenantSig}.png`);
    expect(wrongTenant.status).toBe(404);
    // Expired signature is rejected
    const past = Math.floor(Date.now() / 1000) - 10;
    const expiredSig = signRelayMedia(assetId, projectA, past, "png");
    const expired = await request(app).get(`/api/relay/media/${assetId}/${past}/${expiredSig}.png`);
    expect(expired.status).toBe(404);
    // Tampered extension is rejected
    const badExt = await request(app).get(`/api/relay/media/${assetId}/${expiry}/${goodSig}.jpg`);
    expect(badExt.status).toBe(404);
  });
});

describe("YouTube temporary public-access restriction", () => {
  it("shows Coming soon state to ordinary customers and blocks direct API use", async () => {
    delete process.env.RELAY_YOUTUBE_PUBLIC_ENABLED;
    delete process.env.RELAY_YOUTUBE_TESTER_IDS;
    currentUser = USER_A;

    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.status).toBe(200);
    expect(state.body.youtubeAccess).toEqual({ publicEnabled: false, tester: false, allowed: false });
    // Channel metadata still exists for compatibility; only access is restricted.
    expect(state.body.channels.youtube).toBeTruthy();

    const draft = { caption: "Customer YouTube attempt", variants: {} };
    const check = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["youtube"] });
    expect(check.status).toBe(403);
    expect(check.body.error).toBe("YouTube is coming soon.");

    const publish = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft, channels: ["youtube"], confirmed: true, key: "yt-blocked-customer" });
    expect(publish.status).toBe(403);
    expect(publish.body.error).toBe("YouTube is coming soon.");

    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "youtube" });
    expect(start.status).toBe(403);
    expect(start.body.error).toBe("YouTube is coming soon.");

    const connect = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "youtube" });
    expect(connect.status).toBe(403);
    expect(connect.body.error).toBe("YouTube is coming soon.");

    const choices = await request(app).post(`/api/projects/${projectA}/relay/oauth/choices`).send({ id: "youtube", select: "abc" });
    expect(choices.status).toBe(403);
    const select = await request(app).post(`/api/projects/${projectA}/relay/oauth/select`).send({ id: "youtube", accountId: "UC-1", select: "abc" });
    expect(select.status).toBe(403);

    // Other platforms remain fully actionable for the same customer.
    const fbCheck = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["linkedin", "instagram", "facebook"] });
    expect(fbCheck.status).toBe(200);
    expect(Array.isArray(fbCheck.body)).toBe(true);
  });

  it("keeps full YouTube access for designated internal testers", async () => {
    process.env.RELAY_YOUTUBE_PUBLIC_ENABLED = "false";
    process.env.RELAY_YOUTUBE_TESTER_IDS = USER_A;
    currentUser = USER_A;

    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.body.youtubeAccess).toEqual({ publicEnabled: false, tester: true, allowed: true });

    const draft = { caption: "Tester YouTube attempt", variants: {} };
    const check = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["youtube"] });
    expect(check.status).toBe(200);

    const connect = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "youtube" });
    expect(connect.status).toBe(201);
    const afterConnect = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(afterConnect.body.accounts.youtube).toBeTruthy();
  });

  it("fails queued YouTube live jobs for ordinary customers without calling the provider", async () => {
    process.env.RELAY_YOUTUBE_PUBLIC_ENABLED = "false";
    process.env.RELAY_YOUTUBE_TESTER_IDS = "";
    const jobId = randomUUID();
    await db.execute(sql`insert into relay_jobs (id, project_id, mode, status, content_snapshot, idempotency_key, created_by)
      values (${jobId}, ${projectA}, 'live', 'queued', ${JSON.stringify({ jobs: [{ channel: "youtube", payload: { title: "t" } }] })}::jsonb, ${`queued-${jobId}`}, ${USER_A})`);
    await db.execute(sql`insert into relay_job_destinations (job_id, project_id, provider, provider_account_id, status)
      values (${jobId}, ${projectA}, 'youtube', 'UC-existing', 'queued')`);
    await dispatchJob(projectA, jobId);
    const dest = (await db.execute(sql`select status, error_code, error_message from relay_job_destinations where job_id = ${jobId}`)) as unknown as { rows: Array<{ status: string; error_code: string | null; error_message: string | null }> };
    expect(dest.rows[0]).toEqual({ status: "failed", error_code: "youtube_coming_soon", error_message: "YouTube is coming soon." });
    const job = (await db.execute(sql`select status from relay_jobs where id = ${jobId}`)) as unknown as { rows: Array<{ status: string }> };
    expect(job.rows[0]!.status).toBe("failed");
  });

  it("restoring the public flag makes YouTube available to ordinary customers again", async () => {
    process.env.RELAY_YOUTUBE_PUBLIC_ENABLED = "true";
    delete process.env.RELAY_YOUTUBE_TESTER_IDS;
    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.body.youtubeAccess).toEqual({ publicEnabled: true, tester: false, allowed: true });
  });
});
