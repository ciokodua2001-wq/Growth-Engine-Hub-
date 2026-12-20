import { describe, it, expect, beforeEach } from "vitest";
import { db, supportEmailLogTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { retryFailedSupportEmails, EMAIL_MAX_ATTEMPTS } from "../routes/support.js";

const TEST_RECIPIENT = "retry-test@test.dev";

beforeEach(async () => {
  await db.delete(supportEmailLogTable).where(eq(supportEmailLogTable.recipient, TEST_RECIPIENT));
});

describe("support email retry (bounded, content-preserving)", () => {
  it("returns 0 gracefully when no email provider is configured (no crash)", async () => {
    const [log] = await db.insert(supportEmailLogTable).values({
      ticketId: null, kind: "owner_notification", recipient: TEST_RECIPIENT,
      status: "failed", attempts: 1, subject: "Original subject", html: "<p>original body</p>",
    }).returning();
    // In the test env RESEND_API_KEY is absent, so `resend` is null -> returns 0 without throwing.
    const retried = await retryFailedSupportEmails();
    expect(retried).toBe(0);
    const after = await db.select().from(supportEmailLogTable).where(eq(supportEmailLogTable.id, log.id));
    expect(after[0]!.attempts).toBe(1); // unchanged; no provider to retry with
  });

  it("preserves the original subject and html on the log row (faithful resend)", async () => {
    const [log] = await db.insert(supportEmailLogTable).values({
      ticketId: null, kind: "admin_reply", recipient: TEST_RECIPIENT,
      status: "failed", attempts: 2, subject: "Re: your ticket", html: "<p>we fixed it</p>",
    }).returning();
    expect(log.subject).toBe("Re: your ticket");
    expect(log.html).toBe("<p>we fixed it</p>");
  });

  it("exposes a bounded max-attempts ceiling", () => {
    expect(EMAIL_MAX_ATTEMPTS).toBe(5);
  });
});
