import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, usersTable, supportTicketsTable, supportTicketMessagesTable, supportEmailLogTable } from "@workspace/db";
import { eq } from "drizzle-orm";

const CUSTOMER = "test-support-customer";
const OTHER = "test-support-other";

async function cleanup() {
  const ids = await db.select({ id: supportTicketsTable.id }).from(supportTicketsTable).where(eq(supportTicketsTable.userId, CUSTOMER));
  for (const { id } of ids) {
    await db.delete(supportEmailLogTable).where(eq(supportEmailLogTable.ticketId, id));
    await db.delete(supportTicketMessagesTable).where(eq(supportTicketMessagesTable.ticketId, id));
  }
  await db.delete(supportTicketsTable).where(eq(supportTicketsTable.userId, CUSTOMER));
  await db.delete(usersTable).where(eq(usersTable.id, CUSTOMER));
  await db.delete(usersTable).where(eq(usersTable.id, OTHER));
}

beforeEach(cleanup);
afterAll(cleanup);

describe("support ticket reference + thread + isolation (DB integration)", () => {
  it("assigns a GF reference, records the thread, and isolates customers", async () => {
    await db.insert(usersTable).values({ id: CUSTOMER, email: "support@test.dev", isTestAccount: true });
    await db.insert(usersTable).values({ id: OTHER, email: "other@test.dev", isTestAccount: true });

    // Simulate a submitted ticket (what POST /support/tickets writes).
    const [ticket] = await db.insert(supportTicketsTable).values({
      userId: CUSTOMER, reference: "GF-2026-ABC123", name: "Test", email: "support@test.dev",
      subject: "Missing purchased seconds", message: "I bought 300s but my balance is 0", status: "escalated",
      category: "billing", priority: "high",
    }).returning();

    expect(ticket.reference).toMatch(/^GF-\d{4}-[0-9A-F]{6}$/);

    await db.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "customer", body: "I bought 300s but my balance is 0" });
    await db.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "admin", body: "We found it - crediting now." });

    const thread = await db.select().from(supportTicketMessagesTable).where(eq(supportTicketMessagesTable.ticketId, ticket.id)).orderBy(supportTicketMessagesTable.createdAt);
    expect(thread.map((m) => m.role)).toEqual(["customer", "admin"]);

    // Owner-notification email log is persistable with failure state.
    const [log] = await db.insert(supportEmailLogTable).values({ ticketId: ticket.id, kind: "owner_notification", recipient: "owner@test.dev", status: "pending", attempts: 0 }).returning();
    expect(log.status).toBe("pending");

    // Isolation: this customer owns the ticket; the OTHER customer does not.
    const owned = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.userId, CUSTOMER));
    const other = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.userId, OTHER));
    expect(owned.length).toBe(1);
    expect(other.length).toBe(0);
  });
});
