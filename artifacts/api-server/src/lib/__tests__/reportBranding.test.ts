import { describe, it, expect } from "vitest";
import { resolveReportBranding, PDF_GREEN, PDF_CYAN } from "../reportBranding.js";

const base = {
  id: 1,
  ownerId: "u1",
  name: "Evergreen Home Solutions",
  websiteUrl: "https://evergreen.example",
  description: null,
  status: "ready",
  industry: null,
  logoUrl: null,
  autonomousMode: false,
  brandingCompanyName: null,
  brandingAccentColor: null,
  brandingSecondaryColor: null,
  brandingWebsite: null,
  brandingContactEmail: null,
  brandingPhone: null,
  brandingFooter: null,
  plan: "starter",
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  detectedLocale: null,
  outputLanguage: null,
  sourceType: "website",
  sourceUrl: null,
  operatingModel: "business",
} as const;

describe("resolveReportBranding (white-label gating)", () => {
  it("white-labels a Growth project with a branding company name", () => {
    const r = resolveReportBranding({
      ...base,
      plan: "growth",
      brandingCompanyName: "Summit Peak Digital",
      brandingAccentColor: "#173B65",
      brandingSecondaryColor: "#E5A33C",
      brandingWebsite: "summitpeakdigital.example",
      brandingContactEmail: "reports@summitpeakdigital.example",
      brandingPhone: "+1 555 0100",
      brandingFooter: "Confidential - Prepared for Evergreen Home Solutions",
      logoUrl: "/objects/uploads/abc",
    });
    expect(r.isWhiteLabel).toBe(true);
    expect(r.companyName).toBe("Summit Peak Digital");
    expect(r.primary).toBe("#173B65");
    expect(r.secondary).toBe("#E5A33C");
    expect(r.footer).toBe("Confidential - Prepared for Evergreen Home Solutions");
    expect(r.logoUrl).toBe("/objects/uploads/abc");
    expect(r.tagline).toContain("summitpeakdigital.example");
    expect(r.tagline).toContain("reports@summitpeakdigital.example");
    expect(r.tagline).toContain("+1 555 0100");
    expect(r.filenamePrefix).toBe("summit-peak-digital");
  });

  it("never white-labels lower tiers even if branding fields are set", () => {
    for (const plan of ["trial", "starter", "get-going"]) {
      const r = resolveReportBranding({
        ...base,
        plan,
        brandingCompanyName: "Should Not Leak",
        brandingAccentColor: "#111111",
      } as never);
      expect(r.isWhiteLabel).toBe(false);
      expect(r.companyName).toBe("GrowthForge AI");
      expect(r.logoUrl).toBeNull();
      expect(r.footer).toBe("GrowthForge AI · Confidential");
    }
  });

  it("keeps GrowthForge defaults for Growth/Agency without a company name", () => {
    const r = resolveReportBranding({ ...base, plan: "agency", brandingCompanyName: null });
    expect(r.isWhiteLabel).toBe(false);
    expect(r.companyName).toBe("GrowthForge AI");
    expect(r.primary).toBe(PDF_GREEN);
    expect(r.secondary).toBe(PDF_CYAN);
  });

  it("falls back to sensible defaults for missing white-label colours/footer", () => {
    const r = resolveReportBranding({ ...base, plan: "growth", brandingCompanyName: "Acme" });
    expect(r.isWhiteLabel).toBe(true);
    expect(r.primary).toBe(PDF_GREEN);
    expect(r.secondary).toBe(PDF_CYAN);
    expect(r.footer).toBe("Acme · Confidential");
  });
});
