import { useCallback, useEffect, useRef, useState, type ReactNode, type ChangeEvent, type DragEvent } from "react";
import { useParams, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListSocialPosts, useGenerateSocialPosts, useGetContentCalendar, useGetProject,
  getListSocialPostsQueryKey,
} from "@workspace/api-client-react";
import { Loader2, Zap, Copy, Download, RefreshCw, AlertCircle, Upload, X, FolderOpen } from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";

const RELAY_CHANNELS: Record<string, { name: string; glyph: string; color: string; kinds: string[]; max: number; destination: string }> = {
  linkedin: { name: "LinkedIn", glyph: "in", color: "#0a66c2", kinds: ["text", "image", "video"], max: 3000, destination: "Member or company feed" },
  instagram: { name: "Instagram", glyph: "IG", color: "#d54b83", kinds: ["image", "video"], max: 2200, destination: "Photo feed / Reel" },
  tiktok: { name: "TikTok", glyph: "TT", color: "#172028", kinds: ["image", "video"], max: 2200, destination: "Photo post / video" },
  facebook: { name: "Facebook", glyph: "f", color: "#1877f2", kinds: ["text", "image", "video"], max: 63206, destination: "Business Page" },
  youtube: { name: "YouTube", glyph: "YT", color: "#e33442", kinds: ["video"], max: 5000, destination: "Channel video / Short" },
};
const PROVIDERS = ["linkedin", "instagram", "facebook", "youtube"];
const COMING_SOON = ["tiktok", "x"];
const SOCIAL_STEPS = ["Analyzing platform trends...", "Crafting platform-native hooks...", "Writing engaging captions...", "Adding hashtag strategy...", "Scheduling content calendar..."];
const MEDIA_ACCEPT = "image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp,video/mp4,video/quicktime,video/webm";
const SAMPLE_CAPTION = "Better decisions start with better insights. Turn your growth opportunities into a focused strategy with GrowthForge AI. #GrowthStrategy #BusinessGrowth";

type Tab = "compose" | "posts" | "calendar" | "queue" | "accounts";
interface AssetMeta { id: string; name?: string; mime: string; kind: "image" | "video"; size: number; duration?: number; jpegCopy?: AssetMeta }
interface Draft { caption: string; variants: Record<string, Record<string, unknown>>; asset?: AssetMeta }
interface Account { id: string; name: string; mode?: string; kind?: string; pageId?: string }
interface ProviderCfg { configured: boolean; reason: string | null; loginMode?: string }
interface QueueJob { id: string; channel: string; status: string; caption: string; externalId: string | null; error: string | null; dueAt?: string; events?: Array<{ at: string; message: string }> }
interface Batch { id: string; key: string; createdAt: string; jobs: QueueJob[] }
interface RelayState {
  buildVersion: string; mode: string; livePublish: boolean; enabled: boolean;
  accounts: Record<string, Account>; draft: Draft | null; draftRevision: number;
  batches: Batch[]; providerConfig: Record<string, ProviderCfg>;
  youtubeAccess?: { publicEnabled: boolean; tester: boolean; allowed: boolean };
}

/**
 * A stored draft can come back partial (e.g. an old row that only has `{}`),
 * so anything the hub reads is coerced into the full shape first. Without
 * this, `draft.variants[platform]` throws during render and blanks the page.
 */
function normalizeDraft(d: unknown): Draft {
  const r = (d && typeof d === "object" ? d : {}) as Partial<Draft>;
  return {
    caption: typeof r.caption === "string" ? r.caption : "",
    variants: r.variants && typeof r.variants === "object" && !Array.isArray(r.variants) ? r.variants : {},
    ...(r.asset ? { asset: r.asset } : {}),
  };
}
interface LegacyPost { id: number; platform: string; caption: string; hashtags?: string | null; cta?: string | null; status?: string; scheduledAt?: string | null }
interface LibraryItem { id: number; category: string; label: string; title: string; previewUrl: string | null; downloadUrl: string | null; sourceModule: string; createdAt: string }
interface TikTokCreator { username: string; nickname: string; privacyOptions: string[]; commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxDuration: number; simulated: boolean; ticket: string }
interface CheckResult { id: string; errors: string[] }
interface YT { title?: string; privacy?: string; madeForKids?: boolean; synthetic?: boolean; tags?: string; category?: string; language?: string; license?: string; paidPromotion?: boolean; embeddable?: boolean; notifySubscribers?: boolean }
interface TT { caption?: string; privacy?: string; disclosure?: { own?: boolean; paid?: boolean; ai?: boolean; confirmed?: boolean }; allowComment?: boolean; allowDuet?: boolean; allowStitch?: boolean }

const CSS = `
.rh{--surface:#0b1622;--panel:#0d1926;--raised:#111e2c;--line:#1c2b39;--text:#edf5ff;--muted:#8ba1b8;--soft:#61758c;--accent:#00e081;--accent-bg:#073c29;--warn:#e9b864;--radius:12px;color:var(--text);font-size:14px;width:100%;min-width:0;max-width:1680px;margin:0 auto}
.rh *{box-sizing:border-box}
.rh button,.rh input,.rh textarea,.rh select{font:inherit}
.rh button{cursor:pointer;color:inherit;border:1px solid var(--line);border-radius:8px;background:var(--raised);font-weight:600;padding:9px 13px}
.rh button:hover:not(:disabled){border-color:#385363}
.rh button:disabled{opacity:.46;cursor:default}
.rh button:focus-visible,.rh select:focus-visible,.rh textarea:focus-visible,.rh input:focus-visible,.rh .dropzone:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.rh .primary{background:var(--accent);border-color:var(--accent);color:#061d13;font-weight:750}
.rh .primary:hover:not(:disabled){background:#25ed98;border-color:#25ed98}
.rh .quiet{background:transparent;border-color:transparent;color:var(--muted);padding:7px 9px}
.rh .quiet:hover{color:var(--text);border-color:var(--line)}
.rh .link{background:transparent;border:none;color:var(--accent);padding:0;font-weight:600}
.rh .top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.rh h1{font-size:30px;font-weight:900;letter-spacing:-0.025em;line-height:1.15;margin:0 0 4px;color:var(--text)}
.rh .sub{font-size:14px;color:var(--muted);margin:4px 0 0}
.rh .tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:0 0 18px;overflow-x:auto}
.rh .tabs button{border:none;background:transparent;color:var(--muted);border-radius:6px 6px 0 0;padding:12px 15px 13px;white-space:nowrap;border-bottom:2px solid transparent;font-size:13px}
.rh .tabs button.selected{color:var(--accent);background:#0b261e;border-bottom-color:var(--accent)}
.rh .layout{display:grid;grid-template-columns:minmax(0,1.23fr) minmax(340px,1fr);gap:18px;align-items:start}
@media(max-width:1050px){.rh .layout{grid-template-columns:1fr}}
.rh .card{border:1px solid var(--line);background:var(--surface);border-radius:var(--radius);padding:18px;margin-bottom:16px}
.rh .card-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px}
.rh h2{font-size:17px;margin:0}
.rh h3{font-size:14px;margin:0 0 8px}
.rh .small{font-size:12px;color:var(--muted)}
.rh label{display:block;font-size:12px;color:var(--muted);margin:10px 0 5px;font-weight:600}
.rh textarea,.rh input[type=text],.rh input[type=datetime-local],.rh select{width:100%;background:var(--panel);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:10px;font-size:13px}
.rh textarea:disabled{opacity:.55}
.rh textarea{min-height:104px;resize:vertical}
.rh .counter{text-align:right;font-size:12px;color:var(--soft);margin-top:4px}
.rh .chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:6px}
.rh .chip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:8px;padding:7px 11px;background:var(--panel);font-size:13px}
.rh .chip.on{border-color:var(--accent);background:var(--accent-bg)}
.rh .chip .tick{color:var(--accent);font-weight:800}
.rh .glyph{width:22px;height:22px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:#fff;flex:none}
.rh .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rh .spread{justify-content:space-between}
.rh .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap;align-items:center}
.rh .badge{font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}
.rh .badge.ok{color:var(--accent);border-color:#1f6b4d;background:#0b261e}
.rh .badge.warn{color:var(--warn);border-color:#5b4722;background:#201c15}
.rh .badge.err{color:#ff9a9a;border-color:#6b2b2b;background:#2a1515}
.rh .dropzone{border:1.5px dashed #2c4254;border-radius:10px;background:var(--panel);padding:20px 14px;text-align:center;cursor:pointer;transition:border-color .15s,background .15s}
.rh .dropzone:hover,.rh .dropzone.drag{border-color:var(--accent);background:#0c201c}
.rh .dropzone .drop-title{color:var(--accent);font-weight:700;font-size:13px;margin-top:4px}
.rh .dropzone .drop-hint{font-size:11.5px;color:var(--soft);margin-top:4px}
.rh .asset-chip{display:flex;gap:10px;align-items:center;border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:10px;margin-top:10px;flex-wrap:wrap}
.rh .asset-chip .name{font-size:13px;font-weight:600;word-break:break-all}
.rh .mini-preview{width:64px;height:64px;border-radius:8px;object-fit:cover;background:#0a1723;border:1px solid var(--line)}
.rh .panel{border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:12px;margin-top:10px}
.rh .check{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;color:var(--text);margin:7px 0;font-weight:500}
.rh .check input{margin-top:2px;accent-color:var(--accent)}
.rh .custom-cap{display:flex;gap:8px;align-items:center;font-size:13px;margin:4px 0 8px}
.rh .custom-cap input{accent-color:var(--accent)}
.rh .preview-phone{border:1px solid var(--line);border-radius:12px;background:var(--panel);padding:14px}
.rh .preview-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.rh .avatar{width:34px;height:34px;border-radius:50%;background:#102535;color:var(--accent);display:flex;align-items:center;justify-content:center;font-weight:800}
.rh .creative{border:1px solid var(--line);border-radius:10px;background:#0a1723;min-height:150px;display:flex;align-items:center;justify-content:center;margin:10px 0;overflow:hidden;position:relative;color:var(--soft);font-size:12.5px}
.rh .creative img,.rh .creative video{max-width:100%;max-height:320px;display:block}
.rh .preview-foot{display:flex;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--soft);border-top:1px solid var(--line);padding-top:8px;margin-top:8px}
.rh .ready-row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}
.rh .post-card{border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:14px;margin-bottom:12px}
.rh .queue-table{width:100%;border-collapse:collapse;font-size:13px}
.rh .queue-table th{text-align:left;color:var(--soft);font-size:11px;text-transform:uppercase;letter-spacing:.08em;padding:8px 6px;border-bottom:1px solid var(--line)}
.rh .queue-table td{padding:10px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.rh .acct-row{display:flex;gap:12px;align-items:center;justify-content:space-between;border:1px solid var(--line);border-radius:10px;padding:13px;background:var(--panel);margin-bottom:10px;flex-wrap:wrap}
.rh .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:14px}
.rh .stat{border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:12px}
.rh .stat b{font-size:22px;display:block}
.rh .subtabs{display:flex;gap:8px;margin-bottom:14px;flex-wrap:wrap}
.rh .subtab{border-radius:999px;padding:7px 14px;font-size:13px;background:var(--panel);border:1px solid var(--line);color:var(--muted)}
.rh .subtab.on{border-color:var(--accent);background:var(--accent-bg);color:var(--text);font-weight:700}
.rh .acct-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}
.rh .acct-card{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:15px;display:flex;flex-direction:column;gap:12px;min-width:0}
.rh .acct-card .acct-head{display:flex;flex-wrap:wrap;align-items:center;gap:9px}
.rh .acct-card .acct-head .glyph{width:28px;height:28px;font-size:11px;border-radius:8px}
.rh .acct-card .acct-title{font-weight:700;font-size:15px;line-height:1.2;white-space:nowrap}
.rh .acct-card .acct-head .badge{margin-left:auto;flex-shrink:0;white-space:nowrap}
.rh .acct-card .acct-dest{font-size:11.5px;color:var(--soft);margin-top:-4px;padding-left:37px}
.rh .acct-card .acct-name{font-weight:600;font-size:13px;overflow-wrap:break-word}
.rh .acct-card .acct-meta{font-size:12px;color:var(--muted)}
.rh .acct-card .acct-actions{display:flex;flex-direction:column;gap:7px;margin-top:auto}
.rh .acct-card .acct-actions button{width:100%;justify-content:center}
.rh .mode-live{color:#ffb4b4;border-color:#5b2b2b;background:#241414}
.rh .banner.info{border-color:#2c4254;color:var(--text);background:var(--panel)}
.rh .banner.warn{border-color:#5b4722;color:var(--warn);background:#201c15}
.rh .acct-success{font-size:11.5px;color:var(--accent);font-weight:600}
.rh .acct-card .glyph.lg{width:34px;height:34px;font-size:12px;border-radius:9px}
.rh .oauth-dialog{width:min(440px,100%)}
.rh .oauth-dialog .oauth-note{font-size:12px;color:var(--muted);margin:8px 0 0}
.rh .chip .caret{color:var(--muted);font-size:11px;line-height:1}
.rh .review-dest{display:flex;gap:10px;align-items:flex-start;padding:12px 0;border-top:1px solid var(--line)}
.rh .review-dest .review-caption{font-size:12px;color:var(--muted);margin-top:4px;white-space:pre-wrap;word-break:break-word}
.rh .dialog-back{position:fixed;inset:0;background:#020810cc;display:flex;align-items:flex-start;justify-content:center;padding:40px 16px;z-index:60;overflow:auto}
.rh .dialog{background:var(--surface);border:1px solid var(--line);border-radius:14px;max-width:640px;width:100%;padding:20px}
.rh .banner{border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:10px 13px;margin-bottom:14px;font-size:13px}
.rh .banner.ok{border-color:#1f6b4d;color:var(--accent)}
.rh .banner.err{border-color:#6b2b2b;color:#ff9a9a}
.rh .muted{color:var(--muted)}
`;

export default function RelaySocialHub({ legacy }: { legacy: ReactNode }) {
  const params = useParams();
  const projectId = Number(params.projectId);
  const search = useSearch();
  const queryClient = useQueryClient();
  const { data: project } = useGetProject(projectId, { query: { enabled: !!projectId } as never });
  const { data: posts } = useListSocialPosts(projectId, { query: { enabled: !!projectId } as never });
  const { data: calendar } = useGetContentCalendar(projectId, { query: { enabled: !!projectId } as never });
  const generatePosts = useGenerateSocialPosts();

  const [flagState, setFlagState] = useState<"loading" | "on" | "off">("loading");
  const [state, setState] = useState<RelayState | null>(null);
  const youtubeAllowed = state?.youtubeAccess?.allowed === true;
  const [tab, setTab] = useState<Tab>("compose");
  const [accountView, setAccountView] = useState<"accounts" | "handles">("accounts");
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);
  const [simConnect, setSimConnect] = useState<{ provider: string; reconnect: boolean } | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [lastConnected, setLastConnected] = useState<{ provider: string; reconnect: boolean; at: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>(["linkedin"]);
  const [rawDraft, setRawDraft] = useState<Draft>({ caption: "", variants: {} });
  // Every write is normalized before it lands in state and the value the
  // render reads is normalized again on the way out, so no render path can
  // ever see a draft without `variants` (project 89 blank-page incident).
  const setDraft = useCallback(
    (updater: Draft | ((prev: Draft) => Draft)) => {
      setRawDraft(prev =>
        normalizeDraft(typeof updater === "function" ? updater(normalizeDraft(prev)) : updater),
      );
    },
    [],
  );
  const draft = normalizeDraft(rawDraft);
  const [draftRevision, setDraftRevision] = useState(0);
  const [draftDirty, setDraftDirty] = useState(false);
  const [customPlatform, setCustomPlatform] = useState("linkedin");
  const [previewPlatform, setPreviewPlatform] = useState("linkedin");
  const [useCustom, setUseCustom] = useState<Record<string, boolean>>({});
  const [scheduleOn, setScheduleOn] = useState(false);
  const [scheduledAt, setScheduledAt] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [checks, setChecks] = useState<CheckResult[]>([]);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [localPreview, setLocalPreview] = useState<string | null>(null);
  const [assetInfo, setAssetInfo] = useState<AssetMeta | null>(null);
  const [assetUploading, setAssetUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryItems, setLibraryItems] = useState<LibraryItem[] | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryBusy, setLibraryBusy] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [jpegBusy, setJpegBusy] = useState(false);
  const [oauthSelection, setOauthSelection] = useState<{ provider: string; select: string; choices: Account[] } | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const [genPlatforms, setGenPlatforms] = useState<string[]>(["linkedin", "instagram", "facebook"]);
  const [handles, setHandles] = useState<Record<string, string>>({});
  const [handleEdit, setHandleEdit] = useState<Record<string, string> | null>(null);
  const [expandedJob, setExpandedJob] = useState<string | null>(null);
  const [ytAdvanced, setYtAdvanced] = useState(false);
  const [ttCreator, setTtCreator] = useState<TikTokCreator | null>(null);
  const [ttLoading, setTtLoading] = useState(false);
  const [ttError, setTtError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const loadedRef = useRef(false);

  const api = useCallback(async (path: string, init?: RequestInit) => {
    const res = await fetch(`/api/projects/${projectId}/relay${path}`, { credentials: "include", ...init });
    const text = await res.text();
    let body: unknown = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (!res.ok) {
      const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return body as never;
  }, [projectId]);

  const jpost = { method: "POST", headers: { "Content-Type": "application/json" } };

  const loadState = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/relay/state`, { credentials: "include" });
      if (!res.ok) { setFlagState("off"); return; }
      const s = await res.json() as RelayState;
      setState(s); setFlagState("on");
      if (!loadedRef.current) {
        loadedRef.current = true;
        if (s.draft) {
          setDraft(s.draft);
          const cu: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(s.draft.variants ?? {})) if (typeof v?.caption === "string") cu[k] = true;
          setUseCustom(cu);
        }
        setDraftRevision(s.draftRevision);
        const connected = PROVIDERS.filter(p => s.accounts[p] && (p !== "youtube" || s.youtubeAccess?.allowed));
        const initial = connected.length ? connected.slice(0, 1) : ["linkedin"];
        setSelected(initial); setCustomPlatform(initial[0]!); setPreviewPlatform(initial[0]!);
      }
    } catch { setFlagState("off"); }
  }, [projectId]);

  useEffect(() => { void loadState(); }, [loadState]);
  useEffect(() => {
    if (!state || youtubeAllowed) return;
    setSelected(prev => {
      if (!prev.includes("youtube")) return prev;
      const next = prev.filter(p => p !== "youtube");
      return next.length ? next : ["linkedin"];
    });
    setCustomPlatform(prev => prev === "youtube" ? "linkedin" : prev);
    setPreviewPlatform(prev => prev === "youtube" ? "linkedin" : prev);
  }, [state, youtubeAllowed]);
  useEffect(() => {
    if (flagState !== "on" || tab !== "queue") return;
    const pending = (state?.batches ?? []).some(b => b.jobs.some(j => j.status === "queued" || j.status === "processing"));
    if (!pending) return;
    const t = window.setInterval(() => { void loadState(); }, 4000);
    return () => window.clearInterval(t);
  }, [flagState, tab, state, loadState]);

  useEffect(() => {
    if (flagState !== "on") return;
    const sp = new URLSearchParams(search);
    const oauth = sp.get("oauth");
    const provider = sp.get("provider") ?? "";
    if (!oauth) return;
    if (oauth === "ready") { setNotice(`${RELAY_CHANNELS[provider]?.name ?? provider} connected.`); setTab("accounts"); void loadState(); }
    else if (oauth === "failed") {
      const reason = sp.get("reason") ?? "";
      const messages: Record<string, string> = {
        "no-channel": "Google returned no YouTube channel for the account you picked. If your channel is a Brand Account (channel name different from your Gmail), go through Google's chooser and pick that Brand Account/channel - not your personal profile. Otherwise pick a Google account that has a channel, or create one at youtube.com, then connect again.",
        "no-destinations": "No eligible account was found for that sign-in. Make sure the account has the right page, channel or profile, then try again.",
        "scopes": "Some required permissions were not granted. Try again and allow all requested permissions.",
        "consent": "The connection was cancelled before it finished.",
        "access-denied": "The platform blocked this sign-in. While the platform app is in test/development mode, only authorized test accounts can connect. Add this account as a tester in the platform's developer console or publish the app, then try again.",
        "youtube-coming-soon": "YouTube is coming soon.",
        "state": "This connection request expired or was already used. Please try again.",
        "config": "This network is not ready for live connections yet.",
        "redirect": "The provider rejected the callback address. Check the app's redirect settings.",
        "client": "The provider rejected the app credentials.",
        "secret": "The provider rejected the app credentials.",
        "code": "The sign-in code expired or was already used. Please try again.",
        "rate-limited": "The provider is rate limiting requests. Wait a moment and try again.",
        "provider-unavailable": "The provider is temporarily unavailable. Try again shortly.",
      };
      setError(messages[reason] ?? "Connection failed. Please try again from Connected accounts.");
      setTab("accounts");
    }
    else if (oauth === "select") {
      const select = sp.get("select") ?? "";
      setTab("accounts");
      api("/oauth/choices", { ...jpost, body: JSON.stringify({ id: provider, select }) })
        .then((r: { choices: Account[] }) => setOauthSelection({ provider, select, choices: r.choices }))
        .catch((e: Error) => setError(e.message));
    }
    window.history.replaceState({}, "", window.location.pathname);
  }, [flagState, search, api, loadState]);

  useEffect(() => {
    if (!projectId) return;
    fetch(`/api/projects/${projectId}/social-handles`, { credentials: "include" })
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (j?.handles) setHandles(j.handles as Record<string, string>); })
      .catch(() => undefined);
  }, [projectId]);

  useEffect(() => {
    if (localPreview) { setPreviewUrl(localPreview); return; }
    const assetId = draft.asset?.id;
    if (!assetId) { setPreviewUrl(null); return; }
    let url: string | null = null; let cancelled = false;
    fetch(`/api/projects/${projectId}/relay/assets/${assetId}`, { credentials: "include" })
      .then(r => r.ok ? r.blob() : null)
      .then(blob => { if (!cancelled && blob) { url = URL.createObjectURL(blob); setPreviewUrl(url); } })
      .catch(() => undefined);
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [projectId, draft.asset?.id, localPreview]);

  const asset = assetInfo ?? draft.asset ?? null;
  const kind = asset?.kind ?? "text";
  const destinationImageFormats: Record<string, string[]> = { linkedin: ["image/jpeg", "image/png"], instagram: ["image/jpeg"], tiktok: ["image/jpeg", "image/webp"], facebook: ["image/jpeg", "image/png"], youtube: [] };
  const needsJpegCopy = asset?.kind === "image"
    && selected.some(p => { const formats = destinationImageFormats[p]; return !!formats?.length && !formats.includes(asset.mime); });

  // Live readiness check (debounced) whenever destinations/draft/ticket change.
  useEffect(() => {
    if (flagState !== "on" || !selected.length) { setChecks([]); return; }
    const t = setTimeout(() => {
      api("/check", { ...jpost, body: JSON.stringify({ draft, channels: selected, tiktokTicket: ttCreator?.ticket }) })
        .then((r: CheckResult[]) => setChecks(r))
        .catch(() => undefined);
    }, 350);
    return () => clearTimeout(t);
  }, [flagState, draft, selected, ttCreator?.ticket, api]);

  // Auto-load TikTok creator settings whenever TikTok is a selected destination.
  useEffect(() => {
    if (!selected.includes("tiktok") || ttCreator || ttLoading) return;
    void refreshCreator();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const refreshCreator = async () => {
    setTtLoading(true); setTtError(null);
    try {
      const info = await api("/tiktok/creator", { ...jpost, body: "{}" }) as TikTokCreator;
      setTtCreator(info);
      setDraft(d => {
        const cur = (d.variants.tiktok ?? {}) as TT;
        const keep = typeof cur.privacy === "string" && info.privacyOptions.includes(cur.privacy) ? cur.privacy : undefined;
        return { ...d, variants: { ...d.variants, tiktok: { ...cur, ...(keep ? {} : { privacy: undefined }) } } };
      });
    } catch (e) { setTtError(e instanceof Error ? e.message : "Could not load TikTok creator settings"); }
    finally { setTtLoading(false); }
  };

  if (flagState === "loading") return <div className="flex items-center justify-center py-24 text-sm text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin mr-2" /> Loading Social Media Hub...</div>;
  if (flagState === "off" || !state) return <>{legacy}</>;

  const account = state.accounts[previewPlatform];
  const channelForPreview = RELAY_CHANNELS[previewPlatform] ?? RELAY_CHANNELS.linkedin!;
  const captionForPreview = ((draft.variants[previewPlatform]?.caption as string | undefined) ?? draft.caption) || "";
  const connectedCount = selected.filter(p => state.accounts[p]).length;
  const yt = (draft.variants.youtube ?? {}) as YT;
  const fmtSize = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
  const mediaMeta = asset ? `${asset.mime} · ${fmtSize(asset.size)}${asset.kind === "video" && typeof asset.duration === "number" ? ` · ${asset.duration.toFixed(1)} sec` : ""}` : "";
  const tt = (draft.variants.tiktok ?? {}) as TT;

  const patchVariant = (platform: string, patch: Record<string, unknown>) => {
    setDraftDirty(true);
    setDraft(d => ({ ...d, variants: { ...d.variants, [platform]: { ...(d.variants[platform] ?? {}), ...patch } } }));
  };
  const setYT = (patch: Partial<YT>) => patchVariant("youtube", patch as Record<string, unknown>);
  const setTT = (patch: Partial<TT>) => patchVariant("tiktok", patch as Record<string, unknown>);
  const setCaption = (v: string) => { setDraftDirty(true); setDraft(d => ({ ...d, caption: v })); };

  const toggleDestination = (p: string) => {
    if (p === "youtube" && !youtubeAllowed) return;
    setDraftDirty(true);
    setSelected(sel => {
      const next = sel.includes(p) ? sel.filter(x => x !== p) : [...sel, p];
      if (next.length && !next.includes(customPlatform)) setCustomPlatform(next[0]!);
      if (next.length && !next.includes(previewPlatform)) setPreviewPlatform(next[0]!);
      return next;
    });
  };
  const toggleCustomCaption = (p: string, on: boolean) => {
    setUseCustom(c => ({ ...c, [p]: on }));
    if (!on) { setDraft(d => { const v = { ...(d.variants[p] ?? {}) }; delete v.caption; return { ...d, variants: { ...d.variants, [p]: v } }; }); setDraftDirty(true); }
    else setCustomPlatform(p);
  };

  const uploadFile = async (file: File) => {
    setAssetUploading(true); setError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/relay/asset?name=${encodeURIComponent(file.name)}`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/octet-stream" }, body: file,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "Upload failed");
      const meta = { ...(body as AssetMeta), name: file.name };
      if (localPreview) URL.revokeObjectURL(localPreview);
      setLocalPreview(URL.createObjectURL(file));
      setAssetInfo(meta);
      setDraftDirty(true);
      setDraft(d => ({ ...d, asset: meta }));
      setNotice(`Attached ${meta.name} (${meta.mime}).`);
    } catch (err) { setError(err instanceof Error ? err.message : "Upload failed"); }
    finally { setAssetUploading(false); if (fileRef.current) fileRef.current.value = ""; }
  };
  const onFileInput = (e: ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; if (f) void uploadFile(f); };
  const onDrop = (e: DragEvent<HTMLDivElement>) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) void uploadFile(f); };
  const removeAsset = () => {
    setLocalPreview(null); setAssetInfo(null); setPreviewUrl(null); setDraftDirty(true);
    setDraft(d => { const { asset: _drop, ...rest } = d; return rest; });
  };
  const openLibrary = async () => {
    setLibraryOpen(true); setLibraryError(null); setLibraryLoading(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/library`, { credentials: "include" });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "Could not load Asset Library");
      const usable = ((body.items ?? []) as LibraryItem[]).filter(i =>
        i.category === "image" || i.category === "video" || (["social", "ad"].includes(i.category) && !!i.previewUrl));
      setLibraryItems(usable);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : "Could not load Asset Library");
      setLibraryItems([]);
    } finally { setLibraryLoading(false); }
  };
  const attachFromLibrary = async (item: LibraryItem) => {
    const key = `${item.sourceModule}-${item.id}`;
    setLibraryBusy(key); setLibraryError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/relay/asset/from-library`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceModule: item.sourceModule, id: item.id }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "Could not attach library asset");
      const meta = { ...(body as AssetMeta), name: (body as AssetMeta).name ?? item.title };
      if (localPreview) URL.revokeObjectURL(localPreview);
      setLocalPreview(null); setAssetInfo(meta); setDraftDirty(true);
      setDraft(d => ({ ...d, asset: meta }));
      setNotice(`Attached ${meta.name ?? "asset"} from Asset Library.`);
      setLibraryOpen(false);
    } catch (err) { setLibraryError(err instanceof Error ? err.message : "Could not attach library asset"); }
    finally { setLibraryBusy(null); }
  };
  // Client-side JPEG copy generation for providers that require JPEG/WebP delivery.
  const createJpegCopy = async () => {
    if (!draft.asset || !previewUrl || kind !== "image") return;
    const meta = asset;
    setJpegBusy(true); setError(null);
    try {
      const img = new Image();
      img.src = previewUrl;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      canvas.getContext("2d")!.drawImage(img, 0, 0);
      const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, "image/jpeg", 0.9));
      if (!blob) throw new Error("Could not create JPEG copy");
      const res = await fetch(`/api/projects/${projectId}/relay/asset?name=${encodeURIComponent((draft.asset.name ?? "image").replace(/\.[^.]+$/, "") + ".jpg")}&derivedFrom=${encodeURIComponent(draft.asset.id)}`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/octet-stream" }, body: blob,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "JPEG copy upload failed");
      const resBody = body as { asset?: AssetMeta; original?: AssetMeta } & AssetMeta;
      const original = resBody.original ?? resBody;
      if (!original || !original.id) throw new Error("JPEG copy response was incomplete");
      const updated: AssetMeta = {
        ...original,
        ...(meta?.name ? { name: meta.name } : {}),
        jpegCopy: resBody.asset ?? (resBody as unknown as { asset: AssetMeta }).asset,
      };
      setAssetInfo(updated); setDraftDirty(true);
      setDraft(d => ({ ...d, asset: updated }));
      setNotice("Compatible JPEG copy created.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not create JPEG copy"); }
    finally { setJpegBusy(false); }
  };

  const saveDraft = async () => {
    setBusy("save"); setError(null);
    try {
      const saved = await api("/draft", { ...jpost, body: JSON.stringify(draft) }) as Draft & { draftRevision: number };
      setDraftRevision(saved.draftRevision); setDraft(saved); setDraftDirty(false);
      setNotice("Draft saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save draft"); }
    finally { setBusy(null); }
  };

  const runCheck = async (): Promise<CheckResult[]> => {
    setChecking(true);
    try {
      const result = await api("/check", { ...jpost, body: JSON.stringify({ draft, channels: selected, tiktokTicket: ttCreator?.ticket }) }) as CheckResult[];
      setChecks(result);
      return result;
    } finally { setChecking(false); }
  };

  const openReview = async () => {
    setError(null);
    try {
      const result = await runCheck();
      if (!result.length) throw new Error("Select at least one destination.");
      setConfirmChecked(false);
      setReviewOpen(true);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not check readiness"); }
  };

  const publish = async () => {
    setBusy("publish"); setError(null);
    try {
      const result = await api("/publish", {
        ...jpost,
        body: JSON.stringify({
          draft, channels: selected, key: crypto.randomUUID(), confirmed: true, draftRevision,
          tiktokTicket: ttCreator?.ticket,
          confirmLive: state.livePublish,
          at: scheduleOn && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        }),
      }) as Batch;
      setReviewOpen(false);
      setConfirmChecked(false);
      setNotice(scheduleOn && scheduledAt
        ? (state.livePublish ? "Scheduled for live publication." : "Scheduled in the publishing queue (simulation mode).")
        : (state.livePublish ? `Live publication queued for ${result.jobs.length} destination(s).` : `Simulated publication created for ${result.jobs.length} destination(s).`));
      setDraft({ caption: "", variants: {} }); setUseCustom({}); setAssetInfo(null); setLocalPreview(null); setDraftDirty(false); setScheduledAt(""); setScheduleOn(false);
      setTab("queue");
      void loadState();
    } catch (err) { setError(err instanceof Error ? err.message : "Publish failed"); }
    finally { setBusy(null); }
  };

  const clearDraft = async () => {
    if (!window.confirm("Clear the current draft?")) return;
    try {
      const empty = { caption: "", variants: {} };
      const saved = await api("/draft", { ...jpost, body: JSON.stringify(empty) }) as Draft & { draftRevision: number };
      setDraft(empty); setUseCustom({}); setDraftRevision(saved.draftRevision); setAssetInfo(null); setLocalPreview(null); setDraftDirty(false);
      setNotice("Draft cleared.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not clear draft"); }
  };

  const openInCompose = (post: LegacyPost) => {
    const platform = post.platform?.toLowerCase();
    const inRelay = PROVIDERS.includes(platform) && (platform !== "youtube" || youtubeAllowed);
    setDraft(d => ({ ...d, caption: [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n") }));
    setDraftDirty(true);
    setSelected(inRelay ? [platform] : []);
    if (inRelay) { setCustomPlatform(platform); setPreviewPlatform(platform); }
    setTab("compose");
    setNotice(inRelay ? "Draft loaded into Compose - review and confirm before publishing." : platform === "youtube" ? "YouTube is coming soon." : "X is manual sharing only - copy or download the post; it cannot be published directly.");
  };

  const queueAction = async (id: string, action: "retry" | "cancel") => {
    setError(null);
    try { await api(`/${action}`, { ...jpost, body: JSON.stringify({ id: Number(id) }) }); void loadState(); }
    catch (err) { setError(err instanceof Error ? err.message : "Queue action failed"); }
  };
  const startOAuth = async (provider: string) => {
    setError(null);
    if (provider === "youtube" && !youtubeAllowed) { setError("YouTube is coming soon."); return; }
    try {
      const r = await api("/oauth/start", { ...jpost, body: JSON.stringify({ id: provider }) }) as { url: string };
      window.location.href = r.url;
    } catch (err) { setError(err instanceof Error ? err.message : "Could not start connection"); }
  };
  const simulateConnect = async (provider: string, reconnect: boolean) => {
    setError(null);
    if (provider === "youtube" && !youtubeAllowed) { setError("YouTube is coming soon."); return; }
    setConnecting(provider);
    try {
      await api("/oauth/connect", { ...jpost, body: JSON.stringify({ id: provider }) });
      const name = RELAY_CHANNELS[provider]?.name ?? provider;
      setNotice(`${name} ${reconnect ? "reconnected" : "connected"} (simulation destination).`);
      setLastConnected({ provider, reconnect, at: new Date().toLocaleTimeString() });
      setSimConnect(null);
      await loadState();
    } catch (err) { setError(err instanceof Error ? err.message : "Could not connect destination"); }
    finally { setConnecting(null); }
  };
  const reconnectAccount = async (provider: string) => {
    const acct = state?.accounts[provider];
    const cfg = state?.providerConfig[provider];
    if (!cfg?.configured) { setSimConnect({ provider, reconnect: true }); return; }
    await startOAuth(provider);
  };
  const finishSelect = async (accountId: string) => {
    if (!oauthSelection) return;
    try {
      await api("/oauth/select", { ...jpost, body: JSON.stringify({ id: oauthSelection.provider, accountId, select: oauthSelection.select }) });
      setOauthSelection(null); setNotice("Destination connected."); void loadState();
    } catch (err) { setError(err instanceof Error ? err.message : "Could not select destination"); }
  };
  const disconnect = async (provider: string) => {
    try { await api("/disconnect", { ...jpost, body: JSON.stringify({ id: provider }) }); if (provider === "tiktok") setTtCreator(null); setNotice("Disconnected."); void loadState(); }
    catch (err) { setError(err instanceof Error ? err.message : "Disconnect failed"); }
  };
  const saveHandles = async () => {
    if (!handleEdit) return;
    try {
      const r = await fetch(`/api/projects/${projectId}/social-handles`, { ...jpost, credentials: "include", method: "PUT", body: JSON.stringify({ handles: handleEdit }) });
      if (!r.ok) throw new Error("Could not save handles");
      setHandles(handleEdit); setHandleEdit(null); setNotice("Social handles saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save handles"); }
  };

  const jobsFlat = state.batches.flatMap(b => b.jobs.map(j => ({ ...j, batchId: b.id, createdAt: b.createdAt })));
  const countStatus = (pred: (s: string) => boolean) => jobsFlat.filter(j => pred(j.status)).length;
  const openGenerate = (platforms: string[]) => { setGenPlatforms(platforms.filter(p => p !== "youtube" || youtubeAllowed)); setGenOpen(true); };
  const handleGenerateSubmit = (_url: string, _instructions: string, locale: string): Promise<void> => new Promise((resolve, reject) => {
    generatePosts.mutate({ id: projectId, data: { platforms: genPlatforms, targetLocale: locale || undefined } }, {
      onSuccess: () => { queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) }); setTab("posts"); resolve(); },
      onError: (e: unknown) => reject(e instanceof Error ? e : new Error("Generation failed")),
    });
  });
  const postList = (posts ?? []) as LegacyPost[];
  const hiddenPlatforms = youtubeAllowed ? COMING_SOON : [...COMING_SOON, "youtube"];
  const visiblePosts = postList.filter(post => !hiddenPlatforms.includes((post.platform?.toLowerCase() ?? "")));
  const readyCount = checks.filter(c => c.errors.length === 0).length;

  const renderPreviewBody = () => {
    const p = previewPlatform;
    const media = previewUrl ? (
      <div className="creative">
        {asset?.kind === "video" ? <video src={previewUrl} controls muted playsInline /> : <img src={previewUrl} alt="Attached media preview" style={{ maxWidth: "100%", maxHeight: 300 }} />}
      </div>
    ) : <div className="creative">Your media appears here.</div>;
    const captionNode = captionForPreview
      ? <div style={{ whiteSpace: "pre-wrap" }}>{captionForPreview}</div>
      : <span className="muted">Your caption appears here.</span>;
    if (p === "youtube") {
      return (
        <div className="preview-phone">
          <div className="preview-head">
            <div className="avatar" style={{ background: "#e33442", color: "#fff" }}>YT</div>
            <div><b>{account?.name ?? "YouTube (not connected)"}</b><div className="small">Channel video / eligible Short</div></div>
          </div>
          {media}
          <div style={{ marginTop: 8 }}><b>{yt.title?.trim() || "Video title"}</b></div>
          <div className="small" style={{ marginTop: 4, whiteSpace: "pre-wrap" }}>{captionForPreview || "Video description."}</div>
          <div className="preview-foot"><span>video title + description</span><span>{captionForPreview.length} / 5000</span></div>
        </div>
      );
    }
    if (p === "tiktok") {
      return (
        <div className="preview-phone">
          <div className="preview-head">
            <div className="avatar" style={{ background: "#111", color: "#fff" }}>TT</div>
            <div><b>{ttCreator?.simulated || (!account && ttCreator) ? ttCreator.username : (account?.name ?? ttCreator?.username ?? "TikTok (not connected)")}</b><div className="small">Photo post / video</div></div>
          </div>
          {captionNode}
          {media}
          <div className="preview-foot"><span>title / description + media</span><span>{captionForPreview.length} / 2200</span></div>
        </div>
      );
    }
    if (p === "instagram") {
      return (
        <div className="preview-phone">
          <div className="preview-head">
            <div className="avatar" style={{ background: "#d54b83", color: "#fff" }}>IG</div>
            <div><b>{account?.name ?? "Instagram (not connected)"}</b><div className="small">Photo feed / Reel</div></div>
          </div>
          {media}
          {captionNode}
          <div className="preview-foot"><span>caption + media container</span><span>{captionForPreview.length} / 2200</span></div>
        </div>
      );
    }
    if (p === "facebook") {
      return (
        <div className="preview-phone">
          <div className="preview-head">
            <div className="avatar" style={{ background: "#1877f2", color: "#fff" }}>f</div>
            <div><b>{account?.name ?? "Facebook (not connected)"}</b><div className="small">Business Page</div></div>
          </div>
          {captionNode}
          {media}
          <div className="preview-foot"><span>message / description + media</span><span>{captionForPreview.length} / 63206</span></div>
        </div>
      );
    }
    return (
      <div className="preview-phone">
        <div className="preview-head">
          <div className="avatar" style={{ background: "#0a66c2", color: "#fff" }}>in</div>
          <div><b>{account?.name ?? "LinkedIn (not connected)"}</b><div className="small">{channelForPreview.destination}</div></div>
        </div>
        {captionNode}
        {previewUrl && media}
        <div className="preview-foot"><span>commentary + media URN</span><span>{captionForPreview.length} / 3000</span></div>
      </div>
    );
  };

  return (
    <div className="rh p-4 sm:p-6 md:p-8 w-full" data-testid="relay-social-hub">
      <style>{CSS}</style>
      <div className="top">
        <div>
          <h1>Social Media Hub</h1>
          <p className="sub">Create, customize and publish content across your connected social accounts.</p>
        </div>
        <div className="row">
          <span className={`badge ${state.livePublish ? "mode-live" : "warn"}`}>{state.livePublish ? "LIVE MODE" : "SIMULATION MODE"}</span>
          <button className="primary" onClick={() => openGenerate(genPlatforms)}><Zap className="inline w-4 h-4 mr-1" />Generate Posts</button>
        </div>
      </div>

      {notice && <div className="banner ok" role="status">{notice} <button className="quiet" onClick={() => setNotice(null)}>Dismiss</button></div>}
      {error && <div className="banner err" role="alert"><AlertCircle className="inline w-4 h-4 mr-1" />{error} <button className="quiet" onClick={() => setError(null)}>Dismiss</button></div>}

      {oauthSelection && (
        <div className="card">
          <div className="card-head"><h2>Choose your {RELAY_CHANNELS[oauthSelection.provider]?.name} destination</h2></div>
          <p className="small">Select the exact account this project may publish to.</p>
          {oauthSelection.choices.map(c => (
            <div key={c.id} className="acct-row">
              <div><b>{c.name}</b><div className="small">{c.id}</div></div>
              <button className="primary" onClick={() => finishSelect(c.id)}>Use this destination</button>
            </div>
          ))}
          <button onClick={() => setOauthSelection(null)}>Cancel</button>
        </div>
      )}

      <nav className="tabs" aria-label="Social Media views">
        {([["compose", "Compose"], ["posts", "Posts"], ["calendar", "Calendar"], ["queue", "Publishing queue"], ["accounts", "Connected accounts"]] as const).map(([id, label]) => (
          <button key={id} className={tab === id ? "selected" : ""} aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id as Tab)}>{label}</button>
        ))}
      </nav>

      {tab === "compose" && (
        <div className="layout">
          <div className="card">
            <div className="card-head" style={{ alignItems: "flex-start" }}>
              <div>
                <h2 style={{ fontSize: 22 }}>Create a post</h2>
                <p className="small" style={{ marginTop: 4 }}>Prepare your content once. Tailor it to every destination.</p>
              </div>
              <button className="link" onClick={() => setTab("posts")}>Use generated post ↗</button>
            </div>
            <div className="card-head"><h3>Destinations</h3><button className="quiet" onClick={() => setTab("accounts")}>Manage accounts</button></div>
            <div className="chips">
              {(youtubeAllowed ? PROVIDERS : PROVIDERS.filter(p => p !== "youtube")).map(p => {
                const ch = RELAY_CHANNELS[p]!;
                const on = selected.includes(p);
                return (
                  <button key={p} type="button" className={`chip ${on ? "on" : ""}`} aria-pressed={on} onClick={() => toggleDestination(p)}>
                    <span className="glyph" style={{ background: ch.color }}>{ch.glyph}</span>
                    <span>{ch.name}</span>
                    {on && <><span className="tick" aria-label="selected">✓</span><span className="caret" aria-hidden="true">▾</span></>}
                    <span className="small">{state.accounts[p] ? "connected" : "not connected"}</span>
                  </button>
                );
              })}
            </div>
            <p className="small">{connectedCount} of {selected.length} selected accounts connected.</p>
            <p className="small" style={{ marginTop: 4, opacity: 0.75 }}>TikTok and X are coming soon.</p>

            <div className="card-head" style={{ marginTop: 14, marginBottom: 4 }}>
              <h3>Shared content</h3>
              <button className="quiet" onClick={() => setCaption(SAMPLE_CAPTION)}>Use sample text</button>
            </div>
            <label htmlFor="rh-caption">Caption</label>
            <textarea id="rh-caption" value={draft.caption} maxLength={64000} onChange={e => setCaption(e.target.value)} placeholder="Write something worth sharing..." />
            <div className="counter">{draft.caption.length} characters</div>

            <label>Media</label>
            <div
              style={{ position: "relative" }}
              onDragOver={e => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
            >
              {!asset && (
                <div className={`dropzone ${dragOver ? "drag" : ""}`} style={{ pointerEvents: "none" }} aria-hidden="true" data-testid="relay-media-dropzone">
                  {assetUploading ? (
                    <div className="row" style={{ justifyContent: "center" }}><Loader2 className="w-5 h-5 animate-spin" /><span className="small">Uploading...</span></div>
                  ) : (
                    <>
                      <Upload className="w-5 h-5 mx-auto" style={{ color: "var(--accent)" }} />
                      <div className="drop-title">Choose an image or video</div>
                      <div className="drop-hint">JPEG, PNG, WebP, GIF, AVIF, BMP, MP4, MOV, WebM · 100 MB max</div>
                    </>
                  )}
                </div>
              )}
              <input
                ref={fileRef} type="file" accept={MEDIA_ACCEPT} onChange={onFileInput}
                aria-label="Choose an image or video" title="Choose an image or video"
                data-testid="relay-media-input"
                style={asset
                  ? { position: "absolute", width: 1, height: 1, opacity: 0, overflow: "hidden" }
                  : { position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0.01, cursor: "pointer", zIndex: 2 }}
              />
            </div>
            <div className="row" style={{ marginTop: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button type="button" onClick={() => void openLibrary()} disabled={assetUploading} data-testid="relay-open-library">
                <FolderOpen className="inline w-3.5 h-3.5 mr-1" />Choose from Asset Library
              </button>
              <span className="small">{asset ? "or replace it with a local file or another library item." : "or drag an image or video here from your device."}</span>
            </div>
            {asset && (
              <div className="asset-chip" data-testid="relay-asset-chip">
                {previewUrl && (asset.kind === "video"
                  ? <video className="mini-preview" src={previewUrl} muted playsInline />
                  : <img className="mini-preview" src={previewUrl} alt="Attached preview" />)}
                <div style={{ flex: 1, minWidth: 160 }}>
                  <div className="name">{asset.name ?? asset.id}</div>
                  <div className="small">{mediaMeta} · <span className="badge">{asset.kind}</span></div>
                </div>
                <div className="row">
                  {needsJpegCopy && (
                    <button type="button" onClick={createJpegCopy} disabled={jpegBusy}>{jpegBusy ? "Creating..." : asset.jpegCopy ? "Recreate JPEG copy" : "Create compatible JPEG copy"}</button>
                  )}
                  <button type="button" onClick={() => void openLibrary()} disabled={assetUploading}>Asset Library</button>
                  <button type="button" onClick={() => fileRef.current?.click()} disabled={assetUploading}>Replace</button>
                  <button type="button" onClick={removeAsset} aria-label="Remove media"><X className="inline w-3.5 h-3.5 mr-1" />Remove</button>
                </div>
              </div>
            )}
            {needsJpegCopy && <p className="small" style={{ marginTop: 6 }}>One or more selected destinations require JPEG. Only create a JPEG copy when this format is needed.</p>}

            <h3 style={{ marginTop: 16 }}>Customize for platforms</h3>
            <div className="chips" role="tablist" aria-label="Platform customization">
              {selected.map(p => <button key={p} type="button" role="tab" aria-selected={customPlatform === p} className={`chip ${customPlatform === p ? "on" : ""}`} onClick={() => setCustomPlatform(p)}>{RELAY_CHANNELS[p]!.name}</button>)}
            </div>
            {!selected.includes(customPlatform) ? <p className="small">Select a destination to customize its settings.</p> : (
              <div className="panel" key={customPlatform}>
                <label className="custom-cap">
                  <input type="checkbox" checked={!!useCustom[customPlatform]} onChange={e => toggleCustomCaption(customPlatform, e.target.checked)} data-testid="relay-use-custom-caption" />
                  Use a custom caption for {RELAY_CHANNELS[customPlatform]!.name}
                </label>
                <textarea
                  aria-label={`${RELAY_CHANNELS[customPlatform]!.name} custom caption`}
                  disabled={!useCustom[customPlatform]}
                  value={(draft.variants[customPlatform]?.caption as string | undefined) ?? ""}
                  placeholder={useCustom[customPlatform] ? `Write a caption for ${RELAY_CHANNELS[customPlatform]!.name}...` : "Using the shared caption."}
                  onChange={e => patchVariant(customPlatform, { caption: e.target.value })}
                  style={{ minHeight: 76 }}
                />
                <div className="small" style={{ marginTop: 6 }}>Destination: {RELAY_CHANNELS[customPlatform]!.destination} · limit {RELAY_CHANNELS[customPlatform]!.max.toLocaleString()} chars</div>

                {customPlatform === "linkedin" && kind === "video" && (
                  <><label htmlFor="rh-li-title">LinkedIn video title (optional, max 100)</label><input id="rh-li-title" type="text" maxLength={100} value={(draft.variants.linkedin?.title as string | undefined) ?? ""} onChange={e => patchVariant("linkedin", { title: e.target.value })} /></>
                )}

                {customPlatform === "tiktok" && (
                  <>
                    <div className="panel">
                      <b style={{ fontSize: 13 }}>TikTok creator settings</b>
                      <div className="small" style={{ marginTop: 4 }}>Load authorized creator identity and available controls.</div>
                      <div className="row" style={{ marginTop: 10 }}>
                        <button type="button" onClick={refreshCreator} disabled={ttLoading} data-testid="relay-tiktok-refresh">
                          {ttLoading ? <><Loader2 className="inline w-3.5 h-3.5 mr-1 animate-spin" />Refreshing...</> : "Refresh creator settings"}
                        </button>
                        {ttCreator && <span className="badge ok">Creator: @{ttCreator.username}{ttCreator.simulated ? " · simulation" : ""}</span>}
                      </div>
                      {ttError && <div className="small" style={{ color: "#ff9a9a", marginTop: 6 }}>{ttError}</div>}
                    </div>
                    <label htmlFor="rh-tt-privacy">Visibility</label>
                    <select id="rh-tt-privacy" value={tt.privacy ?? ""} onChange={e => setTT({ privacy: e.target.value || undefined })} disabled={!ttCreator}>
                      <option value="">{ttCreator ? "Choose visibility" : "Refresh creator settings first"}</option>
                      {(ttCreator?.privacyOptions ?? []).map(o => <option key={o} value={o}>{o === "SELF_ONLY" ? "Private (only me)" : o === "PUBLIC_TO_EVERYONE" ? "Public" : o === "MUTUAL_FOLLOW_FRIENDS" ? "Friends" : "Followers"}</option>)}
                    </select>
                    <div style={{ marginTop: 8 }}>
                      <label className="check"><input type="checkbox" checked={!!tt.disclosure?.own} onChange={e => setTT({ disclosure: { ...(tt.disclosure ?? {}), own: e.target.checked } })} />Promotes my own brand</label>
                      <label className="check"><input type="checkbox" checked={!!tt.disclosure?.paid} onChange={e => setTT({ disclosure: { ...(tt.disclosure ?? {}), paid: e.target.checked } })} />Paid third-party promotion</label>
                      <label className="check"><input type="checkbox" checked={!!tt.disclosure?.ai} onChange={e => setTT({ disclosure: { ...(tt.disclosure ?? {}), ai: e.target.checked } })} />AI-generated content</label>
                      <label className="check"><input type="checkbox" checked={!!tt.disclosure?.confirmed} onChange={e => setTT({ disclosure: { ...(tt.disclosure ?? {}), confirmed: e.target.checked } })} data-testid="relay-tiktok-confirm-disclosure" />I have reviewed these disclosure choices</label>
                      <label className="check"><input type="checkbox" checked={tt.allowComment ?? true} disabled={ttCreator?.commentDisabled} onChange={e => setTT({ allowComment: e.target.checked })} />Allow comments</label>
                      <label className="check"><input type="checkbox" checked={tt.allowDuet ?? true} disabled={ttCreator?.duetDisabled || kind !== "video"} onChange={e => setTT({ allowDuet: e.target.checked })} />Allow Duet (video)</label>
                      <label className="check"><input type="checkbox" checked={tt.allowStitch ?? true} disabled={ttCreator?.stitchDisabled || kind !== "video"} onChange={e => setTT({ allowStitch: e.target.checked })} />Allow Stitch (video)</label>
                    </div>
                    <div className="small" style={{ marginTop: 6 }}>Creator limits: up to {ttCreator?.maxDuration ?? 600}s per video. Settings expire after 10 minutes - refresh before publishing.</div>
                  </>
                )}

                {customPlatform === "youtube" && (
                  <>
                    <label htmlFor="rh-yt-title">Video title</label>
                    <input id="rh-yt-title" type="text" maxLength={100} placeholder="Enter a video title" value={yt.title ?? ""} onChange={e => setYT({ title: e.target.value })} />
                    <label htmlFor="rh-yt-privacy">Visibility</label>
                    <select id="rh-yt-privacy" value={yt.privacy ?? ""} onChange={e => setYT({ privacy: e.target.value || undefined })}>
                      <option value="">Choose visibility</option>
                      <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
                    </select>
                    <label htmlFor="rh-yt-audience">Audience</label>
                    <select id="rh-yt-audience" value={yt.madeForKids === undefined ? "" : yt.madeForKids ? "true" : "false"} onChange={e => setYT({ madeForKids: e.target.value === "" ? undefined : e.target.value === "true" })}>
                      <option value="">Select audience</option>
                      <option value="true">Yes, made for kids</option>
                      <option value="false">No, not made for kids</option>
                    </select>
                    <div style={{ marginTop: 8 }}>
                      <label className="check"><input type="checkbox" checked={yt.synthetic === true} onChange={e => setYT({ synthetic: e.target.checked })} />Contains realistic altered or synthetic content</label>
                    </div>
                    <button type="button" className="quiet" style={{ marginTop: 8 }} aria-expanded={ytAdvanced} onClick={() => setYtAdvanced(v => !v)}>{ytAdvanced ? "▾" : "▸"} YouTube advanced settings</button>
                    {ytAdvanced && (
                      <div className="panel">
                        <label htmlFor="rh-yt-tags">Tags (comma separated, 2-100 chars each, max 500 total)</label>
                        <input id="rh-yt-tags" type="text" value={yt.tags ?? ""} onChange={e => setYT({ tags: e.target.value || undefined })} placeholder="growth, marketing, ai" />
                        <div className="row" style={{ gap: 10, alignItems: "flex-start", marginTop: 8 }}>
                          <div style={{ flex: 1, minWidth: 140 }}>
                            <label htmlFor="rh-yt-category">Category</label>
                            <select id="rh-yt-category" value={yt.category ?? "22"} onChange={e => setYT({ category: e.target.value })}>
                              <option value="22">People &amp; Blogs</option><option value="1">Film &amp; Animation</option><option value="2">Autos &amp; Vehicles</option><option value="10">Music</option><option value="15">Pets &amp; Animals</option><option value="17">Sports</option><option value="19">Travel &amp; Events</option><option value="20">Gaming</option><option value="23">Comedy</option><option value="24">Entertainment</option><option value="25">News &amp; Politics</option><option value="26">How-to &amp; Style</option><option value="27">Education</option><option value="28">Science &amp; Technology</option><option value="29">Nonprofits &amp; Activism</option>
                            </select>
                          </div>
                          <div style={{ flex: 1, minWidth: 140 }}>
                            <label htmlFor="rh-yt-language">Metadata language</label>
                            <select id="rh-yt-language" value={yt.language ?? ""} onChange={e => setYT({ language: e.target.value || undefined })}>
                              <option value="">Not specified</option><option value="en">English</option><option value="en-US">English (US)</option><option value="en-GB">English (UK)</option><option value="fr">French</option><option value="es">Spanish</option><option value="pt">Portuguese</option><option value="de">German</option><option value="ar">Arabic</option><option value="hi">Hindi</option><option value="ja">Japanese</option>
                            </select>
                          </div>
                          <div style={{ flex: 1, minWidth: 140 }}>
                            <label htmlFor="rh-yt-license">License</label>
                            <select id="rh-yt-license" value={yt.license ?? "youtube"} onChange={e => setYT({ license: e.target.value })}>
                              <option value="youtube">Standard YouTube License</option><option value="creativeCommon">Creative Commons</option>
                            </select>
                          </div>
                        </div>
                        <div style={{ marginTop: 8 }}>
                          <label className="check"><input type="checkbox" checked={yt.embeddable !== false} onChange={e => setYT({ embeddable: e.target.checked })} />Allow embedding</label>
                          <label className="check"><input type="checkbox" checked={yt.notifySubscribers !== false} onChange={e => setYT({ notifySubscribers: e.target.checked })} />Notify subscribers</label>
                          <label className="check"><input type="checkbox" checked={yt.paidPromotion === true} onChange={e => setYT({ paidPromotion: e.target.checked })} />Paid promotion</label>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            <h3 style={{ marginTop: 16 }}>Timing</h3>
            <label className="check"><input type="checkbox" checked={scheduleOn} onChange={e => { setScheduleOn(e.target.checked); if (!e.target.checked) setScheduledAt(""); }} />Schedule for later</label>
            {scheduleOn && (
              <><label htmlFor="rh-schedule">Date and time</label>
              <input id="rh-schedule" type="datetime-local" value={scheduledAt} onChange={e => setScheduledAt(e.target.value)} /></>
            )}

            <div className="actions">
              {draftDirty && <span className="small" style={{ marginRight: "auto" }}>Unsaved changes · revision {draftRevision}</span>}
              <button onClick={clearDraft}>Clear draft</button>
              <button onClick={saveDraft} disabled={busy === "save"}>{busy === "save" ? "Saving..." : "Save draft"}</button>
              <button className="primary" onClick={openReview} disabled={!selected.length}>Review post</button>
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h2>Post preview</h2><span className="badge">Illustrative layout</span></div>
            <div className="chips">
              {selected.map(p => <button key={p} type="button" className={`chip ${previewPlatform === p ? "on" : ""}`} onClick={() => setPreviewPlatform(p)}>{RELAY_CHANNELS[p]!.name}</button>)}
            </div>
            {renderPreviewBody()}
            <div className="row spread" style={{ marginTop: 16 }}>
              <h2 style={{ fontSize: 15 }}>Readiness check</h2>
              <div className="row">
                <span className="small">{readyCount} / {checks.length} ready</span>
                <button className="quiet" onClick={() => { void runCheck().catch((e: Error) => setError(e.message)); }} disabled={checking}><RefreshCw className={`inline w-3.5 h-3.5 mr-1 ${checking ? "animate-spin" : ""}`} />Check</button>
              </div>
            </div>
            {checks.length === 0 && <p className="small">Select a destination to run the readiness check.</p>}
            {checks.map(c => {
              const ready = c.errors.length === 0;
              return (
                <div key={c.id} className="ready-row">
                  <span className="glyph" style={{ background: RELAY_CHANNELS[c.id]?.color ?? "#333" }}>{RELAY_CHANNELS[c.id]?.glyph ?? "?"}</span>
                  <div style={{ flex: 1 }}>
                    <b>{RELAY_CHANNELS[c.id]?.name ?? c.id}</b>
                    {ready ? <div className="small">{RELAY_CHANNELS[c.id]?.destination}{kind !== "text" ? ` · ${kind}` : ""}.</div> : c.errors.map((e, i) => <div key={i} className="small" style={{ color: "#ff9a9a" }}>{e}</div>)}
                  </div>
                  <span className={`badge ${ready ? "ok" : "warn"}`}>{ready ? "Ready" : "Needs input"}</span>
                </div>
              );
            })}
            <p className="small" style={{ marginTop: 10 }}>{state.livePublish ? "Live publishing is active: Review sends these posts to the connected provider accounts." : "Live publishing is disabled: Review creates a simulated queue entry only. Real provider posting requires enabled credentials and explicit activation."}</p>
          </div>
        </div>
      )}

      {tab === "posts" && (
        <div className="card">
          <div className="card-head">
            <div><h2>Generated &amp; saved posts</h2><p className="small">Keep your existing content. Open a draft in Compose to review and publish it.</p><p className="small" style={{ marginTop: 4, opacity: 0.75 }}>TikTok and X are coming soon.</p></div>
            <button className="primary" onClick={() => openGenerate(genPlatforms)}><Zap className="inline w-4 h-4 mr-1" />Generate Posts</button>
          </div>
          {visiblePosts.length === 0 && <p className="small">No generated posts yet. Use Generate Posts to create content for your selected platforms.</p>}
          {visiblePosts.map(post => {
            const p = post.platform?.toLowerCase() ?? "";
            const isX = p === "x";
            const text = [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");
            return (
              <div key={post.id} className="post-card">
                <div className="row spread">
                  <div className="row">
                    <span className="badge">{isX ? "X · Manual sharing" : (RELAY_CHANNELS[p]?.name ?? p)}</span>
                    {post.status && <span className="badge">{post.status}</span>}
                  </div>
                  <div className="row">
                    {!isX && <button className="primary" onClick={() => openInCompose(post)}>Open in Compose</button>}
                    <button onClick={() => { void navigator.clipboard?.writeText(text); setNotice("Post copied."); }}><Copy className="inline w-3.5 h-3.5 mr-1" />Copy post</button>
                    <a href={`/api/projects/${projectId}/social-posts/${post.id}/image`} target="_blank" rel="noreferrer"><button><Download className="inline w-3.5 h-3.5 mr-1" />Download PNG</button></a>
                  </div>
                </div>
                <p style={{ whiteSpace: "pre-wrap", margin: "12px 0 6px" }}>{post.caption}</p>
                {post.hashtags && <p className="small" style={{ color: "var(--accent)" }}>{post.hashtags}</p>}
                {post.cta && <p className="small" style={{ fontStyle: "italic" }}>{post.cta}</p>}
                {isX && <p className="small">X has no direct publishing adapter - copy or download the post and share it manually.</p>}
              </div>
            );
          })}
        </div>
      )}

      {tab === "calendar" && (
        <div className="card">
          <div className="card-head"><div><h2>Content Calendar</h2><p className="small">View draft and scheduled content without duplicate dispatch.</p></div></div>
          {(!calendar || (calendar as unknown[]).length === 0) && <p className="small">No scheduled or drafted calendar entries yet.</p>}
          {((calendar ?? []) as Array<{ date: string; posts?: LegacyPost[] }>).map(day => (
            <div key={day.date} className="post-card">
              <b>{new Date(day.date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</b>
              {(day.posts ?? []).map(p => (
                <div key={p.id} className="row spread" style={{ borderTop: "1px solid var(--line)", padding: "8px 0" }}>
                  <div><span className="badge">{RELAY_CHANNELS[p.platform?.toLowerCase()]?.name ?? p.platform}</span> <span style={{ marginLeft: 8 }}>{p.caption?.slice(0, 100)}</span></div>
                  {p.status && <span className="badge">{p.status}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {tab === "queue" && (
        <div>
          <div className="stats">
            <div className="stat"><b>{countStatus(s => ["queued", "scheduled", "pending"].includes(s))}</b><span className="small">Pending</span></div>
            <div className="stat"><b>{countStatus(s => ["processing", "uploading"].includes(s))}</b><span className="small">In progress</span></div>
            <div className="stat"><b>{countStatus(s => ["simulated", "processed", "published", "accepted"].includes(s))}</b><span className="small">Provider receipts</span></div>
            <div className="stat"><b>{countStatus(s => ["failed", "needs_attention", "unknown"].includes(s))}</b><span className="small">Needs attention</span></div>
          </div>
          <div className="card">
            <div className="card-head"><div><h2>Publishing queue</h2><p className="small">{state.livePublish ? "Track the result of every destination independently. Live mode - provider receipts appear here as each post is dispatched." : "Track the result of every destination independently. Simulation mode - nothing is posted externally."}</p></div><button className="primary" onClick={() => setTab("compose")}>New post</button></div>
            {jobsFlat.length === 0 && <p className="small">Nothing in the queue yet. Create a post in Compose and review it.</p>}
            {jobsFlat.length > 0 && (
              <div style={{ overflowX: "auto" }}>
                <table className="queue-table">
                  <thead><tr><th>Destination</th><th>Content</th><th>Status</th><th>Receipt</th><th>Actions</th></tr></thead>
                  <tbody>
                    {jobsFlat.map(j => {
                      const ch = RELAY_CHANNELS[j.channel];
                      return (
                        <tr key={j.id}>
                          <td><span className="glyph" style={{ background: ch?.color ?? "#333", marginRight: 6 }}>{ch?.glyph ?? "?"}</span><b>{ch?.name ?? j.channel}</b><div className="small">{j.dueAt ? new Date(j.dueAt).toLocaleString() : ""}</div></td>
                          <td style={{ maxWidth: 320 }}>{j.caption?.slice(0, 140) ?? "-"}</td>
                          <td><span className={`badge ${["simulated", "processed", "published", "accepted"].includes(j.status) ? "ok" : j.status === "failed" ? "err" : "warn"}`}>{j.status}</span>{j.error && <div className="small" style={{ color: "#ff9a9a" }}>{j.error}</div>}</td>
                          <td className="small">{j.externalId ?? "-"}</td>
                          <td>
                            <div className="row">
                              {["queued", "scheduled"].includes(j.status) && <button onClick={() => queueAction(j.id, "cancel")}>Cancel</button>}
                              {j.status === "failed" && !(j.channel === "youtube" && !youtubeAllowed) && <button onClick={() => queueAction(j.id, "retry")}>Retry</button>}
                              <button className="quiet" onClick={() => setExpandedJob(expandedJob === j.id ? null : j.id)}>Details</button>
                            </div>
                            {expandedJob === j.id && (j.events ?? []).map((ev, i) => <div key={i} className="small">{new Date(ev.at).toLocaleString()} · {ev.message}</div>)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "accounts" && (
        <div>
          <div className="card">
            <div className="card-head" style={{ flexWrap: "wrap", alignItems: "flex-start" }}>
              <div>
                <h2 style={{ fontSize: 22 }}>Connected accounts</h2>
                <p className="small" style={{ marginTop: 4 }}>Choose the exact destination for each network.</p>
              </div>
              <div className="row">
                <button onClick={() => { void loadState(); }}><RefreshCw className="inline w-3.5 h-3.5 mr-1" />Refresh</button>
                <button onClick={() => setTab("compose")}>Back to Compose</button>
              </div>
            </div>

            {!state.livePublish && (
              <div className="banner info" role="status">
                Simulation mode: no provider requests leave this environment. Connect a simulated destination below for local testing, or configure provider apps for real OAuth connections.
              </div>
            )}

            <div className="subtabs" role="tablist" aria-label="Connected accounts views">
              <button type="button" role="tab" aria-selected={accountView === "accounts"} className={`subtab ${accountView === "accounts" ? "on" : ""}`} onClick={() => setAccountView("accounts")}>Accounts</button>
              <button type="button" role="tab" aria-selected={accountView === "handles"} className={`subtab ${accountView === "handles" ? "on" : ""}`} onClick={() => setAccountView("handles")}>Social handles</button>
            </div>

            {accountView === "accounts" && (
              <>
                <div className="acct-grid">
                  {PROVIDERS.map(p => {
                    const ch = RELAY_CHANNELS[p]!;
                    const acct = state.accounts[p];
                    const cfg = state.providerConfig[p];
                    const authorized = !!acct && acct.mode !== "simulation";
                    const isSim = acct?.mode === "simulation";
                    if (p === "youtube" && !youtubeAllowed) {
                      return (
                        <div key={p} className="acct-card" data-testid={`relay-account-card-${p}`}>
                          <div className="acct-head">
                            <span className="glyph" style={{ background: ch.color }}>{ch.glyph}</span>
                            <div className="acct-title">{ch.name}</div>
                            <span className="badge">Coming soon</span>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={p} className="acct-card" data-testid={`relay-account-card-${p}`}>
                        <div className="acct-head">
                          <span className="glyph" style={{ background: ch.color }}>{ch.glyph}</span>
                          <div className="acct-title">{ch.name}</div>
                          <span className={`badge ${authorized ? "ok" : cfg?.configured ? "warn" : ""}`}>
                            {authorized ? "Authorized" : cfg?.configured ? "Not connected" : "Not connected"}
                          </span>
                        </div>
                        <div className="acct-dest">{ch.destination}</div>
                        <div>
                          {authorized ? (
                            <>
                              <div className="acct-name">{acct.name}</div>
                              <div className="acct-meta">{isSim ? "Simulation destination" : (acct.kind ?? ch.destination)}{acct.kind && isSim ? ` · ${acct.kind}` : ""}</div>
                              {lastConnected?.provider === p && <div className="acct-success" data-testid={`relay-account-success-${p}`}>{lastConnected.reconnect ? "Reconnected" : "Connected"} at {lastConnected.at}</div>}
                            </>
                          ) : (
                            <>
                              <div className="acct-name muted">No destination selected</div>
                              <div className="acct-meta">{cfg?.configured ? "Connect your account to publish to this network." : "Connect a local simulation destination, or configure provider app credentials for live connections."}</div>
                            </>
                          )}
                        </div>
                        <div className="acct-actions">
                          {authorized ? (
                            confirmDisconnect === p ? (
                              <>
                                <button className="primary" onClick={() => { setConfirmDisconnect(null); void disconnect(p); }}>Confirm disconnect</button>
                                <button onClick={() => setConfirmDisconnect(null)}>Cancel</button>
                              </>
                            ) : (
                              <>
                                <button className="primary" disabled={connecting === p} onClick={() => reconnectAccount(p)}>{connecting === p ? "Reconnecting..." : "Reconnect your account"}</button>
                                <button onClick={() => setConfirmDisconnect(p)}>Disconnect</button>
                              </>
                            )
                          ) : cfg?.configured ? (
                            <button className="primary" onClick={() => startOAuth(p)}>Connect your account</button>
                          ) : (
                            <button className="primary" disabled={connecting === p} onClick={() => setSimConnect({ provider: p, reconnect: false })}>{connecting === p ? "Connecting..." : `Connect ${ch.name}`}</button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <p className="small" style={{ marginTop: 10, opacity: 0.75 }}>TikTok and X are coming soon.</p>
                <p className="small" style={{ marginTop: 12 }}>Tokens are stored encrypted and never displayed. Reconnect if a provider session has expired.</p>
              </>
            )}

            {accountView === "handles" && (
              <div>
                <div className="card-head">
                  <div><h3 style={{ fontSize: 15 }}>Your social handles</h3><p className="small">Reference only - handles do not grant publishing authorization.</p></div>
                  {!handleEdit ? <button onClick={() => setHandleEdit({ ...handles })}>Edit social handles</button> : (
                    <div className="row"><button onClick={() => setHandleEdit(null)}>Cancel</button><button className="primary" onClick={saveHandles}>Save handles</button></div>
                  )}
                </div>
                <div className="stats">
                  {(youtubeAllowed ? ["linkedin", "instagram", "facebook", "youtube"] : ["linkedin", "instagram", "facebook"]).map(p => (
                    <div key={p} className="stat">
                      <span className="small">{RELAY_CHANNELS[p]?.name ?? "X"}</span>
                      {handleEdit ? (
                        <input type="text" value={handleEdit[p] ?? ""} onChange={e => setHandleEdit({ ...handleEdit, [p]: e.target.value })} aria-label={`${p} handle`} />
                      ) : <div>{handles[p] || <span className="muted">-</span>}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {simConnect && (() => {
        const ch = RELAY_CHANNELS[simConnect.provider];
        const acct = state.accounts[simConnect.provider];
        const label = ch?.name ?? simConnect.provider;
        return (
          <div className="dialog-back" role="dialog" aria-modal="true" aria-label={`${simConnect.reconnect ? "Reconnect" : "Connect"} ${label}`}>
            <div className="dialog oauth-dialog">
              <div className="card-head" style={{ alignItems: "flex-start" }}>
                <div>
                  <h2>{simConnect.reconnect ? `Reconnect ${label}` : `Connect ${label}`}</h2>
                  <p className="small" style={{ marginTop: 4 }}>Authorize this destination for the project.</p>
                </div>
                <button className="quiet" onClick={() => setSimConnect(null)}>Close</button>
              </div>
              <div className="review-dest" style={{ alignItems: "center" }}>
                <span className="glyph lg" style={{ background: ch?.color ?? "#333" }}>{ch?.glyph ?? "?"}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div><b>{label}</b> · {ch?.destination}</div>
                  <div className="small">{acct ? `Currently ${acct.name}` : "Project destination will be linked"}</div>
                </div>
                <span className="badge warn">Simulation OAuth</span>
              </div>
              <p className="oauth-note">No provider request leaves GrowthForge in simulation mode. The destination is linked locally and marked as a simulation account; real OAuth is used automatically once provider credentials are configured.</p>
              <div className="actions">
                <button className="primary" disabled={connecting === simConnect.provider} onClick={() => simulateConnect(simConnect.provider, simConnect.reconnect)} data-testid="relay-oauth-authorize">
                  {connecting === simConnect.provider ? "Authorizing..." : simConnect.reconnect ? "Authorize reconnect" : "Authorize connection"}
                </button>
                <button onClick={() => setSimConnect(null)}>Cancel</button>
              </div>
            </div>
          </div>
        );
      })()}

      {libraryOpen && (
        <div className="dialog-back" role="dialog" aria-modal="true" aria-label="Asset Library" onClick={() => { if (!libraryBusy) setLibraryOpen(false); }}>
          <div className="dialog" style={{ maxWidth: 780 }} onClick={e => e.stopPropagation()}>
            <div className="card-head" style={{ alignItems: "flex-start" }}>
              <div>
                <h2>Asset Library</h2>
                <p className="small" style={{ marginTop: 4 }}>Choose an image or video already in this project.</p>
              </div>
              <button className="quiet" onClick={() => setLibraryOpen(false)} disabled={!!libraryBusy}>Close</button>
            </div>
            {libraryError && <p className="small" style={{ color: "#ff9a9a", marginTop: 8 }}>{libraryError}</p>}
            {libraryLoading && <div className="row" style={{ justifyContent: "center", padding: 24 }}><Loader2 className="w-5 h-5 animate-spin" /><span className="small">Loading Asset Library...</span></div>}
            {!libraryLoading && libraryItems && libraryItems.length === 0 && <p className="small" style={{ marginTop: 12 }}>No images or videos in the Asset Library yet.</p>}
            {!libraryLoading && libraryItems && libraryItems.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(160px,1fr))", gap: 12, marginTop: 12, maxHeight: "55vh", overflowY: "auto" }}>
                {libraryItems.map(item => {
                  const key = `${item.sourceModule}-${item.id}`;
                  const busy = libraryBusy === key;
                  return (
                    <div key={key} style={{ border: "1px solid var(--line)", borderRadius: 10, background: "var(--panel)", overflow: "hidden", display: "flex", flexDirection: "column" }}>
                      <div style={{ aspectRatio: "16 / 10", background: "#0b1216", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
                        {item.previewUrl ? <img src={item.previewUrl} alt={item.title} style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <span className="small">No preview</span>}
                      </div>
                      <div style={{ padding: 8, display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
                        <div className="small" style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.title}>{item.title}</div>
                        <div className="small" style={{ opacity: 0.75 }}>{item.label} · {item.category}</div>
                        <button type="button" className="primary" style={{ marginTop: "auto" }} disabled={!!libraryBusy} onClick={() => void attachFromLibrary(item)} data-testid={`relay-library-item-${key}`}>
                          {busy ? "Attaching..." : "Attach"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {reviewOpen && (
        <div className="dialog-back" role="dialog" aria-modal="true" aria-label="Review publication">
          <div className="dialog">
            <div className="card-head" style={{ alignItems: "flex-start" }}>
              <div>
                <h2>{state.livePublish ? "Review live publication" : "Review publication"}</h2>
                <p className="small" style={{ marginTop: 4 }}>
                  {state.livePublish
                    ? "Publish now. Real content will be sent to the accounts below."
                    : "Simulation mode. Confirming creates simulated queue entries; nothing will be posted to any social network."}
                </p>
              </div>
              <button className="quiet" onClick={() => { setReviewOpen(false); setConfirmChecked(false); }}>Close</button>
            </div>
            <div>
              {checks.map(c => {
                const ch = RELAY_CHANNELS[c.id];
                const acct = state.accounts[c.id];
                const ready = c.errors.length === 0;
                const cap = ((draft.variants[c.id]?.caption as string | undefined) ?? draft.caption ?? "").trim();
                return (
                  <div key={c.id} className="review-dest">
                    <span className="glyph" style={{ background: ch?.color ?? "#333" }}>{ch?.glyph ?? "?"}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div><b>{ch?.name ?? c.id} · {acct?.name ?? `${ch?.name ?? c.id} (not connected)`}</b></div>
                      <div className="small">{kind}{asset?.name ? ` · ${asset.name}` : ""}{asset ? ` · ${mediaMeta}` : ""}</div>
                      <div className="review-caption">{cap ? (cap.length > 220 ? `${cap.slice(0, 220)}...` : cap) : "No caption"}</div>
                      {!ready && c.errors.map((e, i) => <div key={i} className="small" style={{ color: "#ff9a9a", marginTop: 4 }}>{e}</div>)}
                    </div>
                    <span className={`badge ${ready ? "ok" : "err"}`}>{ready ? "Ready" : "Blocked"}</span>
                  </div>
                );
              })}
            </div>
            {scheduleOn && scheduledAt && <p className="small" style={{ marginTop: 10 }}>Scheduled for {new Date(scheduledAt).toLocaleString()}</p>}
            <label className="check" style={{ marginTop: 12 }}>
              <input type="checkbox" checked={confirmChecked} onChange={e => setConfirmChecked(e.target.checked)} data-testid="relay-review-confirm" />
              {state.livePublish
                ? "I authorize these exact real posts, including TikTok consent if selected."
                : "I confirm these destinations and content for simulated publication."}
            </label>
            <div className="actions">
              <button className="primary" onClick={publish} disabled={busy === "publish" || !confirmChecked || checks.some(c => c.errors.length > 0)} data-testid="relay-review-authorize">
                {busy === "publish" ? "Queueing..." : state.livePublish ? "Authorize real publication" : (scheduleOn && scheduledAt ? "Confirm & schedule" : "Confirm simulated publication")}
              </button>
              <button onClick={() => { setReviewOpen(false); setConfirmChecked(false); }}>Close</button>
            </div>
          </div>
        </div>
      )}

      <GenerateModal
        projectId={projectId}
        isOpen={genOpen}
        onClose={() => setGenOpen(false)}
        title="Generate Social Posts"
        subtitle={`Creating content for ${genPlatforms.join(", ")}`}
        defaultWebsiteUrl={(project as { websiteUrl?: string } | undefined)?.websiteUrl ?? ""}
        detectedLocale={((project as { outputLanguage?: string | null; detectedLocale?: string } | undefined)?.outputLanguage ?? (project as { detectedLocale?: string } | undefined)?.detectedLocale) ?? undefined}
        instructionsPlaceholder={`Examples:\n* Generate LinkedIn thought leadership\n* Create viral TikTok hooks\n* Focus on product launches\n* Target startup founders`}
        processingSteps={SOCIAL_STEPS}
        onSubmit={handleGenerateSubmit}
        ctaLabel="Generate Posts"
      />
    </div>
  );
}
