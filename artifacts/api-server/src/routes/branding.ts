import { Router, type IRouter } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, projectsTable } from "@workspace/db";
import { requireProjectOwnershipParam } from "../lib/authz.js";
import { ObjectStorageService, ObjectNotFoundError } from "../lib/objectStorage.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());
const objectStorageService = new ObjectStorageService();

const BrandingSchema = z.object({
  companyName: z.string().trim().min(1).max(120).nullable().optional(),
  logoUrl: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .refine(
      (v) => v == null || v === "" || /^\/objects\//.test(v) || /^https?:\/\//i.test(v),
      "Logo must be an uploaded logo reference or a valid https URL",
    ),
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

  // Internal uploaded-logo references must resolve to a real object; reject
  // foreign/garbage paths so a project cannot point at another project's asset.
  if (d.logoUrl && d.logoUrl.startsWith("/objects/")) {
    try {
      await objectStorageService.getObjectEntityFile(d.logoUrl);
    } catch (err) {
      if (err instanceof ObjectNotFoundError) {
        res.status(400).json({ error: "Logo reference not found. Upload the logo first." });
        return;
      }
      throw err;
    }
  }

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


/** Step 1 of logo upload: request a presigned PUT URL (owner-only, premium tiers). */
router.post("/projects/:id/branding/logo", async (req, res): Promise<void> => {
  if (!req.isProjectOwner) { res.status(403).json({ error: "Only the project owner can upload a logo." }); return; }
  if (!whiteLabelEligible(req)) { res.status(403).json({ error: "White-label branding is available on the Growth and Agency plans." }); return; }
  try {
    const uploadURL = await objectStorageService.getObjectEntityUploadURL();
    const objectPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
    res.json({ uploadURL, objectPath });
  } catch (err) {
    logger.error({ err }, "POST /projects/:id/branding/logo failed");
    res.status(500).json({ error: "Failed to generate logo upload URL." });
  }
});

/** Step 2 of logo upload: confirm the uploaded object and store it as the project logo. */
router.post("/projects/:id/branding/logo/confirm", async (req, res): Promise<void> => {
  if (!req.isProjectOwner) { res.status(403).json({ error: "Only the project owner can upload a logo." }); return; }
  if (!whiteLabelEligible(req)) { res.status(403).json({ error: "White-label branding is available on the Growth and Agency plans." }); return; }
  const objectPath = (req.body as { objectPath?: string } | undefined)?.objectPath;
  if (!objectPath || !objectPath.startsWith("/objects/")) { res.status(400).json({ error: "objectPath is required" }); return; }
  try {
    await objectStorageService.getObjectEntityFile(objectPath); // throws if the upload is missing
    const [updated] = await db.update(projectsTable)
      .set({ logoUrl: objectPath })
      .where(eq(projectsTable.id, req.project!.id))
      .returning();
    res.json({ ok: true, logoUrl: updated?.logoUrl ?? null });
  } catch (err) {
    if (err instanceof ObjectNotFoundError) { res.status(404).json({ error: "Uploaded logo not found. Please upload the file first." }); return; }
    logger.error({ err }, "POST /projects/:id/branding/logo/confirm failed");
    res.status(500).json({ error: "Failed to save logo." });
  }
});

export default router;
