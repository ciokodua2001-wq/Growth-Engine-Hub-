import { useState, useEffect } from "react";
import { useParams, useLocation, useSearch } from "wouter";
import {
  useListSocialPosts,
  useGenerateSocialPosts,
  useUpdateSocialPost,
  useGetContentCalendar,
  useGetProject,
  useGetMetaConnection,
  useDisconnectMeta,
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
import { Loader2, Share2, Zap, Calendar, Facebook, CheckCircle2, AlertCircle, Link2, Link2Off, Instagram, RefreshCw, ChevronRight, Heart, MessageCircle, Eye, Clock, AtSign, Copy, Check, Pencil } from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useTrialUsage } from "@/hooks/use-trial-usage";
import { isTrialPlan } from "@/lib/plan-access";

const platforms = ["linkedin", "instagram", "tiktok", "x", "facebook"];

const platformColors: Record<string, { bg: string; text: string; border: string }> = {
  linkedin: { bg: "bg-blue-500/15", text: "text-blue-400", border: "border-blue-500/20" },
  instagram: { bg: "bg-pink-500/15", text: "text-pink-400", border: "border-pink-500/20" },
  tiktok: { bg: "bg-slate-500/15", text: "text-slate-300", border: "border-slate-500/20" },
  x: { bg: "bg-slate-600/15", text: "text-slate-400", border: "border-slate-600/20" },
  facebook: { bg: "bg-blue-600/15", text: "text-blue-300", border: "border-blue-600/20" },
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

// ── Share post ────────────────────────────────────────────────────────────────
// Each destination is explicitly selectable regardless of the post's generated
// platform. WhatsApp uses its text composer (not a file share, which drops text
// in several mobile share targets); the signed URL carries the image preview.

interface ShareButtonsProps {
  post: SocialPost;
  projectId: number;
  onStatus: (message: string) => void;
  onError: (message: string) => void;
}

interface ShareLink {
  url: string;
  caption: string;
  imageUrl: string | null;
  metaPageId: string | null;
  metaPageName: string | null;
}

const SHARE_DESTINATIONS = ["meta", "facebook", "instagram", "tiktok", "x", "linkedin", "whatsapp"] as const;
type ShareDestination = (typeof SHARE_DESTINATIONS)[number];
const SHARE_DESTINATION_LABELS: Record<ShareDestination, string> = {
  meta: "Meta (Facebook Page)",
  facebook: "Facebook",
  instagram: "Instagram",
  tiktok: "TikTok",
  x: "X",
  linkedin: "LinkedIn",
  whatsapp: "WhatsApp",
};

function ShareButtons({ post, projectId, onStatus, onError }: ShareButtonsProps) {
  const [isSharing, setIsSharing] = useState<ShareDestination | null>(null);
  const [showDestinations, setShowDestinations] = useState(false);
  const [confirmMetaPage, setConfirmMetaPage] = useState<string | null>(null);
  const [isPublishingMeta, setIsPublishingMeta] = useState(false);
  const queryClient = useQueryClient();

  const publishToMeta = async () => {
    if (isPublishingMeta) return;
    setIsPublishingMeta(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/social-posts/${post.id}/publish`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "facebook" }),
      });
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(detail.error || "Meta publishing failed. Please try again.");
      }
      setConfirmMetaPage(null);
      onStatus(`Published to ${confirmMetaPage || "your Facebook Page"}.`);
      await queryClient.invalidateQueries({ queryKey: getListSocialPostsQueryKey(projectId) });
    } catch (error) {
      onError(error instanceof Error ? error.message : "Meta publishing failed.");
    } finally {
      setIsPublishingMeta(false);
    }
  };
  const fullText = [post.caption, post.hashtags, post.cta].filter(Boolean).join("\n\n");

  const getShareLink = async (): Promise<ShareLink> => {
    const response = await fetch(`/api/projects/${projectId}/social-posts/${post.id}/share-link`, {
      method: "POST",
      credentials: "include",
    });
    if (!response.ok) throw new Error("Could not prepare the post for sharing. Please try again.");
    return (await response.json()) as ShareLink;
  };

  const openDestination = async (destination: ShareDestination) => {
    if (isSharing) return;
    setIsSharing(destination);
    setShowDestinations(false);

    // Open synchronously in the click gesture so popup protection does not
    // swallow the destination while the signed link is being retrieved.
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      setIsSharing(null);
      onError("Your browser blocked the share window. Allow pop-ups for this site and try again.");
      return;
    }

    try {
      const share = await getShareLink();
      const caption = share.caption || fullText;
      const encodedUrl = encodeURIComponent(share.url);
      let destinationUrl: string;
      let confirmation: string;

      switch (destination) {
        case "facebook":
          destinationUrl = `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`;
          confirmation = "Facebook opened with your post preview. Review it, then choose whether to post.";
          break;
        case "linkedin":
          destinationUrl = `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`;
          confirmation = "LinkedIn opened with your post preview. Review it, then choose whether to post.";
          break;
        case "x":
          destinationUrl = `https://x.com/intent/post?text=${encodeURIComponent(caption.slice(0, 240))}&url=${encodedUrl}`;
          confirmation = "X opened with your caption and post preview. Review it, then choose whether to post.";
          break;
        case "whatsapp":
          // Avoid navigator.share({ files, text }): WhatsApp commonly keeps the
          // photo but discards the text. wa.me's composer reliably prefills it.
          destinationUrl = `https://wa.me/?text=${encodeURIComponent(`${caption}\n\n${share.url}`)}`;
          confirmation = "WhatsApp opened with your caption and share link. The post image appears as the link preview.";
          break;
        case "meta": {
          // Meta offers no deep link that opens its composer with a Page, image
          // and caption pre-selected, so publishing through the Graph API is the
          // only handoff that actually carries the creative. It posts publicly,
          // so it must be confirmed rather than fired on the first click.
          if (!share.metaPageId) {
            tab.close();
            onError("No Facebook Page is connected. Connect one in this project first, then share to Meta.");
            setIsSharing(null);
            return;
          }
          tab.close();
          setConfirmMetaPage(share.metaPageName || "your connected Page");
          onStatus(`Ready to publish to ${share.metaPageName || "your Facebook Page"}. Confirm below to post it.`);
          return;
        }
        case "instagram":
        case "tiktok": {
          // Neither service offers a web composer URL that can prefill a post.
          // Put the caption on clipboard and direct users to the right app/page.
          try {
            await navigator.clipboard.writeText(caption);
          } catch {
            // Keep the user on the app; the full caption remains visible on this card.
          }
          destinationUrl = destination === "instagram"
            ? "https://www.instagram.com/"
            : "https://www.tiktok.com/upload";
          confirmation = `${destination === "instagram" ? "Instagram" : "TikTok"} opened. Caption copied; attach the image shown on this post.`;
          break;
        }
      }

      tab.opener = null;
      tab.location.href = destinationUrl;
      onStatus(confirmation);
    } catch (error) {
      tab.close();
      onError(error instanceof Error ? error.message : "Could not prepare this post for sharing.");
    } finally {
      setIsSharing(null);
    }
  };

  return (
    <div className="mt-3">
      <button
        type="button"
        onClick={() => setShowDestinations((visible) => !visible)}
        aria-expanded={showDestinations}
        className="flex items-center gap-2 text-xs font-bold px-3.5 py-2 rounded-lg bg-primary/15 text-primary border border-primary/25 hover:bg-primary/25 transition-colors"
      >
        <Share2 className="h-3.5 w-3.5" />
        Share to platform
        <span aria-hidden="true">{showDestinations ? "▴" : "▾"}</span>
      </button>
      {confirmMetaPage && (
        <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
          <p className="text-[11px] text-amber-200/90">
            This publishes this post, with its image and caption, straight to <strong>{confirmMetaPage}</strong>. It goes live immediately.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() => void publishToMeta()}
              disabled={isPublishingMeta}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-60"
            >
              {isPublishingMeta ? "Publishing..." : `Publish to ${confirmMetaPage}`}
            </button>
            <button
              type="button"
              onClick={() => setConfirmMetaPage(null)}
              disabled={isPublishingMeta}
              className="rounded-lg border border-border px-3 py-1.5 text-xs font-bold disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {showDestinations && (
        <div className="mt-2 rounded-lg border border-border bg-card p-3">
          <p className="mb-2 text-[11px] text-muted-foreground">Choose where to share this post:</p>
          <div className="flex flex-wrap gap-2">
            {SHARE_DESTINATIONS.map((destination) => (
              <button
                key={destination}
                type="button"
                onClick={() => void openDestination(destination)}
                disabled={isSharing !== null}
                className="rounded-lg border border-border bg-secondary/60 px-3 py-2 text-xs font-semibold capitalize hover:border-primary/50 hover:bg-primary/10 disabled:cursor-wait disabled:opacity-50"
              >
                {isSharing === destination ? "Opening..." : SHARE_DESTINATION_LABELS[destination]}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[10px] text-muted-foreground">
Meta publishes straight to your connected Facebook Page with the image and caption (confirmed first, no link card). Facebook, X and LinkedIn show the post as a link preview, so their card displays the share link's domain. Instagram and TikTok require you to attach the image in their app.
          </p>
        </div>
      )}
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
    if (selectedId === currentPageId) {
      onCancel();
      onAlreadyConnected();
      return;
    }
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
                href={`/api/auth/meta/start?projectId=${projectId}`}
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

export default function ProjectSocial() {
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
  const { data: metaConn, isLoading: metaLoading } = useGetMetaConnection(projectId, { query: { queryKey: getGetMetaConnectionQueryKey(projectId), enabled: !!projectId } });
  const { handles, save: saveHandles } = useSocialHandles(projectId);
  const disconnectMeta = useDisconnectMeta();
  const generatePosts = useGenerateSocialPosts();
  const updateSocialPost = useUpdateSocialPost();
  const queryClient = useQueryClient();

  const isConnected = metaConn?.connected === true;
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
    ? "You've used all 5 social posts included in your trial. Upgrade to keep generating platform-native content."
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

  const handleDisconnect = () => {
    disconnectMeta.mutate(
      { id: projectId },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getGetMetaConnectionQueryKey(projectId) });
          showToast("success", "Meta account disconnected.");
        },
        onError: () => showToast("error", "Failed to disconnect. Try again."),
      }
    );
  };

  const handlePagePickerSuccess = (pageName: string) => {
    setPagePickerToken(null);
    showToast("success", `Connected to "${pageName}" successfully!`);
  };

  const handlePagePickerCancel = () => {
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

      {/* Meta connection banner */}
      {!metaLoading && (
        <div className={`mb-6 rounded-xl border p-4 flex items-center gap-4 ${isConnected ? "bg-blue-600/10 border-blue-500/20" : "bg-secondary/50 border-border"}`}>
          <div className="flex items-center gap-2 text-sm flex-1">
            {isConnected ? (
              <>
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span className="font-medium text-foreground">{metaConn.pageName}</span>
                <span className="text-muted-foreground text-xs">connected</span>
                {hasInstagram && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-pink-500/15 text-pink-400 border border-pink-500/20">+ Instagram</span>
                )}
              </>
            ) : (
              <>
                <Facebook className="h-4 w-4 text-blue-400 shrink-0" />
                <span className="text-muted-foreground">Connect Facebook &amp; Instagram to publish posts directly</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isConnected ? (
              <>
                <a
                  href={`/api/auth/meta/start?projectId=${projectId}`}
                  title="Switch to a different Facebook Page"
                  className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-blue-300 border border-border hover:border-blue-500/30 px-3 py-1.5 rounded-lg transition-colors"
                >
                  <RefreshCw className="h-3 w-3" />
                  Switch Page
                </a>
                <button
                  onClick={handleDisconnect}
                  disabled={disconnectMeta.isPending}
                  className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-red-400 border border-border hover:border-red-400/30 px-3 py-1.5 rounded-lg transition-colors disabled:opacity-50"
                >
                  {disconnectMeta.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Link2Off className="h-3 w-3" />}
                  Disconnect
                </button>
              </>
            ) : (
              <a
                href={`/api/auth/meta/start?projectId=${projectId}`}
                className="flex items-center gap-1.5 text-xs font-bold bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/30 px-3 py-1.5 rounded-lg transition-colors"
              >
                <Link2 className="h-3 w-3" />
                Connect Facebook / Instagram
              </a>
            )}
          </div>
        </div>
      )}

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
                    hasMetaConnection={isConnected}
                    hasInstagram={hasInstagram}
                    hasImage={!!post.imageUrl}
                    onPublished={(p) => showToast("success", `Published to ${p} successfully!`)}
                    onError={(msg) => showToast("error", msg)}
                  />
                  <ShareButtons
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
                    hasMetaConnection={isConnected}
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
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Generate Social Posts"
        subtitle={`Creating content for ${selectedPlatforms.join(", ")}`}
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        detectedLocale={project?.detectedLocale ?? undefined}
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
