import { Router, type IRouter } from "express";
import { eq, desc, and, isNull, inArray, ne } from "drizzle-orm";
import { db } from "@workspace/db";
import { contentTable, socialPostsTable, emailCampaignsTable, adCreativesTable, activityTable, metaConnectionsTable, businessSourcesTable, projectsTable, campaignReservationsTable, usersTable } from "@workspace/db";
import { consumeQuota, createQuotaRefund, meetsMinPlan, getQuotaRemaining, releaseQuota, resolveSubscription, PLAN_LIMITS } from "../lib/planLimits.js";
import { TrialDuplicateOperationError, TrialConflictingOperationError, TrialBudgetExceededError, TrialSoftRestrictedError } from "../lib/trialBudget.js";
import { randomUUID } from "node:crypto";
import { hashRequestContent } from "../lib/operationKey.js";
import { reserveCampaignQuota, heartbeatCampaignReservation, releaseCampaignReservation } from "../lib/campaignReservation.js";
import { runWithGenerationContext } from "../lib/generationContext.js";
import { generateAdCreatives, generateSocialPosts, generateEmailCampaign, generateContentPieces, type SocialPostResult, type EmailResult, type ContentPieceResult } from "../lib/contentGenerators.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { detectOutputLanguageFromText } from "../lib/languageValidation.js";
import {
  ListContentParams,
  GenerateContentParams,
  GenerateContentBody,
  GetContentParams,
  DeleteContentParams,
  UpdateContentParams,
  UpdateContentBody,
  ListSocialPostsParams,
  UpdateSocialPostParams,
  UpdateSocialPostBody,
  GenerateSocialPostsParams,
  GenerateSocialPostsBody,
  GetContentCalendarParams,
  GetSocialPostStatsParams,
  ListEmailsParams,
  GenerateEmailsParams,
  GenerateEmailsBody,
  SendEmailParams,
  SendEmailBody,
  ListAdsParams,
  GenerateAdsParams,
  GenerateAdsBody,
  GetMetaStatusParams,
  GetMetaConnectionParams,
  DisconnectMetaParams,
  PublishSocialPostParams,
  PublishSocialPostBody,
} from "@workspace/api-zod";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { recordGeneratedBatch, recordGenerated, hashContent } from "../lib/contentIntegrity.js";
import { generateAndUploadSocialImage } from "../lib/socialPostImages.js";
import { Resend } from "resend";
import { decryptToken, encryptToken, isEncryptedFormat } from "../lib/tokenCrypto.js";
import { signSocialShareToken, verifySocialShareToken, renderSocialShareHtml } from "../lib/socialSharePage.js";
import { publishPostToMeta } from "../lib/metaPublisher.js";
import { getGroundingContext } from "../lib/projectContext.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

// Content
router.get("/projects/:id/content", async (req, res): Promise<void> => {
  const params = ListContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const items = await db.select().from(contentTable).where(eq(contentTable.projectId, params.data.id)).orderBy(desc(contentTable.createdAt));
  res.json(items.map(c => ({ ...c, createdAt: c.createdAt.toISOString() })));
});

router.post("/projects/:id/content", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateContentBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  const type = parsed.data.type;
  const count = parsed.data.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > (type === "whitepaper" ? 1 : 3)) {
    res.status(400).json({ error: type === "whitepaper" ? "Generate one whitepaper at a time." : "Request between one and three drafts." });
    return;
  }

  // Content Engine AI generation is a paid feature (Get-Going+).
  // Trial budget is at ~$0.440/$0.45 cap - long-form content generation
  // (~$0.030-0.060 per call) would breach it; see trialLimits.ts for details.
  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "AI Content generation is available on the Get-Going plan and higher. Upgrade to unlock blog posts, whitepapers, case studies, and more - all grounded in your business." });
    return;
  }

  // Business analysis must be complete to ground the AI output
  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Complete your business analysis first - the Content Engine uses your brand voice, ICP, and value proposition to write content specific to your business." });
    return;
  }

  const quota = await consumeQuota(projectId, "long_form_content", count);
  if (!quota.allowed) { res.status(429).json({ error: quota.message }); return; }

  let inserted: (typeof contentTable.$inferSelect)[];
  try {
    const pieces: ContentPieceResult[] = await generateContentPieces(ctx, {
      type, count, prompt: parsed.data.prompt, locale: parsed.data.targetLocale ?? undefined,
    });
    inserted = await db.insert(contentTable).values(pieces.map(p => ({
      projectId, type, status: "draft", title: p.title, body: p.body,
      metaDescription: p.metaDescription, seoKeywords: p.seoKeywords,
      hookStrength: p.hookStrength, conversionPotential: p.conversionPotential,
      engagementPotential: p.engagementPotential, viralPotential: p.viralPotential,
    }))).returning();
  } catch (err) {
    req.log.error({ failure: err instanceof Error ? err.message.split(":")[0] : "Unknown failure", projectId, type },
      "Content Engine: AI generation failed");
    await releaseQuota(projectId, "long_form_content", count);
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: type === "whitepaper"
      ? "We couldn't generate or save a complete whitepaper. Try again with a narrower topic or shorter instructions."
      : "We couldn't generate or save the requested drafts. Please try again." });
    return;
  }

  await recordGeneratedBatch({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "content",
    items: inserted.map(c => ({
      id: c.id,
      data: { type, title: c.title, metaDescription: c.metaDescription },
      summary: `${type}: ${c.title}`,
    })),
  }).catch(err => req.log.error({ err, projectId }, "Content integrity audit write failed"));

  await db.insert(activityTable).values({
    projectId,
    type: "content",
    description: `Generated ${inserted.length} AI-powered ${type} content piece${inserted.length !== 1 ? "s" : ""}`,
  }).catch(err => req.log.error({ err, projectId }, "Content activity write failed"));

  res.json(inserted.map(c => ({ ...c, createdAt: c.createdAt.toISOString() })));
});

router.get("/projects/:id/content/:contentId", async (req, res): Promise<void> => {
  const params = GetContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [item] = await db.select().from(contentTable).where(and(eq(contentTable.id, params.data.contentId), eq(contentTable.projectId, params.data.id)));
  if (!item) { res.status(404).json({ error: "Content not found" }); return; }
  res.json({ ...item, createdAt: item.createdAt.toISOString() });
});

router.delete("/projects/:id/content/:contentId", async (req, res): Promise<void> => {
  const params = DeleteContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const [item] = await db.delete(contentTable).where(and(eq(contentTable.id, params.data.contentId), eq(contentTable.projectId, params.data.id))).returning();
  if (!item) { res.status(404).json({ error: "Content not found" }); return; }
  res.sendStatus(204);
});

router.patch("/projects/:id/content/:contentId", async (req, res): Promise<void> => {
  const params = UpdateContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const body = UpdateContentBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }

  const { id, contentId } = params.data;
  const patch: Record<string, unknown> = {};
  if (body.data.title !== undefined) patch.title = body.data.title;
  if (body.data.body !== undefined) patch.body = body.data.body;
  if (body.data.metaDescription !== undefined) patch.metaDescription = body.data.metaDescription;
  if (body.data.seoKeywords !== undefined) patch.seoKeywords = body.data.seoKeywords;

  const [updated] = await db
    .update(contentTable)
    .set(patch)
    .where(and(eq(contentTable.id, contentId), eq(contentTable.projectId, id)))
    .returning();
  if (!updated) { res.status(404).json({ error: "Content not found" }); return; }

  res.json({ ...updated, createdAt: updated.createdAt.toISOString() });
});

// Regenerate a single content piece in place (same record, fresh draft), so the
// Asset Library link and history stay intact. Reuses the same grounding + engine.
router.post("/projects/:id/content/:contentId/regenerate", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GetContentParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const projectId = params.data.id;
  const contentId = params.data.contentId;

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "AI Content generation is available on the Get-Going plan and higher." });
    return;
  }

  const [existing] = await db
    .select()
    .from(contentTable)
    .where(and(eq(contentTable.id, contentId), eq(contentTable.projectId, projectId)));
  if (!existing) { res.status(404).json({ error: "Content not found" }); return; }

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Complete your business analysis first - the Content Engine uses your brand voice and ICP to write content specific to your business." });
    return;
  }

  const prompt = typeof req.body?.prompt === "string" && req.body.prompt.trim()
    ? req.body.prompt.trim()
    : undefined;

  const quota = await consumeQuota(projectId, "long_form_content", 1);
  if (!quota.allowed) { res.status(429).json({ error: quota.message }); return; }

  let pieces: ContentPieceResult[];
  try {
    // Regenerating an existing item preserves its own language even if the
    // project's default language changed since it was first created.
    const existingLanguage = detectOutputLanguageFromText(
      [existing.title, existing.body ?? "", existing.metaDescription ?? ""].join("\n"),
    );
    pieces = await generateContentPieces(ctx, { type: existing.type, count: 1, prompt, locale: existingLanguage ?? undefined });
  } catch (err) {
    await releaseQuota(projectId, "long_form_content", 1);
    req.log.error({ err, projectId, contentId }, "Content Engine: regenerate failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(500).json({ error: "Regeneration failed. Please try again." });
    return;
  }

  const piece = pieces[0];
  if (!piece) {
    await releaseQuota(projectId, "long_form_content", 1);
    res.status(500).json({ error: "AI returned no content. Please try again." });
    return;
  }

  const [updated] = await db
    .update(contentTable)
    .set({
      title: piece.title,
      body: piece.body,
      metaDescription: piece.metaDescription,
      seoKeywords: piece.seoKeywords,
      hookStrength: piece.hookStrength,
      conversionPotential: piece.conversionPotential,
      engagementPotential: piece.engagementPotential,
      viralPotential: piece.viralPotential ?? 0,
    })
    .where(eq(contentTable.id, contentId))
    .returning();

  res.json({ ...updated, createdAt: updated.createdAt.toISOString() });
});

// Social Posts
router.get("/projects/:id/social-posts", async (req, res): Promise<void> => {
  const params = ListSocialPostsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const posts = await db.select().from(socialPostsTable).where(eq(socialPostsTable.projectId, params.data.id)).orderBy(desc(socialPostsTable.createdAt));
  res.json(posts.map(p => ({
    ...p,
    scheduledAt: p.scheduledAt?.toISOString() ?? null,
    publishedAt: p.publishedAt?.toISOString() ?? null,
    statsUpdatedAt: p.statsUpdatedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
  })));
});

router.patch("/projects/:id/social-posts/:postId", async (req, res): Promise<void> => {
  const params = UpdateSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const body = UpdateSocialPostBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }

  const { id, postId } = params.data;
  const patch: Record<string, unknown> = {};
  if (body.data.caption !== undefined) patch.caption = body.data.caption;
  if (body.data.hashtags !== undefined) patch.hashtags = body.data.hashtags;
  if (body.data.cta !== undefined) patch.cta = body.data.cta;

  const [updated] = await db
    .update(socialPostsTable)
    .set(patch)
    .where(and(eq(socialPostsTable.id, postId), eq(socialPostsTable.projectId, id)))
    .returning();
  if (!updated) { res.status(404).json({ error: "Social post not found" }); return; }

  res.json({
    ...updated,
    scheduledAt: updated.scheduledAt?.toISOString() ?? null,
    publishedAt: updated.publishedAt?.toISOString() ?? null,
    statsUpdatedAt: updated.statsUpdatedAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
  });
});

router.post("/projects/:id/social-posts", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateSocialPostsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateSocialPostsBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  let platforms = parsed.data.platforms;
  let perPlatform = parsed.data.count ?? 2;

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Run business analysis before generating social posts" });
    return;
  }

  // Trial (and paid monthly) quotas are small; a default of 3 platforms × 2 posts
  // would exceed the 5-post trial cap on the first click. Shrink the request to
  // whatever remaining quota exists instead of returning a hard error.
  const remaining = await getQuotaRemaining(projectId, "social_posts");
  if (remaining <= 0) {
    const quota = await consumeQuota(projectId, "social_posts", 1);
    res.status(403).json({ error: quota.allowed ? "Trial limit reached: social post generation is limited during your trial. Upgrade your plan to continue." : quota.message });
    return;
  }
  let requestedTotal = platforms.length * perPlatform;
  if (requestedTotal > remaining) {
    perPlatform = 1;
    platforms = platforms.slice(0, remaining);
    requestedTotal = platforms.length * perPlatform;
  }

  const quota = await consumeQuota(projectId, "social_posts", requestedTotal);
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  // Unsuccessful generations must not consume the customer's allowance. One
  // idempotent refund handle covers both failure stages below (text + images).
  const refundSocialQuota = createQuotaRefund(projectId, "social_posts", requestedTotal);

  let postResults: SocialPostResult[];
  try {
    postResults = await generateSocialPosts(ctx, { platforms, perPlatform, prompt: parsed.data.prompt, locale: parsed.data.targetLocale ?? undefined });
  } catch (err) {
    await refundSocialQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund social post quota"));
    if (err instanceof TrialDuplicateOperationError) {
      res.status(409).json({ error: "This generation is already in progress." });
      return;
    }
    if (err instanceof TrialConflictingOperationError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof TrialSoftRestrictedError || err instanceof TrialBudgetExceededError) {
      res.status(403).json({ error: err.message });
      return;
    }
    if (sendCustomerFacingAiError(res, err)) return;
    req.log?.error?.({ err }, "Social post generation failed");
    res.status(502).json({ error: "Failed to generate social posts" });
    return;
  }

  // Owner-approved WaveSpeed FLUX Schnell is the social-image provider. Trial image cost
  // is reserved/reconciled against the same cumulative ledger as trial text.
  let imageUrls: string[];
  try {
    imageUrls = await Promise.all(postResults.map((post) => {
      if (!post.imagePrompt?.trim()) throw new Error(`AI returned no visual brief for ${post.platform} post.`);
      return generateAndUploadSocialImage(post.imagePrompt, post.platform, req.log);
    }));
  } catch (err) {
    req.log.error({ err, projectId, imageProvider: "wavespeed", imageModel: "wavespeed-ai/flux-schnell" }, "Social post raster generation failed");
    await refundSocialQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund social post quota"));
    const status = err instanceof TrialSoftRestrictedError || err instanceof TrialBudgetExceededError ? 403 : 502;
    res.status(status).json({
      error: err instanceof Error ? err.message : "Social post images could not be generated.",
      provider: "wavespeed",
    });
    return;
  }

  const toInsert = postResults.map((p, i) => ({
    projectId,
    status: "draft" as const,
    platform: p.platform,
    caption: p.caption,
    hashtags: p.hashtags,
    cta: p.cta,
    imageUrl: imageUrls[i],
  }));

  const inserted = await db.insert(socialPostsTable).values(toInsert).returning();

  await recordGeneratedBatch({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "social_posts",
    items: inserted.map((p) => ({
      id: p.id,
      data: { platform: p.platform, caption: p.caption, hashtags: p.hashtags, cta: p.cta },
      summary: `${p.platform} social post`,
    })),
  });

  await db.insert(activityTable).values({
    projectId,
    type: "social",
    description: `Generated ${inserted.length} social posts across ${platforms.join(", ")}`,
  });

  res.json(inserted.map(p => ({
    ...p,
    scheduledAt: p.scheduledAt?.toISOString() ?? null,
    publishedAt: p.publishedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
  })));
});

router.get("/projects/:id/content-calendar", async (req, res): Promise<void> => {
  const params = GetContentCalendarParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const posts = await db.select().from(socialPostsTable).where(eq(socialPostsTable.projectId, params.data.id)).orderBy(desc(socialPostsTable.createdAt));

  const calendar: Record<string, typeof posts> = {};
  const today = new Date();
  posts.forEach((post, i) => {
    const date = new Date(today);
    date.setDate(today.getDate() + Math.floor(i / 2));
    const key = date.toISOString().split("T")[0];
    if (!calendar[key]) calendar[key] = [];
    calendar[key].push(post);
  });

  const result = Object.entries(calendar).map(([date, calPosts]) => ({
    date,
    posts: calPosts.map(p => ({
      ...p,
      scheduledAt: p.scheduledAt?.toISOString() ?? null,
      publishedAt: p.publishedAt?.toISOString() ?? null,
      createdAt: p.createdAt.toISOString(),
    })),
  }));

  res.json(result);
});

// Emails
router.get("/projects/:id/emails", async (req, res): Promise<void> => {
  const params = ListEmailsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const emails = await db.select().from(emailCampaignsTable).where(eq(emailCampaignsTable.projectId, params.data.id)).orderBy(desc(emailCampaignsTable.createdAt));
  res.json(emails.map(e => ({ ...e, openRate: null, clickRate: null, sentAt: e.sentAt?.toISOString() ?? null, createdAt: e.createdAt.toISOString() })));
});

router.post("/projects/:id/emails", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateEmailsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateEmailsBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  const type = parsed.data.type;

  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Run business analysis before generating an email campaign" });
    return;
  }

  const quota = await consumeQuota(projectId, "email_campaigns", 1);
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  const refundEmailQuota = createQuotaRefund(projectId, "email_campaigns", 1);

  let emailResult: EmailResult;
  try {
    emailResult = await generateEmailCampaign(ctx, { type, subjectHint: parsed.data.subject, prompt: parsed.data.prompt, locale: parsed.data.targetLocale ?? undefined });
  } catch (err) {
    await refundEmailQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund email campaign quota"));
    req.log.error({ err }, "Email campaign generation failed");
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Failed to generate email campaign" });
    return;
  }

  const [email] = await db.insert(emailCampaignsTable).values({
    projectId,
    type,
    status: "draft",
    ...emailResult,
  }).returning();

  if (email) {
    await recordGenerated({
      userId: req.project!.ownerId!,
      projectId,
      contentType: "email_campaign",
      contentId: String(email.id),
      contentHash: hashContent({ type: email.type, subject: email.subject, body: email.body }),
      summary: `${type} email: ${email.subject ?? "(no subject)"}`,
    });
  }

  await db.insert(activityTable).values({
    projectId,
    type: "email",
    description: `Generated ${type} email campaign`,
  });

  res.json({ ...email!, openRate: null, clickRate: null, createdAt: email!.createdAt.toISOString() });
});

router.get("/projects/:id/emails/send-config", async (req, res): Promise<void> => {
  res.json({
    configured: !!process.env.RESEND_API_KEY,
    fromAddress: "marketing@usegrowthforge.com",
  });
});

router.post("/projects/:id/emails/:emailId/send", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = SendEmailParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = SendEmailBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const { id: projectId, emailId } = params.data;
  const { recipients } = parsed.data;

  const [email] = await db.select().from(emailCampaignsTable).where(eq(emailCampaignsTable.id, emailId));
  if (!email || email.projectId !== projectId) { res.status(404).json({ error: "Email campaign not found" }); return; }
  if (email.status === "sent") { res.status(400).json({ error: "This campaign has already been sent" }); return; }

  // Require completed business analysis before sending (same gate as generation)
  const ctx = await getGroundingContext(projectId);
  if (!ctx) {
    res.status(409).json({ error: "Run business analysis before sending email campaigns" });
    return;
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) { res.status(503).json({ error: "Email sending is not configured (missing RESEND_API_KEY)" }); return; }

  const resend = new Resend(apiKey);

  // ── Template variable substitution ───────────────────────────
  function substituteVars(text: string, r: { email: string; firstName?: string | null; lastName?: string | null; company?: string | null }): string {
    const firstName  = r.firstName  || "there";
    const lastName   = r.lastName   || "";
    const fullName   = [r.firstName, r.lastName].filter(Boolean).join(" ") || "there";
    const company    = r.company    || "";
    return text
      .replace(/\{\{first_name\}\}/gi,  firstName)
      .replace(/\{\{last_name\}\}/gi,   lastName)
      .replace(/\{\{full_name\}\}/gi,   fullName)
      .replace(/\{\{name\}\}/gi,        fullName)
      .replace(/\{\{company\}\}/gi,     company)
      .replace(/\{\{email\}\}/gi,       r.email);
  }

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const validRecipients = recipients.filter(r => EMAIL_RE.test(r.email));
  if (validRecipients.length === 0) { res.status(400).json({ error: "No valid email addresses provided" }); return; }

  let failCount = 0;
  const BATCH_SIZE = 50;
  for (let i = 0; i < validRecipients.length; i += BATCH_SIZE) {
    const batch = validRecipients.slice(i, i + BATCH_SIZE);
    const headers: Record<string, string> = { "X-Entity-Ref-ID": String(email.id) };
    if (email.previewText) headers["X-Preview-Text"] = email.previewText;
    const { error } = await resend.batch.send(
      batch.map(r => ({
        from: "GrowthForge AI <marketing@usegrowthforge.com>",
        to: r.email,
        subject: substituteVars(email.subject, r),
        text:    substituteVars(email.body ?? email.subject, r),
        headers,
      }))
    );
    if (error) {
      req.log.error({ error, emailId }, "Resend batch send failed");
      failCount += batch.length;
    }
  }

  const validEmails = validRecipients; // alias for count below

  const sentCount = validEmails.length - failCount;

  // Only mark as sent if at least one recipient succeeded - preserves retry ability on full failure
  let updated: typeof email | undefined;
  if (sentCount > 0) {
    const [row] = await db.update(emailCampaignsTable)
      .set({ status: "sent", sentAt: new Date(), recipientCount: sentCount })
      .where(eq(emailCampaignsTable.id, emailId))
      .returning();
    updated = row;

    await db.insert(activityTable).values({
      projectId,
      type: "email",
      description: `Sent "${email.subject}" to ${sentCount} recipient${sentCount !== 1 ? "s" : ""}${failCount > 0 ? ` (${failCount} failed)` : ""}`,
    });
  } else {
    // Full failure - don't mark sent, surface the error so user can retry
    res.status(502).json({
      error: "All sends failed. Check that marketing@usegrowthforge.com is verified in your Resend dashboard.",
      sentCount: 0,
      failCount,
    });
    return;
  }

  res.json({
    ...updated!,
    openRate: null,
    clickRate: null,
    sentAt: updated!.sentAt?.toISOString() ?? null,
    createdAt: updated!.createdAt.toISOString(),
    sentCount,
    failCount,
  });
});

// Meta connection status
router.get("/projects/:id/meta/status", async (req, res): Promise<void> => {
  const params = GetMetaStatusParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const [conn] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId, params.data.id)).limit(1);
  if (!conn) {
    res.json({ connected: false, decryptable: false });
    return;
  }

  let decryptable = false;
  try {
    if (!isEncryptedFormat(conn.pageAccessToken)) {
      decryptable = true;
    } else {
      decryptToken(conn.pageAccessToken);
      decryptable = true;
    }
  } catch {
    decryptable = false;
  }

  res.json({ connected: true, decryptable });
});

router.get("/projects/:id/meta-connection", async (req, res): Promise<void> => {
  const params = GetMetaConnectionParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const [conn] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId, params.data.id));
  if (!conn) {
    res.json({ connected: false, pageId: null, pageName: null, instagramAccountId: null, connectedAt: null });
    return;
  }
  res.set("Cache-Control", "no-store");
  let valid = false;
  let instagramName: string | null = null;
  let linked = false;
  try {
    const token = isEncryptedFormat(conn.pageAccessToken) ? decryptToken(conn.pageAccessToken) : conn.pageAccessToken;
    const headers = { Authorization: `Bearer ${token}` };
    const page = await fetch(`https://graph.facebook.com/v24.0/me?fields=id,name`, { headers, signal: AbortSignal.timeout(6000) });
    const identity = await page.json() as { id?: string; error?: { code: number } };
    if (!page.ok && ![190,102,10,200].includes(identity.error?.code ?? 0)) throw new Error("Unavailable");
    valid = page.ok && identity.id === conn.pageId;
    if (valid && conn.instagramAccountId) {
      const ig = await fetch(`https://graph.facebook.com/v24.0/${conn.pageId}?fields=instagram_business_account{id,username}`, { headers, signal: AbortSignal.timeout(6000) });
      const data = await ig.json() as { instagram_business_account?: { id: string; username?: string } };
      if (ig.status >= 500 || ig.status === 429) throw new Error("Unavailable");
      linked = ig.ok && data.instagram_business_account?.id === conn.instagramAccountId;
      instagramName = linked ? data.instagram_business_account?.username ?? null : null;
    }
  } catch { res.status(503).json({ error: "Could not verify Meta connection. Retry." }); return; }
  res.json({ connected: valid && (conn.facebookEnabled || linked), facebookConnected: valid && conn.facebookEnabled,
    facebookInvalid: !valid && conn.facebookEnabled, instagramInvalid: !!conn.instagramAccountId && !linked,
    pageId: conn.pageId, pageName: conn.pageName, instagramName,
    instagramAccountId: linked ? conn.instagramAccountId : null, connectedAt: conn.connectedAt.toISOString() });
});

router.delete("/projects/:id/meta-connection", async (req, res): Promise<void> => {
  const params = DisconnectMetaParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: "Invalid project" }); return; }
  const platform = req.query.platform;
  if (platform !== undefined && platform !== "facebook" && platform !== "instagram") {
    res.status(400).json({ error: "Invalid platform" }); return;
  }
  await db.transaction(async tx => {
    const table = metaConnectionsTable;
    const match = eq(table.projectId, params.data.id);
    const [row] = await tx.select().from(table).where(match).for("update");
    if (!row) return;
    if (platform === "facebook" && row.instagramAccountId) await tx.update(table).set({ facebookEnabled: false }).where(match);
    else if (platform === "instagram" && row.facebookEnabled) await tx.update(table).set({ instagramAccountId: null }).where(match);
    else await tx.delete(table).where(match);
  });
  res.sendStatus(204);
});

// Fetch engagement stats for a published social post from Meta Graph API
/**
 * Builds the absolute, publicly reachable URL for a social post's share page.
 * Behind Caddy the request arrives as http on localhost, so the forwarded
 * proto/host win - otherwise the link a platform crawler fetches would be
 * unreachable.
 */
function buildPublicShareBase(req: { headers: Record<string, unknown>; protocol: string }, postId: number): string {
  // A client-owned domain keeps our hostname off the link card the audience
  // sees. Set SHARE_PUBLIC_BASE_URL (e.g. https://links.clientdomain.com) and
  // point it at this API; without it we fall back to the request host.
  const configured = process.env.SHARE_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  if (configured) return `${configured}/api/share/social-post/${postId}`;
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const proto = forwardedProto || req.protocol || "https";
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]?.trim();
  return `${proto}://${host}/api/share/social-post/${postId}`;
}

/** Page URL a platform crawler fetches; the token keeps drafts unenumerable. */
function buildPublicShareUrl(req: { headers: Record<string, unknown>; protocol: string }, postId: number): string {
  return `${buildPublicShareBase(req, postId)}?t=${signSocialShareToken(postId)}`;
}

/** Stable, non-expiring image URL for the same share page. */
function buildPublicShareImageUrl(req: { headers: Record<string, unknown>; protocol: string }, postId: number): string {
  return `${buildPublicShareBase(req, postId)}/image?t=${signSocialShareToken(postId)}`;
}

/**
 * Public, session-free share page. Platforms build their composer preview from
 * the Open Graph tags rendered here; the signed token prevents enumerating
 * other people's drafts.
 */
router.get("/share/social-post/:postId", async (req, res): Promise<void> => {
  const postId = parseInt(req.params.postId, 10);
  if (Number.isNaN(postId) || !verifySocialShareToken(postId, req.query.t as string | undefined)) {
    res.status(403).type("text/plain").send("This share link is invalid or has expired.");
    return;
  }
  const [post] = await db.select().from(socialPostsTable).where(eq(socialPostsTable.id, postId));
  if (!post) {
    res.status(404).type("text/plain").send("Post not found.");
    return;
  }
  // The client's brand, never ours: this name is printed on the platform card.
  const [project] = await db
    .select({ name: projectsTable.name, brandingCompanyName: projectsTable.brandingCompanyName })
    .from(projectsTable)
    .where(eq(projectsTable.id, post.projectId));
  res
    .status(200)
    .type("text/html")
    .set("Cache-Control", "public, max-age=300")
    .send(renderSocialShareHtml({
      caption: post.caption,
      hashtags: post.hashtags,
      cta: post.cta,
      // Point at our own stable endpoint: storage URLs are signed and expire,
      // which would break a post that someone shares and revisits later.
      imageUrl: post.imageUrl ? buildPublicShareImageUrl(req, post.id) : null,
      platform: post.platform,
      siteName: project?.brandingCompanyName || project?.name || null,
    }));
});

/**
 * Streams the post image for the public share page. Keeps og:image stable and
 * free of expiring storage signatures, which matters because a crawler may
 * fetch the page long after the link was created.
 */
router.get("/share/social-post/:postId/image", async (req, res): Promise<void> => {
  const postId = parseInt(req.params.postId, 10);
  if (Number.isNaN(postId) || !verifySocialShareToken(postId, req.query.t as string | undefined)) {
    res.status(403).type("text/plain").send("Invalid share link.");
    return;
  }
  const [post] = await db
    .select({ imageUrl: socialPostsTable.imageUrl })
    .from(socialPostsTable)
    .where(eq(socialPostsTable.id, postId));
  if (!post?.imageUrl) {
    res.status(404).type("text/plain").send("No image for this post.");
    return;
  }
  try {
    const upstream = await fetch(post.imageUrl);
    if (!upstream.ok || !upstream.body) {
      res.status(502).type("text/plain").send("Could not load the post image.");
      return;
    }
    res
      .status(200)
      .type(upstream.headers.get("content-type") ?? "image/jpeg")
      .set("Cache-Control", "public, max-age=86400")
      .set("Content-Disposition", "inline");
    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.send(buffer);
  } catch {
    res.status(502).type("text/plain").send("Could not load the post image.");
  }
});

/**
 * Issues the share link for the in-app Share button. Kept as an endpoint (rather
 * than a client-computed URL) so the signing secret never reaches the browser.
 */
/**
 * Meta's Business Suite composer needs both the Page asset id and the owning
 * Business portfolio id. A Page access token cannot read the portfolio
 * (Graph returns no `business` field for it), so the portfolio is configured:
 * META_PAGE_BUSINESS_IDS as {"<pageId>":"<businessId>"}, or META_BUSINESS_ID
 * when every Page in this deployment belongs to one portfolio.
 */
function resolveMetaBusinessId(pageId: string | null | undefined): string | null {
  if (!pageId) return null;
  const map = process.env.META_PAGE_BUSINESS_IDS?.trim();
  if (map) {
    try {
      const parsed = JSON.parse(map) as Record<string, string>;
      if (parsed[pageId]) return String(parsed[pageId]);
    } catch {
      // Malformed map - fall through to the deployment-wide value.
    }
  }
  const fallback = process.env.META_BUSINESS_ID?.trim();
  return fallback || null;
}

router.post("/projects/:id/social-posts/:postId/share-link", async (req, res): Promise<void> => {
  const params = UpdateSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const { id, postId } = params.data;
  const [post] = await db
    .select()
    .from(socialPostsTable)
    .where(and(eq(socialPostsTable.id, postId), eq(socialPostsTable.projectId, id)));
  if (!post) { res.status(404).json({ error: "Social post not found" }); return; }

  const [savedMeta] = await db
    .select({ pageId: metaConnectionsTable.pageId, pageName: metaConnectionsTable.pageName, facebookEnabled: metaConnectionsTable.facebookEnabled, instagramAccountId: metaConnectionsTable.instagramAccountId })
    .from(metaConnectionsTable)
    .where(eq(metaConnectionsTable.projectId, id))
    .limit(1);

  const metaConnection = (post.platform === "instagram" ? savedMeta?.instagramAccountId : savedMeta?.facebookEnabled) ? savedMeta : null;
  const caption = [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");
  const url = buildPublicShareUrl(req, post.id);
  // Serve the image from the same stable, non-expiring endpoint the crawler uses.
  const imageUrl = post.imageUrl ? buildPublicShareImageUrl(req, post.id) : null;
  res.json({
    url,
    caption,
    imageUrl,
    metaPageId: metaConnection?.pageId ?? null,
    metaPageName: metaConnection?.pageName ?? null,
    metaBusinessId: resolveMetaBusinessId(metaConnection?.pageId),
  });
});

/**
 * Authenticated, same-origin stream of a post's image so the browser can
 * download/convert it to PNG without hitting CORS on the private storage
 * signed URL. Project-scoped via the `:id` ownership param.
 */
router.get("/projects/:id/social-posts/:postId/image", async (req, res): Promise<void> => {
  const params = UpdateSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const { id, postId } = params.data;
  const [post] = await db
    .select({ imageUrl: socialPostsTable.imageUrl })
    .from(socialPostsTable)
    .where(and(eq(socialPostsTable.id, postId), eq(socialPostsTable.projectId, id)));
  if (!post?.imageUrl) { res.status(404).json({ error: "No image for this post" }); return; }
  try {
    const upstream = await fetch(post.imageUrl);
    if (!upstream.ok || !upstream.body) { res.status(502).json({ error: "Could not load the post image" }); return; }
    res
      .status(200)
      .type(upstream.headers.get("content-type") ?? "image/jpeg")
      .set("Cache-Control", "private, max-age=3600")
      .set("Content-Disposition", "inline")
      .send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).json({ error: "Could not load the post image" });
  }
});

router.get("/projects/:id/social-posts/:postId/stats", async (req, res): Promise<void> => {
  const params = GetSocialPostStatsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const { id: projectId, postId } = params.data;

  const [post] = await db.select().from(socialPostsTable).where(eq(socialPostsTable.id, postId));
  if (!post || post.projectId !== projectId) { res.status(404).json({ error: "Social post not found" }); return; }
  if (post.status !== "published" || !post.externalPostId) {
    res.status(400).json({ error: "Post is not published or has no external ID" });
    return;
  }

  const [conn] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId, projectId));
  if (!conn) {
    const hasCached = post.statsLikes != null || post.statsComments != null || post.statsReach != null;
    if (hasCached) {
      res.json({
        postId: post.id,
        externalPostId: post.externalPostId,
        likes: post.statsLikes ?? null,
        comments: post.statsComments ?? null,
        reach: post.statsReach ?? null,
        statsUpdatedAt: post.statsUpdatedAt?.toISOString() ?? null,
        cached: true,
      });
      return;
    }
    res.status(404).json({ error: "No Meta account connected" });
    return;
  }

  let pageToken: string;
  if (!isEncryptedFormat(conn.pageAccessToken)) {
    pageToken = conn.pageAccessToken;
  } else {
    try {
      pageToken = decryptToken(conn.pageAccessToken);
    } catch (err) {
      req.log.error({ err }, "Failed to decrypt Meta page access token");
      res.status(500).json({ error: "Your Facebook connection credentials could not be read. Please reconnect your Facebook account and try again." });
      return;
    }
  }

  // Fetch insights from Graph API - platform-specific field shapes
  let likes: number | null = null;
  let comments: number | null = null;
  let reach: number | null = null;

  try {
    if (post.platform === "instagram") {
      // Instagram Media API uses flat fields: like_count, comments_count
      const igUrl = `https://graph.facebook.com/v24.0/${post.externalPostId}?fields=like_count,comments_count&access_token=${pageToken}`;
      const igRes = await fetch(igUrl);
      const igData = await igRes.json() as {
        like_count?: number;
        comments_count?: number;
        error?: { message: string };
      };

      if (igData.error) {
        req.log.error({ igData, postId }, "Graph API returned error for Instagram post stats");
        res.status(502).json({ error: igData.error.message ?? "Graph API returned an error" });
        return;
      }

      likes = igData.like_count ?? null;
      comments = igData.comments_count ?? null;
      // Instagram reach is not available via this endpoint without Business Discovery API
    } else {
      // Facebook Page post: use edge summary for likes/comments + insights for reach
      const fields = "likes.summary(true),comments.summary(true)";
      const fbUrl = `https://graph.facebook.com/v24.0/${post.externalPostId}?fields=${fields}&access_token=${pageToken}`;
      const fbRes = await fetch(fbUrl);
      const fbData = await fbRes.json() as {
        likes?: { summary?: { total_count?: number } };
        comments?: { summary?: { total_count?: number } };
        error?: { message: string };
      };

      if (fbData.error) {
        req.log.error({ fbData, postId }, "Graph API returned error for Facebook post stats");
        res.status(502).json({ error: fbData.error.message ?? "Graph API returned an error" });
        return;
      }

      likes = fbData.likes?.summary?.total_count ?? null;
      comments = fbData.comments?.summary?.total_count ?? null;

      // Reach: post_impressions_unique from the insights endpoint
      const insightsUrl = `https://graph.facebook.com/v24.0/${post.externalPostId}/insights?metric=post_impressions_unique&access_token=${pageToken}`;
      const insightsRes = await fetch(insightsUrl);
      const insightsData = await insightsRes.json() as {
        data?: Array<{ values?: Array<{ value?: number }> }>;
        error?: { message: string };
      };

      if (!insightsData.error && insightsData.data?.[0]?.values?.[0]?.value !== undefined) {
        reach = insightsData.data[0].values[0].value;
      }
    }
  } catch (err) {
    req.log.error({ err }, "Meta Graph API stats call failed");
    res.status(502).json({ error: "Failed to reach Meta Graph API" });
    return;
  }

  // Cache the fetched stats on the post row
  const now = new Date();
  await db
    .update(socialPostsTable)
    .set({ statsLikes: likes, statsComments: comments, statsReach: reach, statsUpdatedAt: now })
    .where(eq(socialPostsTable.id, postId));

  res.json({
    postId: post.id,
    externalPostId: post.externalPostId,
    likes,
    comments,
    reach,
    statsUpdatedAt: now.toISOString(),
  });
});

// GraphApiError and MetaApiShapeError are imported from lib/metaApiSchemas.ts

// Publish social post to Meta (Facebook / Instagram)
//
// Idempotency design:
//   1. externalPostId guard - if the Graph API call already succeeded on a prior attempt
//      but the subsequent DB update timed out, externalPostId is already set. We detect
//      this and complete the DB state without calling the Graph API again (no duplicate post).
//   2. Optimistic concurrency lock - we atomically transition status draft → publishing
//      before the API call. Concurrent requests find no matching draft row and get 409.
//   3. Failure classification - only definitive Graph API rejections (GraphApiError) roll
//      the post back to "draft". Network/transport errors are ambiguous: Meta may have
//      already accepted the request, so the post stays "publishing" and the user is told
//      to check their page before retrying. This prevents duplicate posts on retry.
//   4. Post-publish DB write resilience - after a successful Graph API call the externalPostId
//      is written with up to 3 attempts. If all fail the post stays "publishing" with the
//      externalPostId logged so it can be recovered; the next retry hits the externalPostId
//      guard (1) and completes the DB state without calling Meta again.
//   Note: Meta's Graph API does not support idempotency keys for feed/media publish
//   endpoints. The externalPostId check (1) and the atomic status lock (2) together
//   provide equivalent application-level deduplication guarantees.
router.post("/projects/:id/social-posts/:postId/publish", async (req, res): Promise<void> => {
  const params = PublishSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const body = PublishSocialPostBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: body.error.message }); return; }

  const { id: projectId, postId } = params.data;
  const { platform } = body.data;

  const [post] = await db.select().from(socialPostsTable).where(eq(socialPostsTable.id, postId));
  if (!post || post.projectId !== projectId) { res.status(404).json({ error: "Social post not found" }); return; }

  // Guard 1: externalPostId already set means the Graph API call succeeded on a previous
  // attempt but the DB update never completed (e.g. request timed out mid-flight).
  // Idempotently complete the DB state without calling Meta again.
  if (post.externalPostId) {
    if (post.status !== "published") {
      const [fixed] = await db
        .update(socialPostsTable)
        .set({ status: "published", publishedAt: post.publishedAt ?? new Date() })
        .where(eq(socialPostsTable.id, postId))
        .returning();
      res.json({
        ...fixed,
        scheduledAt: fixed.scheduledAt?.toISOString() ?? null,
        publishedAt: fixed.publishedAt?.toISOString() ?? null,
        createdAt: fixed.createdAt.toISOString(),
      });
    } else {
      res.status(400).json({ error: "Post already published" });
    }
    return;
  }

  if (post.status === "published") {
    res.status(400).json({ error: "Post already published" });
    return;
  }

  if (post.status === "publishing") {
    res.status(409).json({ error: "A publish is already in progress for this post. Please try again in a moment." });
    return;
  }

  // Guard 2: atomically claim the publish slot - transition draft → publishing only when
  // status is still "draft" AND externalPostId is still NULL. Any concurrent request will
  // find no matching row and be rejected with 409 before reaching the Graph API.
  const [locked] = await db
    .update(socialPostsTable)
    .set({ status: "publishing", publishingAt: new Date() })
    .where(and(
      eq(socialPostsTable.id, postId),
      eq(socialPostsTable.status, "draft"),
      isNull(socialPostsTable.externalPostId),
    ))
    .returning();

  if (!locked) {
    res.status(409).json({ error: "A publish is already in progress for this post" });
    return;
  }

  // Roll back to draft on any failure so the user can retry
  const rollbackToDraft = async () => {
    try {
      await db
        .update(socialPostsTable)
        .set({ status: "draft", publishingAt: null })
        .where(eq(socialPostsTable.id, postId));
    } catch (rbErr) {
      req.log.error({ rbErr, postId }, "Failed to roll back publishing status to draft");
    }
  };

  const [conn] = await db.select().from(metaConnectionsTable).where(eq(metaConnectionsTable.projectId, projectId));
  // Only block when the requested platform is not actually connected. A post
  // created for one platform may still be published to the other connected
  // platform (pre-existing behaviour, preserved by f84572c follow-up).
  if (!conn || (platform === "facebook" && !conn.facebookEnabled)) {
    await rollbackToDraft();
    res.status(404).json({ error: "No Meta account connected. Connect Facebook first." });
    return;
  }

  if (platform === "instagram" && !conn.instagramAccountId) {
    await rollbackToDraft();
    res.status(400).json({ error: "No Instagram Business Account linked to the connected Facebook Page." });
    return;
  }

  const content = [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");

  // Resolve the page access token - migrating legacy plaintext rows on first read.
  let pageToken: string;
  if (!isEncryptedFormat(conn.pageAccessToken)) {
    pageToken = conn.pageAccessToken;
    try {
      const reEncrypted = encryptToken(pageToken);
      await db
        .update(metaConnectionsTable)
        .set({ pageAccessToken: reEncrypted })
        .where(eq(metaConnectionsTable.projectId, projectId));
      req.log.info({ projectId }, "Migrated plaintext Meta page token to encrypted form");
    } catch (encErr) {
      req.log.warn({ encErr }, "Could not re-encrypt legacy Meta token - will use plaintext for this request");
    }
  } else {
    try {
      pageToken = decryptToken(conn.pageAccessToken);
    } catch (err) {
      await rollbackToDraft();
      req.log.error({ err }, "Failed to decrypt Meta page access token");
      res.status(500).json({ error: "Your Facebook connection credentials could not be read. Please reconnect your Facebook account and try again." });
      return;
    }
  }

  const result = await publishPostToMeta(
    {
      postId,
      platform: platform as "facebook" | "instagram",
      content,
      pageToken,
      pageId: conn.pageId,
      instagramAccountId: conn.instagramAccountId ?? null,
      imageUrl: post.imageUrl,
    },
    req.log,
  );

  if (!result.ok) {
    if (result.rollback) await rollbackToDraft();
    const statusCode = result.externalPostId ? 500 : 502;
    res.status(statusCode).json({
      error: result.message,
      ...(result.externalPostId ? { externalPostId: result.externalPostId } : {}),
    });
    return;
  }

  await db.insert(activityTable).values({
    projectId,
    type: "social",
    description: `Published "${post.caption.slice(0, 60)}..." to ${platform}`,
  });

  const [finalPost] = await db.select().from(socialPostsTable).where(eq(socialPostsTable.id, postId));
  res.json({
    ...finalPost,
    scheduledAt: finalPost.scheduledAt?.toISOString() ?? null,
    publishedAt: finalPost.publishedAt?.toISOString() ?? null,
    createdAt: finalPost.createdAt.toISOString(),
  });
});

// Schedule a social post for future auto-publishing (Get-Going+ only)
// The scheduled publisher (lib/scheduledPublisher.ts) picks these up every minute and
// publishes them to Meta automatically. Non-Meta platforms (LinkedIn, TikTok, X) keep
// the scheduledAt as a reminder but are not auto-published.
router.patch("/projects/:id/social-posts/:postId/schedule", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = PublishSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "Social Scheduling is available on the Get-Going plan and higher. Upgrade to unlock this feature." });
    return;
  }

  const { id: projectId, postId } = params.data;
  const { scheduledAt: scheduledAtRaw } = req.body as { scheduledAt?: unknown };
  if (typeof scheduledAtRaw !== "string" || !scheduledAtRaw) {
    res.status(400).json({ error: "scheduledAt is required" });
    return;
  }
  const scheduledAt = new Date(scheduledAtRaw);
  if (isNaN(scheduledAt.getTime())) {
    res.status(400).json({ error: "scheduledAt must be a valid date" });
    return;
  }
  if (scheduledAt <= new Date()) {
    res.status(400).json({ error: "Scheduled time must be in the future" });
    return;
  }

  const [post] = await db.select().from(socialPostsTable).where(
    and(eq(socialPostsTable.id, postId), eq(socialPostsTable.projectId, projectId))
  );
  if (!post) { res.status(404).json({ error: "Social post not found" }); return; }
  if (post.status !== "draft") { res.status(400).json({ error: "Only draft posts can be scheduled" }); return; }

  const [updated] = await db
    .update(socialPostsTable)
    .set({ scheduledAt })
    .where(eq(socialPostsTable.id, postId))
    .returning();

  res.json({
    ...updated,
    scheduledAt: updated.scheduledAt?.toISOString() ?? null,
    publishedAt: updated.publishedAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
  });
});

// Remove the scheduled time from a social post (Get-Going+ only)
router.delete("/projects/:id/social-posts/:postId/schedule", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = PublishSocialPostParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "Social Scheduling is available on the Get-Going plan and higher." });
    return;
  }

  const { id: projectId, postId } = params.data;

  const [post] = await db.select().from(socialPostsTable).where(
    and(eq(socialPostsTable.id, postId), eq(socialPostsTable.projectId, projectId))
  );
  if (!post) { res.status(404).json({ error: "Social post not found" }); return; }
  if (post.status !== "draft") { res.status(400).json({ error: "Only draft posts can be unscheduled" }); return; }

  const [updated] = await db
    .update(socialPostsTable)
    .set({ scheduledAt: null })
    .where(eq(socialPostsTable.id, postId))
    .returning();

  res.json({
    ...updated,
    scheduledAt: null,
    publishedAt: updated.publishedAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
  });
});

// Email scheduling (Get-Going+ only) - sets/clears scheduledAt on an email campaign.
// The scheduled publisher cron picks these up and notifies the owner when it's time to send.
router.patch("/projects/:id/emails/:emailId/schedule", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = SendEmailParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "get-going")) {
    res.status(403).json({ error: "Email Scheduling is available on the Get-Going plan and higher. Upgrade to unlock this feature." });
    return;
  }

  const { id: projectId, emailId } = params.data;
  const { scheduledAt: scheduledAtRaw } = req.body as { scheduledAt?: unknown };
  if (typeof scheduledAtRaw !== "string" || !scheduledAtRaw) {
    res.status(400).json({ error: "scheduledAt is required" }); return;
  }

  const scheduledAt = new Date(scheduledAtRaw);
  if (isNaN(scheduledAt.getTime()) || scheduledAt <= new Date()) {
    res.status(400).json({ error: "scheduledAt must be a valid future datetime" }); return;
  }

  const [email] = await db.select().from(emailCampaignsTable).where(
    and(eq(emailCampaignsTable.id, emailId), eq(emailCampaignsTable.projectId, projectId))
  );
  if (!email) { res.status(404).json({ error: "Email campaign not found" }); return; }
  if (email.status === "sent") { res.status(400).json({ error: "Cannot schedule a sent email campaign" }); return; }

  const [updated] = await db
    .update(emailCampaignsTable)
    .set({ scheduledAt })
    .where(eq(emailCampaignsTable.id, emailId))
    .returning();

  res.json({
    ...updated,
    scheduledAt: updated.scheduledAt?.toISOString() ?? null,
    sentAt: updated.sentAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
  });
});

router.delete("/projects/:id/emails/:emailId/schedule", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = SendEmailParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const { id: projectId, emailId } = params.data;
  const [email] = await db.select().from(emailCampaignsTable).where(
    and(eq(emailCampaignsTable.id, emailId), eq(emailCampaignsTable.projectId, projectId))
  );
  if (!email) { res.status(404).json({ error: "Email campaign not found" }); return; }
  if (email.status === "sent") { res.status(400).json({ error: "Cannot unschedule a sent email campaign" }); return; }

  const [updated] = await db
    .update(emailCampaignsTable)
    .set({ scheduledAt: null })
    .where(eq(emailCampaignsTable.id, emailId))
    .returning();

  res.json({
    ...updated,
    scheduledAt: null,
    sentAt: updated.sentAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
  });
});

// Ads
router.get("/projects/:id/ads", async (req, res): Promise<void> => {
  const params = ListAdsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const ads = await db.select().from(adCreativesTable).where(and(eq(adCreativesTable.projectId, params.data.id), ne(adCreativesTable.status, "quarantined_placeholder"))).orderBy(desc(adCreativesTable.createdAt));
  res.json(ads.map(a => ({ ...a, createdAt: a.createdAt.toISOString() })));
});

router.post("/projects/:id/ads", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateAdsParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }
  const parsed = GenerateAdsBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const projectId = params.data.id;
  const { platform, count = 3, prompt, targetLocale: locale } = parsed.data;
  const clientKey = req.get("Idempotency-Key");
  if (!/^[\w -]{1,40}$/.test(platform) || !Number.isInteger(count) || count < 1 || count > 6 ||
      (prompt?.length ?? 0) > 4000 || (locale?.length ?? 0) > 35 ||
      (clientKey && !/^[a-zA-Z0-9_-]{1,100}$/.test(clientKey))) {
    res.status(400).json({ error: "Provide a valid platform and request 1-6 ad drafts." });
    return;
  }
  const subscription = await resolveSubscription(projectId);
  if (!subscription?.userId || !Object.hasOwn(PLAN_LIMITS, subscription.effectivePlan)) {
    res.status(403).json({ error: "Ad generation requires an active paid plan." });
    return;
  }
  const userId = subscription.userId;
  const [owner] = await db.select({ role: usersTable.role, isOwner: usersTable.isOwner })
    .from(usersTable).where(eq(usersTable.id, userId));
  const ctx = await getGroundingContext(projectId);
  if (!ctx?.project.name.trim() || !ctx.analysis.businessSummary?.trim() ||
      !(ctx.analysis.products?.trim() || ctx.analysis.services?.trim()) ||
      !(ctx.analysis.targetCustomers?.trim() || ctx.analysis.idealCustomerProfile?.trim()) ||
      !(ctx.analysis.brandVoice?.trim() || ctx.strategy?.brandVoiceGuide?.trim())) {
    res.status(409).json({ error: "Complete or refresh this project's business analysis with your offerings, target audience and brand voice before generating ads." });
    return;
  }
  const operationKey = `u:${userId}:p:${projectId}:ads:${clientKey ?? randomUUID()}`;
  const reservation = await reserveCampaignQuota({
    operationKey, userId, projectId, plan: subscription.effectivePlan,
    items: [{ feature: "ads", amount: count }],
    contentHash: hashRequestContent({ platform, count, prompt, locale }),
    bypassQuota: owner?.isOwner || owner?.role === "admin" || owner?.role === "super_admin",
  });
  if (!reservation.ok) {
    res.status(reservation.conflict ? 409 : 403).json({ error: reservation.message });
    return;
  }
  if (reservation.replay) {
    if (reservation.status === "finalized" && reservation.result?.adIds.length) {
      const ids = reservation.result.adIds;
      const rows = await db.select().from(adCreativesTable).where(and(
        eq(adCreativesTable.projectId, projectId), inArray(adCreativesTable.id, ids),
      ));
      res.json(rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map(a => ({ ...a, createdAt: a.createdAt.toISOString() })));
    } else {
      res.status(409).json({ code: reservation.status === "reserved" ? "AD_RESERVATION_PENDING" : "AD_RESERVATION_RELEASED", error: reservation.status === "reserved"
        ? "This ad request is still in progress."
        : "This ad request ended without saving drafts. Start a new generation to retry." });
    }
    return;
  }

  const heartbeat = setInterval(() => {
    void heartbeatCampaignReservation(operationKey).catch(err => req.log.warn({ err }, "Ad reservation heartbeat failed"));
  }, 15_000);
  let inserted: (typeof adCreativesTable.$inferSelect)[];
  try {
    const ads = await runWithGenerationContext({ userId, projectId, plan: subscription.effectivePlan, purpose: "customer" },
      () => generateAdCreatives(ctx, { platform, count, prompt, locale, operationKey }));
    inserted = await db.transaction(async tx => {
      const [reserved] = await tx.select({ status: campaignReservationsTable.status }).from(campaignReservationsTable)
        .where(eq(campaignReservationsTable.id, reservation.reservationId)).for("update");
      if (reserved?.status !== "reserved") throw new Error("Ad reservation is no longer active");
      const rows = await tx.insert(adCreativesTable).values(ads.map(ad => ({ ...ad, projectId, platform, status: "draft" }))).returning();
      await tx.insert(activityTable).values({ projectId, type: "ads", description: `Generated ${rows.length} ${platform} ad creatives` });
      await tx.update(campaignReservationsTable).set({ status: "finalized", finalizedAt: new Date(), updatedAt: new Date(),
        resultJson: { campaignId: 0, socialIds: [], emailIds: [], adIds: rows.map(row => row.id) },
      }).where(eq(campaignReservationsTable.id, reservation.reservationId));
      return rows;
    });
  } catch (err) {
    req.log.error({ err, projectId, operationKey }, "Ad generation failed");
    const released = await releaseCampaignReservation(operationKey).then(async () => {
      const [entry] = await db.select({ status: campaignReservationsTable.status }).from(campaignReservationsTable)
        .where(eq(campaignReservationsTable.operationKey, operationKey));
      return entry?.status === "released";
    }).catch(releaseError => {
      req.log.error({ err: releaseError, operationKey }, "Ad quota release deferred to reservation recovery");
      return false;
    });
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ code: released ? "AD_RESERVATION_RELEASED" : "AD_RESULT_UNCONFIRMED",
      error: "Ads could not be confirmed. Retry with the same details to check the result." });
    return;
  } finally {
    clearInterval(heartbeat);
  }
  await recordGeneratedBatch({ userId, projectId, contentType: "ad_creatives", items: inserted.map(ad => ({
    id: ad.id, data: { platform, headline: ad.headline, description: ad.description, cta: ad.cta }, summary: `${platform} ad: ${ad.headline}`,
  })) }).catch(err => req.log.error({ err, operationKey }, "Ad integrity audit write failed"));
  res.json(inserted.map(a => ({ ...a, createdAt: a.createdAt.toISOString() })));
});

// ── Social publishing handles (server-persisted) ──────────────────────────────
// The customer's @handle per platform, shown on post cards for "copy handle"
// publishing. Previously browser-localStorage only, which vanished on logout /
// other devices. Isolated under sourceType="social_handle" so these rows never
// enter business-source ingestion or identity checks.
router.get("/projects/:id/social-handles", async (req, res): Promise<void> => {
  const projectId = req.project!.id;
  const rows = await db
    .select({ sourceValue: businessSourcesTable.sourceValue, declaredContent: businessSourcesTable.declaredContent })
    .from(businessSourcesTable)
    .where(and(eq(businessSourcesTable.projectId, projectId), eq(businessSourcesTable.sourceType, "social_handle")));
  const handles: Record<string, string> = {};
  for (const row of rows) if (row.sourceValue && row.declaredContent) handles[row.sourceValue] = row.declaredContent;
  res.json({ handles });
});

router.put("/projects/:id/social-handles", async (req, res): Promise<void> => {
  const projectId = req.project!.id;
  const raw = (req.body as { handles?: unknown } | undefined)?.handles;
  const handles: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [platform, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) handles[platform] = value.trim();
    }
  }
  await db.delete(businessSourcesTable).where(and(eq(businessSourcesTable.projectId, projectId), eq(businessSourcesTable.sourceType, "social_handle")));
  for (const [platform, handle] of Object.entries(handles)) {
    await db.insert(businessSourcesTable).values({
      projectId,
      sourceType: "social_handle",
      sourceValue: platform,
      displayLabel: platform,
      declaredContent: handle,
      status: "active",
    });
  }
  res.json({ handles });
});

export default router;
