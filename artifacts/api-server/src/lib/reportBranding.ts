import type { Project, AccountBranding } from "@workspace/db";

/** Resolved white-label branding for report PDFs. */
export interface ReportBranding {
  isWhiteLabel: boolean;
  companyName: string;
  logoUrl: string | null;
  primary: string;
  secondary: string;
  website: string | null;
  email: string | null;
  phone: string | null;
  footer: string;
  tagline: string;
  /** Sanitized prefix for filenames. */
  filenamePrefix: string;
}

export const PDF_DARK = "#040B14";
export const PDF_GRAY = "#7a8fa6";
export const PDF_WHITE = "#ffffff";
export const PDF_GREEN = "#00E676";
export const PDF_CYAN = "#00D4FF";

const DEFAULTS = {
  companyName: "GrowthForge AI",
  primary: PDF_GREEN,
  secondary: PDF_CYAN,
  website: "usegrowthforge.com",
  email: "hello@usegrowthforge.com",
  footer: "GrowthForge AI · Confidential",
  tagline: "Strapli Technologies Inc. · UseGrowthForge.com",
  filenamePrefix: "growthforge",
} as const;

function sanitizePrefix(name: string): string {
  const p = name.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
  return p || "client";
}

/** True when any branding field is meaningfully set. Logo-only (no company name)
 *  counts as configured, so a logo can be applied independently of a name. */
export function hasReportBranding(b: {
  companyName?: string | null;
  logoUrl?: string | null;
  primary?: string | null;
  secondary?: string | null;
  website?: string | null;
  email?: string | null;
  phone?: string | null;
  footer?: string | null;
} | null | undefined): boolean {
  if (!b) return false;
  return [
    b.companyName,
    b.logoUrl,
    b.primary,
    b.secondary,
    b.website,
    b.email,
    b.phone,
    b.footer,
  ].some((v) => typeof v === "string" && v.trim().length > 0);
}

function buildBranding(src: {
  companyName?: string | null;
  logoUrl?: string | null;
  primary?: string | null;
  secondary?: string | null;
  website?: string | null;
  email?: string | null;
  phone?: string | null;
  footer?: string | null;
}): ReportBranding {
  const companyName = src.companyName?.trim() || "Client";
  const primary = src.primary?.trim() || DEFAULTS.primary;
  const secondary = src.secondary?.trim() || DEFAULTS.secondary;
  const website = src.website?.trim() || null;
  const email = src.email?.trim() || null;
  const phone = src.phone?.trim() || null;
  const contactBits = [website, email, phone].filter(Boolean);
  const footer = src.footer?.trim() || `${companyName} · Confidential`;

  return {
    isWhiteLabel: true,
    companyName,
    logoUrl: src.logoUrl?.trim() || null,
    primary,
    secondary,
    website,
    email,
    phone,
    footer,
    tagline: contactBits.join(" · ") || "Confidential",
    filenamePrefix: sanitizePrefix(companyName),
  };
}

/**
 * Resolve report branding with explicit precedence:
 *   1. eligible project report-branding override (client project's own branding)
 *   2. account-owner branding (marketer/agency identity)
 *   3. GrowthForge defaults
 *
 * White-label is a Growth/Agency benefit only; lower tiers always get defaults.
 * Logo-only configuration works independently of company-name configuration.
 * The marketer (account) and client (project) identities are independent - a
 * missing field in one tier falls back to defaults, never to the other tier, so
 * changing/removing one identity never overwrites the other.
 */
export function resolveReportBranding(
  project: Project | undefined | null,
  accountBranding?: AccountBranding | null,
): ReportBranding {
  const eligible = !!project && (project.plan === "growth" || project.plan === "agency");

  if (!eligible) {
    return {
      isWhiteLabel: false,
      companyName: DEFAULTS.companyName,
      logoUrl: null,
      primary: DEFAULTS.primary,
      secondary: DEFAULTS.secondary,
      website: DEFAULTS.website,
      email: DEFAULTS.email,
      phone: null,
      footer: DEFAULTS.footer,
      tagline: DEFAULTS.tagline,
      filenamePrefix: DEFAULTS.filenamePrefix,
    };
  }

  const projectOverride = {
    companyName: project!.brandingCompanyName,
    logoUrl: project!.logoUrl,
    primary: project!.brandingAccentColor,
    secondary: project!.brandingSecondaryColor,
    website: project!.brandingWebsite,
    email: project!.brandingContactEmail,
    phone: project!.brandingPhone,
    footer: project!.brandingFooter,
  };

  if (hasReportBranding(projectOverride)) {
    return buildBranding(projectOverride);
  }

  if (hasReportBranding(accountBranding)) {
    return buildBranding({
      companyName: accountBranding!.companyName,
      logoUrl: accountBranding!.logoUrl,
      primary: accountBranding!.primaryColor,
      secondary: accountBranding!.secondaryColor,
      website: accountBranding!.website,
      email: accountBranding!.email,
      phone: accountBranding!.phone,
      footer: accountBranding!.footer,
    });
  }

  return {
    isWhiteLabel: false,
    companyName: DEFAULTS.companyName,
    logoUrl: null,
    primary: DEFAULTS.primary,
    secondary: DEFAULTS.secondary,
    website: DEFAULTS.website,
    email: DEFAULTS.email,
    phone: null,
    footer: DEFAULTS.footer,
    tagline: DEFAULTS.tagline,
    filenamePrefix: DEFAULTS.filenamePrefix,
  };
}
