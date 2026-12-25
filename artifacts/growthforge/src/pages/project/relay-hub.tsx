import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type ChangeEvent } from "react";
import { useParams, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListSocialPosts, useGenerateSocialPosts, useGetContentCalendar, useGetProject,
  getListSocialPostsQueryKey,
} from "@workspace/api-client-react";
import { Loader2, Zap, Copy, Check, Download, RefreshCw, CalendarIcon, AlertCircle } from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";

const RELAY_CHANNELS: Record<string, { name: string; glyph: string; color: string; kinds: string[]; max: number; destination: string }> = {
  linkedin: { name: "LinkedIn", glyph: "in", color: "#0a66c2", kinds: ["text", "image", "video"], max: 3000, destination: "Member or company feed" },
  instagram: { name: "Instagram", glyph: "IG", color: "#d54b83", kinds: ["image", "video"], max: 2200, destination: "Photo feed / Reel" },
  tiktok: { name: "TikTok", glyph: "TT", color: "#172028", kinds: ["image", "video"], max: 2200, destination: "Photo post / video" },
  facebook: { name: "Facebook", glyph: "f", color: "#1877f2", kinds: ["text", "image", "video"], max: 63206, destination: "Business Page" },
  youtube: { name: "YouTube", glyph: "YT", color: "#e33442", kinds: ["video"], max: 5000, destination: "Channel video / Short" },
};
const PROVIDERS = ["linkedin", "instagram", "tiktok", "facebook", "youtube"];
const SOCIAL_STEPS = ["Analyzing platform trends...", "Crafting platform-native hooks...", "Writing engaging captions...", "Adding hashtag strategy...", "Scheduling content calendar..."];

type Tab = "compose" | "posts" | "calendar" | "queue" | "accounts";
interface AssetMeta { id: string; name?: string; mime: string; kind: "image" | "video"; size: number; duration?: number; jpegCopy?: AssetMeta }
interface Draft { caption: string; variants: Record<string, Record<string, unknown>>; asset?: AssetMeta }
interface Account { id: string; name: string; mode?: string; kind?: string; pageId?: string }
interface ProviderCfg { configured: boolean; reason: string | null; loginMode?: string }
interface QueueJob { id: string; channel: string; status: string; caption: string; externalId: string | null; error: string | null; dueAt?: string; events?: Array<{ at: string; message: string }> }
interface Batch { id: string; key: string; createdAt: string; jobs: QueueJob[] }
interface RelayState {
  buildVersion: string; mode: string; livePublish: boolean; enabled: boolean;
  channels: typeof RELAY_CHANNELS; accounts: Record<string, Account>; draft: Draft | null; draftRevision: number;
  batches: Batch[]; assets: Record<string, AssetMeta>; providerConfig: Record<string, ProviderCfg>;
}
interface LegacyPost { id: number; platform: string; caption: string; hashtags?: string | null; cta?: string | null; status?: string; scheduledAt?: string | null }

const CSS = `
.rh{--bg:#071019;--surface:#0b1622;--panel:#0d1926;--raised:#111e2c;--line:#1c2b39;--text:#edf5ff;--muted:#8ba1b8;--soft:#61758c;--accent:#00e081;--accent-bg:#073c29;--warn:#e9b864;--radius:12px;color:var(--text);font-size:14px}
.rh *{box-sizing:border-box}
.rh button,.rh input,.rh textarea,.rh select{font:inherit}
.rh button{cursor:pointer;color:inherit;border:1px solid var(--line);border-radius:8px;background:var(--raised);font-weight:600;padding:9px 13px}
.rh button:hover{border-color:#385363}
.rh button:disabled{opacity:.46;cursor:default}
.rh button:focus-visible,.rh select:focus-visible,.rh textarea:focus-visible,.rh input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.rh .primary{background:var(--accent);border-color:var(--accent);color:#061d13;font-weight:750}
.rh .primary:hover{background:#25ed98;border-color:#25ed98}
.rh .quiet{background:transparent;border-color:transparent;color:var(--muted);padding:8px 10px}
.rh .quiet:hover{color:var(--text);border-color:var(--line)}
.rh .top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px;flex-wrap:wrap}
.rh h1{font-size:30px;letter-spacing:-1px;line-height:1.15;margin:0 0 4px}
.rh .sub{font-size:14px;color:var(--muted);margin:0}
.rh .tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:0 0 18px;overflow-x:auto}
.rh .tabs button{border:none;background:transparent;color:var(--muted);border-radius:6px 6px 0 0;padding:12px 15px 13px;white-space:nowrap;border-bottom:2px solid transparent;font-size:13px}
.rh .tabs button.selected{color:var(--accent);background:#0b261e;border-bottom-color:var(--accent)}
.rh .layout{display:grid;grid-template-columns:minmax(0,1.23fr) minmax(340px,1fr);gap:18px;align-items:start}
@media(max-width:1050px){.rh .layout{grid-template-columns:1fr}}
.rh .card{border:1px solid var(--line);background:var(--surface);border-radius:var(--radius);padding:18px;margin-bottom:16px}
.rh .card-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:14px}
.rh h2{font-size:17px;margin:0}
.rh h3{font-size:14px;margin:0 0 8px}
.rh .small{font-size:12px;color:var(--muted)}
.rh label{display:block;font-size:12px;color:var(--muted);margin:10px 0 5px;font-weight:600}
.rh textarea,.rh input[type=text],.rh input[type=datetime-local],.rh select{width:100%;background:var(--panel);border:1px solid var(--line);color:var(--text);border-radius:8px;padding:10px;font-size:13px}
.rh textarea{min-height:110px;resize:vertical}
.rh .chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:6px}
.rh .chip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:999px;padding:7px 12px;background:var(--panel);font-size:13px}
.rh .chip.on{border-color:var(--accent);background:var(--accent-bg);color:var(--text)}
.rh .glyph{width:22px;height:22px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:800;color:#fff}
.rh .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rh .spread{justify-content:space-between}
.rh .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
.rh .badge{font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}
.rh .badge.ok{color:var(--accent);border-color:#1f6b4d;background:#0b261e}
.rh .badge.warn{color:var(--warn);border-color:#5b4722;background:#201c15}
.rh .badge.err{color:#ff9a9a;border-color:#6b2b2b;background:#2a1515}
.rh .preview-phone{border:1px solid var(--line);border-radius:14px;background:var(--panel);padding:14px}
.rh .preview-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.rh .avatar{width:34px;height:34px;border-radius:50%;background:#102535;color:var(--accent);display:flex;align-items:center;justify-content:center;font-weight:800}
.rh .creative{border:1px solid var(--line);border-radius:10px;background:linear-gradient(135deg,#0f2233,#123a32);min-height:180px;display:flex;align-items:center;justify-content:center;margin:10px 0;overflow:hidden;position:relative}
.rh .creative img,.rh .creative video{max-width:100%;max-height:320px;display:block}
.rh .ready-row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}
.rh .post-card{border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:14px;margin-bottom:12px}
.rh .queue-table{width:100%;border-collapse:collapse;font-size:13px}
.rh .queue-table th{text-align:left;color:var(--soft);font-size:11px;text-transform:uppercase;letter-spacing:.08em;padding:8px 6px;border-bottom:1px solid var(--line)}
.rh .queue-table td{padding:10px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.rh .acct-row{display:flex;gap:12px;align-items:center;justify-content:space-between;border:1px solid var(--line);border-radius:10px;padding:13px;background:var(--panel);margin-bottom:10px;flex-wrap:wrap}
.rh .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:14px}
.rh .stat{border:1px solid var(--line);border-radius:10px;background:var(--panel);padding:12px}
.rh .stat b{font-size:22px;display:block}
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
  const [tab, setTab] = useState<Tab>("compose");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>(["linkedin"]);
  const [draft, setDraft] = useState<Draft>({ caption: "", variants: {} });
  const [draftRevision, setDraftRevision] = useState(0);
  const [draftDirty, setDraftDirty] = useState(false);
  const [customPlatform, setCustomPlatform] = useState("linkedin");
  const [previewPlatform, setPreviewPlatform] = useState("linkedin");
  const [scheduledAt, setScheduledAt] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [checks, setChecks] = useState<Array<{ id: string; errors: string[] }>>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [localPreview, setLocalPreview] = useState<string | null>(null);
  const [assetInfo, setAssetInfo] = useState<AssetMeta | null>(null);
  const [assetUploading, setAssetUploading] = useState(false);
  const [oauthSelection, setOauthSelection] = useState<{ provider: string; select: string; choices: Account[] } | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const [genPlatforms, setGenPlatforms] = useState<string[]>(["linkedin", "instagram", "facebook"]);
  const [handles, setHandles] = useState<Record<string, string>>({});
  const [handleEdit, setHandleEdit] = useState<Record<string, string> | null>(null);
  const [expandedBatch, setExpandedBatch] = useState<string | null>(null);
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

  const loadState = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/relay/state`, { credentials: "include" });
      if (res.status === 404 || res.status === 403) { setFlagState("off"); return; }
      if (res.status === 401) { setFlagState("off"); return; }
      if (!res.ok) { setFlagState("off"); return; }
      const s = await res.json() as RelayState;
      setState(s);
      setFlagState("on");
      if (!loadedRef.current) {
        loadedRef.current = true;
        if (s.draft) { setDraft(s.draft); }
        setDraftRevision(s.draftRevision);
        const connected = PROVIDERS.filter(p => s.accounts[p]);
        const initial = connected.length ? connected.slice(0, 1) : ["linkedin"];
        setSelected(initial);
        setCustomPlatform(initial[0]!);
        setPreviewPlatform(initial[0]!);
      }
    } catch {
      setFlagState("off");
    }
  }, [projectId]);

  useEffect(() => { void loadState(); }, [loadState]);

  // Handle OAuth return params (?oauth=select|ready|failed&provider=...&select=...)
  useEffect(() => {
    if (flagState !== "on") return;
    const sp = new URLSearchParams(search);
    const oauth = sp.get("oauth");
    const provider = sp.get("provider") ?? "";
    if (!oauth) return;
    if (oauth === "ready") { setNotice(`${RELAY_CHANNELS[provider]?.name ?? provider} connected.`); setTab("accounts"); void loadState(); }
    else if (oauth === "failed") { setError(`Connection failed (${sp.get("reason") ?? "unknown"}). Try again from Connected accounts.`); setTab("accounts"); }
    else if (oauth === "select") {
      const select = sp.get("select") ?? "";
      setTab("accounts");
      api("/oauth/choices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: provider, select }) })
        .then((r: { choices: Account[] }) => setOauthSelection({ provider, select, choices: r.choices }))
        .catch((e: Error) => setError(e.message));
    }
    window.history.replaceState({}, "", window.location.pathname);
  }, [flagState, search, api, loadState]);

  // Load existing social handles (reference only — handles do not grant authorization)
  useEffect(() => {
    if (!projectId) return;
    fetch(`/api/projects/${projectId}/social-handles`, { credentials: "include" })
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (j?.handles) setHandles(j.handles as Record<string, string>); })
      .catch(() => undefined);
  }, [projectId]);

  // Preview media: local object URL for fresh uploads, authenticated blob for persisted assets
  useEffect(() => {
    if (localPreview) { setPreviewUrl(localPreview); return; }
    const assetId = draft.asset?.id;
    if (!assetId) { setPreviewUrl(null); return; }
    let url: string | null = null;
    let cancelled = false;
    fetch(`/api/projects/${projectId}/relay/assets/${assetId}`, { credentials: "include" })
      .then(r => r.ok ? r.blob() : null)
      .then(blob => { if (!cancelled && blob) { url = URL.createObjectURL(blob); setPreviewUrl(url); } })
      .catch(() => undefined);
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [projectId, draft.asset?.id, localPreview]);

  const asset = assetInfo ?? draft.asset ?? null;
  const kind = asset?.kind ?? "text";
  const channelForPreview = RELAY_CHANNELS[previewPlatform] ?? RELAY_CHANNELS.linkedin!;
  const captionForPreview = ((draft.variants[previewPlatform]?.caption as string | undefined) ?? draft.caption) || "";

  if (flagState === "loading") return <div className="flex items-center justify-center py-24 text-sm text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin mr-2" /> Loading Social Media Hub…</div>;
  if (flagState === "off" || !state) return <>{legacy}</>;

  const account = state.accounts[previewPlatform];
  const setVariant = (platform: string, patch: Record<string, unknown>) => {
    setDraftDirty(true);
    setDraft(d => ({ ...d, variants: { ...d.variants, [platform]: { ...(d.variants[platform] ?? {}), ...patch } } }));
  };
  const setCaption = (v: string) => { setDraftDirty(true); setDraft(d => ({ ...d, caption: v })); };
  const toggleDestination = (p: string) => {
    setDraftDirty(true);
    setSelected(sel => {
      const next = sel.includes(p) ? sel.filter(x => x !== p) : [...sel, p];
      if (next.length && !next.includes(customPlatform)) setCustomPlatform(next[0]!);
      if (next.length && !next.includes(previewPlatform)) setPreviewPlatform(next[0]!);
      return next;
    });
  };

  const uploadAsset = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAssetUploading(true); setError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/relay/asset?name=${encodeURIComponent(file.name)}`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/octet-stream" }, body: file,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "Upload failed");
      const meta = body as AssetMeta;
      const local = URL.createObjectURL(file);
      setLocalPreview(local);
      setAssetInfo(meta);
      setDraftDirty(true);
      setDraft(d => ({ ...d, asset: meta }));
      setNotice(`Attached ${meta.name ?? file.name} (${meta.mime}).`);
    } catch (err) { setError(err instanceof Error ? err.message : "Upload failed"); }
    finally { setAssetUploading(false); if (fileRef.current) fileRef.current.value = ""; }
  };
  const removeAsset = () => { setLocalPreview(null); setAssetInfo(null); setPreviewUrl(null); setDraftDirty(true); setDraft(d => { const { asset: _drop, ...rest } = d; return rest; }); };

  const saveDraft = async () => {
    setBusy("save"); setError(null);
    try {
      const saved = await api("/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
      const s = saved as Draft & { draftRevision: number };
      setDraftRevision(s.draftRevision); setDraft(s); setDraftDirty(false);
      setNotice("Draft saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save draft"); }
    finally { setBusy(null); }
  };

  const runCheck = async (): Promise<Array<{ id: string; errors: string[] }>> => {
    const result = await api("/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ draft, channels: selected }) }) as Array<{ id: string; errors: string[] }>;
    setChecks(result);
    return result;
  };

  const openReview = async () => {
    setError(null);
    try {
      const result = await runCheck();
      if (!result.length) throw new Error("Select at least one destination.");
      setReviewOpen(true);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not check readiness"); }
  };

  const publish = async () => {
    setBusy("publish"); setError(null);
    try {
      const result = await api("/publish", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draft, channels: selected, key: crypto.randomUUID(), confirmed: true, draftRevision, at: scheduledAt ? new Date(scheduledAt).toISOString() : undefined }),
      }) as Batch;
      setReviewOpen(false);
      setNotice(scheduledAt ? "Scheduled in the publishing queue (simulation mode)." : `Simulated publication created for ${result.jobs.length} destination(s).`);
      setDraft({ caption: "", variants: {} }); setAssetInfo(null); setLocalPreview(null); setDraftDirty(false); setScheduledAt("");
      setTab("queue");
      void loadState();
    } catch (err) { setError(err instanceof Error ? err.message : "Publish failed"); }
    finally { setBusy(null); }
  };

  const clearDraft = async () => {
    if (!window.confirm("Clear the current draft?")) return;
    try {
      const empty = { caption: "", variants: {} };
      const saved = await api("/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(empty) }) as Draft & { draftRevision: number };
      setDraft(empty); setDraftRevision(saved.draftRevision); setAssetInfo(null); setLocalPreview(null); setDraftDirty(false);
      setNotice("Draft cleared.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not clear draft"); }
  };

  const openInCompose = (post: LegacyPost) => {
    const platform = post.platform?.toLowerCase();
    const inRelay = PROVIDERS.includes(platform);
    const caption = [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");
    setDraft(d => ({ ...d, caption }));
    setDraftDirty(true);
    setSelected(inRelay ? [platform] : []);
    if (inRelay) { setCustomPlatform(platform); setPreviewPlatform(platform); }
    setTab("compose");
    setNotice(inRelay ? "Draft loaded into Compose — review and confirm before publishing." : "X is manual sharing only — copy or download the post; it cannot be published directly.");
  };

  const queueAction = async (id: string, action: "retry" | "cancel") => {
    setError(null);
    try { await api(`/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: Number(id) }) }); void loadState(); }
    catch (err) { setError(err instanceof Error ? err.message : "Queue action failed"); }
  };

  const startOAuth = async (provider: string) => {
    setError(null);
    try {
      const r = await api("/oauth/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: provider }) }) as { url: string };
      window.location.href = r.url;
    } catch (err) { setError(err instanceof Error ? err.message : "Could not start connection"); }
  };
  const finishSelect = async (accountId: string) => {
    if (!oauthSelection) return;
    try {
      await api("/oauth/select", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: oauthSelection.provider, accountId, select: oauthSelection.select }) });
      setOauthSelection(null); setNotice("Destination connected."); void loadState();
    } catch (err) { setError(err instanceof Error ? err.message : "Could not select destination"); }
  };
  const disconnect = async (provider: string) => {
    if (!window.confirm(`Disconnect ${RELAY_CHANNELS[provider]?.name} from this project?`)) return;
    try { await api("/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: provider }) }); setNotice("Disconnected."); void loadState(); }
    catch (err) { setError(err instanceof Error ? err.message : "Disconnect failed"); }
  };
  const saveHandles = async () => {
    if (!handleEdit) return;
    try {
      const r = await fetch(`/api/projects/${projectId}/social-handles`, { method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ handles: handleEdit }) });
      if (!r.ok) throw new Error("Could not save handles");
      setHandles(handleEdit); setHandleEdit(null); setNotice("Social handles saved.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save handles"); }
  };

  const allBatches = state.batches;
  const jobsFlat = allBatches.flatMap(b => b.jobs.map(j => ({ ...j, batchId: b.id, createdAt: b.createdAt })));
  const countStatus = (pred: (s: string) => boolean) => jobsFlat.filter(j => pred(j.status)).length;

  const openGenerate = (platforms: string[]) => { setGenPlatforms(platforms); setGenOpen(true); };
  const handleGenerateSubmit = (_url: string, _instructions: string, locale: string): Promise<void> => new Promise((resolve, reject) => {
    generatePosts.mutate({ id: projectId, data: { platforms: genPlatforms, targetLocale: locale || undefined } }, {
      onSuccess: () => { queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) }); setTab("posts"); resolve(); },
      onError: (e: unknown) => reject(e instanceof Error ? e : new Error("Generation failed")),
    });
  });

  const postList = (posts ?? []) as LegacyPost[];

  return (
    <div className="rh" data-testid="relay-social-hub">
      <style>{CSS}</style>
      <div className="top">
        <div>
          <h1>Social Media Hub</h1>
          <p className="sub">Create, customize and publish content across your connected social accounts.</p>
        </div>
        <div className="row">
          <span className="badge warn">SIMULATION MODE · Relay {state.buildVersion}</span>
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
          <div>
            <div className="card">
              <div className="card-head">
                <h2>Create a post</h2>
                <button className="quiet" onClick={() => setTab("posts")}>Use generated post ↗</button>
              </div>
              <div className="card-head"><h3>Destinations</h3><button className="quiet" onClick={() => setTab("accounts")}>Manage accounts</button></div>
              <div className="chips">
                {PROVIDERS.map(p => {
                  const ch = RELAY_CHANNELS[p]!;
                  const on = selected.includes(p);
                  const connected = !!state.accounts[p];
                  return (
                    <button key={p} type="button" className={`chip ${on ? "on" : ""}`} aria-pressed={on} onClick={() => toggleDestination(p)}>
                      <span className="glyph" style={{ background: ch.color }}>{ch.glyph}</span>
                      <span>{ch.name}</span>
                      {connected ? <span title="Connected" style={{ color: "var(--accent)" }}>●</span> : <span className="small">not connected</span>}
                    </button>
                  );
                })}
              </div>
              <p className="small">{selected.length} destination{selected.length === 1 ? "" : "s"} selected · X remains manual sharing only.</p>

              <label htmlFor="rh-caption">Caption</label>
              <textarea id="rh-caption" value={draft.caption} maxLength={64000} onChange={e => setCaption(e.target.value)} placeholder="Write a caption shared across your selected platforms…" />
              <div className="row spread"><span className="small">{draft.caption.length} characters</span><span className="small">Captions are validated per destination before publishing.</span></div>

              <label>Media</label>
              <div className="row">
                <input ref={fileRef} type="file" accept="image/*,video/mp4,video/quicktime,video/webm" onChange={uploadAsset} disabled={assetUploading} aria-label="Upload media" />
                {assetUploading && <Loader2 className="w-4 h-4 animate-spin" />}
                {asset && <button type="button" onClick={removeAsset}>Remove</button>}
              </div>
              {asset && <p className="small">{asset.name ?? asset.id} · {asset.mime} · {Math.round(asset.size / 1024)} KB · <span className="badge">{asset.kind}</span></p>}
              <p className="small">You can add a compatible JPEG copy when the provider requires it.</p>

              <div className="card-head" style={{ marginTop: 14 }}><h3>Customize for platforms</h3></div>
              <div className="chips" role="tablist" aria-label="Platform customization">
                {selected.map(p => <button key={p} type="button" role="tab" aria-selected={customPlatform === p} className={`chip ${customPlatform === p ? "on" : ""}`} onClick={() => setCustomPlatform(p)}>{RELAY_CHANNELS[p]!.name}</button>)}
              </div>
              {selected.includes(customPlatform) ? (
                <div>
                  <p className="small">Destination: {RELAY_CHANNELS[customPlatform]!.destination} · limit {RELAY_CHANNELS[customPlatform]!.max.toLocaleString()} chars</p>
                  <label htmlFor={`rh-${customPlatform}-caption`}>{RELAY_CHANNELS[customPlatform]!.name} caption</label>
                  <textarea
                    id={`rh-${customPlatform}-caption`}
                    value={(draft.variants[customPlatform]?.caption as string | undefined) ?? ""}
                    placeholder="Using the shared caption."
                    onChange={e => setVariant(customPlatform, { caption: e.target.value || undefined })}
                  />
                  {customPlatform === "linkedin" && kind === "video" && (
                    <><label htmlFor="rh-li-title">LinkedIn video title (max 100)</label><input id="rh-li-title" type="text" maxLength={100} value={(draft.variants.linkedin?.title as string | undefined) ?? ""} onChange={e => setVariant("linkedin", { title: e.target.value || undefined })} /></>
                  )}
                  {customPlatform === "youtube" && (
                    <>
                      <label htmlFor="rh-yt-title">YouTube title (required, max 100)</label>
                      <input id="rh-yt-title" type="text" maxLength={100} value={(draft.variants.youtube?.title as string | undefined) ?? ""} onChange={e => setVariant("youtube", { title: e.target.value })} />
                      <label htmlFor="rh-yt-privacy">Visibility</label>
                      <select id="rh-yt-privacy" value={(draft.variants.youtube?.privacy as string | undefined) ?? "private"} onChange={e => setVariant("youtube", { privacy: e.target.value })}>
                        <option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option>
                      </select>
                      <div className="row" style={{ marginTop: 8 }}>
                        <label style={{ margin: 0 }}><input type="checkbox" checked={draft.variants.youtube?.madeForKids === true} onChange={e => setVariant("youtube", { madeForKids: e.target.checked })} /> Made for kids</label>
                        <label style={{ margin: 0 }}><input type="checkbox" checked={draft.variants.youtube?.synthetic === true} onChange={e => setVariant("youtube", { synthetic: e.target.checked })} /> Altered / synthetic content</label>
                      </div>
                    </>
                  )}
                  {customPlatform === "tiktok" && (
                    <>
                      <label htmlFor="rh-tt-privacy">TikTok visibility</label>
                      <select id="rh-tt-privacy" value={(draft.variants.tiktok?.privacy as string | undefined) ?? "SELF_ONLY"} onChange={e => setVariant("tiktok", { privacy: e.target.value })}>
                        <option value="SELF_ONLY">Private (only me)</option>
                        <option value="PUBLIC_TO_EVERYONE">Public</option>
                        <option value="MUTUAL_FOLLOW_FRIENDS">Friends</option>
                        <option value="FOLLOWER_OF_CREATOR">Followers</option>
                      </select>
                      <div className="row" style={{ marginTop: 8 }}>
                        <label style={{ margin: 0 }}><input type="checkbox" checked={!!(draft.variants.tiktok?.disclosure as { confirmed?: boolean } | undefined)?.confirmed} onChange={e => setVariant("tiktok", { disclosure: { ...((draft.variants.tiktok?.disclosure as object | undefined) ?? {}), confirmed: e.target.checked } })} /> Confirm disclosure choices</label>
                      </div>
                      <p className="small">TikTok requires refreshed creator settings and consent before a real post.</p>
                    </>
                  )}
                </div>
              ) : <p className="small">Select a destination to customize its caption.</p>}

              <div className="card-head" style={{ marginTop: 14 }}><h3>Timing</h3></div>
              <label htmlFor="rh-schedule">Schedule for later (optional)</label>
              <input id="rh-schedule" type="datetime-local" value={scheduledAt} onChange={e => { setScheduledAt(e.target.value); setDraftDirty(true); }} />
              <div className="actions">
                <button onClick={clearDraft}>Clear draft</button>
                <button onClick={saveDraft} disabled={busy === "save"}>{busy === "save" ? "Saving…" : "Save draft"}</button>
                <button className="primary" onClick={openReview} disabled={!selected.length}>Review post</button>
              </div>
              {draftDirty && <p className="small">Unsaved changes · revision {draftRevision}</p>}
            </div>
          </div>

          <div>
            <div className="card">
              <div className="card-head"><h2>Post preview</h2><span className="badge">Stable preview</span></div>
              <div className="chips">
                {selected.map(p => <button key={p} type="button" className={`chip ${previewPlatform === p ? "on" : ""}`} onClick={() => setPreviewPlatform(p)}>{RELAY_CHANNELS[p]!.name}</button>)}
              </div>
              <div className="preview-phone">
                <div className="preview-head">
                  <div className="avatar">GF</div>
                  <div>
                    <b>{account?.name ?? `${channelForPreview.name} (not connected)`}</b>
                    <div className="small">{channelForPreview.destination}</div>
                  </div>
                  <span className="badge" style={{ marginLeft: "auto", background: channelForPreview.color, color: "#fff", borderColor: "transparent" }}>{channelForPreview.glyph}</span>
                </div>
                <div style={{ whiteSpace: "pre-wrap" }}>{captionForPreview || <span className="muted">Your caption preview will appear here.</span>}</div>
                {previewUrl ? (
                  <div className="creative">
                    {asset?.kind === "video" ? <video src={previewUrl} controls muted playsInline /> : <img src={previewUrl} alt="Attached media preview" />}
                  </div>
                ) : <div className="creative"><span className="muted">No media attached</span></div>}
                <div className="row spread"><span className="small">{captionForPreview.length} / {channelForPreview.max}</span><span className="small">{asset ? "Caption + media" : "Caption only"}</span></div>
              </div>
            </div>

            <div className="card">
              <div className="card-head"><h2>Readiness check</h2><button className="quiet" onClick={() => { void runCheck().catch((e: Error) => setError(e.message)); }}><RefreshCw className="inline w-3.5 h-3.5 mr-1" />Check</button></div>
              {checks.length === 0 && <p className="small">Run a readiness check or open Review to validate each destination.</p>}
              {checks.map(c => (
                <div key={c.id} className="ready-row">
                  <span className="glyph" style={{ background: RELAY_CHANNELS[c.id]?.color ?? "#333" }}>{RELAY_CHANNELS[c.id]?.glyph ?? "?"}</span>
                  <div style={{ flex: 1 }}>
                    <b>{RELAY_CHANNELS[c.id]?.name ?? c.id}</b>
                    {c.errors.length === 0 ? <div className="small">Supported content for {RELAY_CHANNELS[c.id]?.destination}.</div> : c.errors.map((e, i) => <div key={i} className="small" style={{ color: "#ff9a9a" }}>{e}</div>)}
                  </div>
                  <span className={`badge ${c.errors.length ? "err" : "ok"}`}>{c.errors.length ? "Needs attention" : "Ready"}</span>
                </div>
              ))}
              <p className="small" style={{ marginTop: 10 }}>Live publishing is disabled: Review creates a simulated queue entry only. Real provider posting requires enabled credentials and explicit activation.</p>
            </div>
          </div>
        </div>
      )}

      {tab === "posts" && (
        <div className="card">
          <div className="card-head">
            <div><h2>Generated &amp; saved posts</h2><p className="small">Keep your existing content. Open a draft in Compose to review and publish it.</p></div>
            <button className="primary" onClick={() => openGenerate(genPlatforms)}><Zap className="inline w-4 h-4 mr-1" />Generate Posts</button>
          </div>
          {postList.length === 0 && <p className="small">No generated posts yet. Use Generate Posts to create content for your selected platforms.</p>}
          {postList.map(post => {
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
                {isX && <p className="small">X has no direct publishing adapter in Relay v0.2.12 — copy or download the post and share it manually.</p>}
              </div>
            );
          })}
        </div>
      )}

      {tab === "calendar" && (
        <div className="card">
          <div className="card-head"><div><h2>Content Calendar</h2><p className="small">View draft and scheduled content without duplicate dispatch.</p></div><CalendarIcon className="w-4 h-4 text-muted-foreground" /></div>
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
            <div className="card-head"><div><h2>Publishing queue</h2><p className="small">Track the result of every destination independently. Simulation mode — nothing is posted externally.</p></div><button className="primary" onClick={() => setTab("compose")}>New post</button></div>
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
                          <td style={{ maxWidth: 320 }}>{j.caption?.slice(0, 140) ?? "—"}</td>
                          <td><span className={`badge ${["simulated", "processed", "published", "accepted"].includes(j.status) ? "ok" : j.status === "failed" ? "err" : "warn"}`}>{j.status}</span>{j.error && <div className="small" style={{ color: "#ff9a9a" }}>{j.error}</div>}</td>
                          <td className="small">{j.externalId ?? "—"}</td>
                          <td>
                            <div className="row">
                              {["queued", "scheduled"].includes(j.status) && <button onClick={() => queueAction(j.id, "cancel")}>Cancel</button>}
                              {j.status === "failed" && <button onClick={() => queueAction(j.id, "retry")}>Retry</button>}
                              <button className="quiet" onClick={() => setExpandedBatch(expandedBatch === j.id ? null : j.id)}>Details</button>
                            </div>
                            {expandedBatch === j.id && (j.events ?? []).map((ev, i) => <div key={i} className="small">{new Date(ev.at).toLocaleString()} · {ev.message}</div>)}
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
            <div className="card-head"><div><h2>Connected accounts</h2><p className="small">Select the exact authorized destination for this project. Tokens are stored encrypted and never shown.</p></div><button onClick={() => setTab("compose")}>Back to Compose</button></div>
            {PROVIDERS.map(p => {
              const ch = RELAY_CHANNELS[p]!;
              const acct = state.accounts[p];
              const cfg = state.providerConfig[p];
              return (
                <div key={p} className="acct-row">
                  <div className="row">
                    <span className="glyph" style={{ background: ch.color }}>{ch.glyph}</span>
                    <div>
                      <b>{ch.name}</b>
                      <div className="small">{acct ? `Authorized: ${acct.name}` : cfg?.configured ? "Not connected" : (cfg?.reason ?? "Provider app credentials not configured on this environment.")}</div>
                    </div>
                  </div>
                  <div className="row">
                    {acct ? (
                      <><span className="badge ok">Connected</span><button onClick={() => startOAuth(p)}>Reconnect</button><button onClick={() => disconnect(p)}>Disconnect</button></>
                    ) : cfg?.configured ? (
                      <button className="primary" onClick={() => startOAuth(p)}>Connect</button>
                    ) : <span className="badge">Unavailable</span>}
                  </div>
                </div>
              );
            })}
            <div className="acct-row">
              <div className="row"><span className="glyph" style={{ background: "#000" }}>X</span><div><b>X</b><div className="small">Manual sharing only — Relay v0.2.12 has no X API adapter. Use Copy post / Download PNG in Posts.</div></div></div>
              <span className="badge">Manual sharing</span>
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <div><h2>Your social handles</h2><p className="small">Reference only — handles do not grant publishing authorization.</p></div>
              {!handleEdit ? <button onClick={() => setHandleEdit({ ...handles })}>Edit social handles</button> : (
                <div className="row"><button onClick={() => setHandleEdit(null)}>Cancel</button><button className="primary" onClick={saveHandles}>Save</button></div>
              )}
            </div>
            <div className="stats">
              {["linkedin", "instagram", "tiktok", "x", "facebook", "youtube"].map(p => (
                <div key={p} className="stat">
                  <span className="small">{RELAY_CHANNELS[p]?.name ?? "X"}</span>
                  {handleEdit ? (
                    <input type="text" value={handleEdit[p] ?? ""} onChange={e => setHandleEdit({ ...handleEdit, [p]: e.target.value })} aria-label={`${p} handle`} />
                  ) : <div>{handles[p] || <span className="muted">—</span>}</div>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {reviewOpen && (
        <div className="dialog-back" role="dialog" aria-modal="true" aria-label="Review post">
          <div className="dialog">
            <div className="card-head"><h2>Review post</h2><button className="quiet" onClick={() => setReviewOpen(false)}>Close</button></div>
            <p className="small">Simulation mode: confirming creates a simulated queue entry. Nothing will be posted to any social network.</p>
            <div style={{ margin: "12px 0" }}>
              {checks.map(c => (
                <div key={c.id} className="ready-row">
                  <span className="glyph" style={{ background: RELAY_CHANNELS[c.id]?.color ?? "#333" }}>{RELAY_CHANNELS[c.id]?.glyph ?? "?"}</span>
                  <div style={{ flex: 1 }}><b>{RELAY_CHANNELS[c.id]?.name}</b>{c.errors.length > 0 && c.errors.map((e, i) => <div key={i} className="small" style={{ color: "#ff9a9a" }}>{e}</div>)}</div>
                  <span className={`badge ${c.errors.length ? "err" : "ok"}`}>{c.errors.length ? "Blocked" : "Ready"}</span>
                </div>
              ))}
            </div>
            {scheduledAt && <p className="small">Scheduled for {new Date(scheduledAt).toLocaleString()}</p>}
            <p className="small">I confirm the destinations, content and timing above.</p>
            <div className="actions">
              <button onClick={() => setReviewOpen(false)}>Back</button>
              <button className="primary" onClick={publish} disabled={busy === "publish" || checks.some(c => c.errors.length > 0)}>
                {busy === "publish" ? "Queueing…" : scheduledAt ? "Confirm & schedule" : "Confirm publication"}
              </button>
            </div>
          </div>
        </div>
      )}

      <GenerateModal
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
