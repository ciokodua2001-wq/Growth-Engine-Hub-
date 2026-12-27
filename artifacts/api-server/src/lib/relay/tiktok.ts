import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { relayMediaSecret } from "./mediaBridge.js";
import type { RelayDraft } from "./store.js";
import { loadRelayCredential } from "./oauth.js";

/**
 * TikTok creator settings + short-lived publish ticket (Relay v0.2.12 parity).
 * Ticket is HMAC-signed and bound to project, account, privacy options and
 * max duration; it expires after 10 minutes and must be refreshed before every
 * publication. Simulation mode returns a clearly-labelled demo creator because
 * no TikTok app credentials exist on DEV yet.
 */
export interface TikTokCreatorInfo {
  username: string;
  nickname: string;
  privacyOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxDuration: number;
  simulated: boolean;
  ticket: string;
}
interface TicketPayload { v: 1; p: number; a: string; u?: string; pr: string[]; md: number; exp: number }

function sign(payloadB64: string): string {
  return createHmac("sha256", relayMediaSecret()).update(`relay-tiktok-ticket|${payloadB64}`).digest("base64url");
}
function encode(p: TicketPayload): string {
  const body = Buffer.from(JSON.stringify(p)).toString("base64url");
  return `${body}.${sign(body)}`;
}
export function decodeTikTokTicket(ticket: string): TicketPayload | null {
  if (typeof ticket !== "string" || ticket.length > 4096) return null;
  const dot = ticket.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = ticket.slice(0, dot);
  const sig = ticket.slice(dot + 1);
  const expected = sign(body);
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TicketPayload;
    if (payload.v !== 1 || typeof payload.p !== "number" || !Array.isArray(payload.pr) || typeof payload.exp !== "number") return null;
    if (payload.exp <= Date.now()) return null;
    return payload;
  } catch { return null; }
}

const ALL_PRIVACY = ["SELF_ONLY", "PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR"];
// Unaudited TikTok apps may only post privately (SELF_ONLY).
export function allowedTikTokPrivacy(): string[] {
  return process.env.TIKTOK_AUDITED === "1" ? [...ALL_PRIVACY] : ["SELF_ONLY"];
}

export async function refreshTikTokCreator(projectId: number): Promise<TikTokCreatorInfo> {
  const r = await db.execute(sql`select provider_account_id, display_name from relay_accounts where project_id = ${projectId} and provider = 'tiktok' and status = 'connected' limit 1`);
  const row = ((r as unknown as { rows?: Array<{ provider_account_id: string; display_name: string | null }> }).rows ?? [])[0];
  const allowed = allowedTikTokPrivacy();
  let accountId = row?.provider_account_id ?? "demo-tiktok-creator";
  let username = row ? (row.display_name ?? "tiktok_creator").replace(/^@/, "") : "demo_creator";
  let nickname = row?.display_name ?? "Demo TikTok Creator (simulation)";
  let privacyOptions = allowed;
  let commentDisabled = false, duetDisabled = false, stitchDisabled = false, maxDuration = 600;
  let simulated = !row;
  const credential = row ? await loadRelayCredential(projectId, "tiktok") : null;
  if (credential && credential.token) {
    // Live creator settings come straight from TikTok's creator_info API.
    const res = await fetch("https://open.tiktokapis.com/v2/post/publish/creator_info/query/", {
      method: "POST",
      headers: { Authorization: `Bearer ${credential.token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const body = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown> };
    const info = body.data;
    if (!res.ok || !info?.creator_username) throw new Error("Could not load TikTok creator settings. Reconnect TikTok and try again.");
    accountId = credential.id;
    username = String(info.creator_username).replace(/^@/, "");
    nickname = String(info.creator_nickname ?? info.creator_username);
    const options = Array.isArray(info.privacy_level_options) ? info.privacy_level_options.map(String) : [];
    privacyOptions = options.filter(o => allowed.includes(o));
    commentDisabled = !!info.comment_disabled;
    duetDisabled = !!info.duet_disabled;
    stitchDisabled = !!info.stitch_disabled;
    maxDuration = Number(info.max_video_post_duration_sec) || 600;
    simulated = false;
  }
  const payload: TicketPayload = {
    v: 1, p: projectId, a: accountId, ...(simulated ? {} : { u: username }), pr: privacyOptions, md: maxDuration,
    exp: Date.now() + 10 * 60 * 1000,
  };
  const info = { username, nickname, privacyOptions, commentDisabled, duetDisabled, stitchDisabled, maxDuration, simulated };
  return { ...info, ticket: encode(payload) };
}

/** Validation shared by /check and /publish for the TikTok ticket + privacy. */
export function validateTikTokTicket(projectId: number, draft: RelayDraft, ticket: string | undefined): string[] {
  const errors: string[] = [];
  if (!ticket) { errors.push("Refresh TikTok creator settings before publishing."); return errors; }
  const payload = decodeTikTokTicket(ticket);
  if (!payload || payload.p !== projectId) { errors.push("TikTok creator settings expired. Refresh creator settings and review again."); return errors; }
  const privacy = draft.variants?.tiktok?.privacy;
  if (typeof privacy !== "string" || !payload.pr.includes(privacy)) {
    errors.push(`Choose a TikTok visibility available for this creator (${payload.pr.join(", ")}).`);
  }
  if (draft.asset?.kind === "video" && Number.isFinite(draft.asset.duration) && (draft.asset.duration ?? 0) > payload.md) {
    errors.push(`Video exceeds the creator's TikTok limit of ${payload.md} seconds.`);
  }
  return errors;
}
