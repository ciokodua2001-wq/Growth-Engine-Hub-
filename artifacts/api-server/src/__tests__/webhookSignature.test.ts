import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const processWebhookSync = vi.fn();
const constructEvent = vi.fn();

vi.mock("../stripeClient.js", () => ({
  getStripeSync: async () => ({ processWebhook: processWebhookSync }),
  getUncachableStripeClient: () => ({ webhooks: { constructEvent } }),
}));

vi.mock("../lib/videoWallet.js", () => ({
  creditPurchasedSeconds: vi.fn(),
  resetMonthlySecondsForUser: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }), insert: () => ({ values: async () => undefined }), update: () => ({ set: () => ({ where: async () => undefined }) }), execute: async () => ({ rows: [] }) },
  usersTable: {},
  adminNotificationsTable: {},
  eq: () => undefined,
  sql: () => undefined,
}));

import { WebhookHandlers } from "../webhookHandlers.js";

const payload = Buffer.from(JSON.stringify({ type: "ping", created: 1, data: { object: {} } }));

describe("Stripe webhook alternate-secret verification", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env = { ...env };
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_primary_test";
    process.env.STRIPE_WEBHOOK_SECRET_SECONDARY = "whsec_secondary_test";
    processWebhookSync.mockReset();
    constructEvent.mockReset();
  });
  afterEach(() => {
    process.env = env;
  });

  it("does not consult constructEvent when stripe-sync verifies", async () => {
    processWebhookSync.mockResolvedValue(undefined);
    await WebhookHandlers.processWebhook(payload, "sig_ok");
    expect(processWebhookSync).toHaveBeenCalledOnce();
    expect(constructEvent).not.toHaveBeenCalled();
  });

  it("accepts a delivery that matches the secondary secret after sync fails", async () => {
    processWebhookSync.mockRejectedValue(new Error("No signatures found matching the expected signature for payload"));
    constructEvent.mockImplementation((_p: Buffer, _s: string, secret: string) => {
      if (secret === "whsec_secondary_test") return { type: "ping" };
      throw new Error("bad sig");
    });
    await expect(WebhookHandlers.processWebhook(payload, "sig_secondary")).resolves.toBeUndefined();
    expect(constructEvent).toHaveBeenCalled();
  });

  it("rejects a delivery that matches neither secret", async () => {
    processWebhookSync.mockRejectedValue(new Error("No signatures found matching the expected signature for payload"));
    constructEvent.mockImplementation(() => {
      throw new Error("bad sig");
    });
    await expect(WebhookHandlers.processWebhook(payload, "sig_forged")).rejects.toThrow(/expected signature|verification failed/i);
  });

  it("rejects a non-buffer payload", async () => {
    await expect(WebhookHandlers.processWebhook("not-a-buffer" as unknown as Buffer, "sig")).rejects.toThrow(/Buffer/);
  });
});
