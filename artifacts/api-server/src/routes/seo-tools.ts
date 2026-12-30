import { Router, type IRouter } from "express";
import { eq, desc, and } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  seoBlogPostsTable,
  seoMetaTagsTable,
  seoSchemaMarkupTable,
  seoSitemapTable,
  seoWatchdogTable,
  seoComparisonPagesTable,
  projectsTable,
} from "@workspace/db";
import { requireProjectOwnershipParam, requireActiveSubscription } from "../lib/authz.js";
import { consumeQuota, createQuotaRefund, meetsMinPlan } from "../lib/planLimits.js";
import { getGroundingContext, renderGroundingBlock } from "../lib/projectContext.js";
import { generateJson } from "../lib/aiJson.js";
import { sendCustomerFacingAiError } from "../lib/aiCustomerError.js";
import { crawlSiteForSitemap, SiteCrawlError } from "../lib/siteCrawler.js";
import { languageInfo, resolveEffectiveOutputLanguage } from "../lib/outputLanguage.js";

const router: IRouter = Router();

router.param("id", requireProjectOwnershipParam());

/** Sitemaps are published at the domain root, even when the project URL is a page. */
function siteOriginOf(url: string | null | undefined): string | null {
  const raw = (url ?? "").trim();
  if (!raw) return null;
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).origin;
  } catch {
    return null;
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   SEO Blog Posts
───────────────────────────────────────────────────────────────────────── */

router.get("/projects/:id/seo/blog-posts", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const posts = await db
    .select()
    .from(seoBlogPostsTable)
    .where(eq(seoBlogPostsTable.projectId, id))
    .orderBy(desc(seoBlogPostsTable.createdAt));
  res.json(posts);
});

router.post(
  "/projects/:id/seo/blog-posts/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({ error: "SEO Blog Post Generator requires a paid plan. Upgrade to unlock." });
      return;
    }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({ error: "Business analysis must be complete before generating SEO content." });
      return;
    }

    // Reserve only once the request is serviceable (a 409 must not consume the
    // allowance) and refund it when generation fails below.
    const quota = await consumeQuota(id, "seo_blog_posts");
    if (!quota.allowed) { res.status(403).json({ error: quota.message }); return; }
    const refundSeoBlogQuota = createQuotaRefund(id, "seo_blog_posts");

    const body = req.body as { keyword?: string; tone?: string };
    const keyword = body.keyword?.trim() || "business growth strategies";
    const tone = body.tone || "professional";
    const businessName = ctx.project.name ?? "this business";

    const prompt = `You are an elite SEO content writer and strategist.

${renderGroundingBlock(ctx)}

Write a complete, publication-ready SEO blog article for ${businessName} targeting this keyword: "${keyword}"

The article must:
- Be 900-1200 words
- Naturally include the target keyword in the title, first paragraph, 2-3 subheadings, and conclusion
- Use a ${tone} tone
- Include a strong introduction that hooks the reader in the first 2 sentences
- Have 4-6 H2 subheadings that include LSI (related) keywords
- End with a clear call-to-action that fits ${businessName}'s business
- Be written for humans first, search engines second - no keyword stuffing
- Never invent statistics, study results, customer names or search-volume data. If you cite a benefit, keep it grounded in the business context provided.

Return ONLY valid JSON (no markdown, no code fences):
{
  "title": "<SEO-optimized title including keyword, 50-60 chars>",
  "metaTitle": "<meta title for browser tab, 50-60 chars>",
  "metaDescription": "<compelling meta description with keyword, 150-160 chars>",
  "content": "<full article in markdown with ## for H2 subheadings>",
  "wordCount": <integer>,
  "lsiKeywords": ["<related keyword 1>", "<related keyword 2>", "<related keyword 3>"]
}`;

    try {
      const result = await generateJson<Record<string, unknown>>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-blog-post",
        system: "You are an elite SEO content strategist and writer. Return only valid JSON with no markdown or code fences.",
        prompt,
        maxTokens: 3000,
      });

      const [saved] = await db
        .insert(seoBlogPostsTable)
        .values({
          projectId: id,
          keyword,
          title: String(result.title ?? keyword),
          content: String(result.content ?? ""),
          metaTitle: result.metaTitle ? String(result.metaTitle) : null,
          metaDescription: result.metaDescription ? String(result.metaDescription) : null,
          wordCount: typeof result.wordCount === "number" ? result.wordCount : 0,
          status: "complete",
        })
        .returning();

      res.json(saved);
    } catch (err) {
      req.log.error({ err }, "SEO blog post generation failed");
      await refundSeoBlogQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund SEO blog post quota"));
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate blog post. Please try again." });
    }
  },
);

router.delete("/projects/:id/seo/blog-posts/:postId", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  const postId = parseInt(String(req.params["postId"] ?? ""), 10);
  if (isNaN(id) || isNaN(postId)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [deleted] = await db
    .delete(seoBlogPostsTable)
    .where(and(eq(seoBlogPostsTable.id, postId), eq(seoBlogPostsTable.projectId, id)))
    .returning();
  if (!deleted) { res.status(404).json({ error: "Post not found" }); return; }
  res.json({ deleted: true });
});

/* ─────────────────────────────────────────────────────────────────────────
   SEO Meta Tags
───────────────────────────────────────────────────────────────────────── */

router.get("/projects/:id/seo/meta-tags", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const [row] = await db.select().from(seoMetaTagsTable).where(eq(seoMetaTagsTable.projectId, id));
  res.json(row ?? null);
});

router.post(
  "/projects/:id/seo/meta-tags/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({ error: "Meta Tags Generator requires a paid plan." });
      return;
    }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({ error: "Business analysis must be complete before generating meta tags." });
      return;
    }

    const businessName = ctx.project.name ?? "this business";
    const body = req.body as { pages?: string[] };
    const customPages = body.pages ?? [];

    const prompt = `You are an expert SEO strategist specializing in on-page optimization.

${renderGroundingBlock(ctx)}

Generate optimized meta titles and descriptions for ${businessName}'s key website pages.

Standard pages to cover: Home, About, Contact, Services/Products (use actual product/service names from the business context).
${customPages.length > 0 ? `Additional pages requested: ${customPages.join(", ")}` : ""}

Rules:
- Meta title: 50-60 characters, include primary keyword naturally
- Meta description: 150-160 characters, include a call to action, include keyword
- OG title: can be slightly more creative/emotional than meta title
- OG description: 2 sentences, more conversational than meta description
- Use only true details from the business context (name, services, location, website). Do not invent prices, awards, phone numbers or claims.
- The htmlSnippet must be valid, complete head tags with the real business name and a canonical URL on the business's own website when a website URL is known.

Return ONLY valid JSON (no markdown, no code fences):
{
  "pages": [
    {
      "pageName": "<page name e.g. Home>",
      "pageType": "<home|about|services|contact|product|blog|custom>",
      "metaTitle": "<50-60 char SEO title>",
      "metaDescription": "<150-160 char meta description>",
      "ogTitle": "<open graph title>",
      "ogDescription": "<open graph description>",
      "primaryKeyword": "<the target keyword for this page>",
      "htmlSnippet": "<the complete <head> HTML snippet with all meta tags ready to paste>"
    }
  ]
}`;

    try {
      const result = await generateJson<{ pages: unknown[] }>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-meta-tags",
        system: "You are an expert on-page SEO strategist. Return only valid JSON. Meta tags must be specific to the actual business, not generic.",
        prompt,
        maxTokens: 2500,
      });

      const [saved] = await db
        .insert(seoMetaTagsTable)
        .values({ projectId: id, pages: result.pages ?? [] })
        .onConflictDoUpdate({
          target: seoMetaTagsTable.projectId,
          set: { pages: result.pages ?? [], updatedAt: new Date() },
        })
        .returning();

      res.json(saved);
    } catch (err) {
      req.log.error({ err }, "Meta tags generation failed");
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate meta tags. Please try again." });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────────
   SEO Schema Markup
───────────────────────────────────────────────────────────────────────── */

router.get("/projects/:id/seo/schema", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const [row] = await db.select().from(seoSchemaMarkupTable).where(eq(seoSchemaMarkupTable.projectId, id));
  res.json(row ?? null);
});

router.post(
  "/projects/:id/seo/schema/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({ error: "Schema Markup Generator requires a paid plan." });
      return;
    }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({ error: "Business analysis must be complete before generating schema markup." });
      return;
    }

    const businessName = ctx.project.name ?? "this business";
    const rawWebsite = ctx.project.websiteUrl?.trim();
    const websiteUrl = rawWebsite
      ? (/^https?:\/\//i.test(rawWebsite) ? rawWebsite : `https://${rawWebsite}`)
      : null;

    const prompt = `You are a technical SEO expert specializing in structured data and schema.org markup.

${renderGroundingBlock(ctx)}

Generate exactly 3 JSON-LD schema blocks for ${businessName} (website: ${websiteUrl ?? "not provided"}): Organization, WebSite, and the single most relevant third type for this business (e.g. LocalBusiness, SoftwareApplication, Product, or Service - pick one).

Accuracy rules: use only the real business name, URL, services and details in the grounding context. ${websiteUrl ? `Use ${websiteUrl} as the website URL.` : "No website URL was provided, so omit url fields rather than inventing a domain."} Never invent addresses, phone numbers, ratings, review counts, prices or opening hours. Every JSON-LD block must be valid JSON with no placeholder values.

For each schema provide one short installation note per platform (1 sentence max).

Return ONLY valid JSON (no markdown, no code fences):
{
  "schemas": [
    {
      "type": "<schema type>",
      "priority": "essential|recommended|optional",
      "description": "<one sentence why this schema matters>",
      "jsonLd": "<complete JSON-LD script tag, ready to paste>",
      "platforms": {
        "wordpress": "<1-sentence install note>",
        "shopify": "<1-sentence install note>",
        "squarespace": "<1-sentence install note>",
        "wix": "<1-sentence install note>"
      }
    }
  ]
}`;

    try {
      const result = await generateJson<{ schemas: unknown[] }>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-schema",
        system: "You are a technical SEO expert. Return only valid JSON. Every JSON-LD block must be valid and production-ready with real business values.",
        prompt,
        maxTokens: 3000,
      });

      const [saved] = await db
        .insert(seoSchemaMarkupTable)
        .values({ projectId: id, schemas: result.schemas ?? [] })
        .onConflictDoUpdate({
          target: seoSchemaMarkupTable.projectId,
          set: { schemas: result.schemas ?? [], updatedAt: new Date() },
        })
        .returning();

      res.json(saved);
    } catch (err) {
      req.log.error({ err }, "Schema markup generation failed");
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate schema markup. Please try again." });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────────
   Sitemap Generator
───────────────────────────────────────────────────────────────────────── */

router.post(
  "/projects/:id/seo/sitemap/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({ error: "Sitemap Generator requires a paid plan." });
      return;
    }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({ error: "Business analysis must be complete before generating a sitemap." });
      return;
    }

    const websiteUrl = ctx.project.websiteUrl?.replace(/\/$/, "");
    if (!websiteUrl) {
      res.status(409).json({ error: "Sitemap generation requires a website URL. Add a website to this project first." });
      return;
    }

    try {
      // URLs are discovered by actually crawling the customer's website - never
      // invented by AI. The crawler enforces SSRF protection, honors robots.txt,
      // and includes only 200, indexable, self-canonical HTML pages on this site.
      const crawl = await crawlSiteForSitemap(websiteUrl);
      const xml = crawl.xml;

      // Persist so the public endpoint can serve it without auth
      await db
        .insert(seoSitemapTable)
        .values({ projectId: id, xml, pageCount: crawl.pages.length, crawlStatus: crawl.status })
        .onConflictDoUpdate({
          target: seoSitemapTable.projectId,
          set: { xml, pageCount: crawl.pages.length, crawlStatus: crawl.status, updatedAt: new Date() },
        });

      // Use hardcoded canonical host - req.hostname returns "localhost" behind the proxy
      const canonicalHost = process.env["CANONICAL_HOST"] ?? "usegrowthforge.com";
      const sitemapUrl = `https://${canonicalHost}/api/sitemap/${id}/sitemap.xml`;

      res.json({
        xml,
        pages: crawl.pages,
        pageCount: crawl.pages.length,
        crawlStatus: crawl.status,
        siteUrl: siteOriginOf(crawl.siteUrl),
        stats: crawl.stats,
        sitemapUrl,
      });
    } catch (err) {
      req.log.error({ err }, "Sitemap generation failed");
      if (err instanceof SiteCrawlError) {
        res.status(422).json({
          error: err.message,
          crawlStatus: err.code === "ROBOTS_BLOCKED" ? "robots_blocked" : "failed",
          verifiedUrlCount: 0,
        });
        return;
      }
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate sitemap. Please try again." });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────────
   GET stored sitemap - authenticated, returns JSON with xml + sitemapUrl
───────────────────────────────────────────────────────────────────────── */

router.get("/projects/:id/seo/sitemap", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

  const [row] = await db.select().from(seoSitemapTable).where(eq(seoSitemapTable.projectId, id));
  if (!row) { res.json(null); return; }

  const [project] = await db
    .select({ websiteUrl: projectsTable.websiteUrl })
    .from(projectsTable)
    .where(eq(projectsTable.id, id));
  const rawSite = (project?.websiteUrl ?? "").trim().replace(/\/$/, "");
  const siteUrl = siteOriginOf(rawSite);
  const canonicalHost = process.env["CANONICAL_HOST"] ?? "usegrowthforge.com";
  res.json({
    xml: row.xml,
    pageCount: row.pageCount,
    crawlStatus: row.crawlStatus,
    siteUrl,
    sitemapUrl: `https://${canonicalHost}/api/sitemap/${id}/sitemap.xml`,
    updatedAt: row.updatedAt,
    generatedAt: row.updatedAt,
  });
});

/* ─────────────────────────────────────────────────────────────────────────
   Public sitemap endpoint - no auth required, served as application/xml
   URL: GET /api/sitemap/:projectId/sitemap.xml
   Submit this URL directly to Google Search Console / Bing Webmaster Tools.
───────────────────────────────────────────────────────────────────────── */

router.get("/sitemap/:projectId/sitemap.xml", async (req, res): Promise<void> => {
  const projectId = parseInt(String(req.params["projectId"] ?? ""), 10);
  if (isNaN(projectId)) { res.status(400).send("Invalid project id"); return; }

  const [row] = await db
    .select({ xml: seoSitemapTable.xml })
    .from(seoSitemapTable)
    .where(eq(seoSitemapTable.projectId, projectId));

  if (!row) {
    res.status(404).send("Sitemap not found. Generate one from the GrowthForge SEO dashboard.");
    return;
  }

  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(row.xml);
});

/* ─────────────────────────────────────────────────────────────────────────
   SEO Watchdog Coach
───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   Comparison Page Generator
   POST /api/projects/:id/seo/comparison-page/generate
   { competitor: string, slug: string }
───────────────────────────────────────────────────────────────────────── */

router.post(
  "/projects/:id/seo/comparison-page/generate",
  requireActiveSubscription,
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    if (!req.isPlatformOwner && !meetsMinPlan(req.project?.plan ?? "trial", "starter")) {
      res.status(403).json({ error: "Comparison Page Generator requires a paid plan." });
      return;
    }

    const body = req.body as { competitor?: string; slug?: string };
    const competitor = body.competitor?.trim();
    const slug = body.slug?.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");
    if (!competitor || !slug) { res.status(400).json({ error: "competitor and slug are required" }); return; }

    const ctx = await getGroundingContext(id);
    if (!ctx) { res.status(409).json({ error: "Business analysis must be complete first." }); return; }

    const canonicalHost = "usegrowthforge.com";
    // The comparison page promotes the BUSINESS, so its CTAs must point at the
    // business's own site, never GrowthForge's domain (unrelated to the visitor,
    // and possibly not launched). This needs no access to the user's website -
    // it is only an outbound link.
    const rawSite = (ctx.project.websiteUrl ?? "").trim();
    if (!rawSite) {
      res.status(409).json({ error: "Comparison pages need your business website URL so calls to action point to your own site. Add a website to this project first." });
      return;
    }
    const siteUrl = (/^https?:\/\//i.test(rawSite) ? rawSite : `https://${rawSite}`).replace(/\/$/, "");
    const siteOrigin = siteOriginOf(siteUrl) ?? siteUrl;
    const requestedLocale =
      typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
        ? (req.body as { targetLocale: string }).targetLocale
        : undefined;
    const outputLocale = await resolveEffectiveOutputLanguage(requestedLocale, id);
    const lang = languageInfo(outputLocale);
    // Static page chrome must follow the project's output language too, not just
    // the AI-written sections.
    const ui =
      outputLocale === "es-MX"
        ? { comparison: "Comparación", feature: "Característica", sideBySide: "Lado a Lado", businessFallback: "esta empresa", whatDoes: (n: string) => `Qué hace ${n}`, whatCant: (n: string) => `Qué no puede hacer ${n}`, whatInstead: (n: string) => `Qué hace ${n} en su lugar`, ready: (n: string) => `¿Listo para cambiar a ${n}?` }
        : outputLocale === "de-DE"
          ? { comparison: "Vergleich", feature: "Merkmal", sideBySide: "Direkter Vergleich", businessFallback: "dieses Unternehmen", whatDoes: (n: string) => `Was ${n} bietet`, whatCant: (n: string) => `Was ${n} nicht kann`, whatInstead: (n: string) => `Was ${n} stattdessen bietet`, ready: (n: string) => `Bereit für den Wechsel zu ${n}?` }
          : outputLocale === "fr-FR"
            ? { comparison: "Comparaison", feature: "Critère", sideBySide: "Comparaison Directe", businessFallback: "cette entreprise", whatDoes: (n: string) => `Ce que fait ${n}`, whatCant: (n: string) => `Ce que ${n} ne fait pas`, whatInstead: (n: string) => `Ce que ${n} propose à la place`, ready: (n: string) => `Prêt à passer à ${n} ?` }
            : outputLocale === "pt-BR"
              ? { comparison: "Comparação", feature: "Recurso", sideBySide: "Comparação Lado a Lado", businessFallback: "esta empresa", whatDoes: (n: string) => `O que ${n} faz`, whatCant: (n: string) => `O que ${n} não faz`, whatInstead: (n: string) => `O que ${n} faz em vez disso`, ready: (n: string) => `Pronto para mudar para ${n}?` }
              : { comparison: "Comparison", feature: "Feature", sideBySide: "Side-by-Side", businessFallback: "this business", whatDoes: (n: string) => `What ${n} Does`, whatCant: (n: string) => `What ${n} Can't Do`, whatInstead: (n: string) => `What ${n} Does Instead`, ready: (n: string) => `Ready to switch to ${n}?` };
    const businessName = ctx.project.name?.trim() || ui.businessFallback;
    // The page is meant to be published on the customer's own domain. Use that
    // intended URL as canonical rather than the GrowthForge preview URL.
    const customerPageUrl = `${siteOrigin}/${slug}`;

    const prompt = `You are an elite SEO copywriter. Write a complete competitor comparison landing page for ${businessName} vs ${competitor}.

${renderGroundingBlock(ctx)}

The page must be 900-1200 words total across all sections. Write every customer-facing field in ${lang.name}.
Be factual and fair. Do NOT invent competitor pricing, features, statistics, customers or certifications - only state what is verifiable from public information or the grounding context. When a competitor claim cannot be verified, phrase it cautiously and add it to "reviewFlags" so the customer can verify it before publishing. Never mention GrowthForge, its pricing or its signups: this page belongs to ${businessName} and every CTA must lead to ${siteUrl}.
Use a CTA wording that fits ${businessName}'s actual offer (e.g. book a call, request a quote, shop now) rather than assuming a free trial exists.

Return ONLY valid JSON (no markdown, no code fences):
{
  "title": "<page title: '${businessName} vs ${competitor}: [compelling angle]' - 50-60 chars>",
  "metaDescription": "<150-160 chars, includes both brand names and a benefit>",
  "hero": {
    "headline": "<H1: powerful comparison headline>",
    "subheadline": "<2 sentences positioning ${businessName} as the clear winner for their target audience>"
  },
  "whatCompetitorDoes": {
    "heading": "What ${competitor} Does",
    "body": "<2-3 paragraphs, fair and accurate description of ${competitor}'s core features>"
  },
  "whatCompetitorCant": {
    "heading": "What ${competitor} Can't Do",
    "body": "<2-3 paragraphs on ${competitor}'s gaps - no competitor analysis, no campaign strategy, no [relevant features ${businessName} has]>",
    "bullets": ["<gap 1>", "<gap 2>", "<gap 3>", "<gap 4>"]
  },
  "whatWeDoInstead": {
    "heading": "What ${businessName} Does Instead",
    "body": "<2-3 paragraphs with specific output examples and what the user actually gets>",
    "bullets": ["<capability 1>", "<capability 2>", "<capability 3>", "<capability 4>"]
  },
  "comparisonTable": {
    "rows": [
      { "feature": "Input required", "competitor": "<value>", "us": "<value>" },
      { "feature": "Competitor analysis", "competitor": "<❌ or ✅ with note>", "us": "<❌ or ✅ with note>" },
      { "feature": "Campaign strategy", "competitor": "<value>", "us": "<value>" },
      { "feature": "Ready-to-use assets", "competitor": "<value>", "us": "<value>" },
      { "feature": "Video blueprints", "competitor": "<value>", "us": "<value>" },
      { "feature": "Price", "competitor": "<value>", "us": "<value>" },
      { "feature": "Time to first output", "competitor": "<value>", "us": "<value>" }
    ]
  },
  "cta": {
    "headline": "<punchy CTA headline - max 10 words>",
    "button": "<button text>",
    "subtext": "<1 sentence under the button>"
  },
  "reviewFlags": ["<competitor claim, price or feature statement that the customer should verify before publishing>"]
}`;

    try {
      const result = await generateJson<Record<string, any>>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-comparison-page",
        system: "You are an elite SEO copywriter. Return only valid JSON. Never use markdown or code fences.",
        prompt,
        maxTokens: 3000,
      });

      // Escape all AI-provided content before HTML interpolation to prevent XSS.
      // This function encodes the five characters that can break HTML context.
      const esc = (s: unknown): string =>
        String(s ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");

      // The hosted GrowthForge route is a preview only. The canonical URL is the
      // page's intended location on the customer's own domain.
      const previewPageUrl = `https://${canonicalHost}/api/compare/${id}/${slug}`;
      const devDomain = process.env["REPLIT_DEV_DOMAIN"];
      const viewablePageUrl = devDomain
        ? `https://${devDomain}/api/compare/${id}/${slug}`
        : previewPageUrl;
      const pageUrl = customerPageUrl;
      const title = esc(result.title ?? `${businessName} vs ${competitor}`);
      const metaDesc = esc(result.metaDescription ?? "");
      const reviewFlags: string[] = Array.isArray(result.reviewFlags)
        ? result.reviewFlags.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 15)
        : [];
      const hero = result.hero as any ?? {};
      const whatDoes = result.whatCompetitorDoes as any ?? {};
      const whatCant = result.whatCompetitorCant as any ?? {};
      const whatWe = result.whatWeDoInstead as any ?? {};
      const table = result.comparisonTable as any ?? { rows: [] };
      const cta = result.cta as any ?? {};

      const renderBullets = (bullets: string[] = []) =>
        bullets.map(b => `<li class="bullet-item"><span class="bullet-dot">✓</span><span>${esc(b)}</span></li>`).join("");

      const renderTableRows = (rows: any[] = []) =>
        rows.map(r => `
          <tr>
            <td class="tbl-feature">${esc(r.feature)}</td>
            <td class="tbl-competitor">${esc(r.competitor)}</td>
            <td class="tbl-us">${esc(r.us)}</td>
          </tr>`).join("");

      const jsonLd = JSON.stringify({
        "@context": "https://schema.org",
        "@type": "WebPage",
        name: result.title ?? `${businessName} vs ${competitor}`,
        description: result.metaDescription ?? undefined,
        url: customerPageUrl,
        publisher: { "@type": "Organization", name: businessName, url: siteUrl },
      }).replace(/</g, "\\u003c");

      const contentHtml = `<!DOCTYPE html>
<html lang="${outputLocale}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <meta name="description" content="${metaDesc}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${metaDesc}" />
  <meta property="og:url" content="${pageUrl}" />
  <meta property="og:type" content="website" />
  <link rel="canonical" href="${pageUrl}" />
  <script type="application/ld+json">${jsonLd}</script>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#040B14;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;line-height:1.7}
    a{color:#00E676;text-decoration:none}
    nav{border-bottom:1px solid rgba(255,255,255,0.08);padding:16px 24px;display:flex;align-items:center;justify-content:space-between;max-width:1100px;margin:0 auto}
    .logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:18px}
    .logo-icon{width:28px;height:28px;border-radius:8px;background:rgba(0,230,118,0.2);display:flex;align-items:center;justify-content:center;font-size:14px}
    main{max-width:900px;margin:0 auto;padding:0 24px 80px}
    .hero{text-align:center;padding:80px 0 60px}
    .badge{display:inline-flex;align-items:center;gap:6px;padding:6px 14px;border-radius:999px;background:rgba(0,230,118,0.1);border:1px solid rgba(0,230,118,0.2);color:#00E676;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;margin-bottom:24px}
    h1{font-size:clamp(2rem,5vw,3.2rem);font-weight:900;letter-spacing:-.03em;line-height:1.1;margin-bottom:20px}
    .hero-sub{font-size:1.15rem;color:rgba(255,255,255,0.6);max-width:600px;margin:0 auto}
    section{margin-bottom:60px}
    h2{font-size:1.6rem;font-weight:800;letter-spacing:-.02em;margin-bottom:16px}
    p{color:rgba(255,255,255,0.65);margin-bottom:14px;font-size:1rem}
    .card{background:rgba(255,255,255,0.02);border:1px solid rgba(255,255,255,0.08);border-radius:20px;padding:36px}
    .card-red{border-color:rgba(239,68,68,0.2);background:rgba(239,68,68,0.03)}
    .card-green{border-color:rgba(0,230,118,0.2);background:rgba(0,230,118,0.03)}
    .bullet-list{list-style:none;margin-top:20px;display:flex;flex-direction:column;gap:12px}
    .bullet-item{display:flex;align-items:flex-start;gap:12px;font-size:.95rem;color:rgba(255,255,255,0.8)}
    .bullet-dot{color:#00E676;font-weight:900;flex-shrink:0;margin-top:2px}
    .red .bullet-dot{color:#ef4444}
    table{width:100%;border-collapse:collapse;font-size:.9rem}
    .tbl-head th{padding:12px 16px;text-align:left;font-size:.7rem;font-weight:800;text-transform:uppercase;letter-spacing:.1em;color:rgba(255,255,255,0.3);border-bottom:1px solid rgba(255,255,255,0.08)}
    tr{border-bottom:1px solid rgba(255,255,255,0.05)}
    td{padding:14px 16px;color:rgba(255,255,255,0.7)}
    .tbl-feature{font-weight:700;color:#fff;width:35%}
    .tbl-competitor{color:rgba(255,255,255,0.45)}
    .tbl-us{color:#00E676;font-weight:600}
    .cta-section{text-align:center;padding:60px 32px;background:rgba(0,230,118,0.05);border:1px solid rgba(0,230,118,0.15);border-radius:24px}
    .cta-section h2{font-size:2rem;margin-bottom:16px}
    .cta-btn{display:inline-block;padding:16px 40px;background:#00E676;color:#000;font-weight:800;font-size:1rem;border-radius:14px;margin-top:20px;transition:opacity .2s}
    .cta-btn:hover{opacity:.9}
    .cta-sub{margin-top:14px;font-size:.85rem;color:rgba(255,255,255,0.35)}
    @media(max-width:640px){h1{font-size:1.8rem}.card{padding:24px}table{font-size:.8rem}}
  </style>
</head>
<body>
  <div style="border-bottom:1px solid rgba(255,255,255,0.08);padding:16px 24px">
    <div style="max-width:1100px;margin:0 auto;display:flex;align-items:center;justify-content:space-between">
      <a href="${esc(siteUrl)}" style="display:flex;align-items:center;gap:10px;font-weight:800;font-size:18px;color:#fff;text-decoration:none">
        <div style="width:28px;height:28px;border-radius:8px;background:rgba(0,230,118,0.2);display:flex;align-items:center;justify-content:center">⚡</div>
        ${esc(businessName)}
      </a>
      <a href="${esc(siteUrl)}" style="padding:8px 20px;background:#00E676;color:#000;font-weight:700;border-radius:10px;font-size:14px">${esc(lang.defaultCta)}</a>
    </div>
  </div>

  <main>
    <div class="hero">
      <div class="badge">⚡ ${esc(ui.comparison)}</div>
      <h1>${esc(hero.headline) || title}</h1>
      <p class="hero-sub">${esc(hero.subheadline)}</p>
    </div>

    <section>
      <div class="card">
        <h2>${esc(whatDoes.heading) || esc(ui.whatDoes(competitor))}</h2>
        <div>${String(whatDoes.body ?? "").split("\n").filter(Boolean).map((p: string) => `<p>${esc(p)}</p>`).join("")}</div>
      </div>
    </section>

    <section>
      <div class="card card-red">
        <h2 style="color:#ef4444">${esc(whatCant.heading) || esc(ui.whatCant(competitor))}</h2>
        <div>${String(whatCant.body ?? "").split("\n").filter(Boolean).map((p: string) => `<p>${esc(p)}</p>`).join("")}</div>
        <ul class="bullet-list red">${renderBullets(whatCant.bullets)}</ul>
      </div>
    </section>

    <section>
      <div class="card card-green">
        <h2 style="color:#00E676">${esc(whatWe.heading) || esc(ui.whatInstead(businessName))}</h2>
        <div>${String(whatWe.body ?? "").split("\n").filter(Boolean).map((p: string) => `<p>${esc(p)}</p>`).join("")}</div>
        <ul class="bullet-list">${renderBullets(whatWe.bullets)}</ul>
      </div>
    </section>

    <section>
      <h2 style="text-align:center;margin-bottom:24px">${esc(businessName)} vs ${esc(competitor)} - ${esc(ui.sideBySide)}</h2>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead class="tbl-head">
            <tr>
              <th>${esc(ui.feature)}</th>
              <th>${esc(competitor)}</th>
              <th>${esc(businessName)}</th>
            </tr>
          </thead>
          <tbody>${renderTableRows(table.rows)}</tbody>
        </table>
      </div>
    </section>

    <div class="cta-section">
      <h2>${esc(cta.headline) || esc(ui.ready(businessName))}</h2>
      <a href="${esc(siteUrl)}" class="cta-btn">${esc(cta.button) || esc(lang.defaultCta)}</a>
      <p class="cta-sub">${esc(cta.subtext)}</p>
    </div>
  </main>
</body>
</html>`;

      const [saved] = await db
        .insert(seoComparisonPagesTable)
        .values({ projectId: id, slug, competitor, title, contentHtml, metaDescription: metaDesc })
        .onConflictDoUpdate({
          target: [seoComparisonPagesTable.projectId, seoComparisonPagesTable.slug],
          set: { title, contentHtml, metaDescription: metaDesc, updatedAt: new Date() },
        })
        .returning();

      res.json({
        slug,
        title,
        metaDescription: metaDesc,
        pageUrl: viewablePageUrl,
        customerPageUrl,
        reviewFlags,
        id: saved.id,
      });
    } catch (err) {
      req.log.error({ err }, "Comparison page generation failed");
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate comparison page. Please try again." });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────────
   SEO Watchdog Coach
───────────────────────────────────────────────────────────────────────── */

router.get("/projects/:id/seo/watchdog", async (req, res): Promise<void> => {
  const id = parseInt(String(req.params["id"] ?? ""), 10);
  if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }
  const [row] = await db.select().from(seoWatchdogTable).where(eq(seoWatchdogTable.projectId, id));
  res.json(row ?? null);
});

router.post(
  "/projects/:id/seo/watchdog/generate",
  async (req, res): Promise<void> => {
    const id = parseInt(String(req.params["id"] ?? ""), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid project id" }); return; }

    const ctx = await getGroundingContext(id);
    if (!ctx) {
      res.status(409).json({ error: "Business analysis must be complete before using the SEO Coach." });
      return;
    }

    // Reserve only once the request is serviceable (a 409 must not consume the
    // allowance) and refund it when generation fails below.
    const quota = await consumeQuota(id, "seo_watchdog");
    if (!quota.allowed) { res.status(403).json({ error: quota.message }); return; }
    const refundSeoCoachQuota = createQuotaRefund(id, "seo_watchdog");

    // Gather what the user has already done so the coach can be contextual
    const [seoStrategy] = await db
      .select({ status: seoSchemaMarkupTable.projectId })
      .from(seoSchemaMarkupTable)
      .where(eq(seoSchemaMarkupTable.projectId, id));
    const [metaTags] = await db
      .select({ id: seoMetaTagsTable.id })
      .from(seoMetaTagsTable)
      .where(eq(seoMetaTagsTable.projectId, id));
    const blogPosts = await db
      .select({ id: seoBlogPostsTable.id, keyword: seoBlogPostsTable.keyword })
      .from(seoBlogPostsTable)
      .where(eq(seoBlogPostsTable.projectId, id));

    const doneItems = [
      seoStrategy ? "✅ Schema markup generated" : "❌ Schema markup not yet done",
      metaTags ? "✅ Meta tags generated for all pages" : "❌ Meta tags not yet done",
      blogPosts.length > 0
        ? `✅ ${blogPosts.length} SEO blog post(s) written (keywords: ${blogPosts.map((b) => b.keyword).join(", ")})`
        : "❌ No SEO blog posts written yet",
    ].join("\n");

    const businessName = ctx.project.name ?? "this business";
    const weekOf = new Date().toISOString().split("T")[0] ?? "today";

    const prompt = `You are a personal SEO coach and watchdog for ${businessName}. Your job is to tell the business owner EXACTLY what to do this week to improve their search rankings - no fluff, no generalities.

${renderGroundingBlock(ctx)}

What has already been done:
${doneItems}

Today's date: ${weekOf}

Generate a highly specific, actionable weekly SEO action plan. Be direct and personal - like a coach who knows their business. Tell them WHY each action matters in plain language, HOW to do it step by step, and what result to expect.

Accuracy rules: this is an AI assessment based only on the grounding context above and the completed-work list. Do not invent rankings, search volumes, traffic numbers, backlink counts or guaranteed results. Describe expected outcomes qualitatively and realistically, and only recommend work that fits this specific business.

CRITICAL: Every action MUST include a "type" and "metadata" field so GrowthForge can execute it automatically for the user - no manual steps.

Return ONLY valid JSON (no markdown, no code fences):
{
  "weekOf": "${weekOf}",
  "headline": "<motivating 1-sentence summary of this week's focus>",
  "summary": "<2-3 sentence coach message to the business owner - personal, direct, encouraging>",
  "progressNote": "<honest assessment of where they stand>",
  "actions": [
    {
      "priority": "CRITICAL|HIGH|MEDIUM",
      "category": "technical|content|links|local|social|monitoring",
      "title": "<specific, one-sentence task title>",
      "why": "<1-2 sentences: why this matters for their specific business and rankings>",
      "how": ["<step 1>", "<step 2>", "<step 3>"],
      "estimatedTime": "<e.g. 30 minutes, 2 hours>",
      "expectedResult": "<what improvement to expect and roughly when>",
      "type": "<one of: blog_post | comparison_page | meta_tags | schema | sitemap | gsc | social | external>",
      "metadata": {
        "keyword": "<for blog_post: the exact target keyword to generate the post for>",
        "competitor": "<for comparison_page: the competitor name e.g. Jasper, HubSpot>",
        "slug": "<for comparison_page: URL-safe slug e.g. jasper-alternative, hubspot-alternative>",
        "externalUrl": "<for external type: the full URL to open>"
      }
    }
  ]
}

Type guide - pick the most specific type for each action:
- "blog_post" → action involves writing/publishing a blog article (GrowthForge will generate it)
- "comparison_page" → action involves creating a competitor comparison landing page (GrowthForge will build a draft preview for the customer to review and publish)
- "meta_tags" → action involves updating meta titles or descriptions
- "schema" → action involves adding schema markup / structured data
- "sitemap" → action involves the XML sitemap
- "gsc" → action involves Google Search Console (submitting URLs, checking coverage, etc.)
- "social" → action involves social media posts or campaigns
- "external" → anything else (set externalUrl to the most relevant tool)

Requirements:
- 5-7 actions total, at least 2 marked CRITICAL
- Every action must be specific to ${businessName} - no generic advice
- Mix quick wins (< 1 hour) with medium tasks (1-3 hours)
- ALWAYS include at least one blog_post action and one comparison_page action if competitors are known
- metadata fields not relevant to the type can be omitted`;

    try {
      const result = await generateJson<Record<string, unknown>>({
        projectId: id,
        locale:
          typeof (req.body as { targetLocale?: unknown })?.targetLocale === "string"
            ? (req.body as { targetLocale: string }).targetLocale
            : undefined,
        label: "seo-watchdog",
        system: "You are a personal SEO coach. Return only valid JSON. Be specific, direct, and encouraging. Never give generic advice.",
        prompt,
      });

      const [saved] = await db
        .insert(seoWatchdogTable)
        .values({
          projectId: id,
          weekOf: String(result.weekOf ?? weekOf),
          headline: String(result.headline ?? "Your SEO actions for this week"),
          summary: String(result.summary ?? ""),
          actions: result.actions ?? [],
          progressNote: result.progressNote ? String(result.progressNote) : null,
        })
        .onConflictDoUpdate({
          target: seoWatchdogTable.projectId,
          set: {
            weekOf: String(result.weekOf ?? weekOf),
            headline: String(result.headline ?? ""),
            summary: String(result.summary ?? ""),
            actions: result.actions ?? [],
            progressNote: result.progressNote ? String(result.progressNote) : null,
            updatedAt: new Date(),
          },
        })
        .returning();

      res.json(saved);
    } catch (err) {
      req.log.error({ err }, "SEO watchdog generation failed");
      await refundSeoCoachQuota().catch((relErr) => req.log.error({ err: relErr }, "Failed to refund SEO Coach quota"));
      if (sendCustomerFacingAiError(res, err)) return;
      res.status(500).json({ error: "Failed to generate SEO coaching plan. Please try again." });
    }
  },
);

export default router;
