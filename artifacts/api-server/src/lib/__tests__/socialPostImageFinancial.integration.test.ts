import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, usersTable, projectsTable, trialTextSpendTable, trialTextOperationsTable, platformCreditTransactionsTable, socialImageOperationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { runWithGenerationContext } from "../generationContext.js";

const USER = `__social_image_${randomUUID().slice(0, 10)}__`;
let projectId = 0;
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);
vi.mock("../objectStorage.js", () => ({
  objectStorageClient: { bucket: () => ({ file: () => ({ save: vi.fn(async () => undefined) }) }) },
  signObjectURL: vi.fn(async () => "https://storage.example/signed/social.jpg"),
}));

beforeAll(async () => {
  await db.insert(usersTable).values({ id: USER, email: `${USER}@invalid.test`, plan: "trial", subscriptionStatus: "trial" }).onConflictDoNothing();
  const [project] = await db.insert(projectsTable).values({ name: USER, ownerId: USER, status: "active", plan: "trial" }).returning({ id: projectsTable.id });
  projectId = project.id;
});
afterAll(async () => {
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, USER));
  await db.delete(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.userId, USER));
  await db.delete(socialImageOperationsTable).where(eq(socialImageOperationsTable.userId, USER));
  await db.delete(trialTextOperationsTable).where(eq(trialTextOperationsTable.userId, USER));
  await db.delete(trialTextSpendTable).where(eq(trialTextSpendTable.userId, USER));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
});

describe("WaveSpeed trial image charge idempotency (mock provider only)", () => {
  it("reserves $0.003 once and replays persisted image without another provider task", async () => {
    vi.stubEnv("WAVESPEED_API_KEY", "mock-key");
    vi.stubEnv("WAVESPEED_SOCIAL_IMAGE_COST_USD", "0.003");
    vi.stubEnv("DEFAULT_OBJECT_STORAGE_BUCKET_ID", "test-bucket");
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: "mock-task-1" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { status: "completed", outputs: ["https://provider.invalid/result.jpg"] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { "content-type": "image/jpeg" } }));
    const { generateAndUploadSocialImage } = await import("../socialPostImages.js");
    const log = { warn: vi.fn() };
    const call = () => runWithGenerationContext({ userId: USER, projectId, plan: "trial", purpose: "customer" }, () => generateAndUploadSocialImage("synthetic test cafe image", "instagram", log));
    await expect(call()).resolves.toBe("https://storage.example/signed/social.jpg");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const submittedPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(submittedPayload).toMatchObject({ size: "1024*1024", num_images: 1, output_format: "jpeg" });
    expect(submittedPayload).not.toHaveProperty("resolution");
    expect(submittedPayload).not.toHaveProperty("mode");
    await expect(call()).resolves.toBe("https://storage.example/signed/social.jpg");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [spend] = await db.select().from(trialTextSpendTable).where(eq(trialTextSpendTable.userId, USER));
    expect(spend.spentUsd).toBeCloseTo(0.003, 6);
    expect(spend.reservedUsd).toBeCloseTo(0, 6);
    const operations = await db.select().from(trialTextOperationsTable).where(eq(trialTextOperationsTable.userId, USER));
    expect(operations).toHaveLength(1);
    expect(operations[0].actualUsd).toBeCloseTo(0.003, 6);
    expect(operations[0].resultJson).toMatchObject({ url: "https://storage.example/signed/social.jpg", provider: "wavespeed", model: "wavespeed-ai/flux-schnell" });
    const txns = await db.select().from(platformCreditTransactionsTable).where(eq(platformCreditTransactionsTable.userId, USER));
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({ provider: "wavespeed", type: "deduction", amount: 0.003, referenceId: expect.stringMatching(/^social-image:/) });
    const [imageOperation] = await db.select().from(socialImageOperationsTable).where(eq(socialImageOperationsTable.userId, USER));
    expect(imageOperation.creditRecordedAt).toBeInstanceOf(Date);
  });
});
