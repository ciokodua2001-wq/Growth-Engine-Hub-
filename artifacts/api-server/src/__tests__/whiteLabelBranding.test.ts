/**
 * Account-level white-label branding: resolution precedence, logo-only config,
 * persistence, tenant isolation and entitlement enforcement.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  usersTable,
  projectsTable,
  accountBrandingTable,
  type Project,
  type AccountBranding,
} from "@workspace/db";
import { resolveReportBranding, hasReportBranding } from "../lib/reportBranding.js";

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: { headers: Record<string, unknown> }) => ({
    userId: (req.headers["x-test-user"] as string) ?? null,
    sessionClaims: {},
  }),
}));

import accountBrandingRouter from "../routes/accountBranding.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { log?: unknown }).log = { error() {}, info() {}, warn() {}, debug() {}, fatal() {}, trace() {} } as never;
    next();
  });
  app.use(accountBrandingRouter);
  return app;
}

const app = buildApp();

const AGENCY = `__wl_agency_${randomUUID().slice(0, 8)}__`;
const AGENCY2 = `__wl_agency2_${randomUUID().slice(0, 8)}__`;
const STARTER = `__wl_starter_${randomUUID().slice(0, 8)}__`;
let agencyProject: number;
let agencyProject2: number;

beforeAll(async () => {
  await db.insert(usersTable).values({ id: AGENCY, email: `${AGENCY}@invalid.test`, plan: "agency", subscriptionStatus: "active" }).onConflictDoNothing();
  await db.insert(usersTable).values({ id: AGENCY2, email: `${AGENCY2}@invalid.test`, plan: "growth", subscriptionStatus: "active" }).onConflictDoNothing();
  await db.insert(usersTable).values({ id: STARTER, email: `${STARTER}@invalid.test`, plan: "starter", subscriptionStatus: "active" }).onConflictDoNothing();

  const [p1] = await db.insert(projectsTable).values({ name: "Agency Client One", ownerId: AGENCY, status: "active", plan: "growth" }).returning({ id: projectsTable.id });
  const [p2] = await db.insert(projectsTable).values({ name: "Agency Client Two", ownerId: AGENCY, status: "active", plan: "growth" }).returning({ id: projectsTable.id });
  agencyProject = p1.id;
  agencyProject2 = p2.id;
});

afterAll(async () => {
  await db.delete(accountBrandingTable).where(eq(accountBrandingTable.userId, AGENCY));
  await db.delete(accountBrandingTable).where(eq(accountBrandingTable.userId, AGENCY2));
  await db.delete(projectsTable).where(eq(projectsTable.ownerId, AGENCY));
  await db.delete(usersTable).where(eq(usersTable.id, AGENCY));
  await db.delete(usersTable).where(eq(usersTable.id, AGENCY2));
  await db.delete(usersTable).where(eq(usersTable.id, STARTER));
});

describe("report branding resolution precedence", () => {
  const project = (plan: string, overrides: Record<string, string | null> = {}) =>
    ({ plan, brandingCompanyName: null, logoUrl: null, brandingAccentColor: null, brandingSecondaryColor: null, brandingWebsite: null, brandingContactEmail: null, brandingPhone: null, brandingFooter: null, ...overrides }) as unknown as Project;

  const account = (overrides: Record<string, string | null> = {}) =>
    ({ companyName: null, logoUrl: null, primaryColor: null, secondaryColor: null, website: null, email: null, phone: null, footer: null, ...overrides }) as unknown as AccountBranding;

  it("falls back to GrowthForge defaults when nothing is configured", () => {
    const r = resolveReportBranding(project("growth"), account());
    expect(r.isWhiteLabel).toBe(false);
    expect(r.companyName).toBe("GrowthForge AI");
  });

  it("lower tiers never receive white-label output", () => {
    const r = resolveReportBranding(project("starter"), account({ companyName: "Agency Co" }));
    expect(r.isWhiteLabel).toBe(false);
    expect(r.companyName).toBe("GrowthForge AI");
  });

  it("prefers account-owner branding over defaults", () => {
    const r = resolveReportBranding(project("growth"), account({ companyName: "Agency Co", primaryColor: "#123456" }));
    expect(r.isWhiteLabel).toBe(true);
    expect(r.companyName).toBe("Agency Co");
    expect(r.primary).toBe("#123456");
  });

  it("prefers an explicit project override over account branding", () => {
    const r = resolveReportBranding(
      project("growth", { brandingCompanyName: "Client Co", brandingAccentColor: "#abcdef" }),
      account({ companyName: "Agency Co" }),
    );
    expect(r.companyName).toBe("Client Co");
    expect(r.primary).toBe("#abcdef");
  });

  it("logo-only project config works independently of company name", () => {
    const r = resolveReportBranding(project("growth", { logoUrl: "/objects/logo-1" }), account());
    expect(r.isWhiteLabel).toBe(true);
    expect(r.logoUrl).toBe("/objects/logo-1");
    expect(r.companyName).toBe("Client"); // defaulted, not overwritten by marketer identity
  });

  it("a project override never leaks the marketer identity", () => {
    const r = resolveReportBranding(
      project("growth", { brandingCompanyName: "Client Co" }),
      account({ companyName: "Agency Co", logoUrl: "/objects/agency-logo" }),
    );
    expect(r.companyName).toBe("Client Co");
    expect(r.logoUrl).toBe(null); // client identity only; marketer logo not substituted
  });

  it("hasReportBranding treats logo-only and company-only as configured", () => {
    expect(hasReportBranding({ logoUrl: "/objects/x" })).toBe(true);
    expect(hasReportBranding({ companyName: "X" })).toBe(true);
    expect(hasReportBranding({})).toBe(false);
  });
});

describe("account branding routes", () => {
  it("persists branding and restores it on GET", async () => {
    const put = await request(app).put("/account/branding").set("x-test-user", AGENCY).send({
      companyName: "Agency Co",
      primaryColor: "#112233",
      secondaryColor: "#445566",
      website: "https://agency.example",
      email: "team@agency.example",
      phone: "+1 555 0100",
      footer: "Prepared by Agency Co",
    });
    expect(put.status).toBe(200);

    const get = await request(app).get("/account/branding").set("x-test-user", AGENCY);
    expect(get.status).toBe(200);
    expect(get.body.eligible).toBe(true);
    expect(get.body.branding.companyName).toBe("Agency Co");
    expect(get.body.branding.primaryColor).toBe("#112233");
  });

  it("logo-only configuration persists and resolves", async () => {
    const put = await request(app).put("/account/branding").set("x-test-user", AGENCY2).send({ logoUrl: null });
    expect(put.status).toBe(200);

    const r = resolveReportBranding(
      { plan: "growth", brandingCompanyName: null, logoUrl: null } as unknown as Project,
      { companyName: null, logoUrl: "/objects/logo-only", primaryColor: null } as unknown as AccountBranding,
    );
    expect(r.logoUrl).toBe("/objects/logo-only");
    expect(r.isWhiteLabel).toBe(true);
  });

  it("enforces cross-account tenant isolation", async () => {
    // AGENCY2 has no branding, so their read must not see AGENCY's data
    const get2 = await request(app).get("/account/branding").set("x-test-user", AGENCY2);
    expect(get2.status).toBe(200);
    expect(get2.body.branding.companyName).toBeNull();
  });

  it("blocks lower-tier (starter) accounts", async () => {
    const put = await request(app).put("/account/branding").set("x-test-user", STARTER).send({ companyName: "Nope" });
    expect(put.status).toBe(403);
    expect(put.body.eligible).toBe(false);
  });

  it("restores defaults on DELETE", async () => {
    const del = await request(app).delete("/account/branding").set("x-test-user", AGENCY);
    expect(del.status).toBe(200);
    const get = await request(app).get("/account/branding").set("x-test-user", AGENCY);
    expect(get.body.branding.companyName).toBeNull();
  });

  it("inherits account branding across two separate projects", async () => {
    await request(app).put("/account/branding").set("x-test-user", AGENCY).send({ companyName: "Agency Co" });

    const [p1] = await db.select().from(projectsTable).where(eq(projectsTable.id, agencyProject));
    const [p2] = await db.select().from(projectsTable).where(eq(projectsTable.id, agencyProject2));
    const [acct] = await db.select().from(accountBrandingTable).where(eq(accountBrandingTable.userId, AGENCY));

    expect(resolveReportBranding(p1, acct).companyName).toBe("Agency Co");
    expect(resolveReportBranding(p2, acct).companyName).toBe("Agency Co");
  });
});
