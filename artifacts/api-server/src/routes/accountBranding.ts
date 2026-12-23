import { Router, type IRouter } from "express";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, usersTable, accountBrandingTable } from "@workspace/db";
import { getAuth } from "../lib/supabaseAuth.js";
import { ObjectStorageService, ObjectNotFoundError } from "../lib/objectStorage.js";
import { setObjectAclPolicy, getObjectAclPolicy } from "../lib/objectAcl.js";
import { getAccountBranding, accountBrandingPayload } from "../lib/accountBranding.js";
import { logger } from "../lib/logger.js";
import { computeEffectivePlan } from "../lib/planLimits.js";

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

const AccountBrandingSchema = z.object({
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
  primaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  secondaryColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  website: z.string().trim().url().max(500).nullable().optional(),
  email: z.string().trim().email().max(200).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  footer: z.string().trim().max(300).nullable().optional(),
});

async function loadAccount(req: Parameters<typeof getAuth>[0]): Promise<{ userId: string; plan: string; isOwner: boolean } | null> {
  const userId = getAuth(req)?.userId;
  if (!userId) return null;
  const [user] = await db
    .select({
      plan: usersTable.plan,
      isOwner: usersTable.isOwner,
      subscriptionStatus: usersTable.subscriptionStatus,
      subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
      cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
      trialEndsAt: usersTable.trialEndsAt,
      subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
    })
    .from(usersTable)
    .where(eq(usersTable.id, userId));
  if (!user) return null;
  // Status-aware entitlement: a cancelled/expired Growth account must not keep
  // white-label eligibility through its recorded plan.
  return { userId, plan: computeEffectivePlan(user), isOwner: user.isOwner };
}

/** White-label is a premium Growth/Agency benefit; platform owner bypasses for testing. */
function eligible(account: { plan: string; isOwner: boolean }): boolean {
  return account.isOwner || account.plan === "growth" || account.plan === "agency";
}

router.get("/account/branding", async (req, res): Promise<void> => {
  const account = await loadAccount(req);
  if (!account) { res.status(401).json({ error: "Unauthorized" }); return; }
  const branding = await getAccountBranding(account.userId);
  res.json({
    eligible: eligible(account),
    plan: account.plan,
    branding: accountBrandingPayload(branding),
  });
});

router.put("/account/branding", async (req, res): Promise<void> => {
  const account = await loadAccount(req);
  if (!account) { res.status(401).json({ error: "Unauthorized" }); return; }
  if (!eligible(account)) {
    res.status(403).json({ error: "Account branding is available on the Growth and Agency plans.", eligible: false });
    return;
  }

  const parsed = AccountBrandingSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    return;
  }
  const d = parsed.data;

  // Enforce uploaded-object ownership: an internal logo reference must resolve to
  // a real object the caller owns (or be public), so one account cannot point its
  // branding at another account's asset.
  if (d.logoUrl && d.logoUrl.startsWith("/objects/")) {
    try {
      const handle = await objectStorageService.getObjectEntityFile(d.logoUrl);
      const acl = await getObjectAclPolicy(handle);
      const ownedByCaller = !acl || acl.owner === account.userId || acl.visibility === "public";
      if (!ownedByCaller && !account.isOwner) {
        res.status(403).json({ error: "Logo object is not owned by this account." });
        return;
      }
    } catch (err) {
      if (err instanceof ObjectNotFoundError) {
        res.status(400).json({ error: "Logo reference not found. Upload the logo first." });
        return;
      }
      throw err;
    }
  }

  try {
    await db
      .insert(accountBrandingTable)
      .values({
        userId: account.userId,
        companyName: d.companyName ?? null,
        logoUrl: d.logoUrl ?? null,
        primaryColor: d.primaryColor ?? null,
        secondaryColor: d.secondaryColor ?? null,
        website: d.website ?? null,
        email: d.email ?? null,
        phone: d.phone ?? null,
        footer: d.footer ?? null,
      })
      .onConflictDoUpdate({
        target: accountBrandingTable.userId,
        set: {
          companyName: d.companyName ?? null,
          logoUrl: d.logoUrl ?? null,
          primaryColor: d.primaryColor ?? null,
          secondaryColor: d.secondaryColor ?? null,
          website: d.website ?? null,
          email: d.email ?? null,
          phone: d.phone ?? null,
          footer: d.footer ?? null,
          updatedAt: new Date(),
        },
      });

    const branding = await getAccountBranding(account.userId);
    res.json({ ok: true, branding: accountBrandingPayload(branding) });
  } catch (err) {
    logger.error({ err }, "PUT /account/branding failed");
    res.status(500).json({ error: "Failed to save account branding." });
  }
});

/** Restore GrowthForge defaults by removing the account's persisted branding row. */
router.delete("/account/branding", async (req, res): Promise<void> => {
  const account = await loadAccount(req);
  if (!account) { res.status(401).json({ error: "Unauthorized" }); return; }
  await db.delete(accountBrandingTable).where(eq(accountBrandingTable.userId, account.userId));
  res.json({ ok: true, branding: accountBrandingPayload(null) });
});

/** Step 1 of logo upload: request a presigned PUT URL. */
router.post("/account/branding/logo", async (req, res): Promise<void> => {
  const account = await loadAccount(req);
  if (!account) { res.status(401).json({ error: "Unauthorized" }); return; }
  if (!eligible(account)) { res.status(403).json({ error: "Account branding is available on the Growth and Agency plans.", eligible: false }); return; }
  try {
    const uploadURL = await objectStorageService.getObjectEntityUploadURL();
    const objectPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
    res.json({ uploadURL, objectPath });
  } catch (err) {
    logger.error({ err }, "POST /account/branding/logo failed");
    res.status(500).json({ error: "Failed to generate logo upload URL." });
  }
});

/** Step 2: confirm the uploaded object, assign ownership, and persist it. */
router.post("/account/branding/logo/confirm", async (req, res): Promise<void> => {
  const account = await loadAccount(req);
  if (!account) { res.status(401).json({ error: "Unauthorized" }); return; }
  if (!eligible(account)) { res.status(403).json({ error: "Account branding is available on the Growth and Agency plans.", eligible: false }); return; }

  const objectPath = (req.body as { objectPath?: string } | undefined)?.objectPath;
  if (!objectPath || !objectPath.startsWith("/objects/")) { res.status(400).json({ error: "objectPath is required" }); return; }

  try {
    const handle = await objectStorageService.getObjectEntityFile(objectPath); // throws if the upload is missing
    await setObjectAclPolicy(handle, { owner: account.userId, visibility: "private" });

    await db
      .insert(accountBrandingTable)
      .values({ userId: account.userId, logoUrl: objectPath })
      .onConflictDoUpdate({
        target: accountBrandingTable.userId,
        set: { logoUrl: objectPath, updatedAt: new Date() },
      });

    res.json({ ok: true, logoUrl: objectPath });
  } catch (err) {
    if (err instanceof ObjectNotFoundError) { res.status(404).json({ error: "Uploaded logo not found. Please upload the file first." }); return; }
    logger.error({ err }, "POST /account/branding/logo/confirm failed");
    res.status(500).json({ error: "Failed to save logo." });
  }
});

export default router;
