import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { supabaseAuthMiddleware } from "./lib/supabaseAuth.js";
import { runWithGenerationContext } from "./lib/generationContext.js";
import { getAuth } from "./lib/supabaseAuth.js";
import { db, usersTable, seoSitemapTable, seoComparisonPagesTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/betterAuth.js";
import { requireTurnstile } from "./middlewares/turnstile.js";
import router from "./routes/index.js";
import { recordRequest } from "./lib/apiMetrics.js";
import resendWebhookHandler from "./routes/resendWebhook.js";
import { logger } from "./lib/logger.js";
import { WebhookHandlers } from "./webhookHandlers.js";
import { assertAcceptanceMockNotArmedInProduction } from "./lib/acceptanceMock.js";

assertAcceptanceMockNotArmedInProduction();

const app: Express = express();

// www → apex 301 redirect (must be first)
app.use((req, res, next) => {
  const host = req.headers.host ?? "";
  if (host.startsWith("www.")) {
    const apex = host.slice(4);
    res.redirect(301, `https://${apex}${req.originalUrl}`);
    return;
  }
  next();
});

// Public comparison pages - served before ALL middleware (no auth, no CORS)
// URL includes projectId to guarantee uniqueness: /api/compare/:projectId/:slug
// e.g. https://usegrowthforge.com/api/compare/20/jasper-alternative
app.get("/api/compare/:projectId/:slug", async (req, res) => {
  const projectId = parseInt(String(req.params["projectId"] ?? ""), 10);
  const slug = req.params["slug"];
  if (isNaN(projectId) || !slug) { res.status(400).send("Invalid URL"); return; }
  try {
    const [row] = await db
      .select({ contentHtml: seoComparisonPagesTable.contentHtml })
      .from(seoComparisonPagesTable)
      .where(and(eq(seoComparisonPagesTable.projectId, projectId), eq(seoComparisonPagesTable.slug, slug)))
      .limit(1);
    if (!row) { res.status(404).send("Page not found."); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    // The GrowthForge-hosted copy is a private draft preview. Keep it out of
    // search indexes via header (not markup) so the downloadable HTML is ready
    // to publish on the customer's own domain without a stray noindex tag.
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.send(row.contentHtml);
  } catch (err) {
    logger.error({ err }, "Comparison page fetch failed");
    res.status(500).send("Internal error");
  }
});

// Public sitemap - registered before ALL middleware (no auth, no CORS, no credentials)
// so Google's crawler gets a clean response with Cache-Control: public.
app.get("/api/sitemap/:projectId/sitemap.xml", async (req, res) => {
  const projectId = parseInt(String(req.params["projectId"] ?? ""), 10);
  if (isNaN(projectId)) { res.status(400).send("Invalid project id"); return; }
  try {
    const [row] = await db
      .select({ xml: seoSitemapTable.xml })
      .from(seoSitemapTable)
      .where(eq(seoSitemapTable.projectId, projectId));
    if (!row) { res.status(404).send("Sitemap not found. Generate one from GrowthForge."); return; }
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Robots-Tag", "noindex");
    res.removeHeader("set-cookie");
    res.send(row.xml);
  } catch (err) {
    logger.error({ err }, "Sitemap fetch failed");
    res.status(500).send("Internal error");
  }
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);

// 2a. Stripe webhook - must be registered BEFORE express.json() parses the body.
//     The webhook handler needs the raw Buffer to verify the Stripe signature.
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];
    if (!sig) {
      res.status(400).json({ error: "Missing stripe-signature header" });
      return;
    }
    const signature = Array.isArray(sig) ? sig[0] : sig;
    try {
      await WebhookHandlers.processWebhook(req.body as Buffer, signature);
      res.status(200).json({ received: true });
    } catch (err: unknown) {
      // Retryable: the event was authenticated but could not be applied or
      // durably recorded (e.g. database unavailable). Answer 503 so Stripe
      // redelivers instead of dropping the financial obligation.
      const name = (err as { name?: string } | null)?.name;
      if (name === "RetryableWebhookError") {
        logger.warn({ err }, "Stripe webhook retryable failure - returning 503 for redelivery");
        res.status(503).json({ error: "Temporary processing failure, retry" });
        return;
      }
      logger.error({ err }, "Stripe webhook processing failed");
      res.status(400).json({ error: "Webhook processing error" });
    }
  },
);

// 2b. Resend webhook - must be registered BEFORE express.json() to access the raw body.
app.post("/api/owner/resend-webhook", express.raw({ type: "application/json" }), resendWebhookHandler);

// 2b. Body parsers (after webhook so json() doesn't intercept the raw buffer)
app.use(cors({ credentials: true, origin: true }));
// Full actor scripts can be long; Express defaults to 100kb and otherwise
// rejects valid script edits with 413 before the video route sees the body.
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// 3. Session middleware - verifies the Better Auth session cookie (if any) and
//    attaches the result to req.auth for downstream routes (see lib/supabaseAuth.ts).
app.use(supabaseAuthMiddleware);

// Bind authenticated customer identity + entitlement for every generation call
// downstream of this point. Missing plan fails closed inside generateJson.
app.use((req, res, next) => {
  const userId = getAuth(req).userId;
  if (!userId) {
    next();
    return;
  }
  void (async () => {
    try {
      const [row] = await db
        .select({ plan: usersTable.plan })
        .from(usersTable)
        .where(eq(usersTable.id, userId));
      const pidMatch = /^\/api\/projects\/(\d+)(?:\/|$)/.exec(req.path);
      runWithGenerationContext(
        { userId, plan: row?.plan ?? null, purpose: "customer", projectId: pidMatch ? Number(pidMatch[1]) : null },
        () => next(),
      );
    } catch (err) {
      req.log?.warn({ err }, "generation-context bind failed");
      next();
    }
  })();
});

// 4. API routes
app.use((req, res, next) => {
  const __start = Date.now();
  res.on("finish", () => recordRequest(Date.now() - __start, res.statusCode));
  next();
});

app.use("/api", router);

// 5. Better Auth handler - /api/auth/* (sign-up, sign-in, sign-out, session,
//    reset-password, verify-email, OAuth callbacks). Mounted AFTER the app
//    router so the app's own /api/auth/provision, /api/auth/me and
//    /api/auth/start-trial routes win; everything else under /api/auth/*
//    falls through to Better Auth.
app.all("/api/auth/*splat", requireTurnstile, (req, res) => toNodeHandler(auth)(req, res));

export default app;
