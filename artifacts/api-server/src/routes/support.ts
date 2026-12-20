import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { supportTicketsTable, supportKnowledgeBaseTable, supportTicketMessagesTable, supportEmailLogTable, adminNotificationsTable, usersTable, videoWalletsTable, storageUsageTable, conciergeRequestsTable } from "@workspace/db";
import { eq, desc, count, asc, and, gte, sql } from "drizzle-orm";
import cron from "node-cron";
import { Resend } from "resend";
import { randomBytes } from "crypto";
import { generateJsonFast } from "../lib/aiJson.js";
import { getAuth } from "../lib/supabaseAuth.js";
import { DEFAULT_SUPPORT_KNOWLEDGE } from "../lib/supportKnowledge.js";
import { logger } from "../lib/logger.js";
import { requireOwner } from "./owner.js";

const router: IRouter = Router();
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const SUPPORT_FROM = "GrowthForge Support <support@usegrowthforge.com>";
const BASE_URL = process.env.PRODUCTION_URL ?? "https://usegrowthforge.com";
const ESCALATION_EMAIL = process.env.SUPPORT_ESCALATION_EMAIL ?? "growthforge101@gmail.com";

// ── Knowledge base cache ──────────────────────────────────────────────────────

let kbCache: { content: string; fetchedAt: number } | null = null;
const KB_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const KB_MAX_CHARS = 12_000;

async function getKnowledgeBase(): Promise<string> {
  if (kbCache && Date.now() - kbCache.fetchedAt < KB_CACHE_TTL_MS) {
    return kbCache.content;
  }
  try {
    const [row] = await db.select().from(supportKnowledgeBaseTable).limit(1);
    let content = row?.content?.trim() ? row.content : DEFAULT_SUPPORT_KNOWLEDGE;
    if (content.length > KB_MAX_CHARS) {
      content = content.slice(0, KB_MAX_CHARS) + "\n[Knowledge base truncated due to length limit]";
    }
    kbCache = { content, fetchedAt: Date.now() };
    return content;
  } catch {
    return kbCache?.content ?? "";
  }
}

function invalidateKbCache(): void {
  kbCache = null;
}

// ── Owner email lookup ────────────────────────────────────────────────────────

async function getOwnerEmail(): Promise<string | null> {
  try {
    const [owner] = await db
      .select({ email: usersTable.email })
      .from(usersTable)
      .where(eq(usersTable.isOwner, true))
      .limit(1);
    return owner?.email ?? null;
  } catch {
    return null;
  }
}

// ── Ticket reference + durable email delivery ───────────────────────────────

/** Detect personal-onboarding intent (optional Growth/Agency concierge). */
export function detectOnboarding(text: string): boolean {
  return /personal onboarding|onboarding session|onboarding call|get me started|white.?glove|setup (assistance|call|session)|1-on-1 setup|one on one setup/i.test(text);
}

/** Route eligible Growth/Agency onboarding requests into the concierge workflow. */
async function routeOnboardingToConcierge(userId: string, customerName: string, email: string): Promise<void> {
  const [user] = await db.select({ plan: usersTable.plan }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user || !["growth", "agency"].includes(user.plan)) return; // trial/starter/get-going not eligible
  const [existing] = await db.select().from(conciergeRequestsTable)
    .where(and(eq(conciergeRequestsTable.userId, userId), eq(conciergeRequestsTable.status, "new")))
    .limit(1);
  if (existing) return; // already queued
  await db.insert(conciergeRequestsTable).values({
    userId, customerName: customerName || null, comments: "Routed from AI support (personal onboarding request)",
    status: "new", notifiedOwnerAt: new Date(),
  });
  await db.insert(adminNotificationsTable).values({
    type: "onboarding_request",
    title: `Onboarding requested - ${customerName || email}`,
    body: "Routed from AI support · Growth/Agency personal onboarding",
    link: "/admin/concierge",
  }).catch((err) => logger.warn({ err }, "Concierge: admin notification insert failed"));
}

export function incidentFingerprint(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function generateTicketReference(): string {
  const year = new Date().getFullYear();
  const hex = randomBytes(3).toString("hex").toUpperCase();
  return `GF-${year}-${hex}`;
}

/** Persist a notification attempt, attempt delivery, and record success/failure
 *  for retry + dedupe. Never silently swallows a failed delivery. */
async function sendSupportEmail(opts: {
  ticketId: number | null;
  kind: "customer_reply" | "owner_notification" | "escalation";
  recipient: string;
  subject: string;
  html: string;
}): Promise<void> {
  const [log] = await db.insert(supportEmailLogTable).values({
    ticketId: opts.ticketId ?? null, kind: opts.kind, recipient: opts.recipient, status: "pending", attempts: 0,
    subject: opts.subject, html: opts.html,
  }).returning();
  if (!resend) {
    await db.update(supportEmailLogTable)
      .set({ status: "failed", lastError: "RESEND not configured", attempts: 1 })
      .where(eq(supportEmailLogTable.id, log.id));
    return;
  }
  try {
    const out = await resend.emails.send({ from: SUPPORT_FROM, to: opts.recipient, subject: opts.subject, html: opts.html });
    if (out.error) throw new Error(out.error.message ?? "resend error");
    await db.update(supportEmailLogTable)
      .set({ status: "sent", sentAt: new Date(), attempts: 1 })
      .where(eq(supportEmailLogTable.id, log.id));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.update(supportEmailLogTable)
      .set({ status: "failed", lastError: msg, attempts: 1 })
      .where(eq(supportEmailLogTable.id, log.id));
    logger.warn({ err: msg, ticketId: opts.ticketId }, "Support email delivery failed (logged for retry)");
  }
}

async function notifyOwner(ticket: { id: number; reference: string | null; subject: string; priority: string; category: string; email: string }, reason: string): Promise<void> {
  const immediateEmail = ticket.priority === "critical" || ticket.priority === "high";
  try {
    await db.insert(adminNotificationsTable).values({
      type: "support_ticket",
      title: `${ticket.priority === "critical" ? "🚨 " : ""}Support: ${ticket.subject}`,
      body: `Ref ${ticket.reference ?? ticket.id} · ${ticket.priority} · ${ticket.category} · ${reason}`,
      link: `/admin/support?ticket=${ticket.id}`,
    });
  } catch (err) {
    logger.warn({ err }, "Support owner notification (in-app) failed");
  }
  // Ordinary human-assistance requests queue to the dashboard (no immediate
  // owner email). Critical + high incidents notify the owner immediately.
  if (!immediateEmail) return;
  const ownerEmail = await getOwnerEmail();
  if (ownerEmail) {
    await sendSupportEmail({
      ticketId: ticket.id,
      kind: "owner_notification",
      recipient: ownerEmail,
      subject: `[Support ${ticket.priority}] ${ticket.subject}`,
      html: `<div style="font-family:sans-serif"><h3>Support ticket ${ticket.reference ?? ticket.id}</h3><p>Priority: <b>${ticket.priority}</b> · Category: ${ticket.category}</p><p>Customer: ${ticket.email}</p><p>${reason}</p><p><a href="${BASE_URL}/admin/support?ticket=${ticket.id}">Open in Admin →</a></p></div>`,
    });
  }
}

// ── AI support agent ──────────────────────────────────────────────────────────

interface AiSupportResult {
  category: "technical" | "billing" | "sales" | "demo" | "partnership" | "feedback" | "other";
  response: string;
  escalate: boolean;
  escalateReason?: string;
}

const AGENT_INSTRUCTIONS = `You are the AI support agent for GrowthForge. Answer every ticket using ONLY the facts in the knowledge base below. Do not invent features, prices, or policies not listed there.

ESCALATE to a human when the customer:
- Demands a refund or disputes a charge
- Requests account deletion or data export
- Makes a legal threat, DMCA, or copyright claim
- Reports suspected fraud or unauthorized access
- Asks something you genuinely cannot answer accurately from the knowledge base

DO NOT escalate for: how-to questions, feature questions, trial questions, plan comparisons, general billing questions (explaining plans is fine — disputes need escalation), or any question the knowledge base answers clearly.

IMPORTANT: a question ABOUT the refund policy (e.g. "What is your refund policy?") is a general policy question — answer it directly from the knowledge base. Only escalate when the customer is requesting a refund for a SPECIFIC purchase.

Write your response directly to the customer (first-person, warm, specific). Address them by first name. Never give a generic "we'll look into it" answer if the knowledge base has the real answer. Keep it to 2–4 paragraphs max.

Respond ONLY with this JSON object — no prose, no markdown wrapper:
{
  "category": "technical" | "billing" | "sales" | "demo" | "partnership" | "feedback" | "other",
  "response": "your full reply to the customer",
  "escalate": true | false,
  "escalateReason": "brief internal note if escalate is true, omit otherwise"
}`;

async function generateSupportResponse(
  name: string,
  subject: string,
  message: string,
): Promise<AiSupportResult> {
  const kb = await getKnowledgeBase();
  const kbSection = kb.trim()
    ? `\n\n--- GROWTHFORGE KNOWLEDGE BASE ---\n${kb.trim()}\n--- END KNOWLEDGE BASE ---`
    : "";

  return generateJsonFast<AiSupportResult>({
    system: AGENT_INSTRUCTIONS + kbSection,
    prompt: `Customer name: ${name}\nSubject: ${subject}\nMessage: ${message}`,
    maxTokens: 1024,
    label: "support-agent",
  });
}

// ── Email helpers ─────────────────────────────────────────────────────────────

function supportEmailHtml(customerName: string, aiResponse: string, ticketSubject: string): string {
  const escaped = aiResponse.replace(/\n/g, "<br>");
  return `
<div style="font-family:sans-serif;max-width:580px;margin:0 auto;background:#040B14;padding:32px;border-radius:14px;color:#e5e7eb;">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:28px;">
    <div style="background:#00E67620;border-radius:8px;padding:7px 10px;font-size:18px;">⚡</div>
    <span style="font-weight:800;font-size:17px;color:#fff;">GrowthForge Support</span>
  </div>
  <p style="color:#9ca3af;font-size:13px;margin:0 0 6px;">Re: <strong style="color:#e5e7eb;">${ticketSubject}</strong></p>
  <p style="color:#9ca3af;font-size:13px;margin:0 0 24px;">Hi ${customerName},</p>
  <div style="background:#0d1a0d;border:1px solid #00E67630;border-radius:10px;padding:20px 24px;color:#d1fae5;font-size:14px;line-height:1.7;margin-bottom:28px;">
    ${escaped}
  </div>
  <p style="color:#6b7280;font-size:12px;margin:0 0 20px;">If this answered your question, no reply is needed. If you need more help, just reply to this email — a real human will be in touch.</p>
  <a href="${BASE_URL}" style="display:inline-block;background:#00E676;color:#040B14;font-weight:700;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;">Open GrowthForge →</a>
  <p style="color:#374151;font-size:11px;margin:28px 0 0;">GrowthForge · <a href="${BASE_URL}/contact" style="color:#374151;">Contact</a></p>
</div>`;
}

function escalationEmailHtml(name: string, email: string, subject: string, message: string, aiResponse: string, reason?: string): string {
  return `
<div style="font-family:sans-serif;max-width:580px;margin:0 auto;background:#040B14;padding:32px;border-radius:14px;color:#e5e7eb;">
  <h2 style="color:#ef4444;margin:0 0 20px;">🚨 Support Escalation</h2>
  <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
    <tr><td style="color:#9ca3af;font-size:13px;padding:4px 0;width:80px;">From</td><td style="color:#fff;font-size:13px;">${name} &lt;${email}&gt;</td></tr>
    <tr><td style="color:#9ca3af;font-size:13px;padding:4px 0;">Subject</td><td style="color:#fff;font-size:13px;">${subject}</td></tr>
    ${reason ? `<tr><td style="color:#9ca3af;font-size:13px;padding:4px 0;">Reason</td><td style="color:#fca5a5;font-size:13px;">${reason}</td></tr>` : ""}
  </table>
  <p style="color:#9ca3af;font-size:12px;margin:0 0 6px;">Customer message:</p>
  <div style="background:#1a0a0a;border:1px solid #ef444430;border-radius:8px;padding:16px;color:#fca5a5;font-size:13px;line-height:1.6;margin-bottom:20px;">${message.replace(/\n/g, "<br>")}</div>
  <p style="color:#9ca3af;font-size:12px;margin:0 0 6px;">AI's attempted response (sent to customer):</p>
  <div style="background:#0d1a0d;border:1px solid #00E67630;border-radius:8px;padding:16px;color:#d1fae5;font-size:13px;line-height:1.6;margin-bottom:24px;">${aiResponse.replace(/\n/g, "<br>")}</div>
  <a href="${BASE_URL}/admin/support" style="display:inline-block;background:#ef4444;color:#fff;font-weight:700;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;">View in Admin Panel →</a>
</div>`;
}

// ── POST /support/tickets — public (optionally authenticated) ────────────────

function serializeTicket(t: typeof supportTicketsTable.$inferSelect) {
  const { internalNote, ...safe } = t;
  return {
    ...safe,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    adminRepliedAt: t.adminRepliedAt?.toISOString() ?? null,
    escalatedAt: t.escalatedAt?.toISOString() ?? null,
    resolvedAt: t.resolvedAt?.toISOString() ?? null,
  };
}

router.post("/support/tickets", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  const userId = auth?.userId ?? null;
  const { name, email, subject, message, priority } = req.body as {
    name?: string; email?: string; subject?: string; message?: string; priority?: string;
  };

  if (!name?.trim() || !email?.trim() || !subject?.trim() || !message?.trim()) {
    res.status(400).json({ error: "name, email, subject, and message are required" });
    return;
  }
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!EMAIL_RE.test(email.trim())) {
    res.status(400).json({ error: "Invalid email address" });
    return;
  }

  const reference = generateTicketReference();
  // Deterministic classification overrides; customers can never self-assign critical.
  const incident = classifyIncident(`${subject} ${message}`);
  const validPriority = incident.level === "critical"
    ? "critical"
    : incident.level === "human"
      ? "high"
      : (["normal", "high"].includes(priority ?? "") ? (priority as string) : "normal");

  const [ticket] = await db.insert(supportTicketsTable).values({
    userId,
    reference,
    name: name.trim(),
    email: email.trim().toLowerCase(),
    subject: subject.trim(),
    message: message.trim(),
    status: "open",
    priority: validPriority,
    dedupeKey: incidentFingerprint(`${subject} ${message}`),
  }).returning();

  // Personal onboarding on eligible plans routes into the concierge workflow.
  if (userId && detectOnboarding(`${subject} ${message}`)) {
    await routeOnboardingToConcierge(userId, name.trim(), email.trim().toLowerCase()).catch((err) => logger.warn({ err }, "Concierge routing failed"));
  }

  await db.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "customer", body: message.trim() });

  let aiResult: AiSupportResult;
  try {
    aiResult = await generateSupportResponse(name.trim(), subject.trim(), message.trim());
  } catch (err) {
    logger.warn({ err }, "Support AI response failed — falling back to escalation");
    aiResult = {
      category: "other",
      response: `Hi ${name.trim().split(" ")[0]},\n\nThank you for reaching out to GrowthForge support. We've received your message and a member of our team will get back to you within 24 hours.\n\nBest regards,\nGrowthForge Support`,
      escalate: true,
      escalateReason: "AI response generation failed",
    };
  }

  const newStatus = aiResult.escalate ? "escalated" : "ai_responded";

  await db.update(supportTicketsTable)
    .set({
      category: aiResult.category,
      status: newStatus,
      aiResponse: aiResult.response,
      escalatedAt: aiResult.escalate ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(eq(supportTicketsTable.id, ticket.id));

  if (aiResult.response?.trim()) {
    await db.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "ai", body: aiResult.response });
  }

  await sendSupportEmail({
    ticketId: ticket.id,
    kind: "customer_reply",
    recipient: email.trim(),
    subject: `Re: ${subject.trim()} — GrowthForge Support (${reference})`,
    html: supportEmailHtml(name.trim().split(" ")[0]!, aiResult.response, subject.trim()),
  });

  if (aiResult.escalate || validPriority !== "normal") {
    await notifyOwner(
      { id: ticket.id, reference, subject: subject.trim(), priority: validPriority, category: aiResult.category, email: email.trim() },
      aiResult.escalate ? (aiResult.escalateReason ?? "Escalated") : `Priority ${validPriority}`,
    );
  }

  res.json({ reference, ticketId: ticket.id, aiResponse: aiResult.response, escalated: aiResult.escalate });
});

// ── Deterministic critical-incident detection + AI-first question endpoint ────

export type IncidentLevel = "routine" | "human" | "critical";

/** Intent-aware classification. Informational questions ("what is your refund
 *  policy?") are routine; actionable requests ("I want a refund") need human
 *  review; genuine financial/security incidents are critical. */
export function classifyIncident(text: string): { level: IncidentLevel; reason?: string; priority?: "normal" | "high" } {
  const t = text.toLowerCase();

  // Routine ONLY for pure informational questions about policy/pricing/future
  // charges. Past-tense incidents ("Why was I charged twice?") and actionable
  // refunds ("Can I get a refund for yesterday's purchase?") are NOT routine.
  if (/refund policy|what is your|pricing|how much|cost of/.test(t)) return { level: "routine" };
  if (/(will i|would i|am i going|is it).{0,20}(be |get )?charged/.test(t)) return { level: "routine" };

  // Critical — genuine financial/security incidents (deterministic, never AI-only).
  // Future/conditional questions ("Will I be charged twice?") are NOT incidents.
  const futureChargeQuestion = /(will i|would i|am i going|can i|do i|is it).{0,20}(be |get )?charged/.test(t);
  if (!futureChargeQuestion && /(charged twice|charged me twice|double.?charged|overcharged twice)/.test(t)) return { level: "critical", reason: "duplicate charge" };
  if (/(unauthori[sz]ed (transaction|charge|purchase|payment)|fraudulent)/.test(t)) return { level: "critical", reason: "unauthorized transaction" };
  if (/(account.{0,15}(compromised|hacked|breached)|stolen|suspicious login|someone (has |else )?(accessed|logged|got into|logged into))/i.test(t)) return { level: "critical", reason: "account compromise" };
  if (/(data (loss|lost|breach|leak)|lost (all|my) (data|files|assets|videos))/.test(t)) return { level: "critical", reason: "data loss" };

  // Human review (high) — actionable requests needing a human soon.
  if (/(want|need|request|give me|i'd like|i would like|please|can i (get|have)).{0,30}refund/.test(t) || /refund (for|my|this|yesterday|the|a) /.test(t)) return { level: "human", reason: "refund request", priority: "high" };
  if (/missing.{0,20}(seconds|credits|video time)|purchased.{0,20}(seconds|credits).{0,25}(missing|not|zero|gone|never received|didn't receive|haven't received|not received)/.test(t)) return { level: "human", reason: "missing purchased video time", priority: "high" };
  if (/(repeated|multiple|keeps?|still|again).{0,20}(fail|error|not working|broken)/.test(t)) return { level: "human", reason: "repeated generation failures", priority: "high" };

  // Standard human-review queue (normal) — explicit request to speak to someone.
  if (/(speak|talk|chat).{0,15}(human|someone|a real person|representative|agent|support)|i (want|need|would like) (to talk to |a |to speak to ).{0,15}(human|someone|person)|connect me with a (human|person)/.test(t)) return { level: "human", reason: "explicit human request", priority: "normal" };

  return { level: "routine" };
}

/** Back-compat: returns a non-null reason for any human/critical incident. */
export function detectCritical(text: string): string | null {
  const c = classifyIncident(text);
  return c.level === "routine" ? null : (c.reason ?? c.level);
}

/** Read-only account diagnostics for authenticated support (never fabricated). */
async function buildDiagnostics(userId: string): Promise<string> {
  const parts: string[] = [];
  const [user] = await db.select({ plan: usersTable.plan, status: usersTable.subscriptionStatus, periodEnd: usersTable.subscriptionPeriodEnd, cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd })
    .from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (user) {
    parts.push(`plan=${user.plan}`, `subscription_status=${user.status}`);
    if (user.cancelAtPeriodEnd) {
      if (user.periodEnd) parts.push(`subscription_end_date=${user.periodEnd.toISOString().slice(0, 10)}`);
      parts.push(`scheduled_cancellation=true`);
    } else if (user.periodEnd) {
      parts.push(`next_renewal_date=${user.periodEnd.toISOString().slice(0, 10)}`);
    }
  }
  const [wallet] = await db.select().from(videoWalletsTable).where(eq(videoWalletsTable.userId, userId)).limit(1);
  if (wallet) {
    const remaining = Math.max(0, wallet.monthlyVideoSeconds - wallet.monthlySecondsUsed);
    parts.push(`monthly_video_allowance=${wallet.monthlyVideoSeconds}s`, `remaining_monthly_video=${remaining}s`, `purchased_video_balance=${wallet.purchasedVideoSeconds}s`);
  }
  const [storage] = await db.select().from(storageUsageTable).where(eq(storageUsageTable.userId, userId)).limit(1);
  if (storage) parts.push(`storage_used_bytes=${storage.usedBytes}`);
  return parts.length ? `\n\nREAD-ONLY CUSTOMER DIAGNOSTICS (verbatim, do not invent beyond this): ${parts.join(", ")}` : "";
}

/** Dedicated AI support question — no ticket, no email for routine help.
 *  Public users get general answers only; authenticated users may receive
 *  read-only account context (their own plan/status). Escalation is offered
 *  rather than forced, except for deterministic critical incidents. */
router.post("/support/ai-question", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  const userId = auth?.userId ?? null;
  const { question, name, email } = req.body as { question?: string; name?: string; email?: string };
  if (!question?.trim()) { res.status(400).json({ error: "question is required" }); return; }

  const cls = classifyIncident(question);

  // Authenticated human/critical incident -> auto-create a ticket + notify + dedupe.
  if ((cls.level === "critical" || cls.level === "human") && userId) {
    const priority = cls.level === "critical" ? "critical" : (cls.priority ?? "high");
    const reason = cls.reason ?? cls.level;

    // Serialize concurrent submissions (advisory lock) + dedupe against OPEN
    // tickets only, appending new info to the existing relevant ticket.
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const fingerprint = incidentFingerprint(question);
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"support:" + userId + ":" + fingerprint}))`);
      const [existing] = await tx.select().from(supportTicketsTable)
        .where(and(eq(supportTicketsTable.userId, userId), eq(supportTicketsTable.dedupeKey, fingerprint), gte(supportTicketsTable.createdAt, since)))
        .orderBy(desc(supportTicketsTable.createdAt)).limit(1);

      // Identical retry -> return the existing open ticket WITHOUT duplicating a
      // thread message. Distinct incidents (different fingerprint) get new tickets.
      if (existing && existing.status !== "resolved" && existing.status !== "closed") {
        return { kind: "retry" as const, reference: existing.reference, ticketId: existing.id };
      }

      const [user] = await tx.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
      const reference = generateTicketReference();
      const customerEmail = email?.trim() || user?.email || "";
      const [ticket] = await tx.insert(supportTicketsTable).values({
        userId, reference,
        name: name?.trim() || "Customer",
        email: customerEmail,
        subject: question.trim().slice(0, 160),
        message: question.trim(),
        status: cls.level === "critical" ? "escalated" : "open",
        priority,
        category: reason,
        dedupeKey: fingerprint,
        escalatedAt: cls.level === "critical" ? new Date() : null,
      }).returning();
      await tx.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "customer", body: question.trim() });
      return { kind: "created" as const, reference, ticketId: ticket.id, subject: ticket.subject, email: customerEmail };
    });

    if (outcome.kind === "retry") {
      res.json({ response: `A ticket for this is already open (${outcome.reference}). Our team is on it — no need to open another.`, reference: outcome.reference, ticketId: outcome.ticketId, critical: cls.level === "critical", alreadyOpen: true });
      return;
    }

    const diag = await buildDiagnostics(userId);
    await db.insert(supportTicketMessagesTable).values({ ticketId: outcome.ticketId, role: "ai", body: `AI diagnostic summary — ${reason}.${diag}` });
    await notifyOwner({ id: outcome.ticketId, reference: outcome.reference, subject: outcome.subject, priority, category: reason, email: outcome.email }, reason);

    res.json({
      response: cls.level === "critical"
        ? `This is urgent — I've opened a critical support request (${outcome.reference}) and notified our team immediately.`
        : `I've opened a support request (${outcome.reference}) for this. A human will review it.`,
      reference: outcome.reference, ticketId: outcome.ticketId, critical: cls.level === "critical",
    });
    return;
  }

  // Anonymous human/critical -> collect contact info before confirming escalation.
  if (!userId && cls.level !== "routine") {
    res.json({
      response: `This needs a human. Please use Contact Support and provide your name and email so we can reach you.`,
      offerEscalation: true, needContact: true, critical: cls.level === "critical", criticalReason: cls.reason,
    });
    return;
  }

  // Routine -> AI answer (with read-only diagnostics for authenticated users).
  const context = userId ? await buildDiagnostics(userId) : "";
  try {
    const result = await generateSupportResponse("Customer", "AI support question", question.trim() + context);
    res.json({ response: result.response, offerEscalation: result.escalate, escalateReason: result.escalateReason });
  } catch {
    res.json({ response: "I'm having trouble answering right now. Please use Contact Support and a human will help.", offerEscalation: true });
  }
});

// ── Customer: my tickets / thread / follow-up (isolated by userId) ──────────

router.get("/support/my-tickets", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  const userId = auth?.userId;
  if (!userId) { res.status(401).json({ error: "Authentication required" }); return; }
  const tickets = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.userId, userId)).orderBy(desc(supportTicketsTable.createdAt));
  res.json({ tickets: tickets.map(serializeTicket) });
});

router.get("/support/tickets/:reference", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  const userId = auth?.userId;
  const ref = Array.isArray(req.params.reference) ? req.params.reference[0] : req.params.reference;
  const [ticket] = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.reference, ref ?? "")).limit(1);
  if (!ticket) { res.status(404).json({ error: "Ticket not found" }); return; }
  if (!userId || ticket.userId !== userId) { res.status(403).json({ error: "You do not have access to this ticket." }); return; }
  const messages = await db.select().from(supportTicketMessagesTable).where(eq(supportTicketMessagesTable.ticketId, ticket.id)).orderBy(asc(supportTicketMessagesTable.createdAt));
  res.json({ ticket: serializeTicket(ticket), messages: messages.map((m) => ({ id: m.id, role: m.role, body: m.body, createdAt: m.createdAt.toISOString() })) });
});

router.post("/support/tickets/:reference/messages", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  const userId = auth?.userId;
  if (!userId) { res.status(401).json({ error: "Authentication required" }); return; }
  const ref = Array.isArray(req.params.reference) ? req.params.reference[0] : req.params.reference;
  const { body } = req.body as { body?: string };
  if (!body?.trim()) { res.status(400).json({ error: "message is required" }); return; }
  const [ticket] = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.reference, ref ?? "")).limit(1);
  if (!ticket) { res.status(404).json({ error: "Ticket not found" }); return; }
  if (ticket.userId !== userId) { res.status(403).json({ error: "You do not have access to this ticket." }); return; }
  await db.insert(supportTicketMessagesTable).values({ ticketId: ticket.id, role: "customer", body: body.trim() });
  const reopen = ticket.status === "resolved";
  await db.update(supportTicketsTable)
    .set({ status: reopen ? "escalated" : ticket.status, resolvedAt: reopen ? null : ticket.resolvedAt, updatedAt: new Date() })
    .where(eq(supportTicketsTable.id, ticket.id));
  await notifyOwner(
    { id: ticket.id, reference: ticket.reference, subject: ticket.subject, priority: ticket.priority, category: ticket.category, email: ticket.email },
    "Customer follow-up",
  );
  res.json({ success: true });
});

// ── GET /owner/support/tickets ────────────────────────────────────────────────

router.get("/owner/support/tickets", requireOwner, async (req, res): Promise<void> => {
  try {
    const status = req.query.status as string | undefined;
    const tickets = await db
      .select()
      .from(supportTicketsTable)
      .where(status ? eq(supportTicketsTable.status, status) : undefined)
      .orderBy(desc(supportTicketsTable.createdAt));

    const [counts] = await db.select({ total: count() }).from(supportTicketsTable);
    const statusCounts = await db
      .select({ status: supportTicketsTable.status, cnt: count() })
      .from(supportTicketsTable)
      .groupBy(supportTicketsTable.status);

    const byStatus: Record<string, number> = {};
    for (const row of statusCounts) byStatus[row.status] = Number(row.cnt);

    res.json({
      tickets: tickets.map(t => ({
        ...t,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
        adminRepliedAt: t.adminRepliedAt?.toISOString() ?? null,
        escalatedAt: t.escalatedAt?.toISOString() ?? null,
      })),
      counts: {
        total: Number(counts?.total ?? 0),
        open: byStatus["open"] ?? 0,
        ai_responded: byStatus["ai_responded"] ?? 0,
        escalated: byStatus["escalated"] ?? 0,
        resolved: byStatus["resolved"] ?? 0,
      },
    });
  } catch (err) {
    req.log.error({ err }, "Error fetching support tickets");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PATCH /owner/support/tickets/:id ─────────────────────────────────────────

router.patch("/owner/support/tickets/:id", requireOwner, async (req, res): Promise<void> => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId ?? "", 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ticket ID" }); return; }

    const [ticket] = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, id)).limit(1);
    if (!ticket) { res.status(404).json({ error: "Ticket not found" }); return; }

    const { adminReply, status, priority, internalNote } = req.body as {
      adminReply?: string; status?: string; priority?: string; internalNote?: string;
    };
    const update: Partial<typeof supportTicketsTable.$inferInsert> = { updatedAt: new Date() };
    if (adminReply !== undefined && adminReply.trim()) {
      update.adminReply = adminReply.trim();
      update.adminRepliedAt = new Date();
      // A reply does NOT auto-resolve; status changes only when explicitly chosen.
      if (status === undefined && ticket.status === "open") update.status = "ai_responded";
    }
    if (status !== undefined) {
      update.status = status;
      if (status === "resolved") update.resolvedAt = new Date();
      if (status === "open" || status === "escalated") update.resolvedAt = null;
    }
    if (priority !== undefined && ["normal", "high", "critical"].includes(priority)) update.priority = priority;
    if (internalNote !== undefined) update.internalNote = internalNote.trim();

    const [updated] = await db
      .update(supportTicketsTable).set(update).where(eq(supportTicketsTable.id, id)).returning();

    if (adminReply?.trim()) {
      await db.insert(supportTicketMessagesTable).values({ ticketId: id, role: "admin", body: adminReply.trim() });
      await sendSupportEmail({
        ticketId: id,
        kind: "customer_reply",
        recipient: ticket.email,
        subject: `Re: ${ticket.subject} — GrowthForge Support (${ticket.reference ?? id})`,
        html: supportEmailHtml(ticket.name.split(" ")[0]!, adminReply.trim(), ticket.subject),
      });
    }

    res.json({
      ...updated,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
      adminRepliedAt: updated.adminRepliedAt?.toISOString() ?? null,
      escalatedAt: updated.escalatedAt?.toISOString() ?? null,
      resolvedAt: updated.resolvedAt?.toISOString() ?? null,
    });
  } catch (err) {
    req.log.error({ err }, "Error updating support ticket");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /owner/support/tickets/:id/escalate ──────────────────────────────────

router.post("/owner/support/tickets/:id/escalate", requireOwner, async (req, res): Promise<void> => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(rawId ?? "", 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid ticket ID" }); return; }

    const [ticket] = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, id)).limit(1);
    if (!ticket) { res.status(404).json({ error: "Ticket not found" }); return; }

    await db.update(supportTicketsTable)
      .set({ status: "escalated", escalatedAt: new Date(), updatedAt: new Date() })
      .where(eq(supportTicketsTable.id, id));

    await sendSupportEmail({
      ticketId: id,
      kind: "escalation",
      recipient: ESCALATION_EMAIL,
      subject: `🚨 Manually escalated: ${ticket.subject}`,
      html: escalationEmailHtml(ticket.name, ticket.email, ticket.subject, ticket.message, ticket.aiResponse ?? "(no AI response)", "Manually escalated by admin"),
    });

    res.json({ success: true });
  } catch (err) {
    req.log.error({ err }, "Error escalating ticket");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /owner/support/knowledge-base ────────────────────────────────────────

router.get("/owner/support/knowledge-base", requireOwner, async (_req, res): Promise<void> => {
  try {
    const [row] = await db.select().from(supportKnowledgeBaseTable).limit(1);
    res.json({
      content: row?.content ?? "",
      updatedAt: row?.updatedAt?.toISOString() ?? null,
    });
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /owner/support/knowledge-base ────────────────────────────────────────

router.put("/owner/support/knowledge-base", requireOwner, async (req, res): Promise<void> => {
  try {
    const { content } = req.body as { content?: string };
    if (typeof content !== "string") {
      res.status(400).json({ error: "content is required" });
      return;
    }

    if (content.trim().length > KB_MAX_CHARS) {
      res.status(422).json({
        error: `Knowledge base content is too long. Maximum allowed is ${KB_MAX_CHARS.toLocaleString()} characters; your content is ${content.trim().length.toLocaleString()} characters. Please shorten it before saving.`,
        limit: KB_MAX_CHARS,
        length: content.trim().length,
      });
      return;
    }

    const [existing] = await db.select({ id: supportKnowledgeBaseTable.id }).from(supportKnowledgeBaseTable).limit(1);

    let row;
    if (existing) {
      [row] = await db
        .update(supportKnowledgeBaseTable)
        .set({ content: content.trim(), updatedAt: new Date() })
        .where(eq(supportKnowledgeBaseTable.id, existing.id))
        .returning();
    } else {
      [row] = await db
        .insert(supportKnowledgeBaseTable)
        .values({ content: content.trim() })
        .returning();
    }

    invalidateKbCache();

    res.json({
      content: row.content,
      updatedAt: row.updatedAt.toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── Durable email retry (bounded, idempotent) ────────────────────────────────

export const EMAIL_MAX_ATTEMPTS = 5;

export async function retryFailedSupportEmails(): Promise<number> {
  if (!resend) return 0;
  const pending = await db
    .select()
    .from(supportEmailLogTable)
    .where(eq(supportEmailLogTable.status, "failed"));
  let retried = 0;
  for (const log of pending) {
    if (log.attempts >= EMAIL_MAX_ATTEMPTS) continue;
    try {
      const subject = log.subject ?? "GrowthForge Support";
      const body = log.html ?? `<div style="font-family:sans-serif"><p>Support notification for ticket #${log.ticketId ?? "—"}.</p></div>`;
      const out = await resend.emails.send({ from: SUPPORT_FROM, to: log.recipient, subject, html: body });
      if (out.error) throw new Error(out.error.message ?? "resend error");
      await db.update(supportEmailLogTable)
        .set({ status: "sent", sentAt: new Date(), attempts: log.attempts + 1, lastError: null })
        .where(eq(supportEmailLogTable.id, log.id));
      retried++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db.update(supportEmailLogTable)
        .set({ attempts: log.attempts + 1, lastError: msg })
        .where(eq(supportEmailLogTable.id, log.id));
    }
  }
  return retried;
}

router.post("/owner/support/retry-emails", requireOwner, async (_req, res): Promise<void> => {
  try {
    const retried = await retryFailedSupportEmails();
    res.json({ retried });
  } catch (err) {
    logger.warn({ err }, "Support email retry failed");
    res.status(500).json({ error: "Retry failed" });
  }
});

/** Background bounded email retry — runs every 5 minutes, unref'd so it never
 *  blocks shutdown. Retries failed deliveries up to EMAIL_MAX_ATTEMPTS times. */
/** Daily consolidated digest of ordinary (normal-priority) support requests,
 *  sent once a day instead of immediate owner emails. */
export async function sendDailySupportDigest(): Promise<void> {
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const ordinary = await db.select().from(supportTicketsTable)
    .where(and(eq(supportTicketsTable.priority, "normal"), gte(supportTicketsTable.createdAt, since)));
  if (ordinary.length === 0) return;
  const ownerEmail = await getOwnerEmail();
  if (!ownerEmail) return;
  const rows = ordinary.map((t) => `<li><b>${t.reference ?? t.id}</b> · ${t.subject} · ${t.category} · ${t.status}</li>`).join("");
  await sendSupportEmail({
    ticketId: null,
    kind: "daily_digest",
    recipient: ownerEmail,
    subject: `Daily support digest: ${ordinary.length} ordinary request(s)`,
    html: `<div style="font-family:sans-serif"><h3>Daily Support Digest</h3><p>${ordinary.length} ordinary request(s) in the last 24h (no immediate email sent):</p><ul>${rows}</ul></div>`,
  });
}

export function startSupportDailyDigest(): void {
  cron.schedule("0 9 * * *", () => {
    sendDailySupportDigest().catch((err) => logger.warn({ err }, "Daily support digest failed"));
  });
}

export function startSupportEmailRetry(): void {
  setInterval(() => {
    retryFailedSupportEmails().catch((err) => logger.warn({ err }, "Support email retry sweep failed"));
  }, 5 * 60 * 1000).unref();
}

export default router;
