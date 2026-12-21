import type { Project } from "@workspace/db";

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

/**
 * Resolve report branding from a project row. Growth/Agency projects with a
 * branding company name are white-labelled; every other case falls back to
 * GrowthForge defaults. Lower tiers never receive white-label output.
 */
export function resolveReportBranding(project: Project | undefined | null): ReportBranding {
  const isWhiteLabel =
    !!project &&
    (project.plan === "growth" || project.plan === "agency") &&
    !!project.brandingCompanyName;

  if (!isWhiteLabel) {
    return {
      isWhiteLabel: false,
      companyName: "GrowthForge AI",
      logoUrl: null,
      primary: PDF_GREEN,
      secondary: PDF_CYAN,
      website: "usegrowthforge.com",
      email: "hello@usegrowthforge.com",
      phone: null,
      footer: "GrowthForge AI · Confidential",
      tagline: "Strapli Technologies Inc. · UseGrowthForge.com",
      filenamePrefix: "growthforge",
    };
  }

  const companyName = project!.brandingCompanyName ?? "Client";
  const primary = project!.brandingAccentColor ?? PDF_GREEN;
  const secondary = project!.brandingSecondaryColor ?? PDF_CYAN;
  const contactBits = [project!.brandingWebsite, project!.brandingContactEmail, project!.brandingPhone].filter(Boolean);
  const website = project!.brandingWebsite ?? null;
  const email = project!.brandingContactEmail ?? null;
  const phone = project!.brandingPhone ?? null;

  return {
    isWhiteLabel: true,
    companyName,
    logoUrl: project!.logoUrl ?? null,
    primary,
    secondary,
    website,
    email,
    phone,
    footer: project!.brandingFooter ?? `${companyName} · Confidential`,
    tagline: contactBits.join(" · "),
    filenamePrefix:
      companyName
        .replace(/[^a-z0-9]+/gi, "-")
        .replace(/^-+|-+$/g, "")
        .toLowerCase() || "client",
  };
}
