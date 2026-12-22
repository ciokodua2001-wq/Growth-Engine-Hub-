/**
 * Authenticated PDF export of the four branded reports.
 * Writes files under artifacts/api-server/tmp-pdfs for visual inspection.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  db,
  usersTable,
  projectsTable,
  businessAnalysisTable,
  marketingStrategyTable,
  competitorsTable,
  reportsTable,
  accountBrandingTable,
} from "@workspace/db";

const USER = `__pdf_${randomUUID().slice(0, 8)}__`;
const OUT = resolve(process.cwd(), "tmp-pdfs");

vi.mock("../lib/supabaseAuth.js", () => ({
  getAuth: (req: { headers: Record<string, unknown> }) => ({
    userId: (req.headers["x-test-user"] as string) ?? null,
    sessionClaims: {},
  }),
}));

import analysisRouter from "../routes/analysis.js";
import campaignsRouter from "../routes/campaigns.js";
import competitorsRouter from "../routes/competitors.js";
import reportWebsiteRouter from "../routes/reportWebsite.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { auth?: unknown; log?: unknown }).auth = {
      userId: typeof req.headers["x-test-user"] === "string" ? req.headers["x-test-user"] : null,
      sessionClaims: {},
    };
    (req as Request & { log?: unknown }).log = { error() {}, info() {}, warn() {}, debug() {}, fatal() {}, trace() {} } as never;
    next();
  });
  app.use(analysisRouter);
  app.use(campaignsRouter);
  app.use(competitorsRouter);
  app.use(reportWebsiteRouter);
  return app;
}

const app = buildApp();
let projectId = 0;
let reportId = 0;

beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  await db.insert(usersTable).values({
    id: USER,
    email: `${USER}@invalid.test`,
    plan: "growth",
    subscriptionStatus: "active",
  }).onConflictDoNothing();
  await db.insert(accountBrandingTable).values({
    userId: USER,
    companyName: "Forge Agency",
    logoUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    primaryColor: "#00E676",
    website: "https://forge.example",
    email: "hello@forge.example",
    footer: "Forge Agency · Confidential",
  }).onConflictDoNothing();
  const [proj] = await db.insert(projectsTable).values({
    name: "Northside Coffee",
    ownerId: USER,
    status: "active",
    plan: "growth",
    // No project-level branding: PDF must pick up the account-owner logo/name.
  }).returning({ id: projectsTable.id });
  projectId = proj.id;
  await db.insert(businessAnalysisTable).values({
    projectId,
    status: "complete",
    businessSummary: "Neighbourhood coffee shop roasting daily.",
    industry: "coffee",
    products: "espresso, pastry",
    uniqueValueProposition: "Local roast for commuters",
  });
  await db.insert(marketingStrategyTable).values({
    projectId,
    status: "complete",
    positioningStatement: "The fastest local roast for downtown commuters.",
    messagingFramework: "Warm, specific, neighbourhood-first.",
    campaignStrategy: "Morning commute social + email.",
  });
  await db.insert(competitorsTable).values({
    projectId,
    name: "Rival Cafe",
    websiteUrl: "https://rival.example",
    industry: "coffee",
    description: "Chain coffee nearby",
    strengths: "location",
    weaknesses: "generic beans",
  });
  const [report] = await db.insert(reportsTable).values({
    projectId,
    type: "monthly",
    period: "March 2026",
    status: "complete",
    summary: "Reach grew with morning-commute creatives.",
    kpiTrends: JSON.stringify([{ metric: "Reach", value: 1200, change: 18, trend: "up" }]),
    recommendations: "Double down on 7am Instagram stories.",
  }).returning({ id: reportsTable.id });
  reportId = report.id;
});

afterAll(async () => {
  await db.delete(reportsTable).where(eq(reportsTable.projectId, projectId));
  await db.delete(competitorsTable).where(eq(competitorsTable.projectId, projectId));
  await db.delete(marketingStrategyTable).where(eq(marketingStrategyTable.projectId, projectId));
  await db.delete(businessAnalysisTable).where(eq(businessAnalysisTable.projectId, projectId));
  await db.delete(projectsTable).where(eq(projectsTable.id, projectId));
  await db.delete(accountBrandingTable).where(eq(accountBrandingTable.userId, USER));
  await db.delete(usersTable).where(eq(usersTable.id, USER));
});

function pdfPageCount(buf: Buffer): number {
  const latin = buf.toString("latin1");
  const catalog = latin.match(/\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/);
  if (catalog) return Number(catalog[1]);
  return (latin.match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

function assertPdf(buf: Buffer, filename: string) {
  expect(buf.slice(0, 5).toString("utf8")).toBe("%PDF-");
  expect(buf.length).toBeGreaterThan(500);
  const pages = pdfPageCount(buf);
  expect(pages).toBeGreaterThanOrEqual(1);
  // Short fixture reports must not spill a trailing blank/dark page.
  expect(pages).toBeLessThanOrEqual(2);
  writeFileSync(resolve(OUT, filename), buf);
}

describe("branded PDF exports", () => {
  it("website analysis PDF is branded", async () => {
    const res = await request(app)
      .get(`/projects/${projectId}/website-analysis/pdf`)
      .set("x-test-user", USER)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    assertPdf(res.body as Buffer, "website-analysis.pdf");
  });

  it("marketing strategy PDF is branded", async () => {
    const res = await request(app)
      .get(`/projects/${projectId}/strategy/pdf`)
      .set("x-test-user", USER)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    assertPdf(res.body as Buffer, "strategy.pdf");
  });

  it("competitor report PDF is branded", async () => {
    const res = await request(app)
      .get(`/projects/${projectId}/competitor-report/pdf`)
      .set("x-test-user", USER)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    assertPdf(res.body as Buffer, "competitor-report.pdf");
  });

  it("campaign performance PDF is branded", async () => {
    const res = await request(app)
      .get(`/projects/${projectId}/reports/${reportId}/pdf`)
      .set("x-test-user", USER)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    assertPdf(res.body as Buffer, "campaign-report.pdf");
  });
});
