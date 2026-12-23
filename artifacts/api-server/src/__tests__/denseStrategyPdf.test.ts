/**
 * Dense multi-page strategy PDF regression: 24 Tools & Resources entries with
 * long descriptions across both themes. Verifies the measured two-column layout
 * produces valid multi-page PDFs and writes files for visual inspection under
 * tmp-pdfs/acceptance/. Page-count assertions are intentionally NOT the acceptance
 * criterion - visual inspection of the written files is.
 */
import { describe, it, expect } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildPdfBuffer,
  pdfHeader,
  pdfSection,
  pdfSubBlock,
  pdfResourceLinks,
  pdfParseSubsections,
  stampFooters,
  type PdfTheme,
} from "../lib/reportPdf.js";
import { resolveReportBranding } from "../lib/reportBranding.js";
import type { Project } from "@workspace/db";

const branding = resolveReportBranding({
  plan: "growth",
  brandingCompanyName: "Northside Coffee Co",
  brandingAccentColor: "#00E676",
  brandingFooter: "Northside Coffee Co · Confidential",
} as unknown as Project);

const RESOURCES: Record<string, Array<{ name: string; url: string; description: string }>> = {
  "POSITIONING STATEMENT": [
    { name: "Value Proposition Canvas", url: "https://www.strategyzer.com/canvas/value-proposition-canvas", description: "Map your value proposition against real customer jobs, pains and gains to sharpen differentiation." },
    { name: "Obviously Awesome (Book)", url: "https://www.aprildunford.com/obviously-awesome", description: "April Dunford's five-component positioning framework with worked examples for B2B and B2C." },
    { name: "HubSpot Positioning Templates", url: "https://offers.hubspot.com/brand-positioning-templates", description: "A free positioning worksheet plus a statement builder for small marketing teams." },
  ],
  "MESSAGING FRAMEWORK": [
    { name: "StoryBrand Framework", url: "https://storybrand.com/", description: "Clarify your brand message with the seven-part StoryBrand narrative arc and messaging map." },
    { name: "Copyhackers", url: "https://copyhackers.com/", description: "Conversion copywriting guides, teardowns and swipe files for landing pages and email." },
    { name: "Swipe Files", url: "https://www.swipefiles.com/", description: "A curated library of best-in-class marketing copy examples across industries and channels." },
  ],
  "BRAND VOICE GUIDE": [
    { name: "Mailchimp Voice & Tone", url: "https://styleguide.mailchimp.com/voice-and-tone/", description: "The gold-standard public brand voice and tone guide, with before/after examples." },
    { name: "Grammarly Style Guide Builder", url: "https://www.grammarly.com/business/learn/how-to-create-brand-style-guide/", description: "Build and share a company style guide with tone rules, formatting and terminology." },
  ],
  "SEO STRATEGY": [
    { name: "Google Search Console", url: "https://search.google.com/search-console", description: "Monitor your site's search performance, indexing coverage and keyword queries for free." },
    { name: "Ahrefs Free Tools", url: "https://ahrefs.com/free-seo-tools", description: "Keyword research, backlink checks and site audits without a paid subscription." },
    { name: "Answer the Public", url: "https://answerthepublic.com/", description: "Discover the exact questions and prepositions your audience is searching around a topic." },
    { name: "Google Keyword Planner", url: "https://ads.google.com/home/tools/keyword-planner/", description: "Search volume ranges and keyword ideas straight from Google Ads, free with an account." },
  ],
  "CAMPAIGN STRATEGY": [
    { name: "Meta Ads Manager", url: "https://www.facebook.com/adsmanager", description: "Run and optimise Facebook and Instagram campaigns across awareness, traffic and conversions." },
    { name: "Meta Ads Library", url: "https://www.facebook.com/ads/library", description: "Research competitor ad creatives and landing pages with the public ads transparency library." },
    { name: "LinkedIn Campaign Manager", url: "https://www.linkedin.com/campaignmanager", description: "Reach professional B2B audiences with account-based and job-title targeting." },
    { name: "Reddit Ads", url: "https://ads.reddit.com/", description: "Reach niche communities organically with subreddit-targeted conversation and interest ads." },
  ],
  "LEAD GENERATION STRATEGY": [
    { name: "HubSpot CRM (Free)", url: "https://www.hubspot.com/products/crm", description: "Track and manage leads, deals and contact activity with a free CRM and pipeline view." },
    { name: "Mailchimp", url: "https://mailchimp.com/", description: "Email list building, automation journeys and audience segmentation for growing businesses." },
    { name: "ConvertKit", url: "https://convertkit.com/", description: "Creator-focused email marketing with visual automation and tag-based segmentation." },
    { name: "Hunter.io", url: "https://hunter.io/", description: "Find and verify business email addresses by domain for outbound and partnership outreach." },
  ],
  "FUNNEL RECOMMENDATIONS": [
    { name: "Google Analytics 4", url: "https://analytics.google.com/", description: "Track traffic, events and conversions across the full funnel with the current GA generation." },
    { name: "Hotjar", url: "https://www.hotjar.com/", description: "Heatmaps, session recordings and feedback polls to see how visitors actually use your site." },
    { name: "Microsoft Clarity", url: "https://clarity.microsoft.com/", description: "Free heatmaps, session recordings and rage-click detection with no sampling limits." },
    { name: "Mixpanel", url: "https://mixpanel.com/", description: "Product and funnel analytics for understanding activation, retention and drop-off." },
  ],
};

const SECTIONS: Array<[string, string]> = [
  ["POSITIONING STATEMENT", "PRIMARY POSITIONING:\nThe fastest local roast for downtown commuters who want a quality cup without slowing down.\n\nSECONDARY POSITIONING:\nNeighbourhood-owned, small-batch roasted coffee with a personal relationship behind every cup."],
  ["MESSAGING FRAMEWORK", "PRIMARY PILLAR:\nWarm, specific and neighbourhood-first.\nSECONDARY PILLAR:\nSpeed without compromise on quality.\nTERTIARY PILLAR:\nLocal relationships over faceless chains."],
  ["BRAND VOICE GUIDE", "TONE:\nFriendly, direct and unpretentious. Short sentences. Real, specific details about the roast and the neighbourhood.\nAVOID:\nCorporate jargon, hype, and generic coffee clichés."],
  ["SEO STRATEGY", "TARGET KEYWORDS:\nbest coffee near me, downtown espresso, local roast coffee, commuter coffee.\nCONTENT:\nWeekly roast notes, neighbourhood guides, and a commuter landing page."],
  ["CAMPAIGN STRATEGY", "CHANNELS:\nMorning-commute Instagram stories, a neighbourhood geo-targeted Meta campaign, and a loyalty email list.\nCADENCE:\nDaily story for commuters, weekly email, monthly neighbourhood collaboration."],
  ["LEAD GENERATION STRATEGY", "TACTICS:\nA free first-cup coupon for new email subscribers, a weekday commuter punch card, and local partnership cross-promotions."],
  ["FUNNEL RECOMMENDATIONS", "TOFU:\nNeighbourhood Instagram and local SEO to reach new commuters.\nMOFU:\nEmail nurture with roast notes and a first-cup offer.\nBOFU:\nPunch card and subscription to convert one-time visitors into regulars."],
];

const resourceCount = Object.values(RESOURCES).reduce((n, arr) => n + arr.length, 0);

describe("dense marketing strategy PDF (measured resource columns)", () => {
  it("renders all 24 resources without overlap across dark and light themes", async () => {
    expect(resourceCount).toBe(24);
    const out = resolve(process.cwd(), "tmp-pdfs", "acceptance");
    mkdirSync(out, { recursive: true });

    for (const theme of ["dark", "light"] as PdfTheme[]) {
      const buffer = await buildPdfBuffer(async (doc, palette) => {
        const generated = new Date().toUTCString();
        let y = await pdfHeader(doc, "Marketing Strategy", `Northside Coffee · Generated ${generated}`, branding, undefined, palette);
        for (const [label, content] of SECTIONS) {
          y = pdfSection(doc, label, y, branding.primary, palette);
          for (const { label: subLabel, body } of pdfParseSubsections(content)) {
            y = pdfSubBlock(doc, subLabel, body, y, branding.primary, palette);
          }
          const resources = RESOURCES[label];
          if (resources) y = pdfResourceLinks(doc, resources, y, branding.primary, palette);
        }
        stampFooters(doc, branding.footer, generated, palette);
      }, theme);

      expect(buffer.slice(0, 5).toString("utf8")).toBe("%PDF-");
      expect(buffer.length).toBeGreaterThan(1000);
      writeFileSync(resolve(out, `dense-strategy-${theme}.pdf`), buffer);
    }
  });
});
