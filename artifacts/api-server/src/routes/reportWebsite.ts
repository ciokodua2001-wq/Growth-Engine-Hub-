import { Router, type IRouter } from "express";
import { eq, desc } from "drizzle-orm";
import { db, projectsTable, businessAnalysisTable } from "@workspace/db";
import { requireProjectOwnershipParam } from "../lib/authz.js";
import { resolveReportBranding } from "../lib/reportBranding.js";
import { buildPdfBuffer, pdfHeader, pdfSection, pdfBody, pdfFooter, PDF_W } from "../lib/reportPdf.js";
import { getAccountBranding } from "../lib/accountBranding.js";

const router: IRouter = Router();
router.param("id", requireProjectOwnershipParam());

/** Website Analysis PDF - built from existing business-analysis data only.
 *  No AI generation is triggered; empty fields are simply omitted. */
router.get("/projects/:id/website-analysis/pdf", async (req, res): Promise<void> => {
  const projectId = req.project!.id;

  const [analysis] = await db.select().from(businessAnalysisTable)
    .where(eq(businessAnalysisTable.projectId, projectId))
    .orderBy(desc(businessAnalysisTable.createdAt));

  if (!analysis) {
    res.status(404).json({ error: "Run a website analysis before exporting this report" });
    return;
  }

  const accountBranding = await getAccountBranding(req.project?.ownerId ?? null);
  const branding = resolveReportBranding(req.project ?? null, accountBranding);
  const theme = req.query.theme === "light" ? "light" : "dark";

  const sections = ([
    ["BUSINESS OVERVIEW", analysis.businessSummary],
    ["INDUSTRY", analysis.industry],
    ["PRODUCTS", analysis.products],
    ["SERVICES", analysis.services],
    ["UNIQUE VALUE PROPOSITION", analysis.uniqueValueProposition],
    ["TARGET CUSTOMERS", analysis.targetCustomers],
    ["TARGET MARKETS (GEOGRAPHY)", analysis.targetMarkets],
    ["OPERATING LOCATIONS", analysis.operatingLocations],
    ["LANGUAGES", analysis.languages],
    ["CURRENCIES", analysis.currencies],
    ["IDEAL CUSTOMER PROFILE", analysis.idealCustomerProfile],
    ["CUSTOMER PAIN POINTS", analysis.customerPainPoints],
    ["BRAND VOICE", analysis.brandVoice],
    ["BRAND POSITIONING", analysis.brandPositioning],
    ["CUSTOMER BENEFITS", analysis.customerBenefits],
    ["PURCHASE TRIGGERS", analysis.purchaseTriggers],
    ["MARKET OPPORTUNITIES", analysis.marketOpportunities],
    ["GROWTH OPPORTUNITIES", analysis.growthOpportunities],
    ["CONTEXT CONFIDENCE", analysis.contextConfidence],
    ["CONTEXT ASSUMPTIONS", analysis.contextAssumptions && analysis.contextAssumptions !== "none" ? analysis.contextAssumptions : null],
    ["SOURCE LIMITATIONS", analysis.sourceLimitations],
  ] as Array<[string, string | null]>).filter(([, v]) => typeof v === "string" && v.trim().length > 0);

  if (sections.length === 0) {
    res.status(404).json({ error: "No website analysis findings available to export" });
    return;
  }

  const buffer = await buildPdfBuffer(async (doc, palette) => {
    const generated = new Date().toUTCString();
    let y = await pdfHeader(
      doc,
      "Website Analysis Report",
      `${req.project?.name ?? "Project"} · Generated ${generated}`,
      branding,
      undefined,
      palette,
    );

    for (const [label, content] of sections) {
      y = pdfSection(doc, label, y, branding.primary, palette);
      y = pdfBody(doc, content ?? "", y, palette);
    }

    pdfFooter(doc, branding, generated, palette);
  }, theme);

  const filename = branding.isWhiteLabel
    ? `${branding.filenamePrefix}-website-analysis.pdf`
    : `website-analysis-${projectId}.pdf`;

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buffer);
});

export default router;
