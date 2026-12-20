import { useMemo, useState } from "react";
import { StorageIndicator } from "@/components/ui/storage-indicator";
import { useParams } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { downloadFile } from "@/lib/utils";
import {
  Loader2, FolderOpen, Video, Image as ImageIcon, FileText, Mail, Rss,
  Share2, Search, Download, ExternalLink, AlertCircle, Clock,
} from "lucide-react";

interface LibraryItem {
  id: number;
  category: "video" | "image" | "document" | "social" | "email" | "ad";
  label: string;
  title: string;
  previewUrl: string | null;
  downloadUrl: string | null;
  excerpt: string | null;
  sourceModule: string;
  status: string | null;
  createdAt: string;
}

const CATEGORIES: { key: string; label: string; icon: React.ComponentType<{ className?: string }>; color: string }[] = [
  { key: "all", label: "All", icon: FolderOpen, color: "text-muted-foreground" },
  { key: "video", label: "Videos", icon: Video, color: "text-violet-400" },
  { key: "image", label: "Images", icon: ImageIcon, color: "text-cyan-400" },
  { key: "document", label: "Documents", icon: FileText, color: "text-emerald-400" },
  { key: "social", label: "Social", icon: Share2, color: "text-pink-400" },
  { key: "email", label: "Email", icon: Mail, color: "text-blue-400" },
  { key: "ad", label: "Ads", icon: Rss, color: "text-orange-400" },
];

const CATEGORY_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  video: Video,
  image: ImageIcon,
  document: FileText,
  social: Share2,
  email: Mail,
  ad: Rss,
};

const SOURCE_LABEL: Record<string, string> = {
  videos: "Commercial Video Studio",
  content: "Content Engine",
  social: "Social Media",
  email: "Email Marketing",
  ads: "Ad Creatives",
};

function formatDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const day = 24 * 60 * 60 * 1000;
  if (diff < 60 * 60 * 1000) return `${Math.max(1, Math.floor(diff / 60000))}m ago`;
  if (diff < day) return `${Math.floor(diff / (60 * 60 * 1000))}h ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export default function ProjectAssets() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"newest" | "oldest" | "name">("newest");

  const { data, isLoading, isError, refetch } = useQuery<{ items: LibraryItem[]; total: number }>({
    queryKey: ["library", projectId],
    queryFn: async () => {
      const res = await fetch(`/api/projects/${projectId}/library`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
      }
      return res.json();
    },
    enabled: !!projectId,
  });

  const items = data?.items ?? [];

  const filtered = useMemo(() => {
    let list = items;
    if (category !== "all") list = list.filter((i) => i.category === category);
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      list = list.filter(
        (i) => i.title.toLowerCase().includes(q) || (i.excerpt ?? "").toLowerCase().includes(q) || i.label.toLowerCase().includes(q)
      );
    }
    const sorted = [...list];
    if (sort === "newest") sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    else if (sort === "oldest") sorted.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    else sorted.sort((a, b) => a.title.localeCompare(b.title));
    return sorted;
  }, [items, category, query, sort]);

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      <div className="mb-6">
        <h1 className="text-3xl font-black tracking-tight">Asset Library</h1>
        <p className="text-muted-foreground mt-1">Every generated and uploaded asset in this project, in one place</p>
        <div className="mt-3 max-w-md">
          <StorageIndicator />
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-3 mb-6">
        <div className="flex flex-wrap gap-1.5">
          {CATEGORIES.map((c) => {
            const Icon = c.icon;
            const active = category === c.key;
            const count = c.key === "all" ? items.length : items.filter((i) => i.category === c.key).length;
            return (
              <button
                key={c.key}
                onClick={() => setCategory(c.key)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all ${
                  active
                    ? "bg-primary/15 border-primary/30 text-primary"
                    : "border-white/10 text-muted-foreground hover:border-white/20 hover:text-foreground"
                }`}
              >
                <Icon className={`h-3.5 w-3.5 ${active ? "" : c.color}`} />
                {c.label}
                <span className="text-[10px] opacity-60">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 lg:ml-auto">
          <div className="relative flex-1 lg:flex-none lg:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search assets..."
              className="w-full pl-9 pr-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm placeholder:text-muted-foreground/60 focus:outline-none focus:border-primary/40"
            />
          </div>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as "newest" | "oldest" | "name")}
            className="py-2 px-3 rounded-lg bg-white/4 border border-white/10 text-sm text-foreground focus:outline-none focus:border-primary/40"
          >
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="name">Name A-Z</option>
          </select>
        </div>
      </div>

      {/* Body */}
      {isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : isError ? (
        <div className="text-center py-32">
          <p className="text-muted-foreground mb-3">Couldn't load the Asset Library.</p>
          <button onClick={() => refetch()} className="inline-flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm">
            <Loader2 className="h-4 w-4" /> Retry
          </button>
        </div>
      ) : filtered.length > 0 ? (
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map((asset, i) => {
            const Icon = CATEGORY_ICON[asset.category] ?? FileText;
            const sourceLabel = SOURCE_LABEL[asset.sourceModule];
            const hasImage = asset.category === "image" || asset.category === "social" || asset.category === "ad";
            return (
              <motion.div
                key={`${asset.sourceModule}-${asset.id}`}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i * 0.04, 0.4) }}
                className="flex flex-col rounded-xl bg-card border border-border overflow-hidden hover:border-border/60 transition-colors"
              >
                {/* Preview */}
                <div className="h-36 bg-secondary flex items-center justify-center relative overflow-hidden">
                  {hasImage && asset.previewUrl ? (
                    <img src={asset.previewUrl} alt={asset.title} className="w-full h-full object-cover" />
                  ) : asset.category === "video" && asset.previewUrl ? (
                    <div className="relative w-full h-full">
                      <img src={asset.previewUrl} alt={asset.title} className="w-full h-full object-cover" />
                      <div className="absolute inset-0 bg-black/30 flex items-center justify-center">
                        <Video className="h-8 w-8 text-white drop-shadow" />
                      </div>
                    </div>
                  ) : (
                    <Icon className="h-8 w-8 text-muted-foreground/40" />
                  )}
                  <span className="absolute top-2 left-2 text-[10px] font-bold px-2 py-0.5 rounded bg-black/60 text-white">{asset.label}</span>
                </div>

                {/* Body */}
                <div className="p-3 flex flex-col flex-1 gap-2">
                  <h3 className="text-sm font-semibold text-foreground leading-snug line-clamp-2" title={asset.title}>{asset.title}</h3>
                  {asset.excerpt && (
                    <p className="text-xs text-muted-foreground leading-relaxed line-clamp-3">{asset.excerpt}</p>
                  )}
                  <div className="mt-auto flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Clock className="h-3 w-3" />
                    {formatDate(asset.createdAt)}
                    {asset.status && asset.status !== "draft" && asset.status !== "active" && asset.status !== "complete" && (
                      <span className="ml-1 px-1.5 py-0.5 rounded bg-white/5 capitalize">{asset.status}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    {sourceLabel && (
                      <a
                        href={`/projects/${projectId}/${asset.sourceModule}`}
                        className="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg border border-white/10 text-xs font-semibold text-muted-foreground hover:text-foreground hover:border-white/20 transition-colors"
                      >
                        Open in {sourceLabel}
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                    {asset.downloadUrl && (
                      <button
                        onClick={() => void downloadFile(asset.downloadUrl!, `${asset.sourceModule}-${asset.id}`)}
                        title="Download"
                        className="shrink-0 p-2 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
                      >
                        <Download className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-32 text-center">
          {items.length === 0 ? (
            <>
              <FolderOpen className="h-16 w-16 text-primary/30 mb-6" />
              <h2 className="text-2xl font-bold mb-3">Asset Library is Empty</h2>
              <p className="text-muted-foreground max-w-sm">
                Generate content, videos, ads, and emails in other sections - they'll appear here automatically.
              </p>
            </>
          ) : (
            <>
              <AlertCircle className="h-12 w-12 text-muted-foreground/40 mb-4" />
              <p className="text-muted-foreground">No assets match your filters.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
