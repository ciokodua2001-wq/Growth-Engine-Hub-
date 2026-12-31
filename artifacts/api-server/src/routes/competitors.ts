import { Router, type IRouter } from "express";
import { eq, desc, and, isNull } from "drizzle-orm";
import { db } from "@workspace/db";
import { competitorsTable, businessAnalysisTable, projectsTable, activityTable, competitorReportTable, analysisSourcesTable } from "@workspace/db";
import { projectIdentityLabel } from "../lib/projectContext.js";
import {
  ListCompetitorsParams,
  DiscoverCompetitorsParams,
  GetCompetitorParams,
  GetCompetitorReportParams,
  GenerateCompetitorReportParams,
} from "@workspace/api-zod";
import { generateJson } from "../lib/aiJson.js";
import { sendCustomerFacingAiError, isCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { consumeQuota, createQuotaRefund } from "../lib/planLimits.js";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { resolveReportBranding } from "../lib/reportBranding.js";
import { buildPdfBuffer, pdfHeader, stampFooters, PDF_W } from "../lib/reportPdf.js";
import { getAccountBranding } from "../lib/accountBranding.js";
import { recordGeneratedBatch, recordGenerated, hashContent } from "../lib/contentIntegrity.js";
import {
  buildCompetitorCandidatePrompt,
  buildCompetitorAnalysisPrompt,
  COMPETITOR_CLASSES,
  COMPETITOR_SCORE_BASIS,
} from "../lib/businessIntelligence.js";
import {
  verifyCompetitorSite,
  isVerifiedEvidence,
  normalizeCandidateUrl,
  type EvidenceStatus,
} from "../lib/competitorVerifier.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

/** Stage 1 output: a candidate hypothesis. Carries no findings. */
interface CompetitorCandidate {
  name?: string;
  websiteUrl?: string;
  market?: string;
  competitorClass?: string;
  relevanceHypothesis?: string;
  industry?: string;
}

/** Stage 2 output: analysis written only from retrieved, verified evidence. */
interface CompetitorAnalysisResult {
  id?: number;
  description?: string;
  strengths?: string;
  weaknesses?: string;
  marketGaps?: string;
  pricingInsights?: string;
  messagingInsights?: string;
  industry?: string;
  confidence?: string;
  hookStrength?: number | null;
  conversionPotential?: number | null;
  differentiationScore?: number | null;
}

/** An LLM field is only kept when it is a real finding, never "unknown". */
function evidenceField(value: unknown, max = 1000): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!t) return null;
  if (/^(unknown|n\/?a|none|null|not (?:known|available|visible|stated))[.!]?$/i.test(t)) return null;
  return t.slice(0, max);
}

/** Factual evidence summary built from what was actually retrieved. */
function evidenceSummaryFrom(v: { title: string | null; description: string | null; excerpt: string | null }): string | null {
  const parts = [v.title, v.description, v.excerpt].filter((p): p is string => Boolean(p && p.trim()));
  if (parts.length === 0) return null;
  return [...new Set(parts)].join(" - ").slice(0, 500);
}

function normalizeClass(value: unknown): string | null {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (COMPETITOR_CLASSES as readonly string[]).includes(v) ? v : null;
}

function normalizeConfidence(value: unknown): "high" | "medium" | "low" {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return v === "high" || v === "medium" || v === "low" ? v : "low";
}

function normalizeScore(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

router.get("/projects/:id/competitors", async (req, res): Promise<void> => {
  const params = ListCompetitorsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const competitors = await db.select().from(competitorsTable).where(and(eq(competitorsTable.projectId, params.data.id), isNull(competitorsTable.supersededAt))).orderBy(desc(competitorsTable.createdAt));
  res.json(competitors.map(c => ({ ...c, createdAt: c.createdAt.toISOString() })));
});

router.post("/projects/:id/competitors", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = DiscoverCompetitorsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;

  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  if (!project || !analysis || analysis.status !== "complete") {
    res.status(409).json({ error: "Run business analysis before discovering competitors" });
    return;
  }

  const quota = await consumeQuota(projectId, "competitors");
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  // A failed discovery run must not consume the monthly competitor allowance.
  const refundCompetitorsQuota = createQuotaRefund(projectId, "competitors");

  // Ground competitor discovery in the project's own website evidence + the
  // authoritative target market captured by the business analysis.
  const sourceRows = await db
    .select({ content: analysisSourcesTable.snapshotContent })
    .from(analysisSourcesTable)
    .where(eq(analysisSourcesTable.analysisId, analysis.id));
  const websiteEvidence =
    sourceRows
      .map((r) => r.content ?? "")
      .sort((a, b) => b.length - a.length)[0] ?? null;

  const requestedCount = 5;
  const targetLocale =
    typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
      ? (req.body as { targetLocale: string }).targetLocale
      : undefined;

  // ── Stage 1: candidate discovery. The model proposes HYPOTHESES only (a
  // company name, a guessed domain and a relevance hypothesis). No findings of
  // any kind are accepted from this call.
  let candidates: CompetitorCandidate[] = [];
  try {
    const { system, prompt } = buildCompetitorCandidatePrompt({
      projectName: project.name,
      identityLabel: projectIdentityLabel(project),
      analysis,
      websiteEvidence,
      requestedCount,
    });
    const response = await generateJson<{ competitors: CompetitorCandidate[] }>({
      label: "competitors",
      projectId,
      locale: targetLocale,
      system,
      prompt,
    });
    candidates = Array.isArray(response?.competitors) ? response.competitors.slice(0, requestedCount + 1) : [];
  } catch (err) {
    req.log.error({ err }, "Competitor candidate discovery failed");
    await refundCompetitorsQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund competitor discovery quota"));
    if (sendCustomerFacingAiError(res, err)) return;
    res.status(502).json({ error: "Failed to discover competitors" });
    return;
  }

  // ── Stage 2: retrieve and verify evidence BEFORE any analysis is written.
  // Accessibility, parked/placeholder pages, unrelated redirects, content
  // sufficiency, brand identity and market relevance are all checked here.
  const marketCorpus = [
    websiteEvidence,
    analysis.industry,
    analysis.products,
    analysis.services,
    analysis.targetCustomers,
    analysis.uniqueValueProposition,
    analysis.customerPainPoints,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" \n ");

  const verifications = await Promise.all(
    candidates.map((c) =>
      verifyCompetitorSite(String(c?.websiteUrl ?? ""), { name: c?.name ?? null, marketCorpus }),
    ),
  );

  const verifiedIndexes = verifications
    .map((v, i) => (isVerifiedEvidence(v.status) ? i : -1))
    .filter((i) => i >= 0);

  // ── Stage 3: competitive analysis, written ONLY from verified evidence. A
  // candidate whose site could not be verified never receives findings,
  // scores or an explanation - it is disclosed as unverified instead.
  const analysisByIndex = new Map<number, CompetitorAnalysisResult>();
  if (verifiedIndexes.length > 0) {
    const evidenceCandidates = verifiedIndexes.map((candidateIndex, n) => {
      const v = verifications[candidateIndex];
      return {
        id: n + 1,
        name: (candidates[candidateIndex]?.name ?? "").trim(),
        url: v.url,
        title: v.title,
        description: v.description,
        excerpt: v.excerpt,
        wordCount: v.wordCount,
      };
    });
    try {
      const { system, prompt } = buildCompetitorAnalysisPrompt({
        projectName: project.name,
        identityLabel: projectIdentityLabel(project),
        analysis,
        candidates: evidenceCandidates,
        websiteEvidence,
      });
      const response = await generateJson<{ competitors: CompetitorAnalysisResult[] }>({
        label: "competitors",
        projectId,
        locale: targetLocale,
        system,
        prompt,
      });
      for (const item of Array.isArray(response?.competitors) ? response.competitors : []) {
        const slot = typeof item?.id === "number" ? item.id : Number(item?.id);
        const candidateIndex = verifiedIndexes[Math.round(slot) - 1];
        if (candidateIndex === undefined) continue;
        analysisByIndex.set(candidateIndex, item);
      }
    } catch (err) {
      // Evidence was retrieved; only the interpretation failed. Keep the
      // verified evidence rows and flag that no interpretation was produced.
      req.log.warn({ err }, "Competitor analysis from verified evidence failed");
    }
  }

  const now = new Date();
  const persistable: Array<typeof competitorsTable.$inferInsert> = [];
  let verifiedCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const v = verifications[i];
    const name = (c?.name ?? "").trim();
    if (!name) continue;
    if (!normalizeCandidateUrl(String(c?.websiteUrl ?? ""))) continue;
    const verified = isVerifiedEvidence(v.status);
    const a = analysisByIndex.get(i);
    if (verified) verifiedCount += 1;

    const hookScore = verified ? normalizeScore(a?.hookStrength) : null;
    const conversionScore = verified ? normalizeScore(a?.conversionPotential) : null;
    const diffScore = verified ? normalizeScore(a?.differentiationScore) : null;
    const anyScore = hookScore !== null || conversionScore !== null || diffScore !== null;

    persistable.push({
      projectId,
      name: name.slice(0, 200),
      websiteUrl: (v.url || c?.websiteUrl || "").slice(0, 500),
      // Findings are only attached to verified evidence.
      market: verified ? (c?.market ?? analysis.targetMarkets ?? "unknown").slice(0, 300) : null,
      competitorClass: verified ? normalizeClass(c?.competitorClass) : null,
      relevanceExplanation: verified ? evidenceField(c?.relevanceHypothesis, 1000) : null,
      industry: verified ? evidenceField(a?.industry, 200) : null,
      description: verified ? evidenceField(a?.description) : null,
      strengths: verified ? evidenceField(a?.strengths) : null,
      weaknesses: verified ? evidenceField(a?.weaknesses) : null,
      marketGaps: verified ? evidenceField(a?.marketGaps) : null,
      pricingInsights: verified ? evidenceField(a?.pricingInsights) : null,
      messagingInsights: verified ? evidenceField(a?.messagingInsights) : null,
      evidenceUrl: (v.url || c?.websiteUrl || "").slice(0, 500),
      evidenceSummary: verified ? evidenceSummaryFrom(v) : v.reason.slice(0, 500),
      evidenceStatus: v.status as EvidenceStatus,
      verificationReason: v.reason.slice(0, 500),
      correctedFrom: v.correctedFrom ? v.correctedFrom.slice(0, 500) : null,
      verifiedAt: verified ? new Date(v.fetchedAt) : null,
      confidence: verified ? normalizeConfidence(a?.confidence) : "low",
      scoreBasis: anyScore ? COMPETITOR_SCORE_BASIS : "Insufficient evidence - scores not assessed",
      hookStrength: hookScore,
      conversionPotential: conversionScore,
      differentiationScore: diffScore,
    });
  }

  if (persistable.length === 0) {
    await refundCompetitorsQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund competitor discovery quota"));
    res.status(502).json({
      error: "Could not find verifiable competitors for this business's target market. No quota was consumed. Try correcting the target market in your business context and retry.",
    });
    return;
  }

  // A run that verified nothing is a failed discovery: refund the allowance
  // and still disclose the rejected candidates with their reasons.
  if (verifiedCount === 0) {
    await refundCompetitorsQuota().catch((relErr) =>
      req.log.error({ err: relErr }, "Failed to refund competitor discovery quota"),
    );
  }

  // Replace (not append) the current competitor set: mark prior active rows
  // superseded so stale intelligence can never appear as if it were current.
  await db.update(competitorsTable).set({ supersededAt: now }).where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt)));

  const inserted = await db.insert(competitorsTable).values(persistable).returning();

  await recordGeneratedBatch({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "competitors",
    items: inserted.map((c) => ({
      id: c.id,
      data: {
        name: c.name,
        websiteUrl: c.websiteUrl,
        evidenceStatus: c.evidenceStatus,
        evidenceUrl: c.evidenceUrl,
        strengths: c.strengths,
        weaknesses: c.weaknesses,
        marketGaps: c.marketGaps,
      },
      summary: c.name,
    })),
  });

  await db.insert(activityTable).values({
    projectId,
    type: "competitors",
    description: `Verified ${verifiedCount} of ${persistable.length} competitor candidates for ${analysis.targetMarkets ?? "the target market"}`,
  });

  res.json(inserted.map(c => ({ ...c, createdAt: c.createdAt.toISOString() })));
});

router.get("/projects/:id/competitors/:competitorId", async (req, res): Promise<void> => {
  const params = GetCompetitorParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const [competitor] = await db.select().from(competitorsTable).where(and(eq(competitorsTable.id, params.data.competitorId), eq(competitorsTable.projectId, params.data.id)));
  if (!competitor) {
    res.status(404).json({ error: "Competitor not found" });
    return;
  }
  res.json({ ...competitor, createdAt: competitor.createdAt.toISOString() });
});

interface CompetitorReportInsights {
  marketGaps: string;
  positioningOpportunities: string;
  winningHooks: string;
  winningCtas: string;
}

async function generateReportInsights(
  projectId: number,
  competitors: (typeof competitorsTable.$inferSelect)[],
  req: import("express").Request,
): Promise<CompetitorReportInsights | null> {
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, projectId));
  const [analysis] = await db
    .select()
    .from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  // Reports may only synthesise verified findings. Unverified candidates are
  // disclosed to the customer in the UI/PDF but never shape the insights.
  const verified = competitors.filter((c) => isVerifiedEvidence(c.evidenceStatus));
  if (!project || !analysis || verified.length === 0) {
    return null;
  }

  try {
    return await generateJson<CompetitorReportInsights>({
      projectId,
      locale:
        typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
          ? (req.body as { targetLocale: string }).targetLocale
          : undefined,
      label: "competitor-report",
      system:
        "You are a competitive intelligence strategist. Synthesize the competitor data into concrete, " +
        "specific insights for this exact business. Respond with ONLY a single JSON object, no prose.",
      prompt: `Business: ${project.name} (${projectIdentityLabel(project)})
Industry: ${analysis.industry}
Unique value proposition: ${analysis.uniqueValueProposition}
Target markets (geography): ${analysis.targetMarkets ?? "unknown"}
Languages: ${analysis.languages ?? "unknown"}

Verified competitors (the ONLY permitted basis for these insights - each line carries the evidence it was derived from):
${verified
  .map(
    (c) =>
      `- ${c.name} [${c.competitorClass ?? "unclassified"}; market: ${c.market ?? "unknown"}; verified evidence: ${c.evidenceUrl ?? "n/a"} (${c.evidenceStatus})]: ` +
      `strengths="${c.strengths ?? "unknown"}", weaknesses="${c.weaknesses ?? "unknown"}", relevance="${c.relevanceExplanation ?? "unknown"}", ` +
      `evidence excerpt="${(c.evidenceSummary ?? "").slice(0, 300)}"`,
  )
  .join("\n")}

Do not reference any competitor that is not listed above, and do not add claims the listed evidence does not
support: if the evidence is insufficient for a point, say so instead of guessing.
All insights, hooks and CTAs must fit the target market and its languages above.

Return JSON:
{
  "marketGaps": "specific gaps across these competitors that ${project.name} can exploit",
  "positioningOpportunities": "how ${project.name} should position itself against these specific competitors",
  "winningHooks": "3-5 pipe-separated marketing hooks tailored to this business and its competitive gaps",
  "winningCtas": "3-5 pipe-separated calls-to-action tailored to this business"
}`,
    });
  } catch (err) {
    req.log.error({ err }, "Competitor report synthesis failed");
    if (isCustomerFacingAiError(err)) throw err;
    return null;
  }
}

function serializeReport(
  projectId: number,
  competitors: (typeof competitorsTable.$inferSelect)[],
  report: (typeof competitorReportTable.$inferSelect) | null,
) {
  const verifiedCount = competitors.filter((c) => isVerifiedEvidence(c.evidenceStatus)).length;
  return {
    projectId,
    verification: {
      verifiedCount,
      unverifiedCount: competitors.length - verifiedCount,
      note:
        verifiedCount === 0
          ? "No competitor could be verified against a live website. No competitive findings are available."
          : "Only competitors with verified website evidence support the findings below. AI interpretations are labelled; anything the evidence did not show is marked insufficient evidence.",
    },
    competitors: competitors.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
    marketGaps: report?.marketGaps ?? null,
    positioningOpportunities: report?.positioningOpportunities ?? null,
    winningHooks: report?.winningHooks ?? null,
    winningCtas: report?.winningCtas ?? null,
    generatedAt: (report?.updatedAt ?? new Date()).toISOString(),
  };
}

// Returns the most recently generated report without calling the AI. A fresh report is only
// produced via POST (subject to trial quota) to avoid incurring AI cost on every page view.
router.get("/projects/:id/competitor-report", async (req, res): Promise<void> => {
  const params = GetCompetitorReportParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;
  const competitors = await db.select().from(competitorsTable).where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt))).orderBy(desc(competitorsTable.createdAt));
  const [report] = await db.select().from(competitorReportTable).where(eq(competitorReportTable.projectId, projectId));

  res.json(serializeReport(projectId, competitors, report ?? null));
});

router.get("/projects/:id/competitor-report/pdf", async (req, res): Promise<void> => {
  const params = GetCompetitorReportParams.safeParse(req.params);
  if (!params.success) { res.status(400).json({ error: params.error.message }); return; }

  const projectId = params.data.id;
  const competitors = await db.select().from(competitorsTable)
    .where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt)))
    .orderBy(desc(competitorsTable.createdAt));
  const [report] = await db.select().from(competitorReportTable)
    .where(eq(competitorReportTable.projectId, projectId));
  const project = req.project
    ?? (await db.select().from(projectsTable).where(eq(projectsTable.id, projectId)))[0];

  if (competitors.length === 0) {
    res.status(404).json({ error: "No competitor data found" });
    return;
  }

  const accountBranding = await getAccountBranding(project?.ownerId ?? null);
  const branding = resolveReportBranding(project, accountBranding);
  const theme = req.query.theme === "light" ? "light" : "dark";
  const wlFilename = branding.isWhiteLabel
    ? `${branding.filenamePrefix}-competitor-report.pdf`
    : `competitor-report-${projectId}.pdf`;

  const buffer = await buildPdfBuffer(async (doc, palette) => {
    const generated = new Date().toUTCString();
    let y = await pdfHeader(doc, "Competitive Intelligence Report", `${project?.name ?? "Project"} · Generated ${generated}`, branding, undefined, palette);
    const pdfVerified = competitors.filter((c) => isVerifiedEvidence(c.evidenceStatus)).length;
    doc
      .font("Helvetica-Oblique")
      .fontSize(8)
      .fillColor(palette.muted)
      .text(
        `${pdfVerified} of ${competitors.length} candidates verified against a live website. ` +
          "Only verified evidence supports findings; scores are AI qualitative estimates, and unavailable scores are marked 'insufficient evidence'.",
        60,
        y,
        { width: PDF_W },
      );
    y = doc.y + 10;

    const section = (label: string) => {
      if (y + 40 > doc.page.height - 55) { doc.addPage(); y = 55; }
      doc.font("Helvetica-Bold").fontSize(10).fillColor(branding.primary).text(label, 60, y, { width: PDF_W });
      y = doc.y + 5;
      doc.moveTo(60, y).lineTo(535, y).strokeColor(branding.primary).lineWidth(0.4).stroke();
      y += 8;
    };

    const field = (label: string, value: string | null | undefined) => {
      if (!value) return;
      if (y + 12 > doc.page.height - 55) { doc.addPage(); y = 55; }
      doc.font("Helvetica-Bold").fontSize(8).fillColor(palette.muted).text(label, 60, y);
      y += 12;
      doc.font("Helvetica").fontSize(8.5).fillColor(palette.text).text(value, 60, y, { width: PDF_W });
      y = doc.y + 8;
    };

    // Report-level insights
    if (report) {
      if (report.marketGaps) {
        section("MARKET GAPS");
        doc.font("Helvetica").fontSize(9).fillColor(palette.text).text(report.marketGaps, 60, y, { width: PDF_W });
        y = doc.y + 12;
      }
      if (report.positioningOpportunities) {
        section("POSITIONING OPPORTUNITIES");
        doc.font("Helvetica").fontSize(9).fillColor(palette.text).text(report.positioningOpportunities, 60, y, { width: PDF_W });
        y = doc.y + 12;
      }
      if (report.winningHooks) {
        section("WINNING HOOKS");
        const hooks = report.winningHooks.split("|").map(h => h.trim()).filter(Boolean);
        hooks.forEach(hook => {
          if (y + 12 > doc.page.height - 55) { doc.addPage(); y = 55; }
          doc.font("Helvetica").fontSize(9).fillColor(palette.text).text(`* ${hook}`, 68, y, { width: PDF_W - 8 });
          y = doc.y + 4;
        });
        y += 8;
      }
    }

    // Per-competitor sections
    competitors.forEach((c, i) => {
      if (y + 60 > doc.page.height - 55) { doc.addPage(); y = 55; }
      section(`COMPETITOR ${i + 1}: ${c.name.toUpperCase()}`);

      const competitorVerified = isVerifiedEvidence(c.evidenceStatus);
      field(
        "Evidence status",
        `${c.evidenceStatus ?? "unverified"}${competitorVerified && c.confidence ? ` - confidence: ${c.confidence}` : ""}`,
      );
      if (c.verificationReason) field("Verification result", c.verificationReason);
      if (c.correctedFrom) field("URL corrected from", c.correctedFrom);
      if (c.evidenceUrl) field("Evidence source", c.evidenceUrl);
      if (c.verifiedAt) field("Evidence retrieved", new Date(c.verifiedAt).toUTCString());
      if (!competitorVerified) {
        field(
          "Findings",
          "NOT VERIFIED - no competitive findings, scores or claims are reported for this candidate because its website evidence could not be confirmed.",
        );
      }
      field("Classification", c.competitorClass ?? "not assessed");
      field("Market served", c.market ?? "unknown");
      if (c.relevanceExplanation) field("Competitive relevance", c.relevanceExplanation);
      if (c.evidenceSummary) field("Evidence (retrieved from competitor site)", c.evidenceSummary);

      const scores: [string, number | null][] = [
        ["Hook Strength", c.hookStrength],
        ["Conversion Potential", c.conversionPotential],
        ["Differentiation Gap", c.differentiationScore],
      ];
      scores.forEach(([label, val]) => {
        doc.font("Helvetica").fontSize(8).fillColor(palette.muted).text(`${label}: `, 60, y, { continued: true });
        if (val == null) {
          doc.font("Helvetica-Bold").fillColor(palette.text).text("insufficient evidence");
        } else {
          doc.font("Helvetica-Bold").fillColor(branding.primary).text(`${val}/100 (AI qualitative estimate)`);
        }
        y = doc.y + 2;
      });
      if (c.scoreBasis) {
        doc.font("Helvetica-Oblique").fontSize(7).fillColor(palette.muted).text(c.scoreBasis, 60, y, { width: PDF_W - 8 });
        y = doc.y + 2;
      }
      y += 4;

      field("Website", c.websiteUrl);
      field("Description", c.description);
      field("Strengths", c.strengths);
      field("Weaknesses", c.weaknesses);
      field("Market Gaps", c.marketGaps);
      field("Pricing Insights", c.pricingInsights);
      field("Messaging Insights", c.messagingInsights);
      y += 4;
    });

    stampFooters(doc, branding.footer, generated, palette);
  }, theme);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${wlFilename}"`);
  res.send(buffer);
});

router.post("/projects/:id/competitor-report", requireActiveSubscription, async (req, res): Promise<void> => {
  const params = GenerateCompetitorReportParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const projectId = params.data.id;
  const competitors = await db.select().from(competitorsTable).where(and(eq(competitorsTable.projectId, projectId), isNull(competitorsTable.supersededAt))).orderBy(desc(competitorsTable.createdAt));

  if (competitors.length === 0) {
    res.status(409).json({ error: "Discover competitors before generating a report" });
    return;
  }

  // Without at least one verified competitor there is no evidence to
  // synthesise: refuse rather than bill for invented insights.
  if (competitors.every((c) => !isVerifiedEvidence(c.evidenceStatus))) {
    res.status(409).json({
      error: "No verified competitor evidence yet",
      message:
        "None of the discovered competitors could be verified against a live website, so a competitive report cannot be generated. No quota was consumed.",
    });
    return;
  }

  const quota = await consumeQuota(projectId, "competitor_report");
  if (!quota.allowed) {
    res.status(403).json({ error: quota.message });
    return;
  }
  // A failed report generation must not consume the monthly report allowance.
  const refundCompetitorReportQuota = createQuotaRefund(projectId, "competitor_report");

  let insights: CompetitorReportInsights | null;
  try {
    insights = await generateReportInsights(projectId, competitors, req);
  } catch (err) {
    await refundCompetitorReportQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund competitor report quota"));
    if (sendCustomerFacingAiError(res, err)) return;
    throw err;
  }

  const [existing] = await db.select().from(competitorReportTable).where(eq(competitorReportTable.projectId, projectId));
  let report: typeof competitorReportTable.$inferSelect;
  if (existing) {
    [report] = await db.update(competitorReportTable).set({ ...insights }).where(eq(competitorReportTable.projectId, projectId)).returning();
  } else {
    [report] = await db.insert(competitorReportTable).values({ projectId, ...insights }).returning();
  }

  await recordGenerated({
    userId: req.project!.ownerId!,
    projectId,
    contentType: "competitor_report",
    contentId: String(report.id),
    contentHash: hashContent(insights),
    summary: `Competitor intelligence report`,
  });

  await db.insert(activityTable).values({
    projectId,
    type: "competitor_report",
    description: "Competitor intelligence report generated",
  });

  res.json(serializeReport(projectId, competitors, report));
});

export default router;
