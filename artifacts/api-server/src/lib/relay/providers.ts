// @ts-nocheck
// Ported from vendor/relay-v0.2.12/lib/providers.mjs (Relay v0.2.12).
// Server-only provider adapters. Never pass a token to the browser.
const LI = "https://api.linkedin.com/rest";
const TT = "https://open.tiktokapis.com/v2/post/publish";
const requireValue = (v, label) => { if (!v) throw Error(label + " required"); return v; };
const https = url => {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password) throw Error("HTTPS URL required");
  return u.href;
};
const uploadHost = (url, allowed) => {
  const u = new URL(https(url));
  if (!allowed.some(s => u.hostname === s || u.hostname.endsWith("." + s))) throw Error("Provider returned an unexpected upload host.");
  return u.href;
};
const auth = token => ({ Authorization: "Bearer " + requireValue(token, "Access token") });
const json = { "Content-Type": "application/json" };
const ttErrors = new Set(["invalid_param","access_token_invalid","scope_not_authorized","privacy_level_option_mismatch","reached_active_user_cap","spam_risk_too_many_posts","spam_risk_user_banned_from_posting","unaudited_client_can_only_post_to_private_accounts","url_ownership_unverified","rate_limit_exceeded","internal_error","spam_risk_too_many_pending_share"]);
/** Upload filenames must carry a real extension or Facebook rejects video bytes (error 352). */
export function ensureFileExtension(name: string | undefined | null, fallbackBase: string, ext: string): string {
  const raw = typeof name === "string" ? name.trim() : "";
  return /\.[a-z0-9]{2,5}$/i.test(raw) ? raw : `${raw || fallbackBase}.${ext}`;
}

export interface ProviderAdapterOptions {
  fetcher?: typeof fetch;
  allowLive?: boolean;
  mediaOrigins?: string[];
  checkpoint?: (message: string, id?: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
}

export function createProviders({
  fetcher = fetch,
  allowLive = false,
  mediaOrigins = [],
  checkpoint = () => {},
  sleep = ms => new Promise(r => setTimeout(r, ms)),
}: ProviderAdapterOptions = {}) {
  const call = async (url: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: any } = {}) => {
    if (!allowLive) throw Error("Live requests disabled; set allowLive only in a secured test/integration environment.");
    const res = await fetcher(https(url), { method, headers, body, redirect: "error", signal: AbortSignal.timeout(120000) });
    const raw = await res.text();
    let data: any = {};
    try { data = raw ? (JSON.parse(raw) ?? {}) : {}; } catch { data = {}; }
    const code = new URL(url).hostname === "open.tiktokapis.com" && ttErrors.has(data?.error?.code) ? " (" + data.error.code + ")" : "";
    const payErr = data?.error;
    const detail = String(
      (typeof payErr?.error_user_msg === "string" && payErr.error_user_msg)
      || (typeof payErr?.message === "string" && payErr.message)
      || (typeof data?.error_description === "string" && data.error_description)
      || (typeof data?.message === "string" && data.message) || "",
    ).replace(/\s+/g, " ").slice(0, 200);
    const numeric = typeof payErr?.code === "number" ? " [" + payErr.code + "]" : "";
    if (!res.ok) throw Error("Provider HTTP " + res.status + code + (!code && detail ? numeric + ": " + detail : "") + "; reconcile before retrying.");
    if (data?.error && data.error.code !== "ok") throw Error("Provider reported an API error" + code + "; reconcile before retrying.");
    return { data, headers: res.headers };
  };
  const post = (url: string, token: string, body: any, headers = {}) => call(url, { method: "POST", headers: { ...auth(token), ...json, ...headers }, body: JSON.stringify(body) });
  const urlFor = (asset: any) => {
    const url = https(requireValue(asset?.publicUrl, "Hosted asset URL"));
    if (!mediaOrigins.includes(new URL(url).origin)) throw Error("Asset origin not allowlisted.");
    return url;
  };
  const bytesFor = (asset: any) => { if (!Buffer.isBuffer(asset?.bytes) || !asset.bytes.length) throw Error("Trusted media bytes required"); return asset.bytes; };
  const graph = (account: any, ig = false) => "https://graph." + (ig ? "instagram" : "facebook") + ".com/" + requireValue(account.graphVersion, "Graph API version") + "/" + encodeURIComponent(requireValue(account.id, "Account ID"));
  const form = (url: string, account: any, body: any) => call(url, { method: "POST", headers: { ...auth(account.token), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
  const ready = async (fetchStatus: () => Promise<any>, done: (s: any) => boolean, isBad: (s: any) => boolean) => {
    for (let i = 0; i < 12; i++) {
      const s = await fetchStatus();
      if (done(s)) return;
      if (isBad(s)) throw Error("Provider rejected asset processing.");
      await sleep(3000);
    }
    throw Error("Asset still processing. Reconcile the container/asset before retrying.");
  };

  const linkedIn = async (a: any, p: any) => {
    const h = { "Linkedin-Version": requireValue(a.version, "LinkedIn API version"), "X-Restli-Protocol-Version": "2.0.0" };
    const owner = requireValue(a.author, "LinkedIn author URN");
    const body: any = { author: owner, commentary: p.commentary, visibility: "PUBLIC", distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false };
    if (p.kind === "image") {
      const bytes = bytesFor(p.asset);
      const v = (await post(LI + "/images?action=initializeUpload", a.token, { initializeUploadRequest: { owner } }, h) as any).data.value;
      await call(uploadHost(v.uploadUrl, ["linkedin.com", "licdn.com"]), { method: "PUT", headers: { ...auth(a.token), "Content-Type": p.asset.mime }, body: bytes });
      checkpoint("LinkedIn image allocated", v.image);
      if (a.imageRead !== false) await ready(async () => (await call(LI + "/images/" + encodeURIComponent(v.image), { headers: { ...auth(a.token), ...h } })).data.status, (s: any) => s === "AVAILABLE", (s: any) => s === "PROCESSING_FAILED");
      body.content = { media: { id: v.image } };
    } else if (p.kind === "video") {
      const bytes = bytesFor(p.asset);
      const v = (await post(LI + "/videos?action=initializeUpload", a.token, { initializeUploadRequest: { owner, fileSizeBytes: bytes.length, uploadCaptions: false, uploadThumbnail: false } }, h) as any).data.value;
      checkpoint("LinkedIn video allocated", v.video);
      const ids: string[] = [];
      for (const part of v.uploadInstructions) {
        const r = await call(uploadHost(part.uploadUrl, ["linkedin.com", "licdn.com"]), { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes.subarray(part.firstByte, part.lastByte + 1) });
        ids.push(requireValue(r.headers.get("etag"), "Part ETag").replace(/^"|"$/g, ""));
      }
      await post(LI + "/videos?action=finalizeUpload", a.token, { finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken, uploadedPartIds: ids } }, h);
      await ready(async () => (await call(LI + "/videos/" + encodeURIComponent(v.video), { headers: { ...auth(a.token), ...h } })).data.status, (s: any) => s === "AVAILABLE", (s: any) => s === "PROCESSING_FAILED");
      const title = typeof p.title === "string" ? p.title.trim() : "";
      body.content = { media: { id: v.video, ...(title ? { title } : {}) } };
    } else if (p.kind !== "text") throw Error("Unsupported LinkedIn content");
    checkpoint("Submitting LinkedIn post");
    const r = await post(LI + "/posts", a.token, body, h);
    return { status: "accepted", externalId: requireValue(r.headers.get("x-restli-id"), "Post ID") };
  };

  const instagram = async (a: any, p: any) => {
    if (!["image", "video"].includes(p.kind)) throw Error("Instagram needs media");
    const facebookLogin = a.loginMode === "facebook";
    const host = facebookLogin ? "graph.facebook.com" : "graph.instagram.com";
    const base = graph(a, !facebookLogin);
    const localVideo = facebookLogin && p.kind === "video" && Buffer.isBuffer(p.asset?.bytes) && !p.asset.publicUrl;
    const media = localVideo ? null : urlFor(p.asset);
    const body = localVideo ? { media_type: "REELS", upload_type: "resumable", caption: p.caption }
      : p.kind === "video" ? { media_type: "REELS", video_url: media, caption: p.caption }
      : { image_url: media, caption: p.caption };
    const id = requireValue((await form(base + "/media", a, body)).data.id, "Container ID");
    checkpoint("Instagram media container allocated", id);
    if (localVideo) {
      const bytes = bytesFor(p.asset);
      if (p.asset.mime !== "video/mp4") throw Error("Instagram local Reel requires MP4.");
      const upload = await call("https://rupload.facebook.com/ig-api-upload/" + a.graphVersion + "/" + encodeURIComponent(id), { method: "POST", headers: { Authorization: "OAuth " + requireValue(a.token, "Page access token"), offset: "0", file_size: String(bytes.length), "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length) }, body: bytes });
      if (upload.data.success !== true) throw Error("Instagram video upload was not confirmed.");
      checkpoint("Instagram video uploaded", id);
    }
    await ready(async () => (await call("https://" + host + "/" + a.graphVersion + "/" + encodeURIComponent(id) + "?fields=status_code", { headers: auth(a.token) })).data.status_code, (s: any) => s === "FINISHED", (s: any) => ["ERROR", "EXPIRED"].includes(s));
    checkpoint("Submitting Instagram media container", id);
    const r = await form(base + "/media_publish", a, { creation_id: id });
    return { status: "accepted", externalId: requireValue(r.data.id, "Media ID") };
  };

  const binaryForm = (url: string, a: any, p: any, fields: any) => {
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) data.set(k, v as string);
    data.set("source", new Blob([bytesFor(p.asset)], { type: p.asset.mime }), p.asset.name || "asset");
    return call(url, { method: "POST", headers: auth(a.token), body: data });
  };

  const facebook = async (a: any, p: any) => {
    const base = graph(a);
    checkpoint("Submitting Facebook Page post");
    const r = p.kind === "text" ? await form(base + "/feed", a, { message: p.message })
      : p.kind === "image" ? (p.asset?.bytes
        ? await binaryForm(base + "/photos", a, p, { caption: p.message, published: "true" })
        : await form(base + "/photos", a, { url: urlFor(p.asset), caption: p.message, published: "true" }))
      : p.kind === "video" ? (p.asset?.bytes
        ? await binaryForm(base.replace("graph.facebook", "graph-video.facebook") + "/videos", a, p, { description: p.message, published: "true" })
        : await form(base.replace("graph.facebook", "graph-video.facebook") + "/videos", a, { file_url: urlFor(p.asset), description: p.message }))
      : null;
    if (!r) throw Error("Unsupported Facebook content");
    return { status: p.kind === "video" ? "processing" : "accepted", externalId: requireValue(r.data.post_id || r.data.id, "Facebook ID") };
  };

  const creatorInfo = async (a: any) => (await post(TT + "/creator_info/query/", a.token, {})).data.data;

  const tiktok = async (a: any, p: any) => {
    if (!["image", "video"].includes(p.kind)) throw Error("TikTok needs media");
    if (!p.consent || !p.disclosure || typeof p.disclosure !== "object") throw Error("TikTok requires explicit consent and disclosure controls from its creator-info export screen.");
    const info = await creatorInfo(a);
    if (info.creator_username !== p.confirmedCreator) throw Error("Confirm current TikTok account.");
    if (!info.privacy_level_options.includes(p.privacy)) throw Error("Privacy option not available.");
    if (p.kind === "video" && (!Number.isFinite(p.asset.duration) || p.asset.duration > info.max_video_post_duration_sec)) throw Error("Check creator video duration limit.");
    if (p.disclosure.paid && p.privacy === "SELF_ONLY") throw Error("Paid partnership cannot be private.");
    const common = { privacy_level: p.privacy, disable_comment: !!info.comment_disabled || !p.allowComment, brand_content_toggle: !!p.disclosure.paid, brand_organic_toggle: !!p.disclosure.own };
    const file = p.kind === "video" && !p.asset?.publicUrl && Buffer.isBuffer(p.asset?.bytes) ? bytesFor(p.asset) : null;
    if (file && (p.asset.mime !== "video/mp4" || file.length > 64 * 1024 * 1024)) throw Error("Local video test supports MP4 files up to 64 MB.");
    const media = file ? null : urlFor(p.asset);
    const body = p.kind === "video"
      ? { post_info: { ...common, title: p.caption, disable_duet: !!info.duet_disabled || !p.allowDuet, disable_stitch: !!info.stitch_disabled || !p.allowStitch, is_aigc: !!p.disclosure.ai }, source_info: file ? { source: "FILE_UPLOAD", video_size: file.length, chunk_size: file.length, total_chunk_count: 1 } : { source: "PULL_FROM_URL", video_url: media } }
      : { post_info: { ...common, description: p.caption, auto_add_music: false }, source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: [media] }, post_mode: "DIRECT_POST", media_type: "PHOTO", is_aigc: !!p.disclosure.ai };
    checkpoint("Submitting TikTok Direct Post");
    const r = await post(TT + (p.kind === "video" ? "/video/init/" : "/content/init/"), a.token, body);
    const publishId = requireValue(r.data.data?.publish_id, "Publish ID");
    if (file) {
      const upload = uploadHost(requireValue(r.data.data?.upload_url, "TikTok video upload URL"), ["tiktokapis.com"]);
      checkpoint("TikTok video upload allocated", publishId);
      await call(upload, { method: "PUT", headers: { "Content-Type": "video/mp4", "Content-Length": String(file.length), "Content-Range": "bytes 0-" + (file.length - 1) + "/" + file.length }, body: file });
    }
    return { status: "processing", externalId: publishId };
  };

  const tiktokStatus = async (a: any, id: string) => (await post(TT + "/status/fetch/", a.token, { publish_id: id })).data.data;
  const youtubeStatus = async (a: any, id: string) => {
    const r = await call("https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=" + encodeURIComponent(id), { headers: auth(a.token) });
    const video = r.data.items?.[0];
    if (!video) throw Error("Video not returned by authorized channel.");
    const status = video.status?.uploadStatus;
    const processing = video.processingDetails?.processingStatus;
    if (["failed", "rejected", "deleted"].includes(status) || ["failed", "terminated"].includes(processing)) return { status: "provider_failed", detail: "YouTube rejected or failed processing." };
    if (status === "processed" || processing === "succeeded") return { status: "processed", detail: "YouTube reports processed; visibility " + (video.status?.privacyStatus || "unknown") + "." };
    return { status: "processing", detail: "YouTube is still processing the video." };
  };
  const facebookStatus = async (a: any, id: string) => {
    const r = await call("https://graph.facebook.com/" + requireValue(a.graphVersion, "Graph API version") + "/" + encodeURIComponent(id) + "?fields=status,published", { headers: auth(a.token) });
    if (r.data.status?.video_status === "error") return { status: "provider_failed", detail: "Facebook reports video processing error." };
    if (r.data.status?.video_status === "ready") return { status: "processed", detail: "Facebook video ready; published flag " + String(r.data.published ?? "unknown") + "." };
    return { status: "processing", detail: "Facebook video is still processing." };
  };

  const youtube = async (a: any, p: any) => {
    if (p.kind !== "video") throw Error("YouTube requires video");
    if (!["private", "unlisted", "public"].includes(p.privacy)) throw Error("Select visibility");
    const bytes = bytesFor(p.asset);
    const parts = ["snippet", "status"];
    const body: any = { snippet: { title: p.title, description: p.description, categoryId: p.category || "22", ...(p.tags?.length ? { tags: p.tags } : {}), ...(p.language ? { defaultLanguage: p.language } : {}) }, status: { privacyStatus: p.privacy, selfDeclaredMadeForKids: !!p.madeForKids, containsSyntheticMedia: !!p.synthetic, license: p.license || "youtube", embeddable: p.embeddable !== false } };
    if (p.paidPromotion === true) { parts.push("paidProductPlacementDetails"); body.paidProductPlacementDetails = { hasPaidProductPlacement: true }; }
    const r = await post("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=" + parts.join(",") + "&notifySubscribers=" + String(p.notifySubscribers !== false), a.token, body, { "X-Upload-Content-Length": String(bytes.length), "X-Upload-Content-Type": p.asset.mime });
    const loc = requireValue(r.headers.get("location"), "Resumable URL");
    checkpoint("YouTube resumable upload initialized");
    const upload = await call(uploadHost(loc, ["googleapis.com", "youtube.com"]), { method: "PUT", headers: { ...auth(a.token), "Content-Type": p.asset.mime, "Content-Length": String(bytes.length) }, body: bytes });
    return { status: "processing", externalId: requireValue(upload.data.id, "Video ID") };
  };

  return { linkedin: linkedIn, instagram, tiktok, facebook, youtube, creatorInfo, tiktokStatus, youtubeStatus, facebookStatus };
}
