/**
 * Relay v0.2.12 OAuth slice integration tests.
 * Real Postgres, real token encryption (TOKEN_ENCRYPTION_KEY), real authz;
 * provider network calls are stubbed via global fetch. No live provider calls.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { db, usersTable, projectsTable } from "@workspace/db";
import { decryptToken } from "../lib/tokenCrypto.js";

const { USER_A, USER_B } = vi.hoisted(() => ({ USER_A: "__relay_oauth_user_a__", USER_B: "__relay_oauth_user_b__" }));
let currentUser = USER_A;

const assetStore = new Map<string, Buffer>();
vi.mock("../lib/relay/mediaBridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/relay/mediaBridge.js")>();
  return { ...actual,
    saveRelayAssetBytes: async (projectId: number, assetId: string, bytes: Buffer) => { assetStore.set(`${projectId}/${assetId}`, bytes); },
    readRelayAssetBytes: async (projectId: number, assetId: string) => assetStore.get(`${projectId}/${assetId}`) ?? null,
  };
});

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: () => ({ userId: currentUser, sessionClaims: null }),
  supabaseAuthMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { default: relayRouter, relayMediaRouter } = await import("../routes/relay.js");

const app = express();
app.use("/api/projects/:projectId/relay/asset", express.raw({ type: () => true, limit: "110mb" }));
app.use(express.json({ limit: "2mb" }));
app.use("/api", relayMediaRouter);
app.use("/api", relayRouter);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
type FetchHandler = (url: string, init?: RequestInit) => Response | undefined;
let fetchHandler: FetchHandler = () => undefined;
vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const handled = fetchHandler(url, init);
  if (!handled) throw new Error(`Unexpected provider call in test: ${url}`);
  return handled;
});

const createdUsers: string[] = [];
async function makeUserAndProject(id: string, name: string) {
  await db.insert(usersTable).values({ id, email: `${id}@invalid.test`, plan: "agency", subscriptionStatus: "active" });
  createdUsers.push(id);
  const [p] = await db.insert(projectsTable).values({ name, ownerId: id, status: "active", plan: "agency" }).returning();
  return p!.id;
}
let projectA = 0;
let projectB = 0;

const PROVIDER_ENV = {
  LINKEDIN_CLIENT_ID: "li-client", LINKEDIN_CLIENT_SECRET: "li-secret",
  YOUTUBE_CLIENT_ID: "yt-client", YOUTUBE_CLIENT_SECRET: "yt-secret",
  FACEBOOK_CLIENT_ID: "fb-client", FACEBOOK_CLIENT_SECRET: "fb-secret",
  TIKTOK_CLIENT_ID: "tt-client", TIKTOK_CLIENT_SECRET: "tt-secret",
  INSTAGRAM_CLIENT_ID: "ig-client", INSTAGRAM_CLIENT_SECRET: "ig-secret",
};

beforeEach(async () => {
  Object.assign(process.env, PROVIDER_ENV, {
    RELAY_PUBLISHING_ENABLED: "true",
    RELAY_YOUTUBE_PUBLIC_ENABLED: "false",
    RELAY_YOUTUBE_TESTER_IDS: `${USER_A},${USER_B}`,
    TOKEN_ENCRYPTION_KEY: "b".repeat(64),
    PUBLIC_APP_URL: "https://dev.usegrowthforge.com",
    INSTAGRAM_LOGIN_MODE: "instagram",
  });
  delete process.env.RELAY_CALLBACK_ORIGIN;
  currentUser = USER_A;
  fetchHandler = () => undefined;
  if (!projectA) {
    projectA = await makeUserAndProject(USER_A, "Relay OAuth A");
    projectB = await makeUserAndProject(USER_B, "Relay OAuth B");
  }
  await db.execute(sql`delete from relay_accounts where project_id in (${projectA}, ${projectB})`);
  await db.execute(sql`delete from relay_oauth_states where project_id in (${projectA}, ${projectB})`);
});
afterAll(async () => {
  for (const id of createdUsers) {
    await db.execute(sql`delete from relay_oauth_states where project_id in (select id from projects where owner_id = ${id})`);
    await db.execute(sql`delete from relay_accounts where project_id in (select id from projects where owner_id = ${id})`);
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
  delete process.env.RELAY_PUBLISHING_ENABLED;
  delete process.env.RELAY_YOUTUBE_PUBLIC_ENABLED;
  delete process.env.RELAY_YOUTUBE_TESTER_IDS;
});

async function stateRow(stateId: string) {
  const r = await db.execute(sql`select * from relay_oauth_states where id = ${stateId}`);
  return ((r as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [])[0];
}

describe("Relay OAuth configuration and start", () => {
  it("reports unconfigured providers without leaking credentials and refuses start", async () => {
    delete process.env.TIKTOK_CLIENT_ID; delete process.env.TIKTOK_CLIENT_SECRET;
    const state = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state.status).toBe(200);
    expect(state.body.providerConfig.tiktok.configured).toBe(false);
    expect(state.body.providerConfig.linkedin.configured).toBe(true);
    expect(JSON.stringify(state.body)).not.toMatch(/li-secret|fb-secret|yt-secret|tt-secret|ig-secret/);
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "tiktok" });
    expect(start.status).toBe(400);
  });

  it("starts LinkedIn with exact canonical redirect_uri and a single-use DB state bound to user+project", async () => {
    const res = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "linkedin" });
    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(url.searchParams.get("redirect_uri")).toBe("https://dev.usegrowthforge.com/api/relay/oauth/callback/linkedin");
    expect(url.searchParams.get("scope")).toContain("w_member_social");
    const state = url.searchParams.get("state")!;
    const row = await stateRow(state);
    expect(row.project_id).toBe(projectA);
    expect(row.user_id).toBe(USER_A);
    expect(row.provider).toBe("linkedin");
    expect(row.consumed_at).toBeNull();
  });

  it("uses PKCE S256 for YouTube and keeps the verifier server-side", async () => {
    const res = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "youtube" });
    const url = new URL(res.body.url);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(String(url.searchParams.get("code_challenge")).length).toBeGreaterThan(30);
    const row = await stateRow(url.searchParams.get("state")!);
    expect(String(row.code_verifier).length).toBeGreaterThan(30);
    expect(res.body.url).not.toContain(String(row.code_verifier));
  });
});

describe("Relay OAuth callback", () => {
  it("rejects unknown, replayed, expired and wrong-provider states", async () => {
    const bad = await request(app).get(`/api/relay/oauth/callback/linkedin?state=${"x".repeat(32)}&code=abc`);
    expect(bad.status).toBe(303);
    expect(String(bad.headers.location)).toContain("https://dev.usegrowthforge.com/projects?");
    expect(String(bad.headers.location)).toContain("oauth=failed");

    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "linkedin" });
    const state = new URL(start.body.url).searchParams.get("state")!;
    // Wrong provider for this state
    const wrongProvider = await request(app).get(`/api/relay/oauth/callback/facebook?state=${state}&code=abc`);
    expect(wrongProvider.headers.location).toContain("oauth=failed");
    // Expired
    await db.execute(sql`update relay_oauth_states set expires_at = now() - interval '1 minute' where id = ${state}`);
    const expired = await request(app).get(`/api/relay/oauth/callback/linkedin?state=${state}&code=abc`);
    expect(expired.headers.location).toContain("oauth=failed");
  });

  it("completes LinkedIn OAuth, stores tokens encrypted, and refuses replay", async () => {
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "linkedin" });
    const state = new URL(start.body.url).searchParams.get("state")!;
    fetchHandler = (url) => {
      if (url === "https://www.linkedin.com/oauth/v2/accessToken") return json({ access_token: "li-access-token-xyz", expires_in: 3600, scope: "openid profile w_member_social", refresh_token: "li-refresh" });
      if (url === "https://api.linkedin.com/v2/userinfo") return json({ sub: "li-member-1", name: "Acme Owner" });
      return undefined;
    };
    const cb = await request(app).get(`/api/relay/oauth/callback/linkedin?state=${state}&code=auth-code-1`);
    expect(cb.status).toBe(303);
    expect(cb.headers.location).toBe(`https://dev.usegrowthforge.com/projects/${projectA}/social?provider=linkedin&oauth=ready`);

    const row = (await db.execute(sql`select * from relay_accounts where project_id = ${projectA} and provider = 'linkedin'`)) as unknown as { rows: Array<{ provider_account_id: string; display_name: string; encrypted_tokens: { token: string } }> };
    expect(row.rows.length).toBe(1);
    expect(row.rows[0]!.provider_account_id).toBe("li-member-1");
    expect(row.rows[0]!.encrypted_tokens.token).not.toContain("li-access-token-xyz");
    const decrypted = JSON.parse(decryptToken(row.rows[0]!.encrypted_tokens.token));
    expect(decrypted.token).toBe("li-access-token-xyz");
    expect(decrypted.refreshToken).toBe("li-refresh");

    // State is single-use: replay must fail
    const replay = await request(app).get(`/api/relay/oauth/callback/linkedin?state=${state}&code=auth-code-1`);
    expect(replay.headers.location).toContain("oauth=failed&reason=state");

    // State must not appear in the authenticated state response with tokens
    const st = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(st.body.accounts.linkedin.name).toBe("Acme Owner");
    expect(JSON.stringify(st.body)).not.toContain("li-access-token-xyz");
  });

  it("sends the PKCE verifier on YouTube token exchange and connects the single channel", async () => {
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "youtube" });
    const state = new URL(start.body.url).searchParams.get("state")!;
    const expectedVerifier = String((await stateRow(state)).code_verifier);
    let seenVerifier = "";
    fetchHandler = (url, init) => {
      if (url === "https://oauth2.googleapis.com/token") {
        const body = new URLSearchParams(String(init?.body ?? ""));
        seenVerifier = body.get("code_verifier") ?? "";
        return json({ access_token: "yt-access-token", refresh_token: "yt-refresh", expires_in: 3600, scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly" });
      }
      if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) return json({ items: [{ id: "UC-channel-1", snippet: { title: "Acme Channel" } }] });
      return undefined;
    };
    const cb = await request(app).get(`/api/relay/oauth/callback/youtube?state=${state}&code=yt-code`);
    expect(cb.headers.location).toBe(`https://dev.usegrowthforge.com/projects/${projectA}/social?provider=youtube&oauth=ready`);
    expect(seenVerifier).toBe(expectedVerifier);
    const r = (await db.execute(sql`select provider_account_id, display_name from relay_accounts where project_id = ${projectA} and provider = 'youtube'`)) as unknown as { rows: Array<{ provider_account_id: string; display_name: string }> };
    expect(r.rows[0]).toEqual({ provider_account_id: "UC-channel-1", display_name: "Acme Channel" });
  });

  it("returns a clear no-channel reason when the Google account has no YouTube channel", async () => {
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "youtube" });
    const authUrl = new URL(start.body.url);
    expect(authUrl.searchParams.get("prompt")).toBe("consent select_account");
    const state = authUrl.searchParams.get("state")!;
    fetchHandler = (url) => {
      if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "yt-no-channel", expires_in: 3600 });
      if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) return json({ items: [] });
      return undefined;
    };
    const cb = await request(app).get(`/api/relay/oauth/callback/youtube?state=${state}&code=yt-code`);
    expect(cb.headers.location).toBe(`https://dev.usegrowthforge.com/projects/${projectA}/social?provider=youtube&oauth=failed&reason=no-channel`);
    const r = (await db.execute(sql`select count(*)::int as n from relay_accounts where project_id = ${projectA} and provider = 'youtube'`)) as unknown as { rows: Array<{ n: number }> };
    expect(r.rows[0]!.n).toBe(0);
  });

  it("refuses YouTube OAuth callback when the user is not an authorized tester", async () => {
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "youtube" });
    expect(start.status).toBe(200);
    const state = new URL(start.body.url).searchParams.get("state")!;
    delete process.env.RELAY_YOUTUBE_TESTER_IDS;
    delete process.env.RELAY_YOUTUBE_PUBLIC_ENABLED;
    fetchHandler = () => { throw new Error("provider must not be called for a blocked YouTube callback"); };
    const cb = await request(app).get(`/api/relay/oauth/callback/youtube?state=${state}&code=yt-code`);
    expect(cb.status).toBe(303);
    expect(cb.headers.location).toBe(`https://dev.usegrowthforge.com/projects/${projectA}/social?provider=youtube&oauth=failed&reason=youtube-coming-soon`);
    const r = (await db.execute(sql`select count(*)::int as n from relay_accounts where project_id = ${projectA} and provider = 'youtube'`)) as unknown as { rows: Array<{ n: number }> };
    expect(r.rows[0]!.n).toBe(0);
  });

  it("requires explicit destination selection for Facebook Pages and enforces tenant binding", async () => {
    const start = await request(app).post(`/api/projects/${projectA}/relay/oauth/start`).send({ id: "facebook" });
    const state = new URL(start.body.url).searchParams.get("state")!;
    fetchHandler = (url) => {
      if (url.startsWith("https://graph.facebook.com/v24.0/oauth/access_token") && url.includes("fb_exchange_token")) return json({ access_token: "fb-long-token", expires_in: 5184000 });
      if (url.startsWith("https://graph.facebook.com/v24.0/oauth/access_token")) return json({ access_token: "fb-short-token" });
      if (url.startsWith("https://graph.facebook.com/v24.0/me/permissions")) return json({ data: [
        { permission: "pages_show_list", status: "granted" },
        { permission: "pages_read_engagement", status: "granted" },
        { permission: "pages_manage_posts", status: "granted" },
      ] });
      if (url.startsWith("https://graph.facebook.com/v24.0/me/accounts")) return json({ data: [
        { id: "page-1", name: "Acme Page One", access_token: "page-token-1" },
        { id: "page-2", name: "Acme Page Two", access_token: "page-token-2" },
      ] });
      return undefined;
    };
    const cb = await request(app).get(`/api/relay/oauth/callback/facebook?state=${state}&code=fb-code`);
    expect(cb.headers.location).toContain("oauth=select");
    const select = new URL(cb.headers.location).searchParams.get("select")!;
    // No account yet until selection
    const before = (await db.execute(sql`select count(*)::int as n from relay_accounts where project_id = ${projectA} and provider = 'facebook'`)) as unknown as { rows: Array<{ n: number }> };
    expect(before.rows[0]!.n).toBe(0);
    const choices = await request(app).post(`/api/projects/${projectA}/relay/oauth/choices`).send({ id: "facebook", select });
    expect(choices.status).toBe(200);
    expect(choices.body.choices.map((c: { id: string }) => c.id).sort()).toEqual(["page-1", "page-2"]);

    // Other tenant cannot use this selection
    currentUser = USER_B;
    const hijack = await request(app).post(`/api/projects/${projectA}/relay/oauth/select`).send({ id: "facebook", accountId: "page-2", select });
    expect(hijack.status).toBe(404);
    currentUser = USER_A;

    // Wrong destination id is rejected
    const bogus = await request(app).post(`/api/projects/${projectA}/relay/oauth/select`).send({ id: "facebook", accountId: "page-999", select });
    expect(bogus.status).toBe(400);

    const chosen = await request(app).post(`/api/projects/${projectA}/relay/oauth/select`).send({ id: "facebook", accountId: "page-2", select });
    expect(chosen.status).toBe(200);
    expect(chosen.body.id).toBe("page-2");
    const row = (await db.execute(sql`select provider_account_id, display_name, account_metadata, encrypted_tokens from relay_accounts where project_id = ${projectA} and provider = 'facebook'`)) as unknown as { rows: Array<{ provider_account_id: string; display_name: string; account_metadata: { pageId: string }; encrypted_tokens: { token: string } }> };
    expect(row.rows[0]!.provider_account_id).toBe("page-2");
    expect(JSON.parse(decryptToken(row.rows[0]!.encrypted_tokens.token)).token).toBe("page-token-2");

    // Selection is single-use
    const second = await request(app).post(`/api/projects/${projectA}/relay/oauth/select`).send({ id: "facebook", accountId: "page-1", select });
    expect(second.status).toBe(400);
  });
});

describe("TikTok creator ticket flow", () => {
  const webp = () => { const b = Buffer.alloc(32); b.write("RIFF", 0, "ascii"); b.writeUInt32LE(24, 4); b.write("WEBP", 8, "ascii"); b.write("VP8 ", 12, "ascii"); return b; };
  async function upload() {
    const r = await request(app).post(`/api/projects/${projectA}/relay/asset?name=blob.webp`).set("Content-Type", "application/octet-stream").send(webp());
    expect(r.status).toBe(201);
    return r.body as { id: string };
  }
  const tiktokDraft = (assetId: string) => ({ caption: "TikTok simulation test", asset: { id: assetId }, variants: { tiktok: { privacy: "SELF_ONLY", disclosure: { own: true, confirmed: true } } } });

  it("returns creator settings + signed ticket and enforces it on check and publish", async () => {
    const asset = await upload();
    const creator = await request(app).post(`/api/projects/${projectA}/relay/tiktok/creator`).send({});
    expect(creator.status).toBe(200);
    expect(creator.body.username).toBe("demo_creator");
    expect(creator.body.privacyOptions).toEqual(["SELF_ONLY"]);
    expect(typeof creator.body.ticket).toBe("string");
    const draft = tiktokDraft(asset.id);

    const noTicket = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["tiktok"] });
    expect(noTicket.status).toBe(200);
    expect(noTicket.body[0].errors).toContain("Refresh TikTok creator settings before publishing.");

    const badTicket = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["tiktok"], tiktokTicket: "tampered.ticket" });
    expect(badTicket.body[0].errors.join(" ")).toMatch(/creator settings expired/i);

    const okCheck = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["tiktok"], tiktokTicket: creator.body.ticket });
    expect(okCheck.body[0].errors).toEqual([]);

    const noTicketPublish = await request(app).post(`/api/projects/${projectA}/relay/publish`).send({ draft, channels: ["tiktok"], key: crypto.randomUUID(), confirmed: true });
    expect(noTicketPublish.status).toBe(400);

    const payload = { draft, channels: ["tiktok"], key: crypto.randomUUID(), confirmed: true, tiktokTicket: creator.body.ticket };
    const pub = await request(app).post(`/api/projects/${projectA}/relay/publish`).send(payload);
    expect(pub.status).toBe(201);
    expect(pub.body.jobs[0].status).toBe("simulated");
    expect(pub.body.jobs[0].channel).toBe("tiktok");

    const replay = await request(app).post(`/api/projects/${projectA}/relay/publish`).send(payload);
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(pub.body.id);
  });

  it("rejects a ticket whose privacy option is not allowed for the creator", async () => {
    const asset = await upload();
    const creator = await request(app).post(`/api/projects/${projectA}/relay/tiktok/creator`).send({});
    const draft = { ...tiktokDraft(asset.id), variants: { tiktok: { privacy: "PUBLIC_TO_EVERYONE", disclosure: { confirmed: true } } } };
    const check = await request(app).post(`/api/projects/${projectA}/relay/check`).send({ draft, channels: ["tiktok"], tiktokTicket: creator.body.ticket });
    expect(check.body[0].errors.join(" ")).toMatch(/Choose a TikTok visibility/);
  });
});

describe("Simulation connect/reconnect cycle", () => {
  it("connects, reconnects and disconnects a simulated destination only while provider creds are absent", async () => {
    const bad = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "nope" });
    expect(bad.status).toBeGreaterThanOrEqual(400);

    // Configured providers must refuse the simulation path and use OAuth instead.
    const configured = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "linkedin" });
    expect(configured.status).toBe(400);
    expect(String(configured.body?.error ?? "")).toMatch(/configured/i);

    const savedId = process.env.LINKEDIN_CLIENT_ID; const savedSecret = process.env.LINKEDIN_CLIENT_SECRET;
    delete process.env.LINKEDIN_CLIENT_ID; delete process.env.LINKEDIN_CLIENT_SECRET;
    try {
    const connect = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "linkedin" });
    expect(connect.status).toBe(201);
    expect(connect.body).toMatchObject({ id: "sim_linkedin_demo", name: "Charles Okodua", mode: "simulation", kind: "Member" });

    const state1 = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state1.body.accounts.linkedin?.name).toBe("Charles Okodua");
    expect(state1.body.accounts.linkedin?.mode).toBe("simulation");

    const reconnect = await request(app).post(`/api/projects/${projectA}/relay/oauth/connect`).send({ id: "linkedin" });
    expect(reconnect.status).toBe(201);

    const off = await request(app).post(`/api/projects/${projectA}/relay/disconnect`).send({ id: "linkedin" });
    expect(off.status).toBe(200);
    const state2 = await request(app).get(`/api/projects/${projectA}/relay/state`);
    expect(state2.body.accounts.linkedin).toBeUndefined();
    } finally {
      if (savedId) process.env.LINKEDIN_CLIENT_ID = savedId;
      if (savedSecret) process.env.LINKEDIN_CLIENT_SECRET = savedSecret;
    }
  });
});
