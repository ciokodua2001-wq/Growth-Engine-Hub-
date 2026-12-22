import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const videosPage = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../growthforge/src/pages/project/videos.tsx",
);

describe("trial Studio does not sell video packs it cannot render", () => {
  const src = readFileSync(videosPage, "utf8");

  it("gates VideoWalletWidget behind a paid (non-trial) check", () => {
    // Trial accounts cannot render video, so the wallet / purchase surface must
    // not be offered on trial (commercial restriction restored).
    expect(src).toMatch(/\{!isTrial && \([\s\S]*<VideoWalletWidget[\s\S]*projectId=\{projectId\}/);
  });

  it("keeps trial generation and render locked", () => {
    expect(src).toContain("{isTrial ? (");
    expect(src).toContain("Upgrade to Create");
    expect(src).toContain("VideoStudioTrialGate");
    expect(src).toContain("if (isTrial) {");
    expect(src).toContain("Upgrade to Produce");
    expect(src).toContain("isTrial={isTrial}");
  });
});
