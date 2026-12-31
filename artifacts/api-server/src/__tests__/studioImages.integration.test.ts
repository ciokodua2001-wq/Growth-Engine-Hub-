import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db, usersTable, projectsTable, assetsTable } from "@workspace/db";
import { getQuotaRemaining, PLAN_LIMITS } from "../lib/planLimits.js";

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: Request) => ({ userId: req.header("x-user") ?? null, sessionClaims: {} }),
}));

const providerImage = vi.fn(async (_finalPrompt: string, size: string, _log: unknown, _variationKey: string) =>
  `https://cdn.test/bg-${size.replace("*", "x")}.jpg`,
);
vi.mock("../lib/socialPostImages.js", () => ({
  generateAndUploadSocialImage: vi.fn(async () => "https://cdn.test/social.jpg"),
  generateStudioImageAndUpload: (...args: unknown[]) =>
    (providerImage as (...a: unknown[]) => Promise<string>)(...args),
}));

const savedUploads: Array<{ buffer: Buffer; contentType: string; objectName: string }> = [];
const backgroundCache = new Map<string, Buffer>();
vi.mock("../lib/objectStorage.js", () => ({
  objectStorageClient: {
    bucket: () => ({
      file: (objectName: string) => ({
        save: async (buffer: Buffer, opts?: { metadata?: { contentType?: string } }) => {
          if (objectName.startsWith("images/studio-bg-cache/")) { backgroundCache.set(objectName, buffer); return; }
          savedUploads.push({ buffer, contentType: opts?.metadata?.contentType ?? "", objectName });
        },
        download: async () => {
          const cached = backgroundCache.get(objectName);
          if (!cached) throw new Error("NoSuchKey");
          return [cached];
        },
      }),
    }),
  },
  signObjectURL: ({ objectName }: { objectName: string }) => `https://storage.test/${objectName}`,
}));

// Real extraction/layout/composition, mocked background download so no network is used.
vi.mock("../lib/studioOverlay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/studioOverlay.js")>();
  return {
    ...actual,
    downloadImageBytes: async (url: string) => {
      const m = /bg-(\d+)x(\d+)\.jpg/.exec(url);
      const width = m ? Number(m[1]) : 1152;
      const height = m ? Number(m[2]) : 648;
      return sharp({ create: { width, height, channels: 3, background: { r: 190, g: 120, b: 80 } } })
        .jpeg()
        .toBuffer();
    },
  };
});

const geminiImage = vi.fn(async (_prompt: string, size: string) => {
  const [w, h] = size.split("x").map(Number);
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 180, g: 140, b: 90 } } })
    .png()
    .toBuffer();
});
vi.mock("@workspace/integrations-google-genai/image", () => ({
  generateImageBuffer: (...args: unknown[]) => (geminiImage as (...a: unknown[]) => Promise<Buffer>)(...args),
}));

process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID ?? "test-bucket";
import imagesRouter from "../routes/images.js";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } });
    next();
  });
  a.use(imagesRouter);
  return a;
}
const http = app();
const userIds: string[] = [];

async function trialProject(name = "Quantivarian", websiteUrl = "https://ng.quantivarian.com", logoUrl: string | null = null) {
  const id = `__studio_${randomUUID().slice(0, 8)}__`;
  userIds.push(id);
  await db.insert(usersTable).values({
    id, email: `${id}@invalid.test`, plan: "trial", subscriptionStatus: "trial", trialEndsAt: new Date(Date.now() + 7 * 86400_000),
  });
  const [p] = await db.insert(projectsTable).values({ name, websiteUrl, logoUrl, ownerId: id, status: "active", plan: "trial" }).returning();
  return { userId: id, projectId: p.id };
}

async function paidProject() {
  const id = `__studio_paid_${randomUUID().slice(0, 8)}__`;
  userIds.push(id);
  await db.insert(usersTable).values({
    id, email: `${id}@invalid.test`, plan: "starter", subscriptionStatus: "active",
    subscriptionPeriodEnd: new Date(Date.now() + 30 * 86400_000),
  });
  const [p] = await db.insert(projectsTable).values({ name: "Acme Dental", websiteUrl: "https://acmedental.ca", ownerId: id, status: "active", plan: "starter" }).returning();
  return { userId: id, projectId: p.id };
}

afterAll(async () => {
  for (const id of userIds) {
    await db.delete(projectsTable).where(eq(projectsTable.ownerId, id));
    await db.delete(usersTable).where(eq(usersTable.id, id));
  }
});

beforeEach(() => {
  providerImage.mockClear();
  geminiImage.mockClear();
  savedUploads.length = 0;
  backgroundCache.clear();
});

const QUANTIVARIAN_BRIEF =
  "A warm, cinematic photograph of a Nigerian student and parent studying on a laptop. " +
  "Add bold graphic design typography: a badge reading 'QUANTIVARIAN', a call-to-action button that says " +
  "'SIGN UP FOR FREE TODAY', and a URL bar reading 'ng.quantivarian.com'. Professional digital ad banner style.";

describe("Creative Image Studio - Layer A + B via /images/generate", () => {
  it("trial promotional creative: exact text composed into a downloadable JPEG, grounded prompt, correct orientation", async () => {
    const { userId, projectId } = await trialProject();
    const res = await request(http)
      .post(`/projects/${projectId}/images/generate`)
      .set("x-user", userId)
      .send({ prompt: QUANTIVARIAN_BRIEF, style: "photorealistic", orientation: "landscape", count: 1 })
      .expect(200);

    expect(res.body.composition).toMatchObject({
      applied: true,
      businessName: "QUANTIVARIAN",
      cta: "SIGN UP FOR FREE TODAY",
      website: "ng.quantivarian.com",
    });
    // Layer A: honest provider-bound prompt, grounded, no contradictory no-text template.
    expect(res.body.prompt).toContain("https://ng.quantivarian.com");
    expect(res.body.prompt).toContain("SIGN UP FOR FREE TODAY");
    expect(res.body.prompt).not.toMatch(/No text, lettering, typography/i);
    expect(res.body.prompt).not.toContain("social feed");
    expect(res.body.prompt).toMatch(/Do NOT render any text/);

    // Provider received the correct canvas size for the chosen orientation.
    expect(providerImage.mock.calls[0][1]).toBe("1152*648");

    // Final downloadable asset is the composed JPEG uploaded to storage.
    expect(res.body.urls[0]).toMatch(/^https:\/\/storage\.test\//);
    expect(savedUploads).toHaveLength(1);
    expect(savedUploads[0].contentType).toBe("image/jpeg");
    const meta = await sharp(savedUploads[0].buffer).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.width).toBe(1152);
    expect(meta.height).toBe(648);

    // Asset library row records the corrected MIME type.
    const [asset] = await db.select().from(assetsTable).where(eq(assetsTable.projectId, projectId));
    expect(asset.mimeType).toBe("image/jpeg");
    expect(asset.url).toBe(res.body.urls[0]);

    expect(await getQuotaRemaining(projectId, "image_generation")).toBe(1); // one image = one credit
  });

  it("standalone photography: no forced overlay, provider output returned untouched, no extra upload", async () => {
    const { userId, projectId } = await trialProject();
    const res = await request(http)
      .post(`/projects/${projectId}/images/generate`)
      .set("x-user", userId)
      .send({ prompt: "A barista pouring latte art in a sunlit cafe, 35mm film look", orientation: "square", count: 1 })
      .expect(200);

    expect(res.body.composition.applied).toBe(false);
    expect(res.body.urls[0]).toBe("https://cdn.test/bg-1024x1024.jpg");
    expect(savedUploads).toHaveLength(0);
    expect(res.body.prompt).not.toMatch(/Do NOT render any text/);
    const [asset] = await db.select().from(assetsTable).where(eq(assetsTable.projectId, projectId));
    expect(asset.mimeType).toBe("image/jpeg"); // MIME corrected for trial JPEGs
  });

  it("honours portrait orientation for trial canvases (fixes the orientation defect)", async () => {
    const { userId, projectId } = await trialProject();
    const res = await request(http)
      .post(`/projects/${projectId}/images/generate`)
      .set("x-user", userId)
      .send({ prompt: "Story graphic with badge 'ZURI' and button 'BOOK NOW'", orientation: "portrait", count: 1 })
      .expect(200);
    expect(providerImage.mock.calls[0][1]).toBe("648*1152");
    const meta = await sharp(savedUploads[0].buffer).metadata();
    expect(meta.width).toBe(648);
    expect(meta.height).toBe(1152);
    expect(res.body.composition).toMatchObject({ businessName: "ZURI", cta: "BOOK NOW" });
  });

  it("composition failure is transparent, releases the credit and keeps the variation key stable for provider-free retry", async () => {
    const { userId, projectId } = await trialProject("Acme Labs", "https://acmelabs.test", "https://cdn.test/logo.png");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("logo offline"));
    try {
      const r1 = await request(http)
        .post(`/projects/${projectId}/images/generate`)
        .set("x-user", userId)
        .send({ prompt: "Banner with the brand logo and button 'SHOP NOW'", orientation: "landscape", count: 1 })
        .expect(502);
      expect(r1.body.error).toBe("Commercial text composition failed");
      expect(r1.body.message).toMatch(/retained/);
      expect(await getQuotaRemaining(projectId, "image_generation")).toBe(2); // credit released
      expect(providerImage).toHaveBeenCalledTimes(1);

      const r2 = await request(http)
        .post(`/projects/${projectId}/images/generate`)
        .set("x-user", userId)
        .send({ prompt: "Banner with the brand logo and button 'SHOP NOW'", orientation: "landscape", count: 1 })
        .expect(502);
      expect(r2.body.error).toBe("Commercial text composition failed");
      // Same deterministic variation key → the real operation cache replays the
      // stored background instead of submitting another paid provider request.
      expect(providerImage.mock.calls[0][3]).toBe(providerImage.mock.calls[1][3]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("paid plan promo: Gemini renders art-directed typography into the artwork (no panel), PNG uploaded", async () => {
    const { userId, projectId } = await paidProject();
    const res = await request(http)
      .post(`/projects/${projectId}/images/generate`)
      .set("x-user", userId)
      .send({
        prompt: "Bright dental clinic banner, badge reading 'ACME DENTAL', button 'BOOK A VISIT', URL 'acmedental.ca'",
        orientation: "landscape",
        count: 1,
      })
      .expect(200);

    expect(geminiImage).toHaveBeenCalledTimes(1);
    expect(geminiImage.mock.calls[0][1]).toBe("1536x1024");
    const promptSent = geminiImage.mock.calls[0][0];
    expect(promptSent).toContain("https://acmedental.ca");
    expect(promptSent).not.toMatch(/No text, lettering, typography/i);
    // Restored art direction: the model sets the copy into the artwork itself.
    expect(promptSent).toContain("Typographic art direction");
    expect(promptSent).toContain('Brand wordmark: "ACME DENTAL"');
    expect(promptSent).toContain('Call-to-action button label: "BOOK A VISIT"');
    expect(promptSent).not.toMatch(/composited there afterwards/i);
    expect(res.body.composition).toMatchObject({ applied: true, businessName: "ACME DENTAL", cta: "BOOK A VISIT", website: "acmedental.ca" });

    const meta = await sharp(savedUploads[0].buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(1536);
    expect(meta.height).toBe(1024);
    const [asset] = await db.select().from(assetsTable).where(eq(assetsTable.projectId, projectId));
    expect(asset.mimeType).toBe("image/png");
    expect(await getQuotaRemaining(projectId, "image_generation")).toBe((PLAN_LIMITS.starter.image_generation as number) - 1);
  });

  it("paid plan standalone photography stays PNG with no overlay", async () => {
    const { userId, projectId } = await paidProject();
    const res = await request(http)
      .post(`/projects/${projectId}/images/generate`)
      .set("x-user", userId)
      .send({ prompt: "Close-up of a ceramic coffee cup on a wooden table, soft window light", orientation: "square", count: 1 })
      .expect(200);
    expect(res.body.composition.applied).toBe(false);
    expect(savedUploads[0].contentType).toBe("image/png");
    const [asset] = await db.select().from(assetsTable).where(eq(assetsTable.projectId, projectId));
    expect(asset.mimeType).toBe("image/png");
  });
});
