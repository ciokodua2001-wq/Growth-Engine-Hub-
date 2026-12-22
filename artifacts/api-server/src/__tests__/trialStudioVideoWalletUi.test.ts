import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const videosPage = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../growthforge/src/pages/project/videos.tsx",
);

describe("trial Studio still sells video packs without unlocking generation", () => {
  const src = readFileSync(videosPage, "utf8");

  it("mounts VideoWalletWidget even on trial", () => {
    expect(src).toMatch(/<VideoWalletWidget[\s\S]*projectId=\{projectId\}/);
    expect(src).not.toMatch(/\{!isTrial && \(\s*<div className="mt-4 mb-6 w-full">\s*<VideoWalletWidget/);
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
