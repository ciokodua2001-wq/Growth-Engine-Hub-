import { Router, type IRouter } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, projectsTable } from "@workspace/db";
import { requireProjectOwnershipParam } from "../lib/authz.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

const BrandingSchema = z.object({
  companyName: z.string().trim().min(1).max(120).nullable().optional(),
  logoUrl: z.string().trim().url().max(500).nullable().optional(),
  accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  secondaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  website: z.string().trim().url().max(500).nullable().optional(),
  contactEmail: z.string().trim().email().max(200).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  footer: z.string().trim().max(300).nullable().optional(),
});

/** White-label is a premium Growth/Agency benefit. Platform owner bypasses for testing. */
function whiteLabelEligible(req: { project?: { plan: string }; isPlatformOwner?: boolean }): boolean {
  if (req.isPlatformOwner) return true;
  const plan = req.project?.plan;
  return plan === "growth" || plan === "agency";
}

function brandingPayload(project: typeof projectsTable.$inferSelect) {
  return {
    eligible: true,
    companyName: project.brandingCompanyName,
    logoUrl: project.logoUrl,
    accentColor: project.brandingAccentColor,
    secondaryColor: project.brandingSecondaryColor,
    website: project.brandingWebsite,
    contactEmail: project.brandingContactEmail,
    phone: project.brandingPhone,
    footer: project.brandingFooter,
  };
}

router.get("/projects/:id/branding", async (req, res): Promise<void> => {
  if (!whiteLabelEligible(req)) {
    res.status(403).json({ error: "White-label branding is available on the Growth and Agency plans.", eligible: false });
    return;
  }
  res.json(brandingPayload(req.project!));
});

router.put("/projects/:id/branding", async (req, res): Promise<void> => {
  if (!req.isProjectOwner) {
    res.status(403).json({ error: "Only the project owner can edit branding." });
    return;
  }
  if (!whiteLabelEligible(req)) {
    res.status(403).json({ error: "White-label branding is available on the Growth and Agency plans.", eligible: false });
    return;
  }

  const parsed = BrandingSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    return;
  }
  const d = parsed.data;

  try {
    const [updated] = await db
      .update(projectsTable)
      .set({
        brandingCompanyName: d.companyName ?? null,
        logoUrl: d.logoUrl ?? null,
        brandingAccentColor: d.accentColor ?? null,
        brandingSecondaryColor: d.secondaryColor ?? null,
        brandingWebsite: d.website ?? null,
        brandingContactEmail: d.contactEmail ?? null,
        brandingPhone: d.phone ?? null,
        brandingFooter: d.footer ?? null,
      })
      .where(eq(projectsTable.id, req.project!.id))
      .returning();

    res.json({ ok: true, branding: updated ? brandingPayload(updated) : null });
  } catch (err) {
    logger.error({ err }, "PUT /projects/:id/branding failed");
    res.status(500).json({ error: "Failed to save branding settings." });
  }
});

export default router;
