import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ObjectStorageService } from "../objectStorage.js";

/**
 * Regression: presigned S3/Wasabi upload URLs must normalize to the canonical
 * /objects/<entityId> form that getObjectEntityFile() accepts. Before this fix
 * normalizeObjectEntityPath returned the raw presigned URL, so the branding
 * logo-confirm endpoint rejected the upload with "objectPath is required".
 */
describe("ObjectStorageService.normalizeObjectEntityPath", () => {
  const svc = new ObjectStorageService();
  const prevDir = process.env.PRIVATE_OBJECT_DIR;

  beforeEach(() => {
    process.env.PRIVATE_OBJECT_DIR = "growthforge-media/dev/private";
  });
  afterEach(() => {
    if (prevDir === undefined) delete process.env.PRIVATE_OBJECT_DIR;
    else process.env.PRIVATE_OBJECT_DIR = prevDir;
  });

  it("normalizes a path-style presigned PUT URL to /objects/uploads/<id>", () => {
    const url = "https://s3.ca-central-1.wasabisys.com/growthforge-media/dev/private/uploads/1234-abcdef?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef";
    expect(svc.normalizeObjectEntityPath(url)).toBe("/objects/uploads/1234-abcdef");
  });

  it("normalizes a path-style presigned GET URL with nested path", () => {
    const url = "https://s3.ca-central-1.wasabisys.com/growthforge-media/dev/private/uploads/sub/xyz.png?X-Amz-Signature=123";
    expect(svc.normalizeObjectEntityPath(url)).toBe("/objects/uploads/sub/xyz.png");
  });

  it("still normalizes legacy Supabase public marker URLs (with bucket)", () => {
    const url = "https://proj.supabase.co/storage/v1/object/public/growthforge-media/dev/private/uploads/abc.png";
    expect(svc.normalizeObjectEntityPath(url)).toBe("/objects/uploads/abc.png");
  });

  it("still normalizes legacy Supabase public marker URLs (without bucket)", () => {
    const url = "https://proj.supabase.co/storage/v1/object/public/dev/private/uploads/abc.png";
    expect(svc.normalizeObjectEntityPath(url)).toBe("/objects/uploads/abc.png");
  });

  it("passes through an already-normalized /objects path", () => {
    expect(svc.normalizeObjectEntityPath("/objects/uploads/abc")).toBe("/objects/uploads/abc");
  });

  it("passes through unrelated https URLs unchanged", () => {
    const url = "https://example.com/some/other/path.png";
    expect(svc.normalizeObjectEntityPath(url)).toBe(url);
  });
});
