import { describe, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { getUserFeatureQuota } from "../lib/planLimits.js";
import { getOrCreateWallet } from "../lib/videoWallet.js";
const ENABLED = process.env.GF_ACCEPTANCE === "1";
const USER = process.env.GF_ACCEPT_USER ?? "acc_695acafa";
describe.skipIf(!ENABLED)("post-renewal quota", () => {
  it("reads the real Growth allowance for the NEW period", async () => {
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, USER));
    const q = await getUserFeatureQuota(USER, u.plan, "video_blueprints");
    const w = await getOrCreateWallet(USER);
    console.log("POST_RENEWAL", JSON.stringify({
      plan: u.plan, quota: q,
      availableBlueprints: q.remaining + w.purchasedBlueprints,
      availableSeconds: w.totalRemaining,
      purchasedSeconds: w.purchasedSecondsRemaining, purchasedBlueprints: w.purchasedBlueprints,
      periodStart: w.billingPeriodStart,
    }));
  }, 60000);
});
