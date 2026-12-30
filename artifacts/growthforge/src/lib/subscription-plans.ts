/**
 * Single source of truth for customer-facing subscription entitlements AND
 * benefit communication. The landing page, the authenticated plans page, and
 * every other customer-facing component MUST derive from here.
 *
 * Backend enforcement lives in artifacts/api-server/src/lib/planLimits.ts
 * (PLAN_LIMITS) and artifacts/api-server/src/lib/videoConfig.ts (video seconds).
 * Keep this file in lockstep with those.
 */

export type PlanGroupIcon = "analytics" | "seo" | "content" | "video" | "performance" | "agent" | "agency";

/** Feature-explanation keys (used by the info popovers). */
export type FeatureKey =
  | "website_reviews"
  | "competitor_reports"
  | "customer_profiles"
  | "seo_strategy"
  | "seo_blog_posts"
  | "seo_reviews"
  | "ad_creatives"
  | "long_form_documents"
  | "video_allowance"
  | "campaign_reports"
  | "campaign_builder"
  | "social_scheduling"
  | "white_label"
  | "onboarding"
  | "forge_ai_messages"
  | "cloud_storage";

/** Concise, business-benefit explanations. No ranking/sales/revenue promises. */
export const FEATURE_EXPLANATIONS: Record<FeatureKey, string> = {
  website_reviews:
    "GrowthForge re-reads your website to keep its understanding of your business, offers and target customers current as your site changes.",
  competitor_reports:
    "Discover who you compete with online and how they position themselves, so you can highlight what makes your business different.",
  customer_profiles:
    "AI builds detailed profiles of your ideal customers - who they are, what they need and how to reach them.",
  seo_strategy:
    "A step-by-step plan to help your site appear in more search results for the terms customers actually search for.",
  seo_blog_posts:
    "Search-friendly articles written around your business, designed to attract visitors who are looking for what you offer.",
  seo_reviews:
    "A weekly coach-style check-in that reviews what has changed and suggests the next useful SEO step.",
  ad_creatives:
    "Ready-to-use ad images and copy for your campaigns, grounded in your brand and customer profiles.",
  long_form_documents:
    "In-depth articles, whitepapers and case studies written in your brand voice for your business.",
  video_allowance:
    "Your monthly pool of AI video-generation seconds. Mix any of the supported commercial lengths (15s, 30s, 45s, 60s) up to your total.",
  campaign_reports:
    "A clear summary of how your campaigns are performing, using the data you have connected.",
  campaign_builder:
    "Builds a coordinated multi-channel campaign (social, email, ads) from a single brief.",
  social_scheduling:
    "Schedule your social posts ahead of time so they publish on your chosen day and time.",
  white_label:
    "Reports branded with your own logo and colours, so you can present them to clients as your own.",
  onboarding:
    "A guided setup to help you get your projects configured and generating value quickly.",
  forge_ai_messages:
    "Ask your AI marketing assistant to draft content, answer questions or run tasks in plain language.",
  cloud_storage:
    "Your total space for saved videos, images and documents. Shared across all your projects; it does not reset monthly.",
};

export interface PlanItem {
  text: string;
  explain?: FeatureKey;
}

export interface PlanGroup {
  icon: PlanGroupIcon;
  label: string;
  isVideo?: boolean;
  items: PlanItem[];
}

export interface PlanStats {
  projects: string;
  promoVideos: string;
  socialPosts: string;
  cloudStorage: string;
}

export interface SubscriptionPlan {
  slug: string;
  name: string;
  price: number;
  color: string;
  highlight: boolean;
  highlightLabel?: string;
  /** Benefit-driven positioning line. */
  desc: string;
  stats: PlanStats;
  groups: PlanGroup[];
  videoCount: number;
  videoSeconds: number;
}

export const SUBSCRIPTION_PLANS: SubscriptionPlan[] = [
  {
    slug: "starter",
    name: "Starter",
    price: 39,
    color: "#00E676",
    highlight: false,
    desc: "Build your online presence and start promoting your business.",
    stats: { projects: "1", promoVideos: "8", socialPosts: "50", cloudStorage: "5 GB" },
    videoCount: 8,
    videoSeconds: 120,
    groups: [
      {
        icon: "analytics",
        label: "Understand Your Business & Customers",
        items: [
          { text: "3 Website Re-analyses / month", explain: "website_reviews" },
          { text: "2 Competitor Reports / month", explain: "competitor_reports" },
          { text: "1 Marketing Strategy / month" },
          { text: "3 AI Customer Personas / month", explain: "customer_profiles" },
        ],
      },
      {
        icon: "seo",
        label: "Get Found on Google",
        items: [
          { text: "1 AI SEO Strategy / month", explain: "seo_strategy" },
          { text: "5 SEO Blog Posts / month", explain: "seo_blog_posts" },
          { text: "4 SEO Coach check-ins / month", explain: "seo_reviews" },
          { text: "Meta Tags, Schema Markup & XML Sitemap Generator" },
        ],
      },
      {
        icon: "content",
        label: "Create Marketing Content",
        items: [
          { text: "50 Social Posts / month" },
          { text: "10 Email Campaigns / month" },
          { text: "10 AI Ad Creatives / month", explain: "ad_creatives" },
          { text: "15 AI Images / month" },
          { text: "Multilingual Content, Voiceover & Dialogue" },
        ],
      },
      {
        icon: "video",
        label: "Create Video Commercials",
        isVideo: true,
        items: [
          { text: "AI Commercial Video Generation" },
          { text: "Up to 8 Promotional Videos/month (based on 15-second videos)", explain: "video_allowance" },
          { text: "120 Video Generation Seconds/month", explain: "video_allowance" },
          { text: "AI-Generated Dialogue & Sound" },
          { text: "Branded Commercial Exports" },
          { text: "Auto-Generated Video Captions" },
        ],
      },
      {
        icon: "performance",
        label: "Track Your Results",
        items: [{ text: "1 AI Campaign Report / month", explain: "campaign_reports" }],
      },
      {
        icon: "agent",
        label: "Your AI Marketing Assistant",
        items: [
          { text: "200 Forge AI Chats / month", explain: "forge_ai_messages" },
          { text: "Full Analytics Dashboard" },
        ],
      },
    ],
  },
  {
    slug: "get-going",
    name: "Get-Going",
    price: 99,
    color: "#00D4FF",
    highlight: true,
    highlightLabel: "Most Popular",
    desc: "Create more content, run campaigns and reach more customers.",
    stats: { projects: "3", promoVideos: "20", socialPosts: "100", cloudStorage: "15 GB" },
    videoCount: 20,
    videoSeconds: 300,
    groups: [
      {
        icon: "analytics",
        label: "Understand Your Business & Customers",
        items: [
          { text: "8 Website Re-analyses / month", explain: "website_reviews" },
          { text: "6 Competitor Reports / month", explain: "competitor_reports" },
          { text: "3 Marketing Strategies / month" },
          { text: "10 AI Customer Personas / month", explain: "customer_profiles" },
        ],
      },
      {
        icon: "seo",
        label: "Get Found on Google",
        items: [
          { text: "3 AI SEO Strategies / month", explain: "seo_strategy" },
          { text: "15 SEO Blog Posts / month", explain: "seo_blog_posts" },
          { text: "4 SEO Coach check-ins / month", explain: "seo_reviews" },
          { text: "Meta Tags, Schema Markup & XML Sitemap Generator" },
        ],
      },
      {
        icon: "content",
        label: "Create Marketing Content",
        items: [
          { text: "100 Social Posts / month" },
          { text: "30 Email Campaigns / month" },
          { text: "30 AI Ad Creatives / month", explain: "ad_creatives" },
          { text: "30 AI-Generated Articles & Documents / month", explain: "long_form_documents" },
          { text: "30 AI Images / month" },
          { text: "Multilingual Content, Voiceover & Dialogue" },
        ],
      },
      {
        icon: "video",
        label: "Create Video Commercials",
        isVideo: true,
        items: [
          { text: "AI Commercial Video Generation" },
          { text: "Up to 20 Promotional Videos/month (based on 15-second videos)", explain: "video_allowance" },
          { text: "300 Video Generation Seconds/month", explain: "video_allowance" },
          { text: "AI-Generated Dialogue & Sound" },
          { text: "Branded Commercial Exports" },
          { text: "Auto-Generated Video Captions" },
        ],
      },
      {
        icon: "performance",
        label: "Track Your Results",
        items: [
          { text: "2 AI Campaign Reports / month", explain: "campaign_reports" },
          { text: "AI Campaign Builder ✓", explain: "campaign_builder" },
          { text: "Social Scheduling & Publishing (Facebook, Instagram, LinkedIn) ✓", explain: "social_scheduling" },
        ],
      },
      {
        icon: "agent",
        label: "Your AI Marketing Assistant",
        items: [
          { text: "600 Forge AI Chats / month", explain: "forge_ai_messages" },
          { text: "Full Analytics Dashboard" },
          { text: "Priority Support (in-app support tickets)" },
        ],
      },
    ],
  },
  {
    slug: "growth",
    name: "Growth",
    price: 249,
    color: "#14F195",
    highlight: false,
    desc: "Scale your marketing across multiple projects with advanced tools and reporting.",
    stats: { projects: "6", promoVideos: "50", socialPosts: "200", cloudStorage: "50 GB" },
    videoCount: 50,
    videoSeconds: 750,
    groups: [
      {
        icon: "analytics",
        label: "Understand Your Business & Customers",
        items: [
          { text: "15 Website Re-analyses / month", explain: "website_reviews" },
          { text: "12 Competitor Reports / month", explain: "competitor_reports" },
          { text: "6 Marketing Strategies / month" },
          { text: "20 AI Customer Personas / month", explain: "customer_profiles" },
        ],
      },
      {
        icon: "seo",
        label: "Get Found on Google",
        items: [
          { text: "6 AI SEO Strategies / month", explain: "seo_strategy" },
          { text: "30 SEO Blog Posts / month", explain: "seo_blog_posts" },
          { text: "12 SEO Coach check-ins / month", explain: "seo_reviews" },
          { text: "Meta Tags, Schema Markup & XML Sitemap Generator" },
        ],
      },
      {
        icon: "content",
        label: "Create Marketing Content",
        items: [
          { text: "200 Social Posts / month" },
          { text: "60 Email Campaigns / month" },
          { text: "60 AI Ad Creatives / month", explain: "ad_creatives" },
          { text: "75 AI-Generated Articles & Documents / month", explain: "long_form_documents" },
          { text: "60 AI Images / month" },
          { text: "Multilingual Content, Voiceover & Dialogue" },
        ],
      },
      {
        icon: "video",
        label: "Create Video Commercials",
        isVideo: true,
        items: [
          { text: "AI Commercial Video Generation" },
          { text: "Up to 50 Promotional Videos/month (based on 15-second videos)", explain: "video_allowance" },
          { text: "750 Video Generation Seconds/month", explain: "video_allowance" },
          { text: "AI-Generated Dialogue & Sound" },
          { text: "Branded Commercial Exports" },
          { text: "Auto-Generated Video Captions" },
        ],
      },
      {
        icon: "performance",
        label: "Track Your Results",
        items: [
          { text: "5 AI Campaign Reports / month", explain: "campaign_reports" },
          { text: "AI Campaign Builder ✓", explain: "campaign_builder" },
          { text: "Social Scheduling & Publishing (Facebook, Instagram, LinkedIn) ✓", explain: "social_scheduling" },
          { text: "White-Label Reports", explain: "white_label" },
        ],
      },
      {
        icon: "agent",
        label: "Your AI Marketing Assistant",
        items: [
          { text: "1,000 Forge AI Chats / month", explain: "forge_ai_messages" },
          { text: "Full Analytics Dashboard" },
        ],
      },
    ],
  },
  {
    slug: "agency",
    name: "Agency",
    price: 599,
    color: "#FF6B35",
    highlight: false,
    highlightLabel: "Best Value",
    desc: "Manage multiple clients, produce content at scale and deliver reports under your own brand.",
    stats: { projects: "20", promoVideos: "120", socialPosts: "400", cloudStorage: "150 GB" },
    videoCount: 120,
    videoSeconds: 1800,
    groups: [
      {
        icon: "analytics",
        label: "Understand Your Business & Customers",
        items: [
          { text: "30 Website Re-analyses / month", explain: "website_reviews" },
          { text: "25 Competitor Reports / month", explain: "competitor_reports" },
          { text: "15 Marketing Strategies / month" },
          { text: "50 AI Customer Personas / month", explain: "customer_profiles" },
        ],
      },
      {
        icon: "seo",
        label: "Get Found on Google",
        items: [
          { text: "20 AI SEO Strategies / month", explain: "seo_strategy" },
          { text: "100 SEO Blog Posts / month", explain: "seo_blog_posts" },
          { text: "40 SEO Coach check-ins / month", explain: "seo_reviews" },
          { text: "Meta Tags, Schema Markup & XML Sitemap Generator" },
        ],
      },
      {
        icon: "content",
        label: "Create Marketing Content",
        items: [
          { text: "400 Social Posts / month" },
          { text: "120 Email Campaigns / month" },
          { text: "120 AI Ad Creatives / month", explain: "ad_creatives" },
          { text: "200 AI-Generated Articles & Documents / month", explain: "long_form_documents" },
          { text: "120 AI Images / month" },
          { text: "Multilingual Content, Voiceover & Dialogue" },
        ],
      },
      {
        icon: "video",
        label: "Create Video Commercials",
        isVideo: true,
        items: [
          { text: "AI Commercial Video Generation" },
          { text: "Up to 120 Promotional Videos/month (based on 15-second videos)", explain: "video_allowance" },
          { text: "1,800 Video Generation Seconds/month", explain: "video_allowance" },
          { text: "AI-Generated Dialogue & Sound" },
          { text: "Branded Commercial Exports" },
          { text: "Auto-Generated Video Captions" },
        ],
      },
      {
        icon: "performance",
        label: "Track Your Results",
        items: [
          { text: "10 AI Campaign Reports / month", explain: "campaign_reports" },
          { text: "AI Campaign Builder ✓", explain: "campaign_builder" },
          { text: "Social Scheduling & Publishing (Facebook, Instagram, LinkedIn) ✓", explain: "social_scheduling" },
          { text: "White-Label Reports", explain: "white_label" },
        ],
      },
      {
        icon: "agency",
        label: "Agency & Client Management",
        items: [
          { text: "4,000 Forge AI Chats / month", explain: "forge_ai_messages" },
          { text: "Team Members (account owner + 5 seats)" },
          { text: "Full Analytics Dashboard" },
        ],
      },
    ],
  },
];

/** Canonical commercial notes rendered beside every pricing surface.
 *  Every line here is verified against the backend: see the pricing/entitlement
 *  reconciliation audit. Keep in lockstep with PLAN_LIMITS, STORAGE_LIMITS_GB,
 *  videoConfig defaults and the publishing/relay provider list. */
export const PLAN_FOOTNOTES: string[] = [
  "Monthly allowances apply per subscription and are shared across every project on that subscription. They reset each billing cycle.",
  "Monthly video generation seconds reset each billing cycle. Purchased video packs carry forward and do not expire.",
  "Cloud storage is a workspace allowance for the subscription. Usage is monitored against the allowance; overages are not hard-blocked today.",
  "Publishing is supported for Facebook, Instagram and LinkedIn. YouTube publishing is coming soon (Google verification pending). TikTok and X publishing are coming soon.",
  "SEO, GEO and competitor outputs are AI-generated assessments and recommendations - not measured search-engine rankings, search volumes or traffic data.",
  "Concierge services (onboarding, success management) are not advertised until confirmed.",
];

/** Supported commercial durations (backend-preserved). */
export const VIDEO_DURATIONS = [15, 30, 45, 60] as const;

/** Dynamic per-plan video allowance breakdown, computed from authoritative seconds. */
export function videoAllowanceBreakdown(videoSeconds: number): { duration: number; count: number }[] {
  return VIDEO_DURATIONS.map((d) => ({ duration: d, count: Math.floor(videoSeconds / d) }));
}

export function formatVideoBreakdown(videoSeconds: number): string {
  return videoAllowanceBreakdown(videoSeconds).map((b) => `${b.count} × ${b.duration}s`).join(", ");
}

/** Convert a plan's 4 headline stats into a stable 2×2 grid of {value,label,explain?} cells. */
export function planStatsGrid(plan: SubscriptionPlan): { value: string; label: string; explain?: FeatureKey }[] {
  return [
    { value: plan.stats.projects, label: plan.stats.projects === "1" ? "Project" : "Projects" },
    { value: plan.stats.promoVideos, label: "Promo Videos/mo" },
    { value: plan.stats.socialPosts, label: "Social Posts/mo" },
    { value: plan.stats.cloudStorage, label: "Cloud Storage", explain: "cloud_storage" },
  ];
}

/** Canonical "What plans are available?" FAQ answer. */
export function buildPlansFaqAnswer(): string {
  const t = SUBSCRIPTION_PLANS.map(
    (p) => `${p.name} ($${p.price}/mo, ${p.stats.projects} ${p.stats.projects === "1" ? "project" : "projects"}, ${p.videoCount} Promotional Videos/mo with ${p.videoSeconds.toLocaleString()}s included)`,
  ).join(", ");
  return `GrowthForge offers four paid tiers: ${t}. Every plan includes AI commercial video generation (15s, 30s, 45s & 60s formats) with AI-generated dialogue and sound. Start with a free 7-day trial - no credit card required.`;
}

/** Canonical "How does video generation work?" FAQ answer. */
export function buildVideoFaqAnswer(): string {
  const counts = SUBSCRIPTION_PLANS.map((p) => p.videoCount);
  const lo = Math.min(...counts);
  const hi = Math.max(...counts);
  return `GrowthForge renders complete AI promotional videos - scene-by-scene with AI-generated dialogue, brand visuals, and captions. Video generation is a paid-plan feature (${lo}-${hi} Promotional Videos per month depending on your tier, with included generation seconds). The free trial does not include video blueprints or rendering.`;
}
