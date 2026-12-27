import { describe, it, expect } from "vitest";
import { createProviders, ensureFileExtension } from "../lib/relay/providers.js";

function jsonResponse(body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json", ...headers } });
}

describe("Relay live provider adapters", () => {
  it("refuses live requests unless allowLive is set", async () => {
    const api = createProviders({ allowLive: false, fetcher: (async () => jsonResponse({})) as typeof fetch });
    await expect(api.facebook({ id: "page-1", token: "tok", graphVersion: "v24.0" }, { kind: "text", message: "hi" })).rejects.toThrow(/Live requests disabled/);
  });

  it("publishes a Facebook Page text post and returns the provider post id", async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      return jsonResponse({ id: "page_123_post_456" });
    }) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const r = await api.facebook({ id: "1236823922842171", token: "tok", graphVersion: "v24.0" }, { kind: "text", message: "Hello Facebook" });
    expect(r).toEqual({ status: "accepted", externalId: "page_123_post_456" });
    expect(calls[0]).toContain("https://graph.facebook.com/v24.0/1236823922842171/feed");
  });

  it("publishes a LinkedIn text post using the author URN and REST header id", async () => {
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (url.includes("/rest/posts")) return jsonResponse({}, { "x-restli-id": "urn:li:share:789" });
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const r = await api.linkedin({ version: "202610", author: "urn:li:person:fVlZJDrjua", token: "tok" }, { kind: "text", commentary: "Hello LinkedIn" });
    expect(r).toEqual({ status: "accepted", externalId: "urn:li:share:789" });
  });

  it("publishes an Instagram image via container + media_publish", async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.includes("/media_publish")) return jsonResponse({ id: "ig_media_1" });
      if (url.includes("/media")) return jsonResponse({ id: "container_1" });
      if (url.includes("container_1")) return jsonResponse({ status_code: "FINISHED" });
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const api = createProviders({
      allowLive: true,
      fetcher,
      mediaOrigins: ["https://dev.usegrowthforge.com"],
    });
    const r = await api.instagram(
      { id: "17841467078840222", token: "tok", graphVersion: "v24.0", loginMode: "facebook" },
      { kind: "image", caption: "Hi", asset: { publicUrl: "https://dev.usegrowthforge.com/api/relay/media/a/1/sig.jpg", mime: "image/jpeg" } },
    );
    expect(r).toEqual({ status: "accepted", externalId: "ig_media_1" });
    expect(calls.some(c => c.includes("/17841467078840222/media"))).toBe(true);
    expect(calls.some(c => c.includes("/media_publish"))).toBe(true);
  });

  it("uploads a YouTube video via resumable upload and returns processing", async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.includes("/upload/youtube/v3/videos")) {
        return new Response(JSON.stringify({}), { status: 200, headers: { location: "https://www.googleapis.com/upload/session/abc" } });
      }
      return jsonResponse({ id: "yt_video_1" });
    }) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const r = await api.youtube(
      { id: "UC_rju7IPaF4iCpsCS-TXiNA", token: "tok" },
      { kind: "video", title: "Test", description: "Desc", privacy: "private", category: "22", asset: { mime: "video/mp4", bytes: Buffer.from("fake-mp4") } },
    );
    expect(r).toEqual({ status: "processing", externalId: "yt_video_1" });
    expect(calls.some(c => c.startsWith("PUT https://www.googleapis.com/upload/session/abc"))).toBe(true);
  });

  it("submits a TikTok Direct Post and uploads the local MP4", async () => {
    const calls: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.includes("creator_info/query")) {
        return jsonResponse({
          data: {
            creator_username: "usegrowthforge", creator_nickname: "GrowthForge",
            privacy_level_options: ["SELF_ONLY"], comment_disabled: false, duet_disabled: false,
            stitch_disabled: false, max_video_post_duration_sec: 600,
          },
        });
      }
      if (url.includes("/video/init/")) return jsonResponse({ data: { publish_id: "tt_pub_1", upload_url: "https://open.tiktokapis.com/upload/1" } });
      return jsonResponse({ data: {} });
    }) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const r = await api.tiktok(
      { id: "open_id_1", token: "tok" },
      {
        kind: "video", caption: "Hello TikTok", privacy: "SELF_ONLY", consent: true,
        disclosure: { confirmed: true, paid: false, own: true, ai: false },
        allowComment: true, allowDuet: true, allowStitch: true, confirmedCreator: "usegrowthforge",
        asset: { mime: "video/mp4", bytes: Buffer.from("fake-mp4"), duration: 10 },
      },
    );
    expect(r).toEqual({ status: "processing", externalId: "tt_pub_1" });
    expect(calls.some(c => c.includes("creator_info/query"))).toBe(true);
    expect(calls.some(c => c.startsWith("PUT https://open.tiktokapis.com/upload/1"))).toBe(true);
  });

  it("always supplies an upload filename with a real extension", () => {
    expect(ensureFileExtension("c3404a78-766d-48ed-a40e-1e5d8c3332dd", "fallback", "mp4")).toBe("c3404a78-766d-48ed-a40e-1e5d8c3332dd.mp4");
    expect(ensureFileExtension("video.mp4", "fallback", "mp4")).toBe("video.mp4");
    expect(ensureFileExtension("", "abc", "jpg")).toBe("abc.jpg");
    expect(ensureFileExtension(undefined, "abc", "png")).toBe("abc.png");
  });

  it("surfaces the provider's safe error message on HTTP 400", async () => {
    const fetcher = (async () => new Response(JSON.stringify({
      error: { message: "The video file you selected is in a format that we don't support.", code: 352 },
    }), { status: 400 })) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    await expect(api.facebook(
      { id: "page-1", token: "tok", graphVersion: "v24.0" },
      { kind: "video", message: "hi", asset: { bytes: Buffer.from("x"), mime: "video/mp4", name: "x" } },
    )).rejects.toThrow(/HTTP 400 \[352\]: The video file you selected/);
  });

  it("reports YouTube processing status and detects finished videos", async () => {
    const fetcher = (async () => jsonResponse({
      items: [{ status: { uploadStatus: "processed", privacyStatus: "public" }, processingDetails: { processingStatus: "succeeded" } }],
    })) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const r = await api.youtubeStatus({ token: "tok" }, "P4b9DxhFivU");
    expect(r.status).toBe("processed");
    expect(r.detail).toContain("visibility public");
  });

  it("reports Facebook video status ready/error", async () => {
    let mode: "ready" | "error" = "ready";
    const fetcher = (async () => jsonResponse(mode === "ready"
      ? { status: { video_status: "ready" }, published: true }
      : { status: { video_status: "error" }, published: false })) as unknown as typeof fetch;
    const api = createProviders({ allowLive: true, fetcher });
    const ready = await api.facebookStatus({ token: "tok", graphVersion: "v24.0" }, "1482412106877703");
    expect(ready.status).toBe("processed");
    mode = "error";
    const bad = await api.facebookStatus({ token: "tok", graphVersion: "v24.0" }, "1482412106877703");
    expect(bad.status).toBe("provider_failed");
  });
});
