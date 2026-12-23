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
import { randomUUID } from "node:crypto";
import {
  acquireSubscriptionLock,
  applySubscriptionUpgrade,
  cancelAtPeriodEnd,
  clearPendingCheckout,
  enabledTiers,
  expireOpenCheckoutSessions,
  getPendingCheckout,
  hydrateSubscription,
  isTierEnabled,
  isUpgrade,
  listLiveSubscriptions,
  pickCanonicalSubscription,
  planSlugFromSubscription,
  previewPlanChange,
  releaseSubscriptionLock,
  resolveApprovedPrice,
  savePendingCheckout,
  schedulePlanDowngrade,
  subscriptionPeriod,
  syncUserEntitlementFromSubscription,
  validateApprovedPrice,
  withdrawScheduledChange,
} from "../lib/subscriptionManagement.js";
import { reconcileAccountSubscription } from "../lib/subscriptionActivation.js";
import {
  applyUpgradeEntitlementReconciliation,
  buildAdjustmentOperationId,
  buildCapacityPreview,
  findAppliedAdjustment,
  recordAdjustmentLedger,
} from "../lib/entitlementReconciliation.js";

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
 * Auth required. Server-authoritative subscription start:
 *  - validates the price against the approved catalogue + enabled tiers;
 *  - serialises per-account with a DB mutex (no duplicate subscriptions);
 *  - if the customer already has a live subscription it NEVER creates a second
 *    one - it returns a proration preview (action: "change_plan") so the client
 *    can confirm an in-place upgrade/downgrade, or "already_subscribed";
 *  - only when no live subscription exists does it create a Checkout Session.
 */
router.post("/stripe/checkout", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const { priceId } = req.body as { priceId?: string };
  if (!priceId) {
    res.status(400).json({ error: "priceId is required" });
    return;
  }

  const lockToken = randomUUID();
  let locked = false;
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Server-authoritative catalogue/tier gate.
    const stripe = getUncachableStripeClient();
    const approved = await resolveApprovedPrice(stripe, priceId);
    if (!approved.ok) {
      res.status(approved.status).json({ error: approved.error });
      return;
    }

    // Serialise subscription operations per account. Concurrent requests or
    // repeated clicks that lose the race return 409 instead of creating a
    // duplicate subscription.
    locked = await acquireSubscriptionLock(userId, lockToken);
    if (!locked) {
      res.status(409).json({
        error: "A subscription change is already in progress. Please wait a moment and try again.",
        code: "checkout_in_progress",
      });
      return;
    }

    const claims = getAuth(req).sessionClaims as Record<string, unknown> | null;
    const email =
      user.email ??
      (claims?.email as string | undefined) ??
      (claims?.primary_email_address as string | undefined) ??
      "";

    const customerId = await stripeService.findOrCreateCustomer(userId, email);

    // Never create a SECOND subscription for the same billing account.
    const live = await listLiveSubscriptions(stripe, customerId);
    const existingRaw = pickCanonicalSubscription(live, user.stripeSubscriptionId);
    const existing = existingRaw ? await hydrateSubscription(stripe, existingRaw) : null;

    if (existing) {
      await clearPendingCheckout(userId);
      const currentPlan = planSlugFromSubscription(existing);
      if (currentPlan === approved.planSlug) {
        res.json({
          action: "already_subscribed",
          plan: approved.planSlug,
          subscriptionId: existing.id,
        });
        return;
      }
      // Upgrade / downgrade handled by MODIFYING the existing subscription
      // (identity preserved). Return a transparent proration preview first.
      const preview = await previewPlanChange(stripe, customerId, existing, approved);
      const direction = isUpgrade(currentPlan, approved.planSlug) ? "upgrade" : "downgrade";

      // Before/after capacity for the confirmation modal (authoritative).
      let capacity: Awaited<ReturnType<typeof buildCapacityPreview>> | null = null;
      const spChk = subscriptionPeriod(existing);
      if (spChk.start && spChk.end) {
        try {
          capacity = await buildCapacityPreview({
            userId,
            fromPlan: currentPlan ?? "starter",
            toPlan: approved.planSlug,
            periodStart: new Date(spChk.start * 1000),
            periodEnd: new Date(spChk.end * 1000),
            effectiveAt: new Date(preview.prorationDate * 1000),
          });
        } catch (err) {
          logger.warn({ err, userId }, "Capacity preview computation failed - continuing without it");
        }
      }

      res.json({
        action: "change_plan",
        direction,
        subscriptionId: existing.id,
        currentPlan,
        targetPlan: approved.planSlug,
        priceId: approved.priceId,
        preview,
        capacity: capacity?.rows ?? [],
        // Downgrades take effect at the end of the current paid period.
        effectiveAt:
          direction === "downgrade" && spChk.end
            ? new Date(spChk.end * 1000).toISOString()
            : null,
      });
      return;
    }

    // No live subscription. Before creating a session, reuse a still-valid
    // in-flight Checkout so a repeat click / retried request never spawns a
    // second session that could complete into a duplicate subscription.
    const pending = await getPendingCheckout(userId);
    if (pending) {
      if (pending.priceId === priceId) {
        let url: string | null = null;
        try {
          const existingSession = await stripe.checkout.sessions.retrieve(pending.sessionId);
          url = existingSession.url ?? null;
        } catch {
          /* session no longer retrievable -> recreate below */
        }
        if (url) {
          res.json({ action: "resume_checkout", url, sessionId: pending.sessionId });
          return;
        }
      } else {
        // Intent changed (different tier): expire the stale open session.
        try { await stripe.checkout.sessions.expire(pending.sessionId); } catch { /* ignore */ }
      }
    }

    // Expire any other abandoned open sessions before creating a fresh one.
    await expireOpenCheckoutSessions(stripe, customerId);

    const domain = process.env.REPLIT_DOMAINS?.split(",")[0] ?? req.get("host") ?? "localhost";
    const base = `https://${domain}`;
    const session = await stripeService.createCheckoutSession(
      customerId,
      priceId,
      // Stripe substitutes the real session id, so post-checkout we can verify
      // THIS specific purchase rather than trusting ?checkout=success alone.
      `${base}/plans?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      `${base}/plans?checkout=cancelled`,
      { userId, plan: approved.planSlug, priceId },
      `checkout:${userId}:${priceId}:${lockToken}`,
    );

    // Remember this in-flight session so repeated clicks reuse it.
    const expiresAt = (session as { expires_at?: number }).expires_at
      ? new Date((session as { expires_at: number }).expires_at * 1000)
      : new Date(Date.now() + 30 * 60 * 1000);
    await savePendingCheckout(userId, session.id!, priceId, approved.planSlug, expiresAt);

    res.json({ action: "checkout", url: session.url });
  } catch (err) {
    logger.error({ err }, "POST /stripe/checkout failed");
    res.status(500).json({ error: "Failed to create checkout session" });
  } finally {
    if (locked) {
      try { await releaseSubscriptionLock(userId, lockToken); } catch { /* ignore */ }
    }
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

    // ?reconcile=1 -> reconcile against Stripe before answering (bounded
    // polling after a payment-dependent change or a delayed webhook).
    if (String(req.query.reconcile ?? "") === "1") {
      try {
        const stripe = getUncachableStripeClient();
        await reconcileAccountSubscription(stripe, userId);
      } catch (err) {
        logger.warn({ err, userId }, "GET /stripe/subscription reconcile failed (non-fatal)");
      }
    }

    const fresh = await stripeStorage.getUser(userId);
    const subscription = fresh?.stripeSubscriptionId
      ? await stripeStorage.getSubscription(fresh.stripeSubscriptionId)
      : null;

    res.json({
      plan: fresh?.plan,
      status: fresh?.subscriptionStatus,
      subscription,
      periodEnd: fresh?.subscriptionPeriodEnd ?? null,
      cancelAtPeriodEnd: fresh?.cancelAtPeriodEnd ?? false,
    });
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
 * POST /stripe/subscription/change
 * Auth required. Applies a plan change to the customer's EXISTING subscription
 * (subscription identity preserved - never a second subscription).
 *
 *  - UPGRADE: Stripe calculates the unused-time credit + remaining-period charge
 *    (`proration_behavior: "always_invoice"`) and collects it immediately.
 *    `payment_behavior: "pending_if_incomplete"` means the change is NOT applied
 *    until payment succeeds (declined / 3DS-required stays pending, existing
 *    paid plan preserved). On confirmed payment the account's current-period
 *    allowances are reconciled (prorated incremental capacity, purchased credits
 *    untouched) and recorded in the durable ledger.
 *  - DOWNGRADE: scheduled for the end of the current paid period (Stripe
 *    subscription schedule). Current-plan access and allowances are retained
 *    until then; no refund is issued.
 *
 * Idempotency: the logical operation id is derived from the account,
 * subscription, subscription item, both prices, billing period, proration
 * timestamp and previewed amount - so a retry / double confirmation of the SAME
 * logical change reuses one Stripe idempotency key and cannot charge twice.
 */
router.post("/stripe/subscription/change", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const { priceId, prorationDate, expectedAmountCents } = req.body as {
    priceId?: string;
    prorationDate?: number;
    expectedAmountCents?: number;
  };
  if (!priceId) {
    res.status(400).json({ error: "priceId is required" });
    return;
  }

  const lockToken = randomUUID();
  let locked = false;
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const stripe = getUncachableStripeClient();
    const approved = await resolveApprovedPrice(stripe, priceId);
    if (!approved.ok) {
      res.status(approved.status).json({ error: approved.error });
      return;
    }

    locked = await acquireSubscriptionLock(userId, lockToken);
    if (!locked) {
      res.status(409).json({
        error: "A subscription change is already in progress. Please wait a moment and try again.",
        code: "checkout_in_progress",
      });
      return;
    }

    const claims = getAuth(req).sessionClaims as Record<string, unknown> | null;
    const email =
      user.email ??
      (claims?.email as string | undefined) ??
      (claims?.primary_email_address as string | undefined) ??
      "";
    const customerId = await stripeService.findOrCreateCustomer(userId, email);

    const live = await listLiveSubscriptions(stripe, customerId);
    const existingRaw = pickCanonicalSubscription(live, user.stripeSubscriptionId);
    const existing = existingRaw ? await hydrateSubscription(stripe, existingRaw) : null;
    if (!existing) {
      res.status(409).json({
        error: "There is no active subscription to change. Start a new subscription instead.",
        code: "no_subscription",
      });
      return;
    }

    await clearPendingCheckout(userId);
    const currentPlan = planSlugFromSubscription(existing);
    if (currentPlan === approved.planSlug) {
      res.json({ ok: true, changed: false, plan: approved.planSlug, subscriptionId: existing.id });
      return;
    }

    const sp = subscriptionPeriod(existing);
    const periodStart = sp.start ? new Date(sp.start * 1000) : null;
    const periodEnd = sp.end ? new Date(sp.end * 1000) : null;

    // ── DOWNGRADE: schedule at period end (no refund, current access kept) ────
    if (!isUpgrade(currentPlan, approved.planSlug)) {
      const schedule = await schedulePlanDowngrade(stripe, existing, approved.priceId);
      const nextPhase = schedule.phases?.[1];
      const effectiveAtSec = nextPhase?.start_date ?? sp.end ?? null;
      const effectiveAt = effectiveAtSec ? new Date(effectiveAtSec * 1000) : null;
      const operationId = `downgrade:${userId}:${existing.id}:${approved.priceId}:${effectiveAtSec ?? "na"}`;

      await recordAdjustmentLedger({
        operationId,
        userId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: existing.id,
        stripeSubscriptionItemId: existing.items.data[0]?.id ?? null,
        fromPlan: currentPlan ?? "unknown",
        toPlan: approved.planSlug,
        fromPriceId: existing.items.data[0]?.price?.id ?? null,
        toPriceId: approved.priceId,
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
        effectiveAt: effectiveAt ?? new Date(),
        amountPreviewed: 0,
        status: "scheduled",
        reconciliationStatus: "pending",
      });

      logger.info(
        { userId, subscriptionId: existing.id, from: currentPlan, to: approved.planSlug, effectiveAt },
        "Downgrade scheduled for period end",
      );

      res.json({
        ok: true,
        changed: true,
        scheduled: true,
        direction: "downgrade",
        plan: currentPlan,
        targetPlan: approved.planSlug,
        subscriptionId: existing.id,
        effectiveAt: effectiveAt ? effectiveAt.toISOString() : null,
        scheduleId: schedule.id,
      });
      return;
    }

    // ── UPGRADE: authoritative Stripe proration, charged immediately ─────────
    const prorDate =
      typeof prorationDate === "number" && Number.isFinite(prorationDate)
        ? Math.floor(prorationDate)
        : Math.floor(Date.now() / 1000);

    const preview = await previewPlanChange(stripe, customerId, existing, approved, prorDate);

    // Client-confirmed amount must still match the authoritative preview.
    if (
      typeof expectedAmountCents === "number" &&
      Number.isFinite(expectedAmountCents) &&
      expectedAmountCents !== preview.dueTodayCents
    ) {
      res.status(409).json({
        ok: false,
        code: "preview_changed",
        error: "The upgrade amount changed. Please review the updated amount and confirm again.",
        preview,
      });
      return;
    }

    const operationId = buildAdjustmentOperationId({
      userId,
      subscriptionId: existing.id,
      itemId: existing.items.data[0]?.id ?? "",
      fromPriceId: existing.items.data[0]?.price?.id ?? "",
      toPriceId: approved.priceId,
      periodStart: sp.start,
      periodEnd: sp.end,
      prorationTimestamp: prorDate,
      amountCents: preview.dueTodayCents,
    });

    // NOTE: a duplicate confirmation is handled by two independent guards:
    //  1. the plan-equality check above (the subscription is already on the
    //     destination price -> nothing to do), and
    //  2. the deterministic idempotency key passed to Stripe with `operationId`,
    //     so a concurrent/retried update of the SAME logical change can never
    //     create a second invoice.
    let updated: Stripe.Subscription;
    try {
      updated = await applySubscriptionUpgrade(stripe, existing, approved.priceId, prorDate, operationId);
    } catch (err) {
      const stripeErr = err as { code?: string; message?: string; raw?: { message?: string } };
      const failureReason = stripeErr?.raw?.message ?? stripeErr?.message ?? "payment_failed";
      await recordAdjustmentLedger({
        operationId,
        userId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: existing.id,
        stripeSubscriptionItemId: existing.items.data[0]?.id ?? null,
        fromPlan: currentPlan ?? "unknown",
        toPlan: approved.planSlug,
        fromPriceId: existing.items.data[0]?.price?.id ?? null,
        toPriceId: approved.priceId,
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
        effectiveAt: new Date(prorDate * 1000),
        prorationTimestamp: prorDate,
        remainingFraction: preview.remainingFraction,
        amountPreviewed: preview.dueTodayCents,
        amountCharged: 0,
        currency: approved.currency,
        status: "failed",
        reconciliationStatus: "failed",
        failureReason,
      });

      logger.warn({ err, userId, subscriptionId: existing.id }, "Upgrade payment failed - existing plan preserved");
      res.status(402).json({
        ok: false,
        code: "payment_failed",
        paymentFailed: true,
        planUnchanged: true,
        plan: currentPlan,
        error:
          "Your upgrade payment could not be completed. You have not been charged and your current plan is unchanged.",
      });
      return;
    }

    const invoice = (updated as unknown as { latest_invoice?: unknown }).latest_invoice;
    const invoiceObj =
      invoice && typeof invoice === "object" ? (invoice as Stripe.Invoice) : null;
    const pendingUpdate = (updated as unknown as { pending_update?: unknown }).pending_update ?? null;
    const invoicePaid =
      !!invoiceObj &&
      (invoiceObj.status === "paid" ||
        (invoiceObj as unknown as { paid?: boolean }).paid === true ||
        (invoiceObj.amount_due ?? 0) === 0);

    if (pendingUpdate || !invoicePaid) {
      await recordAdjustmentLedger({
        operationId,
        userId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: existing.id,
        stripeSubscriptionItemId: existing.items.data[0]?.id ?? null,
        fromPlan: currentPlan ?? "unknown",
        toPlan: approved.planSlug,
        fromPriceId: existing.items.data[0]?.price?.id ?? null,
        toPriceId: approved.priceId,
        billingPeriodStart: periodStart,
        billingPeriodEnd: periodEnd,
        effectiveAt: new Date(prorDate * 1000),
        prorationTimestamp: prorDate,
        remainingFraction: preview.remainingFraction,
        amountPreviewed: preview.dueTodayCents,
        amountCharged: 0,
        currency: approved.currency,
        stripeInvoiceId: invoiceObj?.id ?? null,
        status: "payment_required",
        reconciliationStatus: "pending",
        failureReason: "invoice_payment_pending",
      });

      const clientSecret =
        (invoiceObj as unknown as { payment_intent?: { client_secret?: string } } | null)
          ?.payment_intent?.client_secret ?? null;

      res.status(202).json({
        ok: false,
        code: "payment_required",
        pending: true,
        requiresAction: true,
        planUnchanged: true,
        plan: currentPlan,
        targetPlan: approved.planSlug,
        subscriptionId: existing.id,
        clientSecret,
        operationId,
        message:
          "We're confirming your subscription. Your new features will unlock automatically once payment is confirmed.",
      });
      return;
    }

    // ── Payment confirmed: reconcile entitlements + reconcile accounting ──────
    const effectiveAt = new Date(prorDate * 1000);
    let reconciliation: Awaited<ReturnType<typeof applyUpgradeEntitlementReconciliation>> | null = null;
    if (periodStart && periodEnd) {
      try {
        reconciliation = await applyUpgradeEntitlementReconciliation({
          userId,
          fromPlan: currentPlan ?? "starter",
          toPlan: approved.planSlug,
          periodStart,
          periodEnd,
          effectiveAt,
        });
      } catch (err) {
        logger.error({ err, userId }, "Upgrade entitlement reconciliation failed after payment");
      }
    }

    // Account-level plan + period + project cascade (wallet sync honours the
    // prorated override written above).
    await syncUserEntitlementFromSubscription(userId, updated, approved.planSlug, periodStart ?? undefined);

    await recordAdjustmentLedger({
      operationId,
      userId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: existing.id,
      stripeSubscriptionItemId: existing.items.data[0]?.id ?? null,
      fromPlan: currentPlan ?? "unknown",
      toPlan: approved.planSlug,
      fromPriceId: existing.items.data[0]?.price?.id ?? null,
      toPriceId: approved.priceId,
      billingPeriodStart: periodStart,
      billingPeriodEnd: periodEnd,
      effectiveAt,
      prorationTimestamp: prorDate,
      remainingFraction: reconciliation?.fraction ?? preview.remainingFraction,
      previousAllowances: reconciliation?.previous ?? null,
      additionalAllowances: reconciliation?.additional ?? null,
      adjustedAllowances: reconciliation?.allowances ?? null,
      consumedAtUpgrade: reconciliation?.consumed ?? null,
      purchasedAtUpgrade: reconciliation?.purchased ?? null,
      stripeInvoiceId: invoiceObj?.id ?? null,
      stripePaymentIntentId:
        typeof (invoiceObj as unknown as { payment_intent?: string } | null)?.payment_intent === "string"
          ? ((invoiceObj as unknown as { payment_intent?: string }).payment_intent as string)
          : null,
      amountPreviewed: preview.dueTodayCents,
      amountCharged: invoiceObj?.amount_paid ?? preview.dueTodayCents,
      currency: approved.currency,
      status: "applied",
      reconciliationStatus: reconciliation ? "reconciled" : "pending",
    });

    logger.info(
      {
        userId,
        subscriptionId: updated.id,
        from: currentPlan,
        to: approved.planSlug,
        dueTodayCents: preview.dueTodayCents,
        fraction: reconciliation?.fraction,
      },
      "Upgrade applied in place: paid, entitled and reconciled",
    );

    res.json({
      ok: true,
      changed: true,
      direction: "upgrade",
      plan: approved.planSlug,
      previousPlan: currentPlan,
      subscriptionId: updated.id,
      status: updated.status,
      prorationBehavior: "always_invoice",
      dueTodayCents: preview.dueTodayCents,
      amountChargedCents: invoiceObj?.amount_paid ?? preview.dueTodayCents,
      currency: approved.currency,
      invoiceId: invoiceObj?.id ?? null,
      remainingFraction: reconciliation?.fraction ?? preview.remainingFraction,
      allowances: reconciliation?.allowances ?? null,
      operationId,
      renewalDate: periodEnd ? periodEnd.toISOString() : null,
      nextRenewalCents: approved.unitAmount,
    });
  } catch (err) {
    logger.error({ err }, "POST /stripe/subscription/change failed");
    res.status(500).json({ error: "Failed to change subscription plan" });
  } finally {
    if (locked) {
      try { await releaseSubscriptionLock(userId, lockToken); } catch { /* ignore */ }
    }
  }
});

/**
 * POST /stripe/subscription/cancel
 * Cancel at period end: paid access is retained through the current paid period.
 */
router.post("/stripe/subscription/cancel", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const stripe = getUncachableStripeClient();
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user?.stripeCustomerId) {
      res.status(409).json({ error: "No billing account found." });
      return;
    }
    const live = await listLiveSubscriptions(stripe, user.stripeCustomerId);
    const existing = pickCanonicalSubscription(live, user.stripeSubscriptionId);
    if (!existing) {
      res.status(409).json({ error: "There is no active subscription to cancel." });
      return;
    }
    const updated = await cancelAtPeriodEnd(stripe, existing);
    const sp = subscriptionPeriod(updated);
    const activeUntil = sp.end ? new Date(sp.end * 1000) : null;
    await db
      .update(usersTable)
      .set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(usersTable.id, userId));
    res.json({
      ok: true,
      cancelAtPeriodEnd: true,
      activeUntil: activeUntil?.toISOString() ?? null,
      message: activeUntil
        ? `Your subscription has been cancelled and will remain active until ${activeUntil.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}.`
        : "Your subscription has been cancelled and will remain active until the end of the current period.",
    });
  } catch (err) {
    logger.error({ err, userId }, "POST /stripe/subscription/cancel failed");
    res.status(500).json({ error: "Failed to cancel subscription" });
  }
});

/**
 * POST /stripe/subscription/withdraw-pending
 * Withdraw a scheduled downgrade or a pending cancellation.
 */
router.post("/stripe/subscription/withdraw-pending", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;
  try {
    const stripe = getUncachableStripeClient();
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    if (!user?.stripeCustomerId) {
      res.status(409).json({ error: "No billing account found." });
      return;
    }
    const live = await listLiveSubscriptions(stripe, user.stripeCustomerId);
    const existing = pickCanonicalSubscription(live, user.stripeSubscriptionId);
    if (!existing) {
      res.status(409).json({ error: "There is no active subscription." });
      return;
    }
    await withdrawScheduledChange(stripe, existing.id);
    const refreshed = await hydrateSubscription(stripe, existing);
    await syncUserEntitlementFromSubscription(
      userId,
      refreshed,
      planSlugFromSubscription(refreshed) ?? user.plan ?? "starter",
    );
    res.json({ ok: true, withdrawn: true, plan: planSlugFromSubscription(refreshed), subscriptionId: existing.id });
  } catch (err) {
    logger.error({ err, userId }, "POST /stripe/subscription/withdraw-pending failed");
    res.status(500).json({ error: "Failed to withdraw the pending subscription change" });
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
    res.status(400).json({ error: "session_id is required", verified: false });
    return;
  }

  try {
    const stripe = getUncachableStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["subscription"],
    });

    // ── Explicit, mandatory ownership ────────────────────────────────────
    const sessionUserId = session.metadata?.userId ?? null;
    if (!sessionUserId) {
      res.status(400).json({ verified: false, error: "Checkout session is missing identity metadata." });
      return;
    }
    if (sessionUserId !== userId) {
      res.status(403).json({ verified: false, error: "This checkout session belongs to another account." });
      return;
    }

    // ── Must be a subscription-mode Checkout ─────────────────────────────
    if (session.mode !== "subscription") {
      res.status(400).json({ verified: false, error: "Not a subscription Checkout session.", sessionMode: session.mode });
      return;
    }

    const intendedPlan = session.metadata?.plan ?? null;
    if (!intendedPlan) {
      res.status(400).json({ verified: false, error: "Checkout session is missing intended plan metadata." });
      return;
    }

    // ── Matching Stripe customer ─────────────────────────────────────────
    const sessionCustomerId =
      typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

    const [user] = await db
      .select({
        plan: usersTable.plan,
        subscriptionStatus: usersTable.subscriptionStatus,
        stripeCustomerId: usersTable.stripeCustomerId,
        stripeSubscriptionId: usersTable.stripeSubscriptionId,
        subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
        cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
        trialEndsAt: usersTable.trialEndsAt,
        subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
        isOwner: usersTable.isOwner,
      })
      .from(usersTable)
      .where(eq(usersTable.id, userId));

    if (!sessionCustomerId || !user?.stripeCustomerId || sessionCustomerId !== user.stripeCustomerId) {
      res.status(409).json({
        verified: false,
        error: "Checkout customer does not match the account billing customer.",
        sessionCustomerId,
        accountCustomerId: user?.stripeCustomerId ?? null,
      });
      return;
    }

    // ── Matching subscription id ─────────────────────────────────────────
    const subObj =
      session.subscription && typeof session.subscription === "object"
        ? (session.subscription as Stripe.Subscription)
        : null;
    const subId =
      typeof session.subscription === "string"
        ? session.subscription
        : subObj?.id ?? null;
    if (!subId) {
      res.status(409).json({ verified: false, error: "Checkout session has no subscription yet." });
      return;
    }

    // ── Exact purchased price against the approved catalogue ─────────────
    const hasExpandedProduct =
      !!subObj?.items?.data?.[0]?.price?.product &&
      typeof subObj.items.data[0].price.product !== "string";
    const sub =
      subObj && hasExpandedProduct
        ? subObj
        : await stripe.subscriptions.retrieve(subId, { expand: ["items.data.price.product"] });
    const itemPrice = sub.items?.data?.[0]?.price ?? null;
    if (!itemPrice) {
      res.status(409).json({ verified: false, error: "Subscription has no price.", subscriptionId: subId });
      return;
    }
    const validated = validateApprovedPrice(itemPrice);
    if (!validated.ok) {
      res.status(409).json({
        verified: false,
        error: "Subscription price is not an approved catalogue price.",
        subscriptionId: subId,
        priceId: itemPrice.id,
      });
      return;
    }
    if (validated.planSlug !== intendedPlan) {
      res.status(409).json({
        verified: false,
        error: "Purchased price does not match the intended tier.",
        intendedPlan,
        purchasedPlan: validated.planSlug,
        subscriptionId: subId,
      });
      return;
    }

    // ── Recorded state must reflect THIS purchase, and access must match the
    //    applicable subscription status (effective plan). ────────────────────
    const subscriptionActive = sub.status === "active" || sub.status === "trialing";

    const readUser = async () =>
      (
        await db
          .select({
            plan: usersTable.plan,
            subscriptionStatus: usersTable.subscriptionStatus,
            stripeCustomerId: usersTable.stripeCustomerId,
            stripeSubscriptionId: usersTable.stripeSubscriptionId,
            subscriptionPeriodEnd: usersTable.subscriptionPeriodEnd,
            cancelAtPeriodEnd: usersTable.cancelAtPeriodEnd,
            trialEndsAt: usersTable.trialEndsAt,
            subscriptionPastDueSince: usersTable.subscriptionPastDueSince,
            isOwner: usersTable.isOwner,
          })
          .from(usersTable)
          .where(eq(usersTable.id, userId))
      )[0];

    let current = user;
    let effective = current.plan ? computeEffectivePlan(current) : PLAN_INELIGIBLE;
    let recordedMatches =
      current.plan === intendedPlan &&
      current.subscriptionStatus === "active" &&
      current.stripeSubscriptionId === subId;

    // Server-side reconciliation: if Stripe confirms an active subscription for
    // THIS purchase but the account has not caught up (delayed/dropped webhook),
    // reconcile now so bounded client polling always converges.
    let reconciledNow = false;
    if (session.status === "complete" && subscriptionActive && !recordedMatches) {
      try {
        const sp = subscriptionPeriod(sub);
        await syncUserEntitlementFromSubscription(
          userId,
          sub,
          validated.planSlug,
          sp.start ? new Date(sp.start * 1000) : undefined,
        );
        const refreshed = await readUser();
        if (refreshed) {
          current = refreshed;
          effective = current.plan ? computeEffectivePlan(current) : PLAN_INELIGIBLE;
          recordedMatches =
            current.plan === intendedPlan &&
            current.subscriptionStatus === "active" &&
            current.stripeSubscriptionId === subId;
          reconciledNow = true;
        }
      } catch (err) {
        logger.warn({ err, userId, subId }, "Verify: on-demand entitlement reconciliation failed");
      }
    }

    const verified =
      session.status === "complete" && subscriptionActive && recordedMatches && effective === intendedPlan;

    res.json({
      verified,
      sessionComplete: session.status === "complete",
      sessionMode: session.mode,
      intendedPlan,
      purchasedPlan: validated.planSlug,
      priceMatchedCatalogue: true,
      currentPlan: current.plan ?? null,
      effectivePlan: effective,
      status: current.subscriptionStatus ?? null,
      subscriptionId: subId,
      stripeSubscriptionStatus: sub.status,
      reconciledNow,
      pendingConfirmation:
        session.status === "complete" && subscriptionActive && !verified,
    });
  } catch (err) {
    logger.error({ err, sessionId }, "GET /stripe/checkout/subscription/verify failed");
    res.status(500).json({ verified: false, error: "Failed to verify checkout session" });
  }
});

export default router;
