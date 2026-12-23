import { Router } from "express";
import type Stripe from "stripe";
import { stripeStorage } from "../stripeStorage.js";
import { stripeService } from "../stripeService.js";
import { getUncachableStripeClient } from "../stripeClient.js";
import { requireUserId } from "../lib/authz.js";
import { getAuth } from "../lib/supabaseAuth.js";
import { db } from "@workspace/db";
import { usersTable, videoSecondLogsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { getBundleBySeconds, CREDIT_BUNDLES } from "../lib/videoConfig.js";
import { computeEffectivePlan, PLAN_INELIGIBLE } from "../lib/planLimits.js";

/** Commercially launchable subscription tiers. Agency is intentionally disabled
 *  until its plan-specific features (white-label + PDFs) pass acceptance.
 *  Override via STRIPE_ENABLED_TIERS (comma-separated) for controlled activation. */
const DEFAULT_ENABLED_TIERS = ["starter", "get-going", "growth"];
function enabledTiers(): Set<string> {
  const override = process.env.STRIPE_ENABLED_TIERS;
  if (!override) return new Set(DEFAULT_ENABLED_TIERS);
  return new Set(override.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}
function isTierEnabled(plan: string): boolean {
  return enabledTiers().has(plan);
}

const router = Router();

/**
 * GET /stripe/products
 * Public - returns all active subscription products with their monthly prices.
 */
router.get("/stripe/products", async (_req, res) => {
  try {
    const stripe = getUncachableStripeClient();

    type ProductEntry = {
      id: string;
      name: string;
      description: string;
      plan: string;
      prices: Array<{ id: string; unit_amount: number; currency: string; recurring: unknown }>;
    };

    const [productsPage, pricesPage] = await Promise.all([
      stripe.products.list({ active: true, limit: 100 }),
      stripe.prices.list({ active: true, limit: 100 }),
    ]);

    const pricesByProduct = new Map<string, typeof pricesPage.data>();
    for (const price of pricesPage.data) {
      const pid = typeof price.product === "string" ? price.product : price.product.id;
      if (!pricesByProduct.has(pid)) pricesByProduct.set(pid, []);
      pricesByProduct.get(pid)!.push(price);
    }

    const map = new Map<string, ProductEntry>();
    for (const product of productsPage.data) {
      const meta = product.metadata as Record<string, string> | null;
      if (!meta?.plan || meta.type === "video_seconds") continue;
      const defaultPriceId =
        typeof product.default_price === "string"
          ? product.default_price
          : product.default_price?.id;
      const monthly = (pricesByProduct.get(product.id) ?? []).filter(
        (p) => p.recurring?.interval === "month",
      );
      const preferred = monthly.find((p) => p.id === defaultPriceId) ?? monthly[0];
      const productPrices = (preferred ? [preferred] : []).map((p) => ({
        id: p.id,
        unit_amount: p.unit_amount ?? 0,
        currency: p.currency,
        recurring: p.recurring,
      }));
      map.set(product.id, {
        id: product.id,
        name: product.name,
        description: product.description ?? "",
        plan: meta.plan,
        prices: productPrices,
      });
    }

    res.json({ products: Array.from(map.values()) });
  } catch (err) {
    logger.error({ err }, "GET /stripe/products failed");
    res.status(500).json({ error: "Failed to load products" });
  }
});

/**
 * POST /stripe/checkout
 * Auth required. Creates a Stripe Checkout session for a subscription price ID.
 */
router.post("/stripe/checkout", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const { priceId } = req.body as { priceId?: string };
  if (!priceId) {
    res.status(400).json({ error: "priceId is required" });
    return;
  }

  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Server-authoritative activation gate: validate the supplied price against
    // approved products/prices + commercially enabled tiers, independent of any
    // frontend visibility (a disabled tier can stay visible but not be purchased).
    const stripe = getUncachableStripeClient();
    const price = await stripe.prices.retrieve(priceId, { expand: ["product"] });
    if (!price.active) { res.status(400).json({ error: "This plan is not currently available." }); return; }
    if (price.recurring?.interval !== "month") { res.status(400).json({ error: "Only monthly subscriptions are available." }); return; }
    if ((price.currency ?? "").toLowerCase() !== "usd") { res.status(400).json({ error: "Unsupported currency." }); return; }
    const product = price.product as Stripe.Product;
    const meta = product.metadata as Record<string, string> | null;
    const planSlug = meta?.plan;
    if (!planSlug || meta?.type === "video_seconds") { res.status(400).json({ error: "Invalid plan." }); return; }
    if (!isTierEnabled(planSlug)) {
      res.status(403).json({ error: "This plan is coming soon and is not yet available for purchase." });
      return;
    }

    const claims = getAuth(req).sessionClaims as Record<string, unknown> | null;
    const email  =
      user.email ??
      (claims?.email as string | undefined) ??
      (claims?.primary_email_address as string | undefined) ??
      "";

    const customerId = await stripeService.findOrCreateCustomer(userId, email);

    const domain = process.env.REPLIT_DOMAINS?.split(",")[0] ?? req.get("host") ?? "localhost";
    const base   = `https://${domain}`;

    const session = await stripeService.createCheckoutSession(
      customerId,
      priceId,
      // Stripe substitutes the real session id, so post-checkout we can verify
      // THIS specific purchase rather than trusting ?checkout=success alone.
      `${base}/plans?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      `${base}/plans?checkout=cancelled`,
      {
        userId,
        plan: planSlug,
        priceId,
      },
    );

    res.json({ url: session.url });
  } catch (err) {
    logger.error({ err }, "POST /stripe/checkout failed");
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

/**
 * POST /stripe/checkout/video-credits
 * Auth required. Creates a one-time Stripe Checkout session for video second bundles.
 * Body: { seconds: 45 | 90 }
 */
router.post("/stripe/checkout/video-credits", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const { seconds, projectId } = req.body as { seconds?: number; projectId?: number };
  if (!seconds) {
    res.status(400).json({ error: "seconds is required", availableBundles: CREDIT_BUNDLES });
    return;
  }

  const bundle = getBundleBySeconds(seconds);
  if (!bundle) {
    res.status(400).json({
      error:            "Invalid bundle size",
      availableBundles: CREDIT_BUNDLES,
    });
    return;
  }

  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Commercial restriction: video packs are only purchasable by accounts with
    // an active paid plan. A trial (or cancelled/expired) account cannot render
    // video, so selling it capacity it cannot use is blocked server-side
    // (independent of whether the client hides the buy button).
    const effectivePlan = computeEffectivePlan({
      plan: user.plan,
      subscriptionStatus: user.subscriptionStatus,
      subscriptionPeriodEnd: user.subscriptionPeriodEnd,
      cancelAtPeriodEnd: user.cancelAtPeriodEnd,
      trialEndsAt: user.trialEndsAt,
      subscriptionPastDueSince: user.subscriptionPastDueSince,
      isOwner: user.isOwner,
    });
    if (effectivePlan === "trial" || effectivePlan === PLAN_INELIGIBLE) {
      res.status(403).json({
        error: "Video packs are available to paid subscribers only. Upgrade your plan to purchase additional video time.",
      });
      return;
    }

    const claims  = getAuth(req).sessionClaims as Record<string, unknown> | null;
    const email   =
      user.email ??
      (claims?.email as string | undefined) ??
      (claims?.primary_email_address as string | undefined) ??
      "";

    const customerId = await stripeService.findOrCreateCustomer(userId, email);
    const stripe     = getUncachableStripeClient();

    const domain = process.env.REPLIT_DOMAINS?.split(",")[0] ?? req.get("host") ?? "localhost";
    const base   = `https://${domain}`;

    const catalog = await stripe.products.list({ active: true, limit: 100 });
    const catalogProduct = catalog.data.find(
      (p) => p.metadata?.type === "video_seconds" && p.metadata?.seconds === String(bundle.seconds),
    );
    let lineItem: Stripe.Checkout.SessionCreateParams.LineItem | undefined;
    if (catalogProduct) {
      const prices = await stripe.prices.list({ product: catalogProduct.id, active: true, limit: 10 });
      const oneTime = prices.data.find((p) => !p.recurring && p.unit_amount === Math.round(bundle.priceUsd * 100));
      if (oneTime) {
        lineItem = { price: oneTime.id, quantity: 1 };
      }
    }
    lineItem ??= {
      price_data: {
        currency:    "usd",
        unit_amount: Math.round(bundle.priceUsd * 100),
        product_data: {
          name:        `GrowthForge Video Credits - ${bundle.label}`,
          description: `${bundle.seconds} seconds of AI video generation (${Math.floor(bundle.seconds / 15)} × 15s promo videos)`,
        },
      },
      quantity: 1,
    };

    const session = await stripe.checkout.sessions.create({
      customer:             customerId,
      payment_method_types: ["card"],
      mode:                 "payment",
      line_items:           [lineItem],
      metadata: {
        type:      "video_seconds",
        userId,
        seconds:   String(bundle.seconds),
        plan:      user.plan ?? "trial",
        projectId: projectId ? String(projectId) : "",
      },
      success_url: `${base}${projectId ? `/projects/${projectId}` : ""}/videos?credits=success&seconds=${bundle.seconds}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${base}${projectId ? `/projects/${projectId}` : ""}/videos?credits=cancelled`,
    });

    res.json({ url: session.url });
  } catch (err) {
    logger.error({ err }, "POST /stripe/checkout/video-credits failed");
    res.status(500).json({ error: "Failed to create video credit checkout session" });
  }
});

/**
 * POST /stripe/portal
 * Auth required. Creates a Stripe Customer Portal session.
 */
router.post("/stripe/portal", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const user = await stripeStorage.getUser(userId);
    if (!user?.stripeCustomerId) {
      res.status(400).json({ error: "No Stripe customer on file - no subscription to manage" });
      return;
    }

    const domain  = process.env.REPLIT_DOMAINS?.split(",")[0] ?? req.get("host") ?? "localhost";
    const portal  = await stripeService.createPortalSession(
      user.stripeCustomerId,
      `https://${domain}/plans`,
    );
    res.json({ url: portal.url });
  } catch (err) {
    logger.error({ err }, "POST /stripe/portal failed");
    res.status(500).json({ error: "Failed to create portal session" });
  }
});

/**
 * GET /stripe/subscription
 * Auth required. Returns current plan + subscription info.
 */
router.get("/stripe/subscription", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  try {
    const user = await stripeStorage.getUser(userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const subscription = user.stripeSubscriptionId
      ? await stripeStorage.getSubscription(user.stripeSubscriptionId)
      : null;

    res.json({ plan: user.plan, status: user.subscriptionStatus, subscription });
  } catch (err) {
    logger.error({ err }, "GET /stripe/subscription failed");
    res.status(500).json({ error: "Failed to get subscription" });
  }
});

/**
 * GET /stripe/checkout/video-credits/verify?session_id=...
 * Server-verified purchase reconciliation. Never trusts browser URL params for
 * fulfillment: confirms the session belongs to the caller, is paid, and that the
 * webhook has already credited the wallet (idempotent ledger lookup).
 */
router.get("/stripe/checkout/video-credits/verify", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const sessionId = (req.query.session_id as string | undefined)?.trim();
  if (!sessionId || !sessionId.startsWith("cs_")) {
    res.status(400).json({ error: "session_id is required" });
    return;
  }

  try {
    const stripe = getUncachableStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.metadata?.userId && session.metadata.userId !== userId) {
      res.status(403).json({ error: "This checkout session belongs to another account." });
      return;
    }

    const paid = session.payment_status === "paid";
    const [log] = await db.select().from(videoSecondLogsTable)
      .where(eq(videoSecondLogsTable.stripeSessionId, sessionId));

    res.json({
      paid,
      fulfilled: paid && !!log,
      creditedSeconds: log ? Math.max(0, log.secondsChanged) : 0,
      creditedBlueprints: log ? Math.max(0, log.blueprintChanged) : 0,
      amountPaidUsd: log?.amountPaidUsd ?? null,
      type: session.metadata?.type ?? null,
    });
  } catch (err) {
    logger.error({ err, sessionId }, "GET /stripe/checkout/video-credits/verify failed");
    res.status(500).json({ error: "Failed to verify checkout session" });
  }
});

/**
 * GET /stripe/checkout/subscription/verify?session_id=...
 * Server-verified subscription activation for ONE specific checkout session.
 *
 * Confirms the session belongs to the authenticated customer, is complete, and
 * that the plan intended by THIS session is now recorded as the active plan on
 * the account (i.e. the webhook has settled). Because we compare the recorded
 * plan + subscription id against the SESSION's intended plan, an already-active
 * lower tier (e.g. Starter) can never prematurely confirm a higher-tier upgrade
 * (e.g. Growth) - verification stays false until the intended plan lands.
 */
router.get("/stripe/checkout/subscription/verify", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const sessionId = (req.query.session_id as string | undefined)?.trim();
  if (!sessionId || !sessionId.startsWith("cs_")) {
    res.status(400).json({ error: "session_id is required" });
    return;
  }

  try {
    const stripe = getUncachableStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });

    // Session must belong to the caller (when owner metadata is present).
    if (session.metadata?.userId && session.metadata.userId !== userId) {
      res.status(403).json({ error: "This checkout session belongs to another account." });
      return;
    }

    const intendedPlan = session.metadata?.plan ?? null;
    const sessionComplete = session.status === "complete";
    const subObj =
      session.subscription && typeof session.subscription === "object"
        ? (session.subscription as Stripe.Subscription)
        : null;
    const subId =
      typeof session.subscription === "string"
        ? session.subscription
        : subObj?.id ?? null;

    // Current recorded state is the authoritative source of entitlement.
    const [user] = await db
      .select({
        plan: usersTable.plan,
        subscriptionStatus: usersTable.subscriptionStatus,
        stripeSubscriptionId: usersTable.stripeSubscriptionId,
      })
      .from(usersTable)
      .where(eq(usersTable.id, userId));

    const recordedMatches =
      !!intendedPlan &&
      user?.plan === intendedPlan &&
      user?.subscriptionStatus === "active" &&
      (!subId || user?.stripeSubscriptionId === subId);

    res.json({
      verified: sessionComplete && recordedMatches,
      sessionComplete,
      intendedPlan,
      currentPlan: user?.plan ?? null,
      status: user?.subscriptionStatus ?? null,
      subscriptionId: subId,
      stripeSubscriptionStatus: subObj?.status ?? null,
    });
  } catch (err) {
    logger.error({ err, sessionId }, "GET /stripe/checkout/subscription/verify failed");
    res.status(500).json({ error: "Failed to verify checkout session" });
  }
});

export default router;
