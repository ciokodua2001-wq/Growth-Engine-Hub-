import { isLockedPlan } from "@/lib/plan-access";
import { useEffect, useState } from "react";
import { useParams } from "wouter";
import {
  useGetProject,
  useGenerateImage,
  getGetProjectQueryKey,
  ImageGenerateInputStyle,
  ImageGenerateInputOrientation,
} from "@workspace/api-client-react";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useTrialUsage } from "@/hooks/use-trial-usage";
import { downloadFile } from "@/lib/utils";
import {
  Image as ImageIcon, AlertCircle, Loader2, Sparkles, Download, ExternalLink,
} from "lucide-react";

// Creative Image Studio - dedicated module for AI image generation. Reuses the
// single Gemini-backed engine (POST /projects/:id/images/generate) already shared
// with other workflows; this page does not introduce a second implementation.

export default function ProjectImages() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);

  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState<ImageGenerateInputStyle>(ImageGenerateInputStyle.photorealistic);
  const [orientation, setOrientation] = useState<ImageGenerateInputOrientation>(ImageGenerateInputOrientation.landscape);
  const [count, setCount] = useState(1);
  // Optional exact commercial text (Layer B deterministic composition). When
  // supplied, these strings are rendered verbatim regardless of prompt parsing.
  const [brandName, setBrandName] = useState("");
  const [headline, setHeadline] = useState("");
  const [ctaText, setCtaText] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [generatedUrls, setGeneratedUrls] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data: project } = useGetProject(projectId, {
    query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId },
  });
  const { data: currentUser } = useCurrentUser();
  const isOwner = currentUser?.isOwner ?? false;
  const plan = isOwner ? "pro" : (project?.plan ?? "starter");
  const isTrial = isLockedPlan(plan);

  const generateImage = useGenerateImage();
  const { usage, refetch: refetchUsage } = useTrialUsage(projectId);

  // Trial allowance: 2 individual images total (cumulative across the trial).
  const trialLimit = usage?.limits.images ?? 2;
  const trialRemaining = isTrial && usage ? Math.max(0, trialLimit - (usage.images ?? 0)) : null;
  const trialExhausted = isTrial && trialRemaining === 0;
  const maxCount = isTrial ? Math.max(1, Math.min(4, trialRemaining ?? trialLimit)) : 4;
  useEffect(() => {
    setCount((c) => Math.min(c, maxCount));
  }, [maxCount]);

  const handleGenerate = async () => {
    setError(null);
    setGenerating(true);
    try {
      const overlay = {
        ...(brandName.trim() ? { businessName: brandName.trim() } : {}),
        ...(headline.trim() ? { headline: headline.trim() } : {}),
        ...(ctaText.trim() ? { cta: ctaText.trim() } : {}),
        ...(websiteUrl.trim() ? { website: websiteUrl.trim() } : {}),
      };
      const result = await generateImage.mutateAsync({
        id: projectId,
        data: { prompt: prompt || undefined, style, orientation, count, overlay } as unknown as { prompt?: string; style: typeof style; orientation: typeof orientation; count: number },
      });
      setGeneratedUrls((prev) => [...(result.urls ?? []), ...prev]);
      refetchUsage();
    } catch (err) {
      const e = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
      setError(e?.response?.data?.message ?? e?.response?.data?.error ?? e?.message ?? "Image generation failed");
    } finally {
      setGenerating(false);
    }
  };

  const styles: { value: ImageGenerateInputStyle; label: string }[] = [
    { value: ImageGenerateInputStyle.photorealistic, label: "Photo" },
    { value: ImageGenerateInputStyle.illustration, label: "Illustration" },
    { value: ImageGenerateInputStyle["3d"], label: "3D Render" },
    { value: ImageGenerateInputStyle.minimal, label: "Minimal" },
    { value: ImageGenerateInputStyle.cinematic, label: "Cinematic" },
  ];

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-[#00D4FF]/15 flex items-center justify-center">
            <ImageIcon className="w-5 h-5 text-[#00D4FF]" />
          </div>
          <div>
            <h1 className="text-2xl font-black tracking-tight">Creative Image Studio</h1>
            <p className="text-muted-foreground mt-1 text-sm">
              AI-generated marketing visuals rooted in your brand story
            </p>
          </div>
        </div>
        {isTrial && (
          <span className="self-start text-[10px] font-semibold px-2.5 py-1 rounded-full bg-[#00E676]/15 text-[#00E676] border border-[#00E676]/20">
            {trialRemaining === null ? `2 images on trial` : `${trialRemaining} of ${trialLimit} images remaining`}
          </span>
        )}
      </div>

      <div className="grid sm:grid-cols-2 gap-6">
        {/* Controls */}
        <div className="space-y-4">
          <div>
            <label className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-1.5 block">
              Prompt <span className="normal-case font-normal text-white/30">(leave blank to auto-generate from your brand)</span>
            </label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. Hero shot of our product on a clean white desk with soft shadows"
              rows={3}
              className="w-full px-3 py-2.5 rounded-xl bg-white/4 border border-white/8 text-sm text-white placeholder:text-white/25 resize-none focus:outline-none focus:border-[#00D4FF]/40"
            />
          </div>

          <details className="rounded-xl border border-white/10 bg-white/[0.02] px-3 py-2">
            <summary className="cursor-pointer text-xs font-semibold text-white/60">Exact commercial text (optional – rendered verbatim)</summary>
            <div className="grid grid-cols-2 gap-2 pt-3">
              <input aria-label="Business name" value={brandName} onChange={(e) => setBrandName(e.target.value)} maxLength={120}
                placeholder="Business name (e.g. QUANTIVARIAN)"
                className="px-2.5 py-2 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-white/25" />
              <input aria-label="Promotional headline" value={headline} onChange={(e) => setHeadline(e.target.value)} maxLength={160}
                placeholder="Headline / promotional wording"
                className="px-2.5 py-2 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-white/25" />
              <input aria-label="Call to action" value={ctaText} onChange={(e) => setCtaText(e.target.value)} maxLength={80}
                placeholder="CTA (e.g. SIGN UP FOR FREE TODAY)"
                className="px-2.5 py-2 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-white/25" />
              <input aria-label="Website URL" value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} maxLength={160}
                placeholder="Website (e.g. ng.quantivarian.com)"
                className="px-2.5 py-2 rounded-lg bg-white/5 border border-white/10 text-xs text-white placeholder:text-white/25" />
            </div>
            <p className="text-[11px] text-white/35 pt-2">Rendered deterministically into the downloadable image. Leave blank to read text from the prompt or business profile.</p>
          </details>

          <div>
            <label className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-1.5 block">Style</label>
            <div className="flex flex-wrap gap-1.5">
              {styles.map((s) => (
                <button
                  key={s.value}
                  onClick={() => setStyle(s.value)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all border ${
                    style === s.value
                      ? "border-[#00D4FF]/50 bg-[#00D4FF]/10 text-[#00D4FF]"
                      : "border-white/8 text-white/50 hover:border-white/20"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-1.5 block">Orientation</label>
              <div className="flex gap-1.5">
                {(["landscape", "portrait", "square"] as const).map((o) => (
                  <button
                    key={o}
                    onClick={() => setOrientation(o as ImageGenerateInputOrientation)}
                    className={`flex-1 py-2 rounded-lg text-xs font-semibold transition-all border capitalize ${
                      orientation === o
                        ? "border-[#00D4FF]/50 bg-[#00D4FF]/10 text-[#00D4FF]"
                        : "border-white/8 text-white/50 hover:border-white/20 hover:text-white/70"
                    }`}
                  >
                    {o}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-1.5 block">
                Count {isTrial && <span className="text-white/25 normal-case font-normal">(max {maxCount} of 2 trial images left)</span>}
              </label>
              <div className="flex gap-1.5">
                {Array.from({ length: maxCount }, (_, i) => i + 1).map((n) => (
                  <button
                    key={n}
                    onClick={() => setCount(n)}
                    className={`flex-1 py-2 rounded-lg text-xs font-semibold transition-all border ${
                      count === n
                        ? "border-[#00D4FF]/50 bg-[#00D4FF]/10 text-[#00D4FF]"
                        : "border-white/8 text-white/50 hover:border-white/20 hover:text-white/70"
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {error && (
            <p className="text-xs text-red-400 flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" /> {error}
            </p>
          )}

          {trialExhausted && (
            <p className="text-xs text-amber-300 flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              You&apos;ve used both images included in your trial. Upgrade your plan to generate more — your generated images stay in your Asset Library.
            </p>
          )}

          <button
            onClick={handleGenerate}
            disabled={generating || trialExhausted}
            className="w-full py-3 rounded-xl text-sm font-bold flex items-center justify-center gap-2 disabled:opacity-50 transition-all hover:opacity-90"
            style={{ background: "#00D4FF", color: "#040B14" }}
          >
            {generating ? (
              <><Loader2 className="w-4 h-4 animate-spin" /> Generating...</>
            ) : (
              <><Sparkles className="w-4 h-4" /> Generate {count > 1 ? `${count} Images` : "Image"}</>
            )}
          </button>
        </div>

        {/* Generated images gallery */}
        <div>
          {generatedUrls.length > 0 ? (
            <div className="grid grid-cols-2 xl:grid-cols-3 gap-2">
              {generatedUrls.slice(0, 8).map((url, i) => (
                <div key={`${url}-${i}`} className="relative rounded-xl overflow-hidden border border-white/8 aspect-video bg-white/3">
                  <img src={url} alt={`Generated ${i + 1}`} className="w-full h-full object-cover" />
                  {/* Always-visible action bar - the download control must never
                      hide behind a hover state (there is no hover on touch). */}
                  <div className="absolute inset-x-0 bottom-0 p-2 flex items-center justify-between gap-2 bg-gradient-to-t from-black/85 via-black/40 to-transparent">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void downloadFile(url, `growthforge-image-${i + 1}.png`);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#00D4FF] text-black text-xs font-bold hover:opacity-90 transition-opacity shadow-lg"
                    >
                      <Download className="w-3.5 h-3.5" /> Download
                    </button>
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30 text-white transition-colors"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <ExternalLink className="w-3.5 h-3.5 text-white" />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="h-full min-h-48 flex flex-col items-center justify-center rounded-xl border border-dashed border-white/8 text-center p-6">
              <ImageIcon className="w-10 h-10 text-white/15 mb-3" />
              <p className="text-sm text-white/25">Your generated images appear here</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
