import { useState, useEffect } from "react";
import { useParams, useLocation, useSearch } from "wouter";
import {
  useListSocialPosts,
  useGenerateSocialPosts,
  useUpdateSocialPost,
  useGetContentCalendar,
  useGetProject,
  useGetMetaConnection,
  usePublishSocialPost,
  useGetMetaPages,
  useSelectMetaPage,
  getSocialPostStats,
  getGetProjectQueryKey,
  getGetContentCalendarQueryKey,
  getGetMetaPagesQueryKey,
  getListSocialPostsQueryKey,
  getGetMetaConnectionQueryKey,
} from "@workspace/api-client-react";
import type { SocialPost } from "@workspace/api-client-react";
import { motion, AnimatePresence } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Share2, Zap, Calendar, Facebook, CheckCircle2, AlertCircle, Link2, Link2Off, Instagram, RefreshCw, ChevronRight, Heart, MessageCircle, Eye, Clock, AtSign, Copy, Check, Pencil, Download } from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useTrialUsage } from "@/hooks/use-trial-usage";
import { isTrialPlan } from "@/lib/plan-access";
import RelaySocialHub from "./relay-hub";

const platforms = ["linkedin", "instagram", "tiktok", "x", "facebook", "youtube"];

const platformColors: Record<string, { bg: string; text: string; border: string }> = {
  linkedin: { bg: "bg-blue-500/15", text: "text-blue-400", border: "border-blue-500/20" },
  instagram: { bg: "bg-pink-500/15", text: "text-pink-400", border: "border-pink-500/20" },
  tiktok: { bg: "bg-slate-500/15", text: "text-slate-300", border: "border-slate-500/20" },
  x: { bg: "bg-slate-600/15", text: "text-slate-400", border: "border-slate-600/20" },
  facebook: { bg: "bg-blue-600/15", text: "text-blue-300", border: "border-blue-600/20" },
  youtube: { bg: "bg-red-500/15", text: "text-red-400", border: "border-red-500/20" },
};

const SOCIAL_STEPS = [
  "Analyzing platform trends...",
  "Crafting platform-native hooks...",
  "Writing engaging captions...",
  "Adding hashtag strategy...",
  "Scheduling content calendar...",
];

interface Toast {
  id: number;
  type: "success" | "error";
  message: string;
}

interface PublishButtonsProps {
  postId: number;
  projectId: number;
  platform: string;
  status: string;
  publishedAt: string | null;
  externalPostId: string | null | undefined;
  hasMetaConnection: boolean;
  hasInstagram: boolean;
  hasImage: boolean;
  onPublished: (platform: string) => void;
  onError: (msg: string) => void;
}

function PublishButtons({
  postId, projectId, platform, status, publishedAt, hasMetaConnection, hasInstagram, hasImage, onPublished, onError,
}: PublishButtonsProps) {
  const publishPost = usePublishSocialPost();
  const queryClient = useQueryClient();

  const isMetaPlatform = platform === "facebook" || platform === "instagram";
  const isPublished = status === "published";

  if (!isMetaPlatform || !hasMetaConnection) return null;
  if (platform === "instagram" && !hasInstagram) return null;

  const handlePublish = (targetPlatform: "facebook" | "instagram") => {
    publishPost.mutate(
      { id: projectId, postId, data: { platform: targetPlatform } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
          onPublished(targetPlatform);
        },
        onError: () => onError(`Failed to publish to ${targetPlatform}. Check your Meta connection.`),
      }
    );
  };

  if (isPublished) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-emerald-400 font-medium">
        <CheckCircle2 className="h-3 w-3" />
        Published {publishedAt ? new Date(publishedAt).toLocaleDateString() : ""}
      </div>
    );
  }

  if (status === "publishing") {
    const retryPlatform = (platform === "instagram" ? "instagram" : "facebook") as "facebook" | "instagram";
    return (
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs text-amber-400">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Publishing...</span>
        </div>
        <button
          onClick={() => handlePublish(retryPlatform)}
          disabled={publishPost.isPending}
          className="text-xs font-bold text-amber-300 underline underline-offset-2 hover:text-amber-200 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {publishPost.isPending ? "Retrying..." : "click to retry"}
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 flex-wrap mt-3">
      {platform === "facebook" && (
        <button
          onClick={() => handlePublish("facebook")}
          disabled={publishPost.isPending}
          className="flex items-center gap-2 text-xs font-bold px-3.5 py-2 rounded-lg bg-blue-600/15 text-blue-300 border border-blue-600/25 hover:bg-blue-600/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {publishPost.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Facebook className="h-3.5 w-3.5" />}
          {publishPost.isPending ? "Publishing..." : "Publish to Facebook"}
        </button>
      )}
      {platform === "instagram" && hasInstagram && (
        <button
          onClick={() => handlePublish("instagram")}
          disabled={publishPost.isPending || !hasImage}
          title={!hasImage ? "Instagram publishing needs an image. Add an image to this post first." : undefined}
          className="flex items-center gap-2 text-xs font-bold px-3.5 py-2 rounded-lg bg-pink-500/15 text-pink-400 border border-pink-500/25 hover:bg-pink-500/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {publishPost.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Instagram className="h-3.5 w-3.5" />}
          {publishPost.isPending ? "Publishing..." : "Publish to Instagram"}
        </button>
      )}
      {platform === "instagram" && hasInstagram && !hasImage && (
        <span className="text-[10px] text-muted-foreground">Instagram publishing requires a post image.</span>
      )}
    </div>
  );
}

// ── Export actions ────────────────────────────────────────────────────────────
// No platform share hand-off. Instead the user downloads the creative as a true
// PNG and copies the post text (title + caption + hashtags + CTA) to paste
// straight into whichever platform they're posting on.

/** A short, human headline derived from the caption's first sentence. */
function derivePostTitle(post: SocialPost): string {
  const raw = (post.caption ?? "").trim();
  if (!raw) return `Post #${post.id}`;
  const firstSentence = raw.split(/(?<=[.!?])\s+/)[0] ?? raw.split("\n")[0] ?? raw;
  const cleaned = firstSentence.replace(/\s+/g, " ").trim();
  return cleaned.length > 95 ? `${cleaned.slice(0, 92).trimEnd()}...` : cleaned;
}

interface ExportActionsProps {
  post: SocialPost;
  projectId: number;
  onStatus: (message: string) => void;
  onError: (message: string) => void;
}

function ExportActions({ post, projectId, onStatus, onError }: ExportActionsProps) {
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);

  const title = derivePostTitle(post);
  const copyBody = [title, post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");

  const copyPost = async () => {
    try {
      await navigator.clipboard.writeText(copyBody);
      setCopied(true);
      onStatus("Post copied - paste it into your platform.");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onError("Could not copy - your browser blocked clipboard access.");
    }
  };

  const downloadPng = async () => {
    if (!post.imageUrl) { onError("This post has no image to download."); return; }
    setDownloading(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/social-posts/${post.id}/image`, { credentials: "include" });
      if (!response.ok) throw new Error("Could not load the post image.");
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("Could not decode the post image."));
          img.src = objectUrl;
        });
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth || 1080;
        canvas.height = img.naturalHeight || 1080;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Your browser could not prepare the image.");
        ctx.drawImage(img, 0, 0);
        const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!pngBlob) throw new Error("Could not convert the image to PNG.");
        const pngUrl = URL.createObjectURL(pngBlob);
        const a = document.createElement("a");
        a.href = pngUrl;
        a.download = `social-post-${post.id}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(pngUrl);
        onStatus("Image downloaded as PNG.");
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not download the image.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void downloadPng()}
        disabled={downloading || !post.imageUrl}
        title={!post.imageUrl ? "This post has no image" : "Download the image as a PNG"}
        className="flex items-center gap-2 text-xs font-bold px-3.5 py-2 rounded-lg bg-primary/15 text-primary border border-primary/25 hover:bg-primary/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        {downloading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
        {downloading ? "Preparing..." : "Download PNG"}
      </button>
      <button
        type="button"
        onClick={() => void copyPost()}
        className="flex items-center gap-2 text-xs font-bold px-3.5 py-2 rounded-lg bg-secondary text-foreground border border-border hover:bg-secondary/80 transition-colors"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
        {copied ? "Copied!" : "Copy post"}
      </button>
    </div>
  );
}

// ── Social Handles (stored in localStorage per project) ────────────────────────

type SocialHandles = Partial<Record<string, string>>;

function useSocialHandles(projectId: number) {
  const key = `gf_handles_${projectId}`;
  const [handles, setHandles] = useState<SocialHandles>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "{}") as SocialHandles; } catch { return {}; }
  });

  // Load the server-persisted copy on mount so handles survive logout/other
  // devices. localStorage remains a fast local cache + offline fallback.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const r = await fetch(`/api/projects/${projectId}/social-handles`, { credentials: "include" });
        if (!r.ok) return;
        const j = await r.json();
        if (active && j && typeof j.handles === "object") {
          setHandles(j.handles as SocialHandles);
          localStorage.setItem(key, JSON.stringify(j.handles));
        }
      } catch { /* offline - keep the cached copy */ }
    })();
    return () => { active = false; };
  }, [projectId, key]);

  const save = async (next: SocialHandles) => {
    setHandles(next);
    localStorage.setItem(key, JSON.stringify(next));
    try {
      await fetch(`/api/projects/${projectId}/social-handles`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handles: next }),
      });
    } catch { /* offline - localStorage still holds it */ }
  };
  return { handles, save };
}


function SocialHandlesPanel({ handles, save }: { handles: SocialHandles; save: (next: SocialHandles) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<SocialHandles>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const hasAny = platforms.some(p => handles[p]);

  const startEdit = () => { setDraft({ ...handles }); setEditing(true); };
  const saveEdit = () => { save(draft); setEditing(false); };
  const cancel = () => setEditing(false);

  const copyHandle = (p: string) => {
    const h = handles[p];
    if (!h) return;
    navigator.clipboard.writeText(h).then(() => {
      setCopiedKey(p);
      setTimeout(() => setCopiedKey(null), 1500);
    });
  };

  return (
    <div className="mb-6 rounded-xl border border-border bg-card/50 overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3">
        <AtSign className="h-4 w-4 text-primary shrink-0" />
        <span className="text-sm font-semibold">Your Social Handles</span>
        <div className="flex-1" />
        {!editing && (
          <button
            onClick={startEdit}
            className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground border border-border hover:border-border/80 px-2.5 py-1 rounded-lg transition-colors"
          >
            <Pencil className="h-3 w-3" />
            {hasAny ? "Edit" : "Add Handles"}
          </button>
        )}
        {editing && (
          <>
            <button onClick={saveEdit} className="flex items-center gap-1.5 text-xs font-bold text-primary border border-primary/30 bg-primary/10 hover:bg-primary/20 px-3 py-1 rounded-lg transition-colors">
              <Check className="h-3 w-3" /> Save
            </button>
            <button onClick={cancel} className="text-xs text-muted-foreground hover:text-foreground px-2 py-1 rounded-lg transition-colors">Cancel</button>
          </>
        )}
      </div>

      {editing ? (
        <div className="px-4 pb-4 border-t border-border pt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
          {platforms.map(p => {
            const colors = platformColors[p] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };
            return (
              <div key={p} className="flex items-center gap-2">
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded border shrink-0 capitalize w-20 text-center ${colors.bg} ${colors.text} ${colors.border}`}>
                  {p}
                </span>
                <input
                  type="text"
                  value={draft[p] ?? ""}
                  onChange={e => setDraft(prev => ({ ...prev, [p]: e.target.value }))}
                  placeholder="@handle"
                  className="flex-1 min-w-0 bg-secondary border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary/40"
                />
              </div>
            );
          })}
        </div>
      ) : hasAny ? (
        <div className="px-4 pb-3 border-t border-border pt-3 flex flex-wrap gap-2">
          {platforms.filter(p => handles[p]).map(p => {
            const colors = platformColors[p] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };
            return (
              <button
                key={p}
                onClick={() => copyHandle(p)}
                title={`Copy ${handles[p]}`}
                className={`flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-lg border transition-all ${colors.bg} ${colors.text} ${colors.border} hover:opacity-80`}
              >
                {copiedKey === p ? <Check className="h-2.5 w-2.5" /> : <Copy className="h-2.5 w-2.5" />}
                {handles[p]}
                <span className="text-[9px] font-normal opacity-60 capitalize">({p})</span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="px-4 pb-3 text-xs text-muted-foreground border-t border-border pt-3">
          Add your @handles for each platform - they'll appear on every post card so you can copy them instantly when publishing.
        </p>
      )}
    </div>
  );
}

function PostHandleBadge({ handle, platform }: { handle: string; platform: string }) {
  const [copied, setCopied] = useState(false);
  const colors = platformColors[platform] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };

  const copy = () => {
    navigator.clipboard.writeText(handle).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="flex items-center gap-2 mb-3 py-2 px-2.5 rounded-lg bg-secondary/50 border border-border/50">
      <AtSign className="h-3 w-3 text-muted-foreground shrink-0" />
      <span className={`text-[11px] font-bold ${colors.text}`}>{handle}</span>
      <span className="text-[10px] text-muted-foreground flex-1">your {platform} handle</span>
      <button
        onClick={copy}
        title="Copy handle"
        className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors"
      >
        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
        {copied ? "Copied!" : "Copy"}
      </button>
    </div>
  );
}

const STATS_STALE_MS = 30 * 60 * 1000; // 30 minutes

// Module-level set: persists across component unmount/remount (i.e. navigation away and back)
// within the same browser session. Prevents re-fetching stats for posts whose stats were
// already fetched this session and are still within the 30-minute stale window.
const sessionFetchedPostIds = new Set<number>();

interface StatsPanelProps {
  post: SocialPost;
  projectId: number;
  isAutoFetching: boolean;
  hasMetaConnection: boolean;
  onError: (msg: string) => void;
}

function StatsPanel({ post, projectId, isAutoFetching, hasMetaConnection, onError }: StatsPanelProps) {
  const queryClient = useQueryClient();
  const [isRefreshing, setIsRefreshing] = useState(false);

  if (post.status !== "published" || !post.externalPostId) return null;

  const hasStats = post.statsLikes != null || post.statsComments != null || post.statsReach != null;
  const isBusy = isAutoFetching || isRefreshing;
  const refreshDisabled = isBusy || !hasMetaConnection;
  const refreshTitle = !hasMetaConnection
    ? "Reconnect Facebook to refresh stats"
    : isAutoFetching
      ? "Refreshing stats..."
      : "Refresh stats from Meta";

  const handleRefresh = async () => {
    if (!hasMetaConnection) return;
    setIsRefreshing(true);
    try {
      await getSocialPostStats(projectId, post.id);
      await queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
    } catch {
      onError("Could not refresh stats. Check your Meta connection.");
    } finally {
      setIsRefreshing(false);
    }
  };

  return (
    <div className="mt-3 pt-3 border-t border-border/50">
      {hasStats ? (
        <div className="flex items-center gap-4 flex-wrap">
          {post.statsLikes != null && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Heart className="h-3 w-3 text-rose-400" />
              <span className="font-medium text-foreground">{post.statsLikes.toLocaleString()}</span>
              <span>likes</span>
            </div>
          )}
          {post.statsComments != null && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <MessageCircle className="h-3 w-3 text-blue-400" />
              <span className="font-medium text-foreground">{post.statsComments.toLocaleString()}</span>
              <span>comments</span>
            </div>
          )}
          {post.statsReach != null && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Eye className="h-3 w-3 text-primary" />
              <span className="font-medium text-foreground">{post.statsReach.toLocaleString()}</span>
              <span>reach</span>
            </div>
          )}
          <button
            onClick={handleRefresh}
            disabled={refreshDisabled}
            title={refreshTitle}
            className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw className={`h-3 w-3 ${isBusy ? "animate-spin" : ""}`} />
            {isAutoFetching
              ? "Updating..."
              : post.statsUpdatedAt
                ? new Date(post.statsUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                : "Refresh"}
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {isAutoFetching ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>Loading stats...</span>
            </>
          ) : (
            <button
              onClick={handleRefresh}
              disabled={refreshDisabled}
              title={refreshTitle}
              className="flex items-center gap-1.5 hover:text-foreground disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {isRefreshing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              Refresh stats
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface ScheduleControlsProps {
  postId: number;
  projectId: number;
  platform: string;
  status: string;
  scheduledAt: string | null | undefined;
  canSchedule: boolean;
  onScheduleChange: () => void;
  onError: (msg: string) => void;
}

function ScheduleControls({ postId, projectId, platform, status, scheduledAt, canSchedule, onScheduleChange, onError }: ScheduleControlsProps) {
  const [showPicker, setShowPicker] = useState(false);
  const [selectedDateTime, setSelectedDateTime] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const queryClient = useQueryClient();
  const isMetaPlatform = platform === "facebook" || platform === "instagram";

  if (status !== "draft" || !canSchedule) return null;

  const handleSchedule = async () => {
    if (!selectedDateTime) return;
    setIsLoading(true);
    try {
      const r = await fetch(`/api/projects/${projectId}/social-posts/${postId}/schedule`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ scheduledAt: new Date(selectedDateTime).toISOString() }),
      });
      if (!r.ok) {
        const d = await r.json() as { error?: string };
        onError(d.error ?? "Failed to schedule post");
        return;
      }
      await queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
      setShowPicker(false);
      onScheduleChange();
    } catch {
      onError("Failed to schedule post. Try again.");
    } finally {
      setIsLoading(false);
    }
  };

  const handleUnschedule = async () => {
    setIsLoading(true);
    try {
      const r = await fetch(`/api/projects/${projectId}/social-posts/${postId}/schedule`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!r.ok) {
        const d = await r.json() as { error?: string };
        onError(d.error ?? "Failed to unschedule post");
        return;
      }
      await queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
      onScheduleChange();
    } catch {
      onError("Failed to unschedule. Try again.");
    } finally {
      setIsLoading(false);
    }
  };

  if (scheduledAt) {
    return (
      <div className="flex items-center gap-2 flex-wrap mt-2 pt-2 border-t border-border/50">
        <div className="flex items-center gap-1.5 text-xs text-primary/80">
          <Clock className="h-3 w-3" />
          <span>{new Date(scheduledAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</span>
          {isMetaPlatform && <span className="text-muted-foreground">(will auto-publish)</span>}
        </div>
        <button
          onClick={handleUnschedule}
          disabled={isLoading}
          className="text-[10px] text-muted-foreground hover:text-red-400 underline underline-offset-2 transition-colors disabled:opacity-50 ml-auto"
        >
          {isLoading ? "Removing..." : "Remove"}
        </button>
      </div>
    );
  }

  return (
    <div className="mt-2 pt-2 border-t border-border/50">
      {showPicker ? (
        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="datetime-local"
            value={selectedDateTime}
            onChange={e => setSelectedDateTime(e.target.value)}
            min={new Date(Date.now() + 60000).toISOString().slice(0, 16)}
            className="text-xs bg-secondary border border-border rounded-lg px-2 py-1 text-foreground [color-scheme:dark] focus:outline-none focus:border-primary/40"
          />
          <button
            onClick={handleSchedule}
            disabled={!selectedDateTime || isLoading}
            className="flex items-center gap-1 text-[10px] font-bold px-2.5 py-1 rounded-lg bg-primary/15 text-primary border border-primary/20 hover:bg-primary/25 disabled:opacity-50 transition-colors"
          >
            {isLoading ? <Loader2 className="h-2.5 w-2.5 animate-spin" /> : <Clock className="h-2.5 w-2.5" />}
            Schedule
          </button>
          <button
            onClick={() => setShowPicker(false)}
            className="text-[10px] text-muted-foreground hover:text-foreground transition-colors"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          onClick={() => { setSelectedDateTime(""); setShowPicker(true); }}
          className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-primary border border-border/50 hover:border-primary/20 px-2.5 py-1 rounded-lg transition-colors"
        >
          <Clock className="h-2.5 w-2.5" /> Schedule for later
        </button>
      )}
    </div>
  );
}

interface PagePickerModalProps {
  token: string;
  projectId: number;
  currentPageId?: string;
  onSuccess: (pageName: string) => void;
  onCancel: () => void;
  onAlreadyConnected: () => void;
}

function PagePickerModal({ token, projectId, currentPageId, onSuccess, onCancel, onAlreadyConnected }: PagePickerModalProps) {
  const { data, isLoading, error } = useGetMetaPages({ token }, { query: { queryKey: getGetMetaPagesQueryKey({ token }), retry: false } });
  const selectPage = useSelectMetaPage();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(currentPageId ?? null);

  const handleSelect = () => {
    if (!selectedId) return;
    selectPage.mutate(
      { data: { token, pageId: selectedId } },
      {
        onSuccess: (result) => {
          queryClient.invalidateQueries({ queryKey: getGetMetaConnectionQueryKey(projectId) });
          onSuccess(result.pageName ?? selectedId);
        },
      }
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm px-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.96, y: 8 }}
        className="w-full max-w-md bg-card border border-border rounded-2xl shadow-2xl overflow-hidden"
      >
        <div className="p-6 border-b border-border">
          <div className="flex items-center gap-3 mb-1">
            <div className="w-8 h-8 rounded-lg bg-blue-600/20 flex items-center justify-center">
              <Facebook className="h-4 w-4 text-blue-400" />
            </div>
            <h2 className="text-lg font-bold">Choose a Facebook Page</h2>
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            You manage multiple Pages. Select the one you want to connect to this project.
          </p>
        </div>

        <div className="p-4">
          {isLoading && (
            <div className="flex items-center justify-center py-8 gap-2 text-muted-foreground text-sm">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading your Pages...
            </div>
          )}

          {error && (
            <div className="flex flex-col gap-4 py-4">
              <div className="flex items-start gap-2 text-red-400 text-sm">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>This selection session has expired. Please reconnect your Facebook account to choose a Page.</span>
              </div>
              <a
                target="_blank" rel="noopener" href={`/api/auth/meta/start?projectId=${projectId}`}
                className="flex items-center justify-center gap-2 w-full px-4 py-2.5 rounded-xl text-sm font-bold bg-blue-600 hover:bg-blue-500 text-white transition-colors"
              >
                <Facebook className="h-4 w-4" />
                Reconnect Facebook
              </a>
            </div>
          )}

          {data && (
            <div className="space-y-2">
              {data.pages.map((page) => {
                const isCurrent = page.id === currentPageId;
                const isSelected = selectedId === page.id;
                return (
                  <button
                    key={page.id}
                    onClick={() => setSelectedId(page.id)}
                    className={`w-full flex items-center gap-3 p-3 rounded-xl border text-left transition-all ${
                      isSelected
                        ? "bg-blue-600/15 border-blue-500/40 text-foreground"
                        : isCurrent
                          ? "bg-secondary/20 border-border/50 text-foreground opacity-60 hover:opacity-80 hover:border-blue-500/20"
                          : "bg-secondary/40 border-border hover:border-blue-500/20 text-foreground"
                    }`}
                  >
                    <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                      isSelected ? "bg-blue-600/30" : "bg-secondary"
                    }`}>
                      <Facebook className={`h-4 w-4 ${isSelected ? "text-blue-400" : "text-muted-foreground"}`} />
                    </div>
                    <div className="flex flex-col flex-1 min-w-0">
                      <span className="font-medium text-sm">{page.name}</span>
                      {isCurrent && !isSelected && (
                        <span className="text-[11px] text-muted-foreground/70 mt-0.5">Currently connected</span>
                      )}
                    </div>
                    {isCurrent && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/20 shrink-0">
                        Current
                      </span>
                    )}
                    {isSelected && <ChevronRight className="h-4 w-4 text-blue-400 shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="p-4 border-t border-border flex gap-3 justify-end">
          <button
            onClick={onCancel}
            disabled={selectPage.isPending}
            className="px-4 py-2 rounded-xl text-sm text-muted-foreground hover:text-foreground border border-border hover:border-border/80 transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          {!error && (
            <button
              onClick={handleSelect}
              disabled={!selectedId || selectPage.isPending || !data}
              className="flex items-center gap-2 px-5 py-2 rounded-xl text-sm font-bold bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {selectPage.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Connect Page
            </button>
          )}
        </div>

        {selectPage.isError && (
          <div className="px-4 pb-4">
            <p className="text-xs text-red-400 flex items-center gap-1.5">
              <AlertCircle className="h-3 w-3 shrink-0" />
              Failed to connect the selected page. Please try again.
            </p>
          </div>
        )}
      </motion.div>
    </div>
  );
}

function LegacyProjectSocial() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const [, setLocation] = useLocation();
  const search = useSearch();
  const [view, setView] = useState<"posts" | "calendar">("posts");
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>(["linkedin", "instagram", "tiktok"]);
  const [modalOpen, setModalOpen] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [pagePickerToken, setPagePickerToken] = useState<string | null>(null);
  const [autoFetchingIds, setAutoFetchingIds] = useState<Set<number>>(new Set());
  const [editingPostId, setEditingPostId] = useState<number | null>(null);
  const [editCaption, setEditCaption] = useState("");
  const [editHashtags, setEditHashtags] = useState("");
  const [editCta, setEditCta] = useState("");

  const { data: project } = useGetProject(projectId, { query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId } });
  const { data: posts, isLoading } = useListSocialPosts(projectId, { query: { queryKey: getListSocialPostsQueryKey(projectId), enabled: !!projectId } });
  const { data: calendar } = useGetContentCalendar(projectId, { query: { queryKey: getGetContentCalendarQueryKey(projectId), enabled: !!projectId && view === "calendar" } });
  const { data: metaConn, isLoading: metaLoading, isError: metaError, refetch: refreshMeta } = useGetMetaConnection(projectId, { query: { queryKey: getGetMetaConnectionQueryKey(projectId), enabled: !!projectId } });
  const { handles, save: saveHandles } = useSocialHandles(projectId);
  const [disconnecting, setDisconnecting] = useState(false);
  const generatePosts = useGenerateSocialPosts();
  const updateSocialPost = useUpdateSocialPost();
  const queryClient = useQueryClient();

  const info = metaConn as (typeof metaConn & { facebookConnected?: boolean; instagramName?: string; facebookInvalid?: boolean; instagramInvalid?: boolean }) | undefined;
  const isConnected = !metaError && metaConn?.connected === true;
  const hasFacebook = isConnected && !!info?.facebookConnected;
  const hasInstagram = isConnected && !!metaConn?.instagramAccountId;
  const { data: currentUserData } = useCurrentUser();
  const isOwnerUser = currentUserData?.isOwner ?? false;
  const canScheduleFeature = isOwnerUser || ["get-going", "growth", "agency"].includes(project?.plan ?? "");
  const { usage, refetch: refetchUsage } = useTrialUsage(projectId);
  const isTrial = isTrialPlan(project?.plan, currentUserData);
  const socialRemaining = !isTrial || !usage
    ? Infinity
    : Math.max(0, usage.limits.socialPosts - usage.socialPosts);
  const socialLockedMessage = isTrial && usage && socialRemaining <= 0
    ? "Social Media generation isn't included in the trial. Upgrade to unlock platform-native content."
    : null;

  // Auto-fetch stats on page load for published posts that have never had stats pulled,
  // and background-refresh posts whose stats are older than STATS_STALE_MS (30 min).
  // sessionFetchedPostIds (module-level) prevents re-triggering both after query invalidation
  // within a mount AND after the component remounts (navigate away + back) within the session.
  // Skip entirely when Meta is disconnected - the API would return an error for posts
  // with no cached stats and there's nothing to refresh without a live connection.
  useEffect(() => {
    if (!posts || !projectId || !isConnected) return;
    const now = Date.now();
    const toFetch = posts.filter((p) => {
      if (p.status !== "published" || !p.externalPostId) return false;
      if (sessionFetchedPostIds.has(p.id)) return false;
      if (p.statsUpdatedAt == null) return true;
      return now - new Date(p.statsUpdatedAt).getTime() > STATS_STALE_MS;
    });
    if (toFetch.length === 0) return;

    const ids = toFetch.map((p) => p.id);
    ids.forEach((id) => sessionFetchedPostIds.add(id));
    setAutoFetchingIds(new Set(ids));

    Promise.allSettled(
      toFetch.map((p) => getSocialPostStats(projectId, p.id))
    ).then((results) => {
      setAutoFetchingIds(new Set());
      if (results.some((r) => r.status === "fulfilled")) {
        queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
      }
    });
  }, [posts, projectId, queryClient, isConnected]);

  // Pick up the meta_pages token from the OAuth redirect URL and open the picker
  useEffect(() => {
    const params = new URLSearchParams(search);
    const token = params.get("meta_pages");
    if (token) {
      setPagePickerToken(token);
      // Remove the param from the URL without a full navigation
      const clean = new URLSearchParams(search);
      clean.delete("meta_pages");
      const newSearch = clean.toString();
      const newPath = `/projects/${projectId}/social${newSearch ? `?${newSearch}` : ""}`;
      history.replaceState(null, "", newPath);
    }
  }, [search, projectId]);

  const showToast = (type: Toast["type"], message: string) => {
    const id = Date.now();
    setToasts(prev => [...prev, { id, type, message }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 5000);
  };

  const startEditPost = (post: SocialPost) => {
    setEditingPostId(post.id);
    setEditCaption(post.caption ?? "");
    setEditHashtags(post.hashtags ?? "");
    setEditCta(post.cta ?? "");
  };

  const cancelEditPost = () => {
    setEditingPostId(null);
    setEditCaption("");
    setEditHashtags("");
    setEditCta("");
  };

  const saveEditPost = () => {
    if (editingPostId == null) return;
    updateSocialPost.mutate(
      {
        id: projectId,
        postId: editingPostId,
        data: {
          caption: editCaption,
          hashtags: editHashtags || null,
          cta: editCta || null,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
          cancelEditPost();
          showToast("success", "Post updated.");
        },
        onError: () => showToast("error", "Could not save post."),
      }
    );
  };

  const togglePlatform = (p: string) => {
    setSelectedPlatforms(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p]);
  };

  const handleSubmit = (_websiteUrl: string, _instructions: string, locale: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      const platforms = Number.isFinite(socialRemaining)
        ? selectedPlatforms.slice(0, Math.max(1, socialRemaining))
        : selectedPlatforms;
      generatePosts.mutate(
        { id: projectId, data: { platforms, count: isTrial ? 1 : undefined, targetLocale: locale || undefined } },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
            refetchUsage();
            resolve();
          },
          onError: reject,
        }
      );
    });
  };

  const channelName = `growthforge:meta:${projectId}`;
  const result = new URLSearchParams(search).get("meta_result");
  const [notice, setNotice] = useState("");
  const [waiting, setWaiting] = useState(false);
  const finishMeta = (status: string) => {
    if ("BroadcastChannel" in window) {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage(status);
      channel.close();
    }
    window.close();
  };
  useEffect(() => {
    const receive = (status: string) => {
      setWaiting(false);
      setNotice(status === "connected" ? "Authorization returned. Check your account status below." :
        status === "cancelled" ? "Authorization cancelled. You can reconnect at any time." :
        status === "no_pages" ? "No managed Facebook Pages were returned. Check Page access and retry." :
        "Could not connect. Choose the same Facebook Page for both platforms and check that a professional Instagram account is linked.");
      void refreshMeta();
    };
    if (result) { receive(result); finishMeta(result); return; }
    const channel = "BroadcastChannel" in window ? new BroadcastChannel(channelName) : null;
    if (channel) channel.onmessage = e => receive(e.data);
    const focus = () => { if (waiting) void refreshMeta(); };
    window.addEventListener("focus", focus);
    return () => { channel?.close(); window.removeEventListener("focus", focus); };
  }, [channelName, result, waiting, refreshMeta]);

  const connect = (platform: string) => {
    const popup = window.open("about:blank", "_blank", "popup,width=660,height=780");
    if (!popup) { setNotice("Your browser blocked the login window. Allow popups here and select Connect again."); return; }
    popup.opener = null;
    popup.location.replace(`/api/auth/meta/start?projectId=${projectId}&platform=${platform}`);
    setWaiting(true);
    setNotice("Complete authorization in the Meta window. If you closed it, select Connect again.");
  };
  const handleDisconnect = async (platform: string) => {
    setDisconnecting(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/meta-connection?platform=${platform}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      await refreshMeta();
      setNotice("Disconnected from GrowthForge.");
    } catch { setNotice("Disconnect failed. Retry or refresh to check the connection."); }
    finally { setDisconnecting(false); }
  };

  const handlePagePickerSuccess = (pageName: string) => {
    setPagePickerToken(null);
    setNotice("Authorization completed. Return to your original GrowthForge tab.");
    finishMeta("connected");
    showToast("success", `Connected to "${pageName}" successfully!`);
  };

  const handlePagePickerCancel = () => {
    finishMeta("cancelled");
    setPagePickerToken(null);
  };

  const filteredPosts = posts?.filter(p => selectedPlatforms.includes(p.platform.toLowerCase())) ?? [];

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Social Media Hub</h1>
          <p className="text-muted-foreground mt-1">Platform-optimized posts and content calendar</p>
        </div>
        <button
          onClick={() => setModalOpen(true)}
          disabled={selectedPlatforms.length === 0}
          className="flex items-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-60 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors"
        >
          <Zap className="h-4 w-4" />
          Generate Posts
        </button>
      </div>

      <section aria-label="Platforms to generate" className="mb-6 rounded-xl border border-border bg-card/60 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-3">
          <h2 className="text-sm font-bold">Platforms to generate</h2>
          <span className="text-xs text-muted-foreground">
            {selectedPlatforms.length} selected · Click to turn platforms on or off
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {platforms.map(p => {
            const colors = platformColors[p] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };
            const active = selectedPlatforms.includes(p);
            return (
              <button
                key={p}
                type="button"
                aria-pressed={active}
                onClick={() => togglePlatform(p)}
                className={`px-3 py-2 rounded-lg text-xs font-bold border transition-all capitalize ${active ? `${colors.bg} ${colors.text} ${colors.border}` : "bg-secondary/50 text-muted-foreground border-border"}`}
              >
                {active ? "✓ " : "＋ "}{p}
              </button>
            );
          })}
        </div>
      </section>

      {/* Social Handles panel */}
      <SocialHandlesPanel handles={handles} save={saveHandles} />

      <section aria-label="Social connections" className="mb-6 rounded-xl border bg-secondary/50 p-4 space-y-3">
        {notice && <p role="status" className="text-sm text-muted-foreground">{notice} {result && "You can close this window and return to GrowthForge."}</p>}
        {metaError && <button onClick={() => void refreshMeta()} className="text-sm text-amber-300">Could not verify Meta access. Retry</button>}
        {(["facebook", "instagram"] as const).map(platform => {
          const fb = platform === "facebook";
          const Icon = fb ? Facebook : Instagram;
          const enabled = fb ? hasFacebook : hasInstagram;
          const invalid = fb ? info?.facebookInvalid : info?.instagramInvalid;
          const name = fb ? metaConn?.pageName : info?.instagramName ? `@${info.instagramName}` : metaConn?.instagramAccountId;
          return <div key={platform} className="flex flex-wrap items-center gap-3 text-sm">
            <Icon className={fb ? "h-5 w-5 text-blue-400" : "h-5 w-5 text-pink-400"} />
            <span className="font-medium capitalize">{platform === "facebook" ? "Facebook" : "Instagram"}</span>
            <span className="flex-1 text-muted-foreground">{metaLoading ? "Checking…" : metaError ? "Unknown" : enabled ? `Connected · ${name}` : invalid ? "Not Connected · Reauthorize" : "Not Connected"}</span>
            {!metaLoading && <button onClick={() => connect(platform)} className="text-xs text-blue-300 border border-blue-500/30 px-3 py-1.5 rounded-lg">{enabled || invalid || metaError ? "Reconnect" : "Connect"}</button>}
            {(enabled || invalid) && <button disabled={disconnecting} onClick={() => void handleDisconnect(platform)} className="text-xs text-muted-foreground hover:text-red-400 border border-border px-3 py-1.5 rounded-lg">Disconnect</button>}
          </div>;
        })}
      </section>

      <div className="flex gap-1 mb-6 bg-secondary rounded-xl p-1 w-fit">
        {([["posts", "Posts"], ["calendar", "Calendar"]] as const).map(([v, label]) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${view === v ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
          >
            {v === "calendar" && <Calendar className="h-3.5 w-3.5" />}
            {label}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : view === "posts" ? (
        filteredPosts.length > 0 ? (
          <div className="grid md:grid-cols-2 gap-4">
            {filteredPosts.map((post, i) => {
              const colors = platformColors[post.platform.toLowerCase()] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };
              return (
                <motion.div
                  key={post.id}
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.06 }}
                  className="p-5 rounded-xl bg-card border border-border"
                >
                  <div className="flex items-center gap-2 mb-3">
                    <span className={`text-[10px] font-bold px-2 py-1 rounded border capitalize ${colors.bg} ${colors.text} ${colors.border}`}>
                      {post.platform}
                    </span>
                    <button
                      onClick={() => startEditPost(post)}
                      className="ml-auto p-1.5 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                      title="Edit"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    {(post as { scheduledAt?: string | null }).scheduledAt && post.status === "draft" ? (
                      <span className="flex items-center gap-1 text-[10px] font-medium text-primary/80">
                        <Clock className="h-2.5 w-2.5" /> Scheduled
                      </span>
                    ) : (
                      <span className="text-[10px] text-muted-foreground capitalize">{post.status}</span>
                    )}
                  </div>
                  <h3 className="text-base font-bold text-foreground leading-snug mb-2">
                    {derivePostTitle(post)}
                  </h3>
                  {post.imageUrl && (
                    <div className="mb-3 rounded-lg overflow-hidden bg-secondary/30 border border-border/50">
                      <img
                        src={post.imageUrl}
                        alt={`Creative for ${post.platform} post`}
                        className="w-full object-cover max-h-64"
                        loading="lazy"
                      />
                    </div>
                  )}
                  {editingPostId === post.id ? (
                    <div className="space-y-2 mb-3">
                      <textarea
                        value={editCaption}
                        onChange={(e) => setEditCaption(e.target.value)}
                        rows={3}
                        className="w-full bg-secondary border border-border rounded-lg px-3 py-2 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/50"
                        placeholder="Caption"
                      />
                      <input
                        value={editHashtags}
                        onChange={(e) => setEditHashtags(e.target.value)}
                        placeholder="Hashtags"
                        className="w-full bg-secondary border border-border rounded-lg px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/50"
                      />
                      <input
                        value={editCta}
                        onChange={(e) => setEditCta(e.target.value)}
                        placeholder="Call to action"
                        className="w-full bg-secondary border border-border rounded-lg px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/50"
                      />
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={cancelEditPost}
                          className="px-3 py-1.5 rounded-lg text-xs font-bold border border-border hover:bg-secondary transition-colors"
                        >
                          Cancel
                        </button>
                        <button
                          onClick={saveEditPost}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                        >
                          <Check className="h-3.5 w-3.5" /> Save
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="text-sm text-foreground leading-relaxed mb-3">{post.caption}</p>
                      {post.hashtags && <p className="text-xs text-primary/70 mb-2">{post.hashtags}</p>}
                      {post.cta && <p className="text-xs text-muted-foreground mb-3 italic">{post.cta}</p>}
                    </>
                  )}

                  {handles[post.platform.toLowerCase()] && (
                    <PostHandleBadge handle={handles[post.platform.toLowerCase()]!} platform={post.platform.toLowerCase()} />
                  )}

                  <PublishButtons
                    postId={post.id}
                    projectId={projectId}
                    platform={post.platform.toLowerCase()}
                    status={post.status}
                    publishedAt={post.publishedAt ?? null}
                    externalPostId={post.externalPostId}
                    hasMetaConnection={post.platform === "instagram" ? hasInstagram : hasFacebook}
                    hasInstagram={hasInstagram}
                    hasImage={!!post.imageUrl}
                    onPublished={(p) => showToast("success", `Published to ${p} successfully!`)}
                    onError={(msg) => showToast("error", msg)}
                  />
                  <ExportActions
                    post={post}
                    projectId={projectId}
                    onStatus={(message) => showToast("success", message)}
                    onError={(message) => showToast("error", message)}
                  />
                  <ScheduleControls
                    postId={post.id}
                    projectId={projectId}
                    platform={post.platform.toLowerCase()}
                    status={post.status}
                    scheduledAt={(post as { scheduledAt?: string | null }).scheduledAt ?? null}
                    canSchedule={canScheduleFeature}
                    onScheduleChange={() => showToast("success", "Post scheduled for publishing!")}
                    onError={(msg) => showToast("error", msg)}
                  />
                  <StatsPanel
                    post={post}
                    projectId={projectId}
                    isAutoFetching={autoFetchingIds.has(post.id)}
                    hasMetaConnection={post.platform === "instagram" ? hasInstagram : hasFacebook}
                    onError={(msg) => showToast("error", msg)}
                  />
                </motion.div>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-32 text-center">
            <Share2 className="h-16 w-16 text-primary/30 mb-6" />
            <h2 className="text-2xl font-bold mb-3">No Posts Yet</h2>
            <p className="text-muted-foreground mb-8 max-w-sm">Generate social posts across your selected platforms.</p>
            <button onClick={() => setModalOpen(true)} className="flex items-center gap-2 bg-primary text-primary-foreground font-bold px-6 py-3 rounded-xl">
              <Zap className="h-4 w-4" /> Generate Posts
            </button>
          </div>
        )
      ) : (
        <div className="space-y-4">
          {calendar && (calendar as Array<{ date: string; posts: typeof posts }>).slice(0, 14).map((day) => (
            <div key={day.date} className="rounded-xl bg-card border border-border overflow-hidden">
              <div className="px-4 py-3 border-b border-border bg-secondary/50">
                <span className="text-sm font-bold">{new Date(day.date).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}</span>
                <span className="text-xs text-muted-foreground ml-2">{Array.isArray(day.posts) ? day.posts.length : 0} posts</span>
              </div>
              <div className="divide-y divide-border">
                {Array.isArray(day.posts) && day.posts.map((post: { id: number; platform: string; caption: string }) => {
                  const colors = platformColors[post.platform.toLowerCase()] ?? { bg: "bg-secondary", text: "text-muted-foreground", border: "border-border" };
                  return (
                    <div key={post.id} className="px-4 py-3 flex items-start gap-3">
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded border shrink-0 capitalize mt-0.5 ${colors.bg} ${colors.text} ${colors.border}`}>{post.platform}</span>
                      <p className="text-xs text-muted-foreground line-clamp-2">{post.caption}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {(!calendar || (calendar as unknown[]).length === 0) && (
            <div className="text-center py-16 text-muted-foreground text-sm">
              Generate social posts to populate your content calendar.
            </div>
          )}
        </div>
      )}

      <GenerateModal
        projectId={projectId}
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Generate Social Posts"
        subtitle={`Creating content for ${selectedPlatforms.join(", ")}`}
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        instructionsPlaceholder={`Examples:\n* Generate LinkedIn thought leadership\n* Create viral TikTok hooks\n* Focus on product launches\n* Target startup founders`}
        processingSteps={SOCIAL_STEPS}
        onSubmit={handleSubmit}
        ctaLabel="Generate Posts"
        lockedMessage={socialLockedMessage}
      />

      {/* Page picker modal (shown after OAuth redirect with multiple pages) */}
      <AnimatePresence>
        {pagePickerToken && (
          <PagePickerModal
            token={pagePickerToken}
            projectId={projectId}
            currentPageId={metaConn?.pageId ?? undefined}
            onSuccess={handlePagePickerSuccess}
            onCancel={handlePagePickerCancel}
            onAlreadyConnected={() => showToast("success", "Already connected to this page.")}
          />
        )}
      </AnimatePresence>

      {/* Toast notifications */}
      <div className="fixed bottom-6 right-6 z-50 flex flex-col gap-2 pointer-events-none">
        <AnimatePresence>
          {toasts.map(toast => (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0, y: 16, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.95 }}
              className={`flex items-center gap-3 px-4 py-3 rounded-xl shadow-xl border text-sm font-medium max-w-sm pointer-events-auto ${
                toast.type === "success"
                  ? "bg-emerald-950 border-emerald-500/30 text-emerald-300"
                  : "bg-red-950 border-red-500/30 text-red-300"
              }`}
            >
              {toast.type === "success" ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />}
              {toast.message}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}

export default function ProjectSocial() {
  return <RelaySocialHub legacy={<LegacyProjectSocial />} />;
}
