import { useState } from "react";
import { useParams } from "wouter";
import {
  useListContent,
  useGenerateContent,
  useDeleteContent,
  useUpdateContent,
  useGetProject,
  getGetProjectQueryKey,
  getListContentQueryKey,
} from "@workspace/api-client-react";
import { motion } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, FileText, Zap, Trash2, ChevronDown, ChevronUp, Pencil, Save, X, Copy, Download, RefreshCw } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import GenerateModal from "@/components/ui/generate-modal";
import { TrialGate } from "@/components/ui/trial-gate";
import { useCurrentUser } from "@/hooks/use-current-user";
import { meetsMinPlanClient } from "@/lib/plan-access";

const typeOptions = ["blog", "whitepaper", "case-study", "landing-page", "email-sequence", "press-release"];

const typeColors: Record<string, string> = {
  blog: "bg-violet-500/15 text-violet-400 border-violet-500/20",
  whitepaper: "bg-cyan-500/15 text-cyan-400 border-cyan-500/20",
  "case-study": "bg-emerald-500/15 text-emerald-400 border-emerald-500/20",
  "landing-page": "bg-orange-500/15 text-orange-400 border-orange-500/20",
};

const CONTENT_STEPS = [
  "Analyzing your brand voice...",
  "Researching topic angles...",
  "Writing content structure...",
  "Crafting headlines and hooks...",
  "Optimizing for conversion...",
];

function ScoreBar({ label, value, color }: { label: string; value: number | null | undefined; color: string }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] text-muted-foreground">{label}</span>
        <span className="text-[10px] font-bold">{value ?? 0}</span>
      </div>
      <div className="h-1 bg-secondary rounded-full overflow-hidden">
        <motion.div
          initial={{ width: 0 }}
          animate={{ width: `${value ?? 0}%` }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className={`h-full rounded-full ${color}`}
        />
      </div>
    </div>
  );
}

export default function ProjectContent() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const [selectedType, setSelectedType] = useState("blog");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editMetaDescription, setEditMetaDescription] = useState("");
  const [editSeoKeywords, setEditSeoKeywords] = useState("");
  const [regeneratingId, setRegeneratingId] = useState<number | null>(null);

  const { data: project } = useGetProject(projectId, { query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId } });
  const { data: content, isLoading } = useListContent(projectId, { query: { queryKey: getListContentQueryKey(projectId), enabled: !!projectId } });
  const generateContent = useGenerateContent();
  const deleteContent = useDeleteContent();
  const updateContent = useUpdateContent();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: currentUser } = useCurrentUser();
  const canGenerate = meetsMinPlanClient(project?.plan, "get-going", currentUser);

  const handleSubmit = (_websiteUrl: string, instructions: string, locale: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      generateContent.mutate(
        { id: projectId, data: { type: selectedType, count: selectedType === "whitepaper" ? 1 : 3, prompt: instructions || undefined, targetLocale: locale || undefined } },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListContentQueryKey(projectId) });
            resolve();
          },
          onError: reject,
        }
      );
    });
  };

  const handleDelete = (contentId: number) => {
    deleteContent.mutate(
      { id: projectId, contentId },
      {
        onSuccess: () => queryClient.invalidateQueries({ queryKey: getListContentQueryKey(projectId) }),
        onError: () => toast({ title: "Error", variant: "destructive" }),
      }
    );
  };

  const startEdit = (item: { id: number; title: string; body?: string | null; metaDescription?: string | null; seoKeywords?: string | null }) => {
    setEditingId(item.id);
    setEditTitle(item.title ?? "");
    setEditBody(item.body ?? "");
    setEditMetaDescription(item.metaDescription ?? "");
    setEditSeoKeywords(item.seoKeywords ?? "");
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditTitle("");
    setEditBody("");
    setEditMetaDescription("");
    setEditSeoKeywords("");
  };

  const saveEdit = () => {
    if (editingId == null) return;
    updateContent.mutate(
      {
        id: projectId,
        contentId: editingId,
        data: {
          title: editTitle,
          body: editBody || null,
          metaDescription: editMetaDescription || null,
          seoKeywords: editSeoKeywords || null,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListContentQueryKey(projectId) });
          cancelEdit();
          toast({ title: "Saved", description: "Content updated." });
        },
        onError: () => toast({ title: "Error", variant: "destructive", description: "Could not save changes." }),
      }
    );
  };

  const handleRegenerate = async (contentId: number) => {
    setRegeneratingId(contentId);
    try {
      const res = await fetch(`/api/projects/${projectId}/content/${contentId}/regenerate`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
      });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        const msg = (b as { error?: string }).error || "Regeneration failed";
        throw new Error(msg);
      }
      await queryClient.invalidateQueries({ queryKey: getListContentQueryKey(projectId) });
      toast({ title: "Regenerated", description: "A fresh draft has been written." });
    } catch (err) {
      toast({ title: "Error", variant: "destructive", description: (err as Error).message });
    } finally {
      setRegeneratingId(null);
    }
  };

  const copyContent = async (item: { title: string; body?: string | null }) => {
    const text = `${item.title}\n\n${item.body ?? ""}`.trim();
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: "Copied", description: "Content copied to clipboard." });
    } catch {
      toast({ title: "Copy failed", variant: "destructive" });
    }
  };

  const exportContent = (item: { title: string; body?: string | null; type: string; metaDescription?: string | null; seoKeywords?: string | null }) => {
    const md = [
      `# ${item.title}`,
      "",
      item.body ?? "",
      "",
      item.metaDescription ? `> ${item.metaDescription}` : "",
      item.seoKeywords ? `\nKeywords: ${item.seoKeywords}` : "",
    ].filter(Boolean).join("\n").trim();
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${item.type}-${item.title.slice(0, 40).replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "content"}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Content Engine</h1>
          <p className="text-muted-foreground mt-1">AI-generated content tailored to your brand voice and ICP</p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          {canGenerate && (
            <>
              <select
                value={selectedType}
                onChange={(e) => setSelectedType(e.target.value)}
                className="bg-secondary border border-border rounded-xl px-4 py-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
              >
                {typeOptions.map((t) => <option key={t} value={t}>{t.replace(/-/g, " ")}</option>)}
              </select>
              <button
                onClick={() => setModalOpen(true)}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors"
              >
                <Zap className="h-4 w-4" />
                Generate Content
              </button>
            </>
          )}
        </div>
      </div>

      {!canGenerate ? (
        <TrialGate
          featureName="AI Content Engine"
          description="Included on Get-Going and higher. Generate blog posts, whitepapers, case studies, landing pages, and press releases grounded in your brand voice and ICP."
        />
      ) : isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : content && content.length > 0 ? (
        <div className="space-y-3">
          {content.map((item, i) => (
            <motion.div
              key={item.id}
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.06 }}
              className="rounded-xl bg-card border border-border overflow-hidden"
            >
              <div className="p-5 flex items-start gap-4">
                <div className="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                  <FileText className="h-4 w-4 text-primary" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    {editingId === item.id ? (
                      <input
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="flex-1 min-w-[120px] bg-secondary border border-border rounded-lg px-2 py-1 text-sm font-bold focus:outline-none focus:ring-2 focus:ring-primary/50"
                        placeholder="Title"
                      />
                    ) : (
                      <h3 className="font-bold text-sm leading-snug">{item.title}</h3>
                    )}
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${typeColors[item.type] ?? "bg-secondary text-muted-foreground border-border"}`}>
                      {item.type}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-3 mt-3">
                    <ScoreBar label="Hook" value={item.hookStrength} color="bg-violet-500" />
                    <ScoreBar label="Conversion" value={item.conversionPotential} color="bg-cyan-500" />
                    <ScoreBar label="Engagement" value={item.engagementPotential} color="bg-emerald-500" />
                    <ScoreBar label="Viral" value={item.viralPotential} color="bg-pink-500" />
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                    className="p-2 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                  >
                    {expandedId === item.id ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                  </button>
                  <button
                    onClick={() => startEdit(item)}
                    className="p-2 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                    title="Edit"
                  >
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    onClick={() => copyContent(item)}
                    className="p-2 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                    title="Copy to clipboard"
                  >
                    <Copy className="h-4 w-4" />
                  </button>
                  <button
                    onClick={() => exportContent(item)}
                    className="p-2 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                    title="Export as Markdown"
                  >
                    <Download className="h-4 w-4" />
                  </button>
                  <button
                    onClick={() => handleRegenerate(item.id)}
                    disabled={regeneratingId === item.id}
                    className="p-2 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground disabled:opacity-50"
                    title="Regenerate this piece"
                  >
                    {regeneratingId === item.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                  </button>
                  <button
                    onClick={() => handleDelete(item.id)}
                    className="p-2 rounded-lg hover:bg-destructive/20 transition-colors text-muted-foreground hover:text-rose-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
              {editingId === item.id ? (
                <div className="border-t border-border px-5 py-4 space-y-3">
                  <textarea
                    value={editBody}
                    onChange={(e) => setEditBody(e.target.value)}
                    rows={8}
                    className="w-full bg-secondary border border-border rounded-lg px-3 py-2 text-sm font-sans leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/50"
                    placeholder="Body copy..."
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      value={editMetaDescription}
                      onChange={(e) => setEditMetaDescription(e.target.value)}
                      placeholder="Meta description"
                      className="bg-secondary border border-border rounded-lg px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/50"
                    />
                    <input
                      value={editSeoKeywords}
                      onChange={(e) => setEditSeoKeywords(e.target.value)}
                      placeholder="SEO keywords (comma-separated)"
                      className="bg-secondary border border-border rounded-lg px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/50"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      onClick={cancelEdit}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border border-border hover:bg-secondary transition-colors"
                    >
                      <X className="h-3.5 w-3.5" /> Cancel
                    </button>
                    <button
                      onClick={saveEdit}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                    >
                      <Save className="h-3.5 w-3.5" /> Save
                    </button>
                  </div>
                </div>
              ) : (
                expandedId === item.id && item.body && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    className="border-t border-border px-5 py-4"
                  >
                    <pre className="text-xs text-muted-foreground whitespace-pre-wrap leading-relaxed font-sans max-h-80 overflow-y-auto">{item.body}</pre>
                  </motion.div>
                )
              )}
            </motion.div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-32 text-center">
          <FileText className="h-16 w-16 text-primary/30 mb-6" />
          <h2 className="text-2xl font-bold mb-3">No Content Yet</h2>
          <p className="text-muted-foreground mb-8 max-w-sm">Generate SEO-optimized blog posts, whitepapers, case studies, and more.</p>
          <button onClick={() => setModalOpen(true)} className="flex items-center gap-2 bg-primary text-primary-foreground font-bold px-6 py-3 rounded-xl">
            <Zap className="h-4 w-4" /> Generate Content
          </button>
        </div>
      )}

      <GenerateModal
        projectId={projectId}
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={`Generate ${selectedType.replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase())}`}
        subtitle="AI will write high-converting content tailored to your audience"
        useProjectContext
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        instructionsPlaceholder={`Examples:\n* Focus on SEO keyword clusters\n* Write for technical audiences\n* Include case study examples\n* Target early-stage founders`}
        processingSteps={CONTENT_STEPS}
        onSubmit={handleSubmit}
        ctaLabel="Generate Content"
      />
    </div>
  );
}
