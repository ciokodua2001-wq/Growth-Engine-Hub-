import { Router, type IRouter } from "express";
import { getAuth } from "../lib/supabaseAuth.js";
import { db } from "@workspace/db";
import {
  usersTable,
  projectsTable,
  subscriptionUsageEventsTable,
  adminAlertsTable,
  contentIntegrityLogTable,
  videoWalletsTable,
  videoSecondLogsTable,
  teamMembersTable,
  metaPageSessionsTable,
  platformCreditTransactionsTable,
  adminAuditLogsTable,
} from "@workspace/db";
import { and, eq, isNull, notInArray } from "drizzle-orm";
import { adoptExistingUserByEmail } from "../lib/adoptUserByEmail.js";
import { computeEffectivePlan } from "../lib/planLimits.js";

const router: IRouter = Router();

/**
 * Present the authoritative EFFECTIVE plan on the user payload so dashboard /
 * account plan display and client-side gating match server enforcement. The
 * raw recorded plan is preserved as `recordedPlan` for reference/debugging;
 * `subscriptionStatus` is left raw so the UI can still show e.g. "cancelled".
 */
function withEffectivePlan<
  T extends {
    plan: string;
    subscriptionStatus: string | null;
    subscriptionPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean | null;
    trialEndsAt: Date | null;
    subscriptionPastDueSince: Date | null;
    isOwner: boolean | null;
  },
>(user: T): T & { recordedPlan: string; effectivePlan: string } {
  const effectivePlan = computeEffectivePlan(user);
  return { ...user, recordedPlan: user.plan, plan: effectivePlan, effectivePlan };
}


router.post("/auth/provision", async (req, res): Promise<void> => {
  try {
    const auth = getAuth(req);
    const userId = auth?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    // Supabase always includes the verified email as a standard claim, so no
    // extra admin API call is needed here (unlike the old Clerk flow).
    const email = (auth?.sessionClaims?.email as string | undefined) ?? null;

    const existing = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (existing.length === 0) {
      let adopted = false;
      if (email) {
        try {
          adopted = await adoptExistingUserByEmail(userId, email);
        } catch (err) {
          req.log.warn({ err, email }, "Could not adopt existing user row by email");
        }
      }
      if (!adopted) {
        await db.insert(usersTable).values({ id: userId, email, canAccessDev: true });
      }
    } else {
      const patch: { email?: string | null; canAccessDev?: boolean } = {};
      if (email && existing[0].email !== email) patch.email = email;
      if (!existing[0].canAccessDev) patch.canAccessDev = true;
      if (Object.keys(patch).length > 0) {
        await db.update(usersTable).set(patch).where(eq(usersTable.id, userId));
      }
    }

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    res.json(withEffectivePlan(user));
  } catch (err) {
    req.log.error({ err }, "Error provisioning user");
    res.status(500).json({ error: "Internal server error" });
  }
});

const PAID_PLANS = ["starter", "get-going", "growth", "agency"] as const;

router.post("/auth/start-trial", async (req, res): Promise<void> => {
  try {
    const auth = getAuth(req);
    const userId = auth?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Commercial guard: trial activation is an ONBOARDING action only. It must
    // never downgrade, overwrite or reset an existing paid subscription (or the
    // Stripe billing relationship backing it) - that is what checkout/billing is
    // for. A paid customer hitting this endpoint used to be silently flipped to
    // plan "trial" in our database while Stripe kept billing them.
    const hasPaidPlan = PAID_PLANS.includes(user.plan as (typeof PAID_PLANS)[number]);
    const hasBillingLink = Boolean(user.stripeSubscriptionId || user.subscriptionPeriodEnd);
    if (hasPaidPlan || hasBillingLink) {
      res.status(409).json({
        error:
          "You already have a paid GrowthForge subscription. Manage your plan from Billing instead of starting a trial.",
      });
      return;
    }

    // One trial per account. An in-flight trial replays its own expiry
    // (idempotent, so a double-click or retry cannot extend it); a spent or
    // expired trial is never re-issued.
    if (user.trialEndsAt) {
      if (user.subscriptionStatus === "trial" && user.trialEndsAt.getTime() > Date.now()) {
        res.json({ trialEndsAt: user.trialEndsAt });
        return;
      }
      res.status(409).json({ error: "Your free trial has already been used. Upgrade to a paid plan to continue." });
      return;
    }

    const trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    // Conditional write: only the first activation can apply, and only while the
    // account still has no paid plan, no prior trial and no Stripe subscription.
    // This also closes the race against a checkout completing at the same moment.
    const activated = await db
      .update(usersTable)
      .set({ plan: "trial", subscriptionStatus: "trial", trialEndsAt })
      .where(
        and(
          eq(usersTable.id, userId),
          isNull(usersTable.trialEndsAt),
          isNull(usersTable.stripeSubscriptionId),
          isNull(usersTable.subscriptionPeriodEnd),
          notInArray(usersTable.plan, [...PAID_PLANS]),
        ),
      )
      .returning({ trialEndsAt: usersTable.trialEndsAt });

    if (activated.length === 0) {
      res.status(409).json({ error: "A free trial cannot be started for this account. Manage your plan from Billing." });
      return;
    }

    res.json({ trialEndsAt: activated[0]!.trialEndsAt });
  } catch (err) {
    req.log.error({ err }, "Error starting trial");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/auth/me", async (req, res): Promise<void> => {
  try {
    const auth = getAuth(req);
    const userId = auth?.userId;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    res.json(withEffectivePlan(user));
  } catch (err) {
    req.log.error({ err }, "Error fetching user");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
