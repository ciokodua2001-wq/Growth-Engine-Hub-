import { isLockedPlan } from "@/lib/plan-access";
import { useState, useEffect, useRef, useCallback, type PointerEvent as ReactPointerEvent } from "react";
import { useParams } from "wouter";
import {
  useListVideos,
  useGenerateVideos,
  useGetProject,
  useStartVideoRender,
  useGetVideoRenderStatus,
  useGetProjectUsage,
  useUpdateVideo,
  getListVideosQueryKey,
  getGetVideoRenderStatusQueryKey,
  getGetProjectQueryKey,
} from "@workspace/api-client-react";
import type { Video as VideoModel } from "@workspace/api-client-react";
import { motion, AnimatePresence } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import {
  Loader2, Video as VideoIcon, Play, Sparkles, Film, Check, X,
  AlertCircle, ChevronDown, ChevronUp, RefreshCw,
  Lock, Download, ExternalLink, Image as LogoIcon,
  Search, Filter, Clock, Archive, BarChart3, RotateCcw,
  Upload,
} from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";
import ScriptFidelityPanel from "@/components/ui/script-fidelity-panel";
import CaptionEditor, { type CaptionEditorHandle } from "@/components/ui/caption-editor";
import VideoWalletWidget from "@/components/video-wallet-widget";
import { useCurrentUser } from "@/hooks/use-current-user";
import { downloadFile } from "@/lib/utils";

// ── Cinematic Plan types ──────────────────────────────────────────────────────
type AspectRatio = "16:9" | "9:16" | "1:1" | "4:5";

interface CinematicShot {
  shotNumber: number;
  duration: number;
  dialogue: string; // exact words actor speaks in this shot
  environment: string;
  subjectAction: string;
  facialExpression: string;
  bodyMovement: string;
  cameraMovement: string;
  lensStyle: string;
  lighting: string;
  visualEffects: string;
  transition: string;
}

interface CinematicPlan {
  visualStyle: string;
  characterDescription: string;
  environment: string;
  lighting: string;
  cameraLanguage: string;
  performanceDirection: string;
  shots: CinematicShot[];
  textOverlayPlacement: string;
  finalHeroShot: string;
}

/** Shape returned by GET /api/projects/:id/endcard (live end card preview). */
interface EndCardPreview {
  content: {
    brandName: string;
    headline: string;
    cta: string;
    website: string;
    phone: string;
    palette: { background: string; accent: string; foreground: string };
    overridden: { headline: boolean; cta: boolean; website: boolean };
    hasCustomLogo: boolean;
    headlineLines?: { line1: string; line2: string | null };
  };
  style: string;
  requestedStyle: string;
  styles?: ReadonlyArray<{ id: string; label: string; blurb: string }>;
  layout?: { width: number; height: number; headlineLines: number; headlineFontSize: number; brandFontSize: number; ctaFontSize: number };
  defaultDurationSec: number;
  fadeSec: number;
  previewDataUrl: string;
}

/** One post-processing export produced by the unified pipeline. */
type PipelineExportInfo = {
  assemblyId: number;
  url: string;
  downloadUrl?: string;
  durationSec?: number;
  steps: string[];
  version: number;
};
/** One enhancement COMBINATION rendered by the pipeline: "logo", "captions",
 *  "endCard", "captions+logo", "captions+logo+endCard", ... Each is a separate
 *  immutable asset with its own assembly id, preview URL and download URL. */
type VariantInfo = {
  variantKey: string;
  steps: string[];
  assemblyId: number;
  url: string;
  downloadUrl: string;
  durationSec: number;
  fileSizeBytes: number;
  upToDate: boolean;
  completedAt: string | null;
};
/** Canonical variant key: the implied stages in pipeline order, so "logo" +
 *  "captions" and "captions" + "logo" are the same cached asset. */
const VARIANT_STAGE_ORDER = ["captions", "logo", "endCard"] as const;
function canonicalKey(steps: readonly string[]): string {
  return VARIANT_STAGE_ORDER.filter((s) => steps.includes(s)).join("+");
}
type PipelinePatch = {
  logo?: { assetId: number; x: number; y: number; scale: number } | null;
  captions?: { preset?: string; x?: number; y?: number; scale?: number } | null;
  endCard?: Record<string, unknown> | null;
};

/** Result of POST /videos/:videoId/endcard (FFmpeg-only, no AI charge). */
interface EndCardExport {
  assemblyId: number;
  url: string;
  downloadUrl: string;
  style: string;
  headline: string;
  cta: string;
  website: string;
  hasLogo: boolean;
  durationSec: number;
  mainDurationSec: number;
  fileSizeBytes: number;
  replaced: boolean;
}

const END_CARD_DURATIONS = [2, 2.5, 3, 4, 5] as const;
/** Assembly formats the preview endpoint knows about, keyed by studio aspect ratio. */
function endCardFormatFor(aspect: AspectRatio): "landscape" | "square" | "vertical" {
  if (aspect === "9:16") return "vertical";
  if (aspect === "1:1" || aspect === "4:5") return "square";
  return "landscape";
}

function parseCinematicPlan(json: string | null | undefined): CinematicPlan | null {
  if (!json) return null;
  try { return JSON.parse(json) as CinematicPlan; } catch { return null; }
}

// ── Cinematic Blueprint Viewer ────────────────────────────────────────────────
function CinematicBlueprintViewer({ plan, script }: { plan: CinematicPlan; script?: string | null }) {
  return (
    <div className="mt-4 pt-4 border-t border-border space-y-4">
      {/* Production Brief */}
      <div className="rounded-xl bg-white/2 border border-white/8 p-3 space-y-3">
        <p className="text-[10px] font-black text-[#00E676] uppercase tracking-widest">Production Brief</p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2.5">
          {([
            ["Visual Style", plan.visualStyle],
            ["Environment", plan.environment],
            ["Lighting", plan.lighting],
            ["Camera Language", plan.cameraLanguage],
          ] as [string, string][]).map(([label, value]) => (
            <div key={label}>
              <p className="text-[9px] font-semibold text-white/30 uppercase tracking-wider">{label}</p>
              <p className="text-[11px] text-white/70 mt-0.5 leading-snug">{value}</p>
            </div>
          ))}
        </div>
        {plan.characterDescription && (
          <div className="pt-2.5 border-t border-white/6">
            <p className="text-[9px] font-semibold text-white/30 uppercase tracking-wider">Character</p>
            <p className="text-[11px] text-white/70 mt-0.5 leading-snug">{plan.characterDescription}</p>
          </div>
        )}
        {plan.performanceDirection && (
          <div>
            <p className="text-[9px] font-semibold text-white/30 uppercase tracking-wider">Performance Direction</p>
            <p className="text-[11px] text-white/70 mt-0.5 leading-snug">{plan.performanceDirection}</p>
          </div>
        )}
      </div>

      {/* Shot List */}
      <div>
        <p className="text-[10px] font-black text-white/35 uppercase tracking-widest mb-2.5">
          Shot List · {plan.shots.length} Shot{plan.shots.length !== 1 ? "s" : ""}
        </p>
        <div className="space-y-2">
          {plan.shots.map((shot) => (
            <div key={shot.shotNumber} className="rounded-xl bg-white/2 border border-white/6 p-3">
              <div className="flex items-center gap-2 mb-2 flex-wrap">
                <span className="text-[10px] font-black text-[#00D4FF] bg-[#00D4FF]/10 border border-[#00D4FF]/20 px-2 py-0.5 rounded-md">
                  SHOT {shot.shotNumber}
                </span>
                <span className="text-[10px] text-white/35">{shot.duration}s</span>
                <span className="text-[10px] font-semibold text-white/55 truncate">{shot.cameraMovement}</span>
                {shot.lensStyle && (
                  <span className="text-[10px] text-white/25 ml-auto truncate">{shot.lensStyle}</span>
                )}
              </div>
              {/* Actor dialogue for this shot */}
              {shot.dialogue ? (
                <div className="mb-2.5 rounded-lg bg-[#00E676]/6 border border-[#00E676]/15 px-2.5 py-2">
                  <p className="text-[9px] font-black text-[#00E676]/50 uppercase tracking-widest mb-1">Actor Line</p>
                  <p className="text-xs text-white/85 leading-snug italic">"{shot.dialogue}"</p>
                </div>
              ) : (
                <p className="text-[9px] text-white/25 mb-2 italic">Silent - no spoken line</p>
              )}
              <p className="text-xs text-white/60 leading-snug mb-2">{shot.subjectAction}</p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                {([
                  ["Expression", shot.facialExpression],
                  ["Body", shot.bodyMovement],
                  ["Lighting", shot.lighting],
                  ["Transition", shot.transition],
                ] as [string, string][]).map(([label, value]) =>
                  value && value.toLowerCase() !== "none" ? (
                    <div key={label} className="flex items-start gap-1">
                      <span className="text-[9px] text-white/25 shrink-0 mt-0.5">{label}:</span>
                      <span className="text-[9px] text-white/50 leading-snug">{value}</span>
                    </div>
                  ) : null
                )}
              </div>
              {shot.environment && (
                <p className="text-[9px] text-white/30 mt-1.5 italic">{shot.environment}</p>
              )}
              {shot.visualEffects && !["none", "n/a", "no effects"].includes(shot.visualEffects.toLowerCase()) && (
                <p className="text-[9px] text-[#14F195]/70 mt-1.5">✦ {shot.visualEffects}</p>
              )}
            </div>
          ))}

          {/* End card segment - the last beat of the same rendered timeline */}
          <div className="rounded-xl bg-[#00E676]/5 border border-dashed border-[#00E676]/25 p-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10px] font-black text-[#00E676] bg-[#00E676]/10 border border-[#00E676]/25 px-2 py-0.5 rounded-md">
                SHOT {plan.shots.length + 1}
              </span>
              <span className="text-[10px] text-white/35">+3s</span>
              <span className="text-[10px] font-semibold text-white/55">Branded end card (auto-appended)</span>
            </div>
            <p className="text-[10px] text-white/35 mt-1.5 leading-snug">
              Your logo, brand name and call to action crossfade in from the last shot and close the same MP4 file - tune or disable it in the production panel below.
            </p>
          </div>
        </div>
      </div>

      {/* Post-production details */}
      <div className="grid gap-2">
        {plan.textOverlayPlacement && (
          <div className="rounded-xl bg-white/2 border border-white/6 p-2.5">
            <p className="text-[9px] font-black text-white/30 uppercase tracking-widest mb-1">Text Overlays</p>
            <p className="text-[11px] text-white/60 leading-snug">{plan.textOverlayPlacement}</p>
          </div>
        )}
        {plan.finalHeroShot && (
          <div className="rounded-xl bg-[#00D4FF]/4 border border-[#00D4FF]/10 p-2.5">
            <p className="text-[9px] font-black text-[#00D4FF]/60 uppercase tracking-widest mb-1">Final Hero Shot</p>
            <p className="text-[11px] text-white/60 leading-snug">{plan.finalHeroShot}</p>
          </div>
        )}
      </div>

      {/* Actor Script */}
      {script && (
        <div>
          <p className="text-[10px] font-black text-white/35 uppercase tracking-widest mb-2">Actor Script</p>
          <div className="rounded-xl bg-[#00E676]/4 border border-[#00E676]/12 p-3">
            <pre className="text-xs text-white/80 whitespace-pre-wrap leading-relaxed font-sans">{script}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Trial gate: hardcoded sample blueprint preview ────────────────────────────
const SAMPLE_BLUEPRINT: CinematicPlan = {
  visualStyle: "Clean corporate minimalism with dynamic motion - crisp whites and deep navy, punctuated by electric accent lighting. Shot to feel like a premium product launch.",
  characterDescription: "Founder in her 30s - sharp, confident, well-tailored blazer. Radiates the energy of someone who has already solved the problem.",
  environment: "Modern open-plan office at golden hour. Floor-to-ceiling windows. City skyline behind. Laptop open on a minimal glass desk.",
  lighting: "Motivated window key - soft key, blue fill from off-camera LED. Lens flares on glass surfaces.",
  cameraLanguage: "Handheld with intent - smooth but alive. Push-ins on key emotional beats. 50mm for dialogue, 85mm for hero shots.",
  performanceDirection: "Quiet confidence. No overselling. The product speaks for itself - she just invites you in.",
  textOverlayPlacement: "Lower-third brand lockup on opener. Product name animates in at midpoint. CTA card at end with URL.",
  finalHeroShot: "Slow pull back from laptop screen showing the dashboard - founder smiling knowingly at camera, city glowing behind her.",
  shots: [
    {
      shotNumber: 1,
      duration: 5,
      dialogue: "You didn't start a business to spend all day managing it.",
      environment: "Tight on founder's eyes - shallow depth, city blurred behind",
      subjectAction: "Founder looks directly into camera, a slight knowing smile forming",
      facialExpression: "Calm confidence - the look of someone who found the answer",
      bodyMovement: "Still. Minimal. Presence over movement.",
      cameraMovement: "Very slow push in to extreme close-up",
      lensStyle: "85mm f/1.4 - cinematic bokeh",
      lighting: "Single window key, cool blue fill",
      transition: "Cut on the word 'managing'",
      visualEffects: "Subtle lens flare from window reflection",
    },
    {
      shotNumber: 2,
      duration: 8,
      dialogue: "GrowthForge reads your business and builds your marketing department in minutes.",
      environment: "Over-the-shoulder - laptop screen showing the dashboard loading with AI-generated content",
      subjectAction: "Founder types URL, watches results populate in real time",
      facialExpression: "Focused, then impressed - eyebrows lifting as content appears",
      bodyMovement: "Leans forward slightly, elbows on desk",
      cameraMovement: "Rack focus from founder's face to laptop screen mid-sentence",
      lensStyle: "50mm f/2.0",
      lighting: "Screen glow on face + window key",
      transition: "Smash cut to screen recording insert",
      visualEffects: "Screen reflection in glasses",
    },
    {
      shotNumber: 3,
      duration: 10,
      dialogue: "Competitors. Strategy. Social posts, email campaigns, video - generated and ready to publish.",
      environment: "Split-screen of dashboard features - competitor cards, strategy docs, content tiles",
      subjectAction: "Founder scrolls through dashboard, taps each section with natural confidence",
      facialExpression: "Engaged, gesturing - natural, not rehearsed",
      bodyMovement: "Points at screen as features appear",
      cameraMovement: "Static wide - then three fast ECUs of each feature loading",
      lensStyle: "35mm wide, macro for screen detail",
      lighting: "Even ambient - product clarity over mood",
      transition: "Fast cuts synced to voiceover beats",
      visualEffects: "Motion graphics callouts highlight each feature on screen",
    },
    {
      shotNumber: 4,
      duration: 7,
      dialogue: "Start free. No credit card. Your entire marketing engine - live in seven minutes.",
      environment: "Hero shot - founder standing, laptop closed, full city skyline visible",
      subjectAction: "Turns to face camera, confident and inviting",
      facialExpression: "Open, warm, direct - close of a trusted advisor",
      bodyMovement: "Natural weight shift, open body language",
      cameraMovement: "Slow pull back to reveal full environment",
      lensStyle: "24mm - environmental context",
      lighting: "Golden hour backlight, rim light on shoulders",
      transition: "Fade to brand card",
      visualEffects: "Warm lens flare on pull back",
    },
  ],
};

const SAMPLE_SCRIPT = `SHOT 1 - OPEN ON FOUNDER
"You didn't start a business to spend all day managing it."

SHOT 2 - PRODUCT REVEAL
"GrowthForge reads your business and builds your marketing department in minutes."

SHOT 3 - FEATURE SHOWCASE (V/O over screen recordings)
"Competitors. Strategy. Social posts, email campaigns, video - generated and ready to publish."

SHOT 4 - CLOSE / CTA
"Start free. No credit card. Your entire marketing engine - live in seven minutes."

[END CARD: GrowthForge · UseGrowthForge.com · Start Free Trial]`;

function VideoStudioTrialGate() {
  return (
    <div className="mt-2">
      {/* Label */}
      <p className="text-[10px] font-semibold text-white/25 uppercase tracking-widest mb-3 flex items-center gap-2">
        <Lock className="w-3 h-3" /> Sample Blueprint - Paid Plans Only
      </p>

      <div className="relative rounded-2xl overflow-hidden border border-white/8">
        {/* Blurred preview of a real blueprint */}
        <div className="pointer-events-none select-none" style={{ filter: "blur(3px)", opacity: 0.45 }}>
          {/* Fake card header */}
          <div className="px-4 pt-4 pb-3 border-b border-white/6 flex items-center gap-3">
            <span className="text-[10px] font-black text-violet-400 bg-violet-500/15 border border-violet-500/20 px-2 py-0.5 rounded-full">PROMO</span>
            <p className="text-sm font-bold text-white">30-Second Brand Commercial - Launch Campaign</p>
            <span className="ml-auto text-[10px] text-white/25 shrink-0">4 Shots · 30s</span>
          </div>
          {/* Blueprint content */}
          <div className="px-4 pb-4 max-h-80 overflow-hidden">
            <CinematicBlueprintViewer plan={SAMPLE_BLUEPRINT} script={SAMPLE_SCRIPT} />
          </div>
        </div>

        {/* Upgrade overlay */}
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 bg-[#040B14]/50 backdrop-blur-[2px]">
          <div className="rounded-2xl border border-[#00E676]/25 bg-[#040B14]/92 backdrop-blur-md p-8 max-w-md w-full text-center"
            style={{ boxShadow: "0 0 60px rgba(0,230,118,0.06), 0 25px 50px rgba(0,0,0,0.6)" }}>
            <div className="w-12 h-12 rounded-2xl bg-[#00E676]/15 border border-[#00E676]/25 flex items-center justify-center mx-auto mb-4">
              <Film className="w-6 h-6 text-[#00E676]" />
            </div>
            <h3 className="text-xl font-black text-white mb-2">AI Commercial Studio</h3>
            <p className="text-sm text-white/55 mb-2 leading-relaxed">
              That's a real blueprint above - actor scripts, cinematic shot lists, and production notes generated for your actual brand.
            </p>
            <p className="text-xs text-white/30 mb-6 leading-relaxed">
              Upgrade to generate up to 120 Promotional Videos per month and render them into broadcast-ready AI commercials with AI voiceover and cinematic footage.
            </p>
            <a
              href="/plans"
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl font-bold text-sm text-black transition-all hover:scale-[1.02] active:scale-[0.99]"
              style={{ background: "#00E676", boxShadow: "0 0 28px rgba(0,230,118,0.3)" }}
            >
              <Sparkles className="w-4 h-4" /> Upgrade to Unlock Studio
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

const typeColors: Record<string, string> = {
  promo: "bg-violet-500/15 text-violet-400 border-violet-500/20",
  product: "bg-cyan-500/15 text-cyan-400 border-cyan-500/20",
  social: "bg-pink-500/15 text-pink-400 border-pink-500/20",
};

const VIDEO_STEPS = [
  "Studying your brand and audience...",
  "Writing high-converting scripts...",
  "Designing cinematic storyboards...",
  "Engineering hooks for maximum attention...",
  "Assembling your commercial production pack...",
];

const IMAGE_STEPS = [
  "Reading your brand context...",
  "Crafting the visual prompt...",
  "Generating marketing image...",
  "Finalizing output...",
];

type RenderResolution = "1080p";

function ScoreBar({ label, value, color }: { label: string; value: number | null | undefined; color: string }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-xs font-bold">{value ?? 0}</span>
      </div>
      <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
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

function RenderStatusBadge({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    idle:       { label: "Ready to Produce", cls: "bg-white/5 text-white/30 border-white/10" },
    queued:     { label: "In Queue",         cls: "bg-yellow-500/15 text-yellow-400 border-yellow-500/20" },
    processing: { label: "Producing...",       cls: "bg-blue-500/15 text-blue-400 border-blue-500/20" },
    complete:   { label: "Delivered",         cls: "bg-[#00E676]/15 text-[#00E676] border-[#00E676]/20" },
    failed:     { label: "Needs Attention",  cls: "bg-red-500/15 text-red-400 border-red-500/20" },
  };
  const { label, cls } = map[status] ?? map["idle"];
  return (
    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${cls}`}>
      {label}
    </span>
  );
}

// ── Render Panel (shown inside selected video card) ───────────────────────────
const RENDER_STEPS = [
  { after: 0,    label: "Preparing your production..." },
  { after: 15,   label: "Recording AI voiceover..." },
  { after: 40,   label: "Filming AI video scenes..." },
  { after: 90,   label: "Scene production in progress (~10 min)..." },
  { after: 600,  label: "Assembling your final commercial..." },
];

function RenderPanel({
  video,
  projectId,
  isTrial,
  isStarterPlan,
}: {
  video: VideoModel;
  projectId: number;
  isTrial: boolean;
  isStarterPlan: boolean;
}) {
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("16:9");
  // ── Branded end card: on by default, previewed exactly as it will render ────
  const [endCardEnabled, setEndCardEnabled] = useState(true);
  const [endCardHeadline, setEndCardHeadline] = useState("");
  const [endCardCta, setEndCardCta] = useState("");
  const [endCardWebsite, setEndCardWebsite] = useState("");
  const [endCardDuration, setEndCardDuration] = useState(3);
  const [endCardPreview, setEndCardPreview] = useState<EndCardPreview | null>(null);
  const [endCardPreviewLoading, setEndCardPreviewLoading] = useState(false);
  const [endCardStyle, setEndCardStyle] = useState("auto");
  const [endCardApplyBusy, setEndCardApplyBusy] = useState(false);
  const [endCardApplyError, setEndCardApplyError] = useState<string | null>(null);
  const [stageNotice, setStageNotice] = useState<string | null>(null);
  // End-card logo size: independent of the watermark size, live-previewed.
  const [endCardLogoScale, setEndCardLogoScale] = useState(1);
  const [renderAvailable, setRenderAvailable] = useState(false);
  const [locallyStarted, setLocallyStarted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [cancellingRender, setCancellingRender] = useState(false);
  const [logoAssets, setLogoAssets] = useState<Array<{ id: number; name: string; url: string | null; mimeType: string | null }>>([]);
  const [logoAssetId, setLogoAssetId] = useState<number | null>(null);
  const [logoPosition, setLogoPosition] = useState({ x: 0.82, y: 0.82, scale: 0.2 });
  const logoStageRef = useRef<HTMLDivElement | null>(null);
  // Drag the badge anywhere in the frame. The preview maths is deliberately
  // identical to the ffmpeg composite (centre-anchored at x/y, width = scale x
  // frame width, aspect preserved), so what the customer drags is exactly what
  // renders - no 95% clamp in the preview that the render does not apply.
  const startLogoDrag = (event: ReactPointerEvent<HTMLImageElement>) => {
    event.preventDefault();
    const stage = logoStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const moveTo = (moveEvent: PointerEvent) => {
      const x = (moveEvent.clientX - rect.left) / rect.width;
      const y = (moveEvent.clientY - rect.top) / rect.height;
      setLogoPosition(prev => ({ ...prev, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }));
    };
    const stop = () => {
      window.removeEventListener("pointermove", moveTo);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", moveTo);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [logoUploadBusy, setLogoUploadBusy] = useState(false);
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [refineStartSec, setRefineStartSec] = useState("");
  const [refineEndSec, setRefineEndSec] = useState("");
  const [refineInstruction, setRefineInstruction] = useState("");
  const [refineBusy, setRefineBusy] = useState(false);
  const [refineError, setRefineError] = useState<string | null>(null);
  // Launch flag: hide the "Refine a part" segment-editor for now. Flip to true
  // to bring it back - the handler/state below are intentionally kept intact.
  const SHOW_REFINE_SECTION = false;
  // ── Unified post-processing pipeline ───────────────────────────────────────
  // Every enhancement COMBINATION ("logo", "captions", "endCard",
  // "captions+logo", "captions+logo+endCard", ...) is its own immutable asset
  // with its own assembly id, storage object, preview URL and download URL.
  // Applying one stage therefore never overwrites another stage's finished
  // file, and the original AI render is never touched at all.
  const [variants, setVariants] = useState<Record<string, VariantInfo>>({});
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const captionParamsRef = useRef<{ preset?: string; x?: number; y?: number; scale?: number }>({});
  const [captionsActive, setCaptionsActive] = useState(false);
  const [compositeBusy, setCompositeBusy] = useState(false);
  const [compositeError, setCompositeError] = useState<string | null>(null);
  const captionEditorRef = useRef<CaptionEditorHandle | null>(null);

  // Finalize & Export: the three independently selectable enhancements, and the
  // result of exporting the chosen combination.
  const [exportPick, setExportPick] = useState({ logo: false, captions: false, endCard: false });
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const handleCaptionStateChange = useCallback((state: {
    captionsEnabled: boolean;
    exportAssemblyId: number | null;
    captionPreset?: string;
    captionX?: number;
    captionY?: number;
    captionScale?: number;
  }) => {
    setCaptionsActive(state.captionsEnabled);
    captionParamsRef.current = {
      preset: state.captionPreset ?? captionParamsRef.current.preset,
      x: state.captionX ?? captionParamsRef.current.x,
      y: state.captionY ?? captionParamsRef.current.y,
      scale: state.captionScale ?? captionParamsRef.current.scale,
    };
  }, []);

  /** Apply a change to the server-side enhancement recipe and render ONLY the
   *  combination that change represents. The returned asset is stored under its
   *  own combination key ("logo", "captions", "endCard", ...), so this can never
   *  replace another stage's finished output. FFmpeg only. */
  const applyPipelinePatch = useCallback(async (patch: PipelinePatch, include?: string[]): Promise<PipelineExportInfo> => {
    setPipelineError(null);
    const response = await fetch(`/api/projects/${projectId}/videos/${video.id}/enhancements`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(include && include.length ? { ...patch, include } : patch),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.assemblyId || !payload?.url) {
      const message = payload?.message ?? payload?.error ?? "Could not apply the enhancement.";
      setPipelineError(message);
      throw new Error(message);
    }
    const steps: string[] = Array.isArray(payload.steps) ? payload.steps : [];
    const info: PipelineExportInfo = {
      assemblyId: payload.assemblyId,
      url: payload.url,
      downloadUrl: payload.downloadUrl,
      durationSec: Number(payload.durationSec ?? 0),
      steps,
      version: Number(payload.version ?? 0),
    };
    const key = canonicalKey(payload.variantKey ? String(payload.variantKey).split("+") : steps);
    if (key) {
      const variant: VariantInfo = {
        variantKey: key,
        steps,
        assemblyId: info.assemblyId,
        url: info.url,
        downloadUrl: info.downloadUrl ?? `/api/projects/${projectId}/videos/${video.id}/assemblies/${info.assemblyId}/download`,
        durationSec: Number(payload.durationSec ?? 0),
        fileSizeBytes: Number(payload.fileSizeBytes ?? 0),
        upToDate: true,
        completedAt: null,
      };
      setVariants(prev => ({ ...prev, [key]: variant }));
    }
    return info;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, video.id]);

  const queryClient = useQueryClient();

  const startRender = useStartVideoRender();

  useEffect(() => {
    let active = true;
    fetch(`/api/projects/${projectId}/assets`, { credentials: "include" })
      .then(response => response.ok ? response.json() : [])
      .then((assets: Array<{ id: number; name: string; url: string | null; mimeType: string | null }>) => {
        if (active) setLogoAssets(assets.filter(asset => asset.mimeType?.toLowerCase() === "image/png").map(asset => ({ ...asset, url: `/api/projects/${projectId}/assets/${asset.id}/content` })));
      })
      .catch(() => { if (active) setLogoAssets([]); });
    return () => { active = false; };
  }, [projectId]);

  useEffect(() => {
    let active = true;
    fetch("/api/video-render-capabilities", { credentials: "include" })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (active) {
          setRenderAvailable(data?.enabled === true);
        }
      })
      .catch(() => { if (active) setRenderAvailable(false); });
    return () => { active = false; };
  }, []);

  // Restore the stored enhancement recipe + export, so a reload never looks
  // like an applied logo, caption set or end card was lost.
  useEffect(() => {
    let active = true;
    fetch(`/api/projects/${projectId}/videos/${video.id}/enhancements`, { credentials: "include" })
      .then(r => r.ok ? r.json() : null)
      .then((data: { recipe?: Record<string, any>; variants?: Record<string, any>; version?: number } | null) => {
        if (!active || !data) return;
        const recipe = data.recipe ?? {};
        if (recipe.logo?.assetId) {
          setLogoAssetId(Number(recipe.logo.assetId));
          setLogoPosition({ x: Number(recipe.logo.x ?? 0.82), y: Number(recipe.logo.y ?? 0.82), scale: Number(recipe.logo.scale ?? 0.2) });
        }
        if (recipe.endCard) {
          setEndCardEnabled(true);
          if (recipe.endCard.headline) setEndCardHeadline(recipe.endCard.headline);
          if (recipe.endCard.cta) setEndCardCta(recipe.endCard.cta);
          if (recipe.endCard.website) setEndCardWebsite(recipe.endCard.website);
          if (recipe.endCard.style) setEndCardStyle(recipe.endCard.style);
          if (Number(recipe.endCard.durationSec) > 0) setEndCardDuration(Number(recipe.endCard.durationSec));
          setEndCardLogoScale(Number(recipe.endCard.logoScale ?? 1));
        } else if (Object.keys(recipe).length > 0) {
          setEndCardEnabled(false);
        }
        // Restore every finished combination so each reviewer shows ITS OWN
        // file again after a refresh - never one shared export.
        if (data.variants && typeof data.variants === "object") {
          const map: Record<string, VariantInfo> = {};
          for (const [key, raw] of Object.entries(data.variants as Record<string, any>)) {
            if (!raw?.assemblyId || !raw?.url) continue;
            map[key] = {
              variantKey: key,
              steps: Array.isArray(raw.steps) ? raw.steps : key.split("+"),
              assemblyId: Number(raw.assemblyId),
              url: String(raw.url),
              downloadUrl: raw.downloadUrl
                ?? `/api/projects/${projectId}/videos/${video.id}/assemblies/${raw.assemblyId}/download`,
              durationSec: Number(raw.durationSec ?? 0),
              fileSizeBytes: Number(raw.fileSizeBytes ?? 0),
              upToDate: Boolean(raw.upToDate),
              completedAt: raw.completedAt ?? null,
            };
          }
          setVariants(map);
        }
      })
      .catch(() => { /* panel still works without the stored recipe */ });
    return () => { active = false; };
  }, [projectId, video.id]);

  // Poll render status when in progress (either from DB or just started locally)
  const renderInProgress =
    locallyStarted ||
    video.renderStatus === "queued" ||
    video.renderStatus === "processing";

  const { data: renderStatus } = useGetVideoRenderStatus(
    projectId,
    video.id,
    {
      query: {
        queryKey: getGetVideoRenderStatusQueryKey(projectId, video.id),
        enabled: renderInProgress,
        refetchInterval: renderInProgress ? 5000 : false,
      },
    }
  );

  // Elapsed-time ticker so the step label advances meaningfully
  useEffect(() => {
    if (!renderInProgress) return;
    const t = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [renderInProgress]);

  // Sync locallyStarted back off once the DB confirms queued/processing/complete/failed
  const polledStatus = renderStatus?.renderStatus;
  useEffect(() => {
    if (locallyStarted && polledStatus && polledStatus !== "idle") {
      setLocallyStarted(false);
    }
  }, [locallyStarted, polledStatus]);

  const currentStatus = polledStatus ?? video.renderStatus ?? "idle";
  const currentVideoUrl = renderStatus?.videoUrl ?? video.videoUrl;
  /** The untouched original AI render. Every reviewer falls back to it, and it
   *  is what "Download Original Video" hands back. */
  const originalVideoUrl: string | undefined = currentVideoUrl ?? undefined;
  const previewVideoUrl: string | undefined = originalVideoUrl;
  // Each stage reviewer reads ITS OWN asset out of the variant map.
  const logoVariant = variants["logo"] ?? null;
  const captionsVariant = variants["captions"] ?? null;
  const endCardVariant = variants["endCard"] ?? null;
  const logoExportUrl = logoVariant?.url ?? null;
  const logoExportAssemblyId = logoVariant?.assemblyId ?? null;
  const outputAspectRatio = (video as VideoModel & { aspectRatio?: string }).aspectRatio;

  // Upload a transparent PNG straight from this panel - no trip to Project → Assets.
  const uploadLogoFile = async (file: File) => {
    setLogoUploadBusy(true); setLogoError(null);
    try {
      if (!/\.png$/i.test(file.name) && file.type !== "image/png") throw new Error("Choose a PNG file with a transparent background.");
      if (file.size > 10 * 1024 * 1024) throw new Error("Logo file must be 10 MB or smaller.");
      const form = new FormData();
      form.append("logo", file, file.name);
      const response = await fetch(`/api/projects/${projectId}/logo-assets`, {
        method: "POST", credentials: "include", body: form,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.id) throw new Error(payload?.error || "Logo upload failed.");
      const created = { id: payload.id as number, name: payload.name as string, url: `/api/projects/${projectId}/assets/${payload.id}/content`, mimeType: "image/png" };
      setLogoAssets(prev => [created, ...prev.filter(asset => asset.id !== created.id)]);
      setLogoAssetId(created.id);
      setVariants(prev => { const next = { ...prev }; delete next.logo; return next; }); setStageNotice(null);
    } catch (error) {
      setLogoError(error instanceof Error ? error.message : "Logo upload failed.");
    } finally {
      setLogoUploadBusy(false);
      if (logoFileInputRef.current) logoFileInputRef.current.value = "";
    }
  };

  /** Burns the selected logo onto the render. `baseOverride` chooses which
   * assembly to chain onto (null = the untouched render), letting the unified
   * download build an exact overlay combination without waiting for a re-render.
   * Resolves the new assembly id, or null on failure. */
  const applyPostRenderLogo = async (_opts?: { baseOverride?: number | null }): Promise<number | null> => {
    if (!currentVideoUrl || !logoAssetId || logoBusy) return null;
    setLogoBusy(true); setLogoError(null);
    try {
      // Renders the LOGO-ONLY combination from the pristine render: the
      // original, captioned and end-card assets are left exactly as they are.
      const info = await applyPipelinePatch({
        logo: { assetId: logoAssetId, ...logoPosition },
      }, ["logo"]);
      setStageNotice("Logo applied. Your original, captioned and end-card videos are unchanged.");
      return info.assemblyId;
    } catch (error) {
      setLogoError(error instanceof Error ? error.message : "Logo export failed. Please try again.");
      return null;
    } finally { setLogoBusy(false); }
  };

  /** Download a specific finished asset through the API (Content-Disposition:
   *  attachment - mobile Chrome ignores the attribute on cross-origin URLs). */
  const downloadVariant = (variant: VariantInfo | null, filename: string) => {
    if (!variant) return;
    const anchor = document.createElement("a");
    anchor.href = variant.downloadUrl
      || `/api/projects/${projectId}/videos/${video.id}/assemblies/${variant.assemblyId}/download`;
    anchor.download = filename;
    anchor.click();
  };

  /** Download ORIGINAL VIDEO: always the untouched AI render, never a derived
   *  enhancement and never the "latest" render. */
  const downloadComposite = async () => {
    if (!currentVideoUrl || compositeBusy) return;
    setCompositeBusy(true);
    setCompositeError(null);
    try {
      await downloadFile(currentVideoUrl, "growthforge-original-video.mp4");
    } catch (error) {
      setCompositeError(error instanceof Error ? error.message : "Download failed. Please try again.");
    } finally {
      setCompositeBusy(false);
    }
  };

  const endCardPayload = () => ({
    enabled: endCardEnabled,
    ...(endCardHeadline.trim() ? { headline: endCardHeadline.trim() } : {}),
    ...(endCardCta.trim() ? { cta: endCardCta.trim() } : {}),
    ...(endCardWebsite.trim() ? { website: endCardWebsite.trim() } : {}),
    style: endCardStyle,
    durationSec: endCardDuration,
    logoScale: endCardLogoScale,
  });

  // ── Finalize & Export ──────────────────────────────────────────────────────
  // Renders (or reuses) ONE requested combination of the saved configuration.
  // Nothing is rendered until the customer asks for it, and each combination
  // keeps its own asset, so previous exports are never overwritten.
  // Canonical key order - identical to the server's pipeline order, so the
  // in-page export and the same combination restored after a refresh resolve to
  // the SAME cached asset.
  const exportKey = VARIANT_STAGE_ORDER.filter((s) => exportPick[s]).join("+");
  const exportVariant = exportKey ? variants[exportKey] ?? null : null;

  const exportCombination = async () => {
    const include = VARIANT_STAGE_ORDER.filter((s) => exportPick[s]);
    if (include.length === 0 || exportBusy) return;
    setExportBusy(true);
    setExportError(null);
    setExportNotice(null);
    try {
      const response = await fetch(`/api/projects/${projectId}/videos/${video.id}/enhancements/export`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ include }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.assemblyId || !payload?.url) {
        throw new Error(payload?.message ?? payload?.error ?? "Could not export this combination.");
      }
      const key = canonicalKey(payload.variantKey ? String(payload.variantKey).split("+") : include);
      const variant: VariantInfo = {
        variantKey: key,
        steps: Array.isArray(payload.steps) ? payload.steps : include,
        assemblyId: Number(payload.assemblyId),
        url: String(payload.url),
        downloadUrl: payload.downloadUrl
          ?? `/api/projects/${projectId}/videos/${video.id}/assemblies/${payload.assemblyId}/download`,
        durationSec: Number(payload.durationSec ?? 0),
        fileSizeBytes: Number(payload.fileSizeBytes ?? 0),
        upToDate: true,
        completedAt: null,
      };
      setVariants(prev => ({ ...prev, [key]: variant }));
      setExportNotice(payload.reused
        ? "Reused your existing render for this combination - nothing was re-processed."
        : "Export ready. Your other outputs are untouched.");
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "Could not export this combination.");
    } finally {
      setExportBusy(false);
    }
  };

  const stepLabel = RENDER_STEPS.reduce(
    (acc, step) => (elapsedSec >= step.after ? step.label : acc),
    RENDER_STEPS[0].label,
  );

  const handleCancelRender = async () => {
    setCancellingRender(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/videos/${video.id}/render`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? "Cancel failed");
      }
      setLocallyStarted(false);
      await queryClient.invalidateQueries({ queryKey: getListVideosQueryKey(projectId) });
      await queryClient.invalidateQueries({ queryKey: getGetVideoRenderStatusQueryKey(projectId, video.id) });
    } catch (_err) {
      // ignore - the poll will update status shortly
    } finally {
      setCancellingRender(false);
    }
  };

  // Live preview from the same renderer the assembler uses, so what the
  // customer sees here is what gets appended to the commercial.
  useEffect(() => {
    if (!endCardEnabled) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setEndCardPreviewLoading(true);
      try {
        const params = new URLSearchParams({ format: endCardFormatFor(aspectRatio), aspect: aspectRatio });
        if (endCardHeadline.trim()) params.set("headline", endCardHeadline.trim());
        if (endCardCta.trim()) params.set("cta", endCardCta.trim());
        if (endCardWebsite.trim()) params.set("website", endCardWebsite.trim());
        if (endCardStyle !== "auto") params.set("style", endCardStyle);
        params.set("logoScale", String(endCardLogoScale));
        params.set("videoId", String(video.id));
        const res = await fetch(`/api/projects/${projectId}/endcard?${params.toString()}`, { credentials: "include" });
        if (!res.ok) return;
        const data = await res.json() as EndCardPreview;
        if (!cancelled) setEndCardPreview(data);
      } catch {
        // Preview is a convenience - never block a render on it.
      } finally {
        if (!cancelled) setEndCardPreviewLoading(false);
      }
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [projectId, aspectRatio, endCardEnabled, endCardHeadline, endCardCta, endCardWebsite, endCardStyle, endCardLogoScale, video.id]);

  // Post-render "Apply Branded End Card". FFmpeg-only: no provider call, no
  // wallet reservation and no generation quota deduction. Always rebuilds from
  // the recorded card-free render, so re-applying never stacks a second outro.
  const applyEndCardToRender = async () => {
    if (endCardApplyBusy) return;
    setEndCardApplyBusy(true);
    setEndCardApplyError(null);
    try {
      // Renders the END-CARD-ONLY combination from the pristine render: never
      // stacks a second outro, and never touches the original, logo or captions.
      await applyPipelinePatch({ endCard: endCardPayload() }, ["endCard"]);
      setStageNotice("Branded end card applied. Your original, logo and captioned videos are unchanged.");
    } catch (error) {
      setEndCardApplyError(error instanceof Error ? error.message : "Could not apply the branded end card.");
    } finally {
      setEndCardApplyBusy(false);
    }
  };

  const handleRender = () => {
    if (!renderAvailable || startRender.isPending) return;
    setLocallyStarted(true);
    setElapsedSec(0);
    startRender.mutate(
      {
        id: projectId,
        videoId: video.id,
        data: {
          resolution: "1080p" as const,
          aspectRatio,
          captionsEnabled: false,
          provider: "kling" as const,
          durationSec: Math.min(60, Math.max(1, Math.round(video.duration ?? 45))),
          endCard: endCardPayload(),
        },
      },
      {
        onSuccess: () => {
          // Invalidate the video list so the parent card badge updates
          void queryClient.invalidateQueries({
            queryKey: getListVideosQueryKey(projectId),
          });
        },
        onError: () => {
          setLocallyStarted(false);
        },
      },
    );
  };

  const handleRefine = async () => {
    if (!currentVideoUrl || refineBusy) return;
    setRefineError(null);
    const start = Number(refineStartSec);
    const end = Number(refineEndSec);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      setRefineError("Choose a valid start and end time (in seconds).");
      return;
    }
    if (end - start > 8.7 + 0.01) {
      setRefineError("A single refinement is limited to 8.7 seconds - pick a shorter window.");
      return;
    }
    if (!refineInstruction.trim()) {
      setRefineError("Describe what to change in the selected window.");
      return;
    }
    setRefineBusy(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/videos/${video.id}/refine`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startSec: start, endSec: end, instruction: refineInstruction.trim() }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error((payload as { error?: string } | null)?.error ?? "Refinement failed.");
      setLocallyStarted(true);
      setElapsedSec(0);
      setRefineStartSec(""); setRefineEndSec(""); setRefineInstruction("");
      await queryClient.invalidateQueries({ queryKey: getListVideosQueryKey(projectId) });
      await queryClient.invalidateQueries({ queryKey: getGetVideoRenderStatusQueryKey(projectId, video.id) });
    } catch (error) {
      setRefineError(error instanceof Error ? error.message : "Refinement failed. Please try again.");
    } finally {
      setRefineBusy(false);
    }
  };

  if (isTrial) {
    return (
      <div className="mt-4 pt-4 border-t border-border rounded-xl bg-[#00E676]/5 border border-[#00E676]/20 p-4">
        <div className="flex items-center gap-2 mb-2">
          <Lock className="w-4 h-4 text-[#00E676]" />
          <span className="text-sm font-bold text-[#00E676]">Commercial Production - Paid Plans Only</span>
        </div>
        <p className="text-xs text-white/50 mb-3">
          Your trial includes full Commercial Blueprints - scripts, storyboards, and scene direction. Upgrade to produce broadcast-ready MP4 commercials with AI voiceover and cinematic footage.
        </p>
        <a
          href="/plans"
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-black bg-[#00E676] hover:bg-[#00E676]/90 transition-colors"
        >
          <Sparkles className="w-3 h-3" /> Upgrade to Produce
        </a>
      </div>
    );
  }

  return (
    <div className="mt-4 pt-4 border-t border-border space-y-4">
      {/* Completed render - the ORIGINAL AI render. It is never modified by
          post-production: logo, captions and end card each produce their own
          separate asset with its own reviewer and download button. */}
      {currentStatus === "complete" && currentVideoUrl && (
        <div className="rounded-xl overflow-hidden border border-[#00E676]/30 bg-[#00E676]/5">
          <video controls className="w-full max-h-48 bg-black" src={previewVideoUrl} />
          <div className="flex flex-wrap items-center gap-2 p-3">
            <button
              type="button"
              onClick={() => void downloadComposite()}
              disabled={compositeBusy}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#00E676]/15 border border-[#00E676]/30 hover:bg-[#00E676]/25 text-[#00E676] transition-colors disabled:cursor-not-allowed disabled:opacity-40"
            >
              {compositeBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
              {compositeBusy ? "Preparing download..." : "Download Original Video"}
            </button>
            <a
              href={currentVideoUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-white/70 transition-colors"
            >
              <ExternalLink className="w-3 h-3" /> Open
            </a>
            <span role="status" className="text-[10px] text-white/45">Original AI render - unchanged by every enhancement below.</span>
          </div>
          {compositeError && (
            <p role="alert" className="px-3 pb-3 text-[10px] text-red-300">{compositeError}</p>
          )}
        </div>
      )}

      {/* Refine a part - edit a single window via xAI video editing (no full re-render). */}
      {SHOW_REFINE_SECTION && currentStatus === "complete" && currentVideoUrl && (
        <div className="rounded-xl border border-[#FFB300]/25 bg-[#1a1405] p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[#FFB300]" />
            <div>
              <p className="text-sm font-bold text-white">Refine a part</p>
              <p className="text-[11px] text-white/45">Change one segment (up to 8.7s) without re-rendering the whole video - you're only billed for the edited seconds.</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-xs text-white/65">Start (seconds)</span>
              <input aria-label="Refine start second" type="number" min="0" step="0.1" value={refineStartSec} onChange={event => setRefineStartSec(event.target.value)} placeholder="0" className="w-full rounded-lg border border-white/15 bg-[#07111d] p-2.5 text-sm text-white" />
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-white/65">End (seconds)</span>
              <input aria-label="Refine end second" type="number" min="0" step="0.1" value={refineEndSec} onChange={event => setRefineEndSec(event.target.value)} placeholder={String(Math.round(video.duration ?? 15))} className="w-full rounded-lg border border-white/15 bg-[#07111d] p-2.5 text-sm text-white" />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-xs text-white/65">What should change?</span>
            <textarea aria-label="Refine instruction" value={refineInstruction} onChange={event => setRefineInstruction(event.target.value)} rows={2} placeholder="e.g. Remove the extra arm, and make the tablet show no logo. Keep everything else the same." className="w-full rounded-lg border border-white/15 bg-[#07111d] p-2.5 text-sm text-white resize-none" />
          </label>
          <button type="button" disabled={refineBusy} onClick={() => void handleRefine()} className="inline-flex items-center gap-2 rounded-lg bg-[#FFB300] px-4 py-2 text-xs font-bold text-[#1a1405] disabled:cursor-not-allowed disabled:opacity-40">
            {refineBusy ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Refining...</> : <><Sparkles className="h-3.5 w-3.5" /> Refine selected segment</>}
          </button>
          {refineError && <p role="alert" className="text-xs text-red-300">{refineError}</p>}
        </div>
      )}

      {/* Post-render logo editor - the logo is composited locally on the existing render, never AI-generated. */}
      {currentStatus === "complete" && currentVideoUrl && (
        <div className="rounded-xl border border-[#00D4FF]/25 bg-[#06121b] p-4 space-y-3">
          <div className="flex items-center gap-2">
            <LogoIcon className="h-4 w-4 text-[#00D4FF]" />
            <div>
              <p className="text-sm font-bold text-white">Post-render logo</p>
              <p className="text-[11px] text-white/45">Add your transparent project logo to this finished render - no AI re-render.</p>
            </div>
          </div>
          <label className="block space-y-1">
            <span className="text-xs text-white/65">Project logo (transparent PNG)</span>
            <select aria-label="Choose project logo" value={logoAssetId ?? ""} onChange={event => { setLogoAssetId(event.target.value ? Number(event.target.value) : null); setVariants(prev => { const next = { ...prev }; delete next.logo; return next; }); setStageNotice(null); }} className="w-full rounded-lg border border-white/15 bg-[#07111d] p-2.5 text-sm text-white">
              <option value="">Choose an attached logo...</option>
              {logoAssets.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
            </select>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => logoFileInputRef.current?.click()}
                disabled={logoUploadBusy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/5 px-3 py-1.5 text-[11px] font-semibold text-white/85 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {logoUploadBusy ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Uploading...</> : <><Upload className="h-3.5 w-3.5" /> Upload PNG logo</>}
              </button>
              <input ref={logoFileInputRef} type="file" accept="image/png,.png" className="hidden" onChange={event => { const file = event.target.files?.[0]; if (file) void uploadLogoFile(file); }} />
              <span className="text-[10px] text-white/45">{logoAssets.length === 0 ? "Transparent PNG up to 10 MB - uploads and selects instantly." : "Or pick one you already attached."}</span>
            </div>
          </label>
          <div ref={logoStageRef} className="relative mx-auto w-full max-w-xl overflow-hidden rounded-lg bg-black select-none" style={{ aspectRatio: outputAspectRatio === "9:16" ? "9 / 16" : outputAspectRatio === "1:1" ? "1 / 1" : outputAspectRatio === "4:5" ? "4 / 5" : "16 / 9" }}>
            {/* Once an export exists, play the ACTUAL logo-burned file. Showing
                the original render behind a CSS overlay made the logo vanish the
                moment the video played or went fullscreen. */}
            <video key={logoVariant?.url ?? "base"} src={logoVariant?.url ?? originalVideoUrl} controls playsInline className="absolute inset-0 h-full w-full object-contain" />
            {logoAssetId && !logoExportUrl && (
              <img
                src={`/api/projects/${projectId}/assets/${logoAssetId}/content`}
                alt="Logo position preview - drag to reposition"
                draggable={false}
                onPointerDown={startLogoDrag}
                className="absolute cursor-grab active:cursor-grabbing touch-none select-none object-contain drop-shadow"
                style={{ left: `${logoPosition.x * 100}%`, top: `${logoPosition.y * 100}%`, width: `${logoPosition.scale * 100}%`, transform: "translate(-50%, -50%)" }}
              />
            )}
            {logoAssetId && !logoExportUrl && <p className="absolute bottom-1 left-0 right-0 text-center text-[9px] text-white/35 pointer-events-none">Preview only - nothing is burned in yet. Place the logo where you want it, then press Apply.</p>}
            {logoVariant && <p className="absolute bottom-1 left-0 right-0 text-center text-[9px] text-[#00E676]/70 pointer-events-none">Showing your logo video - the original render is untouched.</p>}
          </div>
          <label className="block space-y-1"><span className="flex justify-between text-[11px] text-white/55"><span>Horizontal position</span><span>{Math.round(logoPosition.x * 100)}%</span></span><input aria-label="Logo horizontal position" type="range" min="0" max="1" step="0.005" value={logoPosition.x} onChange={event => setLogoPosition(position => ({ ...position, x: Number(event.target.value) }))} className="w-full accent-[#00D4FF]" /></label>
          <label className="block space-y-1"><span className="flex justify-between text-[11px] text-white/55"><span>Vertical position</span><span>{Math.round(logoPosition.y * 100)}%</span></span><input aria-label="Logo vertical position" type="range" min="0" max="1" step="0.005" value={logoPosition.y} onChange={event => setLogoPosition(position => ({ ...position, y: Number(event.target.value) }))} className="w-full accent-[#00D4FF]" /></label>
          <label className="block space-y-1"><span className="flex justify-between text-[11px] text-white/55"><span>Logo size</span><span>{Math.round(logoPosition.scale * 100)}% of frame width</span></span><input aria-label="Logo size" type="range" min="0.02" max="1" step="0.01" value={logoPosition.scale} onChange={event => setLogoPosition(position => ({ ...position, scale: Number(event.target.value) }))} className="w-full accent-[#00D4FF]" /></label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={!logoAssetId || logoBusy} onClick={() => void applyPostRenderLogo()} className="inline-flex items-center gap-2 rounded-lg bg-[#00D4FF] px-4 py-2 text-xs font-bold text-[#041018] disabled:cursor-not-allowed disabled:opacity-40">
              {logoBusy ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Applying logo...</> : <><LogoIcon className="h-3.5 w-3.5" /> Apply logo to render</>}
            </button>
            {logoVariant && <button type="button" onClick={() => downloadVariant(logoVariant, "growthforge-video-logo.mp4")} className="inline-flex items-center gap-1.5 rounded-lg border border-[#00E676]/30 bg-[#00E676]/10 px-3 py-2 text-xs font-semibold text-[#00E676]"><Download className="h-3.5 w-3.5" /> Download Logo Video</button>}
          </div>
          {logoError && <p role="alert" className="text-xs text-red-300">{logoError}</p>}
          {logoVariant && <p role="status" className="text-[10px] text-[#00E676]/80">Logo video ready. Your original render remains unchanged.</p>}
        </div>
      )}

      {/* Post-render captions - the full Veo-era caption editor (Edit/Play,
          segment selector, drag/resize, karaoke, unclear review, theater),
          exporting via the post-render FFmpeg-only burn-in. No AI charges. */}
      {currentStatus === "complete" && currentVideoUrl && (
        <CaptionEditor
          ref={captionEditorRef}
          projectId={projectId}
          videoId={video.id}
          videoUrl={captionsVariant?.url ?? originalVideoUrl ?? ""}
          dialogueTranscript={(video as VideoModel & { dialogueTranscript?: Array<{ text?: string; startSec?: number; endSec?: number }> }).dialogueTranscript}
          script={video.script}
          voiceover={video.voiceover}
          title={video.title}
          baseAssemblyId={null}
          onStateChange={handleCaptionStateChange}
          applyOverride={async (params) => {
            // Renders the CAPTIONS-ONLY combination from the pristine render:
            // the logo and end-card assets are left exactly as they are.
            const info = await applyPipelinePatch({
              captions: {
                preset: params.captionPreset,
                x: params.captionX,
                y: params.captionY,
                scale: params.captionScale,
              },
            }, ["captions"]);
            setStageNotice("Captions applied. Your original, logo and end-card videos are unchanged.");
            return { assemblyId: info.assemblyId, url: info.url };
          }}
        />
      )}

      {/* Dedicated reviewer + download for the captioned export, so it stays
          reachable after a refresh (the editor's own button only knows about
          exports it produced in this browser session). */}
      {currentStatus === "complete" && captionsVariant && (
        <div className="rounded-xl border border-[#00D4FF]/25 bg-[#06121b] p-3 space-y-2">
          <p className="text-xs font-semibold text-white/70">Captioned video - reviewer</p>
          <video key={captionsVariant.url} controls playsInline src={captionsVariant.url} className="w-full max-h-48 rounded bg-black" />
          <button
            type="button"
            onClick={() => downloadVariant(captionsVariant, "growthforge-video-captions.mp4")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#00E676]/30 bg-[#00E676]/10 px-3 py-2 text-xs font-semibold text-[#00E676]"
          >
            <Download className="h-3.5 w-3.5" /> Download Captioned Video
          </button>
        </div>
      )}
      {stageNotice && <p role="status" className="text-[10px] text-[#00E676]/80">{stageNotice}</p>}

      {/* Error message */}
      {currentStatus === "failed" && (
        <div className="flex items-start gap-2 p-3 rounded-xl bg-red-500/10 border border-red-500/20">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-red-400">This video couldn't be completed</p>
            <p className="text-xs text-white/50 mt-0.5">Your video time was returned for this attempt. Your brief and script are safe.</p>
          </div>
          <button
            onClick={handleRender}
            disabled={startRender.isPending || !renderAvailable}
            className="shrink-0 flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-red-500/20 hover:bg-red-500/30 text-red-300 hover:text-red-200 border border-red-500/30 transition-colors disabled:opacity-50"
          >
            <RefreshCw className="w-3 h-3" /> Produce video
          </button>
        </div>
      )}

      {/* In-progress indicator */}
      {(locallyStarted || currentStatus === "queued" || currentStatus === "processing") && (
        <div className="rounded-xl bg-blue-500/10 border border-blue-500/20 p-4 space-y-3">
          <div className="flex items-center gap-3">
            <Loader2 className="w-4 h-4 text-blue-400 animate-spin shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-blue-400">Producing your commercial...</p>
              <p className="text-xs text-white/50 mt-0.5">{stepLabel}</p>
            </div>
            <span className="text-[10px] text-white/25 tabular-nums shrink-0">
              {Math.floor(elapsedSec / 60)}:{String(elapsedSec % 60).padStart(2, "0")}
            </span>
          </div>
          {/* Progress track */}
          <div className="space-y-1.5">
            {RENDER_STEPS.map((step, i) => {
              const done = elapsedSec >= step.after;
              const isActive = done && (i === RENDER_STEPS.length - 1 || elapsedSec < RENDER_STEPS[i + 1].after);
              return (
                <div key={i} className="flex items-center gap-2">
                  <div className={`w-1.5 h-1.5 rounded-full shrink-0 transition-all ${
                    isActive ? "bg-blue-400 scale-125" : done ? "bg-blue-400/50" : "bg-white/10"
                  }`} />
                  <span className={`text-[10px] transition-colors ${
                    isActive ? "text-blue-300 font-semibold" : done ? "text-white/30" : "text-white/15"
                  }`}>{step.label}</span>
                </div>
              );
            })}
          </div>
          <p className="text-[10px] text-white/25">AI scene production takes 10-15 minutes. You can safely leave this page - your commercial keeps running.</p>
          <button
            onClick={() => void handleCancelRender()}
            disabled={cancellingRender}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-white/40 hover:text-white/60 border border-white/10 transition-colors disabled:opacity-40 w-fit"
          >
            <X className="w-3 h-3" />
            {cancellingRender ? "Cancelling..." : "Cancel Production"}
          </button>
        </div>
      )}

      {/* Render config - only show when not in progress */}
      {!locallyStarted && currentStatus !== "queued" && currentStatus !== "processing" && (
        <>
          {/* Aspect Ratio */}
          <div>
            <p className="text-xs font-semibold text-white/50 uppercase tracking-wider mb-2">Aspect Ratio</p>
            <div className="grid grid-cols-4 gap-1.5">
              {([
                { value: "16:9", label: "16:9", sub: "YouTube / LinkedIn" },
                { value: "9:16", label: "9:16", sub: "TikTok / Reels" },
                { value: "1:1",  label: "1:1",  sub: "Instagram Feed" },
                { value: "4:5",  label: "4:5",  sub: "Portrait" },
              ] as { value: AspectRatio; label: string; sub: string }[]).map((r) => (
                <button
                  key={r.value}
                  onClick={() => setAspectRatio(r.value)}
                  className={`py-2 px-1 rounded-xl border text-center transition-all ${
                    aspectRatio === r.value
                      ? "border-[#00D4FF]/50 bg-[#00D4FF]/10 text-[#00D4FF]"
                      : "border-white/8 hover:border-white/15 text-white/50"
                  }`}
                >
                  <p className="text-[11px] font-black">{r.label}</p>
                  <p className="text-[8px] text-white/30 mt-0.5 leading-tight">{r.sub}</p>
                </button>
              ))}
            </div>
          </div>

          {/* Branded end card */}
          <div className="rounded-xl border border-white/8 bg-white/2 p-3 space-y-2.5">
            <div className="flex items-center gap-2">
              <p className="text-xs font-semibold text-white/50 uppercase tracking-wider">Branded end card</p>
              <button
                type="button"
                role="switch"
                aria-checked={endCardEnabled}
                aria-label="Branded end card"
                onClick={() => setEndCardEnabled((v) => !v)}
                className={`ml-auto w-8 h-4 rounded-full transition-all relative ${endCardEnabled ? "bg-[#00E676]" : "bg-white/10"}`}
              >
                <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${endCardEnabled ? "left-4" : "left-0.5"}`} />
              </button>
            </div>

            {endCardEnabled ? (
              <>
                <div className="rounded-lg overflow-hidden border border-white/10 bg-black" style={{ aspectRatio: aspectRatio.replace(":", " / ") }}>
                  {endCardPreview?.previewDataUrl ? (
                    <img src={endCardPreview.previewDataUrl} alt="Branded end card preview" className="w-full h-full object-contain" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-[10px] text-white/30">
                      {endCardPreviewLoading ? "Building preview..." : "Preview appears here"}
                    </div>
                  )}
                </div>

                {/* Creative direction - Smart Auto reads the business analysis,
                    brand palette and the film's own style to art-direct the outro. */}
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5">
                    <p className="text-[10px] text-white/35">Creative style</p>
                    {endCardPreview?.style && (
                      <span className="ml-auto text-[9px] font-semibold uppercase tracking-wide text-[#00D4FF]/70">
                        {endCardStyle === "auto" ? `auto · ${endCardPreview.style}` : endCardPreview.style}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {(endCardPreview?.styles?.length
                      ? endCardPreview.styles
                      : [{ id: "auto", label: "Smart Auto" }]
                    ).map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setEndCardStyle(opt.id)}
                        className={`px-2 py-0.5 rounded-md border text-[10px] font-bold transition-all ${
                          endCardStyle === opt.id
                            ? "border-[#00D4FF]/50 bg-[#00D4FF]/10 text-[#00D4FF]"
                            : "border-white/8 text-white/40 hover:border-white/15"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid gap-1.5">
                  <input
                    value={endCardHeadline}
                    onChange={(e) => setEndCardHeadline(e.target.value)}
                    placeholder={endCardPreview?.content.headline ?? "Headline (derived from your analysis)"}
                    className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#00D4FF]/40"
                  />
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      value={endCardCta}
                      onChange={(e) => setEndCardCta(e.target.value)}
                      placeholder={endCardPreview?.content.cta ?? "Call to action"}
                      className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#00D4FF]/40"
                    />
                    <input
                      value={endCardWebsite}
                      onChange={(e) => setEndCardWebsite(e.target.value)}
                      placeholder={endCardPreview?.content.website ?? "Website"}
                      className="w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 text-[11px] text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#00D4FF]/40"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <p className="text-[10px] text-white/35">Duration</p>
                  <div className="ml-auto flex gap-1">
                    {END_CARD_DURATIONS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setEndCardDuration(d)}
                        className={`px-2 py-0.5 rounded-md border text-[10px] font-bold transition-all ${
                          endCardDuration === d ? "border-[#00E676]/50 bg-[#00E676]/10 text-[#00E676]" : "border-white/8 text-white/40 hover:border-white/15"
                        }`}
                      >
                        {d}s
                      </button>
                    ))}
                  </div>
                </div>

                {/* Independent of the watermark size: the end card scales its own
                    logo (aspect preserved, transparency untouched) and the rest of
                    the layout re-flows around it live. */}
                <label className="block space-y-1">
                  <span className="flex justify-between text-[10px] text-white/40">
                    <span>End Card Logo Size</span>
                    <span className="text-[#00D4FF]/70 font-semibold">{Math.round(endCardLogoScale * 100)}%</span>
                  </span>
                  <input
                    aria-label="End Card Logo Size"
                    type="range"
                    min="0.5"
                    max="2.5"
                    step="0.05"
                    value={endCardLogoScale}
                    onChange={(event) => setEndCardLogoScale(Number(event.target.value))}
                    className="w-full accent-[#00D4FF]"
                  />
                </label>

                <p className="text-[10px] text-white/30 leading-snug">
                  Appended to the same MP4 as the last scene - no extra render, no separate file.
                </p>
              </>
            ) : (
              <p className="text-[10px] text-white/30 leading-snug">
                The commercial will end on its last scene with no end card.
              </p>
            )}
          </div>

          {/* Action button. Once a render exists, producing again would spend AI
              quota for footage the customer already has - the right action is
              the FFmpeg-only end card pass on the existing file. */}
          {currentStatus === "complete" && currentVideoUrl ? (
            <div className="space-y-2">
              {endCardEnabled ? (
                <button
                  type="button"
                  onClick={() => void applyEndCardToRender()}
                  disabled={endCardApplyBusy}
                  className="w-full py-2.5 rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-2 disabled:opacity-50"
                  style={{ background: "#00E676", color: "#040B14" }}
                >
                  {endCardApplyBusy ? (
                    <><Loader2 className="w-4 h-4 animate-spin" /> Applying end card...</>
                  ) : (
                    <><Sparkles className="w-4 h-4" /> Apply Branded End Card</>
                  )}
                </button>
              ) : (
                <p className="text-[10px] text-white/30 leading-snug">
                  Turn the branded end card on above to apply it to this video.
                </p>
              )}
              <p className="text-[10px] text-white/30 leading-snug">
                Works on the video you already generated - local processing only, no AI generation and no quota used.
              </p>
              {endCardVariant && (
                <div className="rounded-lg border border-[#00E676]/30 bg-[#00E676]/5 p-2.5 space-y-2">
                  <p className="text-[11px] font-semibold text-[#00E676]">
                    Branded end card applied - your end-card video is ready
                  </p>
                  {/* Dedicated reviewer for the end-card export. */}
                  <video key={endCardVariant.url} controls playsInline src={endCardVariant.url} className="w-full max-h-40 rounded bg-black" />
                  <button
                    type="button"
                    onClick={() => downloadVariant(endCardVariant, "growthforge-video-branded-end-card.mp4")}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold bg-[#00E676] text-[#040B14] hover:bg-[#00E676]/90 transition-colors"
                  >
                    <Download className="w-3 h-3" /> Download Branded End Card Video
                  </button>
                </div>
              )}
              {endCardApplyError && (
                <p role="alert" className="text-xs text-red-400 flex items-start gap-1">
                  <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" /> {endCardApplyError}
                </p>
              )}
            </div>
          ) : (
            <button
              onClick={handleRender}
              disabled={startRender.isPending || !renderAvailable}
              className="w-full py-2.5 rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: "#00E676", color: "#040B14" }}
            >
              {startRender.isPending ? (
                <><Loader2 className="w-4 h-4 animate-spin" /> Starting production...</>
              ) : (
                <><Film className="w-4 h-4" /> Produce video</>
              )}
            </button>
          )}

          {startRender.isError && (
            <p className="text-xs text-red-400 flex items-center gap-1">
              <AlertCircle className="w-3 h-3" />
              We couldn't start video production. Your brief is safe; please try again later or contact support.
            </p>
          )}
        </>
      )}

      {/* ── Finalize & Export Video ──────────────────────────────────────────
          One unified export section. Each of the three enhancements is
          independently selectable, covering all eight combinations. Nothing is
          rendered until it is asked for, and every combination keeps its own
          asset (own storage object, reviewer and download) - so exporting one
          never overwrites another. FFmpeg only: no AI call, no quota. */}
      {currentStatus === "complete" && currentVideoUrl && (
        <div className="rounded-xl border border-[#00E676]/25 bg-[#04140c] p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 text-[#00E676]" />
            <div>
              <p className="text-sm font-bold text-white">Finalize &amp; Export Video</p>
              <p className="text-[11px] text-white/45">Pick any combination of your saved enhancements. Each export is generated on demand from the original render - your existing videos stay exactly as they are.</p>
            </div>
          </div>

          <div className="grid gap-1.5 sm:grid-cols-3">
            {([
              { key: "logo", label: "Include Brand Logo" },
              { key: "captions", label: "Include Captions" },
              { key: "endCard", label: "Include Branded End Card" },
            ] as const).map(opt => (
              <label
                key={opt.key}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-[11px] font-semibold cursor-pointer transition-colors ${exportPick[opt.key] ? "border-[#00E676]/45 bg-[#00E676]/10 text-[#00E676]" : "border-white/10 text-white/55 hover:border-white/20"}`}
              >
                <input
                  type="checkbox"
                  aria-label={opt.label}
                  checked={exportPick[opt.key]}
                  onChange={(event) => {
                    setExportPick(prev => ({ ...prev, [opt.key]: event.target.checked }));
                    setExportNotice(null);
                    setExportError(null);
                  }}
                  className="accent-[#00E676]"
                />
                {opt.label}
              </label>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void exportCombination()}
              disabled={exportBusy || !exportKey}
              className="inline-flex items-center gap-2 rounded-lg bg-[#00E676] px-4 py-2 text-xs font-bold text-[#040B14] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {exportBusy
                ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Exporting...</>
                : <><Sparkles className="h-3.5 w-3.5" /> {exportVariant?.upToDate ? "Use existing export" : "Generate export"}</>}
            </button>
            {!exportKey && (
              <span className="text-[10px] text-white/35">Select at least one enhancement to build a derived version - the original video is available above.</span>
            )}
            {exportVariant && (
              <button
                type="button"
                onClick={() => downloadVariant(exportVariant, `growthforge-video-${exportKey.toLowerCase()}.mp4`)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#00E676]/30 bg-[#00E676]/10 px-3 py-2 text-xs font-semibold text-[#00E676]"
              >
                <Download className="h-3.5 w-3.5" /> Download this export
              </button>
            )}
          </div>

          {exportBusy && (
            <p role="status" className="text-[10px] text-[#00D4FF]">
              Rendering your combination with FFmpeg - the original video and every other export stay untouched.
            </p>
          )}
          {exportNotice && <p role="status" className="text-[11px] text-[#00E676]">{exportNotice}</p>}
          {exportError && (
            <div className="flex items-start gap-2">
              <p role="alert" className="text-[11px] text-red-300 flex-1">{exportError}</p>
              <button
                type="button"
                onClick={() => void exportCombination()}
                className="shrink-0 rounded-lg border border-white/15 px-2.5 py-1 text-[10px] font-semibold text-white/70 hover:bg-white/5"
              >
                Retry
              </button>
            </div>
          )}

          {exportVariant && (
            <div className="space-y-1.5">
              <p className="text-[10px] text-white/40">Reviewer - {exportKey.split("+").join(" + ")}</p>
              <video key={exportVariant.url} controls playsInline src={exportVariant.url} className="w-full max-h-52 rounded-lg bg-black" />
              <p className="text-[10px] text-white/35">
                This exact file is what downloads, saves to the Asset Library and gets shared or scheduled - a later export never replaces it.
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}


// ── Helpers ───────────────────────────────────────────────────────────────────
function formatBatchTime(d: Date): string {
  const now = new Date();
  const diffMin = Math.floor((now.getTime() - d.getTime()) / 60000);
  const diffHr  = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHr / 24);
  if (diffMin < 2)  return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  if (diffHr < 24)  return `${diffHr}h ago`;
  if (diffDay < 7)  return `${diffDay}d ago`;
  return d.toLocaleDateString();
}

function groupIntoBatches(vids: VideoModel[]): { anchor: Date; videos: VideoModel[] }[] {
  if (vids.length === 0) return [];
  const batches: { anchor: Date; videos: VideoModel[] }[] = [];
  for (const v of vids) {
    const t = new Date(v.createdAt).getTime();
    const last = batches[batches.length - 1];
    if (last && Math.abs(new Date(last.anchor).getTime() - t) <= 5 * 60 * 1000) {
      last.videos.push(v);
    } else {
      batches.push({ anchor: new Date(v.createdAt), videos: [v] });
    }
  }
  return batches;
}

// ── VideoCard ─────────────────────────────────────────────────────────────────

function VideoCard({
  video,
  index,
  isSelected,
  isArchived,
  onSelect,
  onArchive,
  projectId,
  isTrial,
  isStarterPlan,
}: {
  video: VideoModel;
  index: number;
  isSelected: boolean;
  isArchived: boolean;
  onSelect: () => void;
  onArchive: () => void;
  projectId: number;
  isTrial: boolean;
  isStarterPlan: boolean;
}) {
  const queryClient = useQueryClient();
  const updateVideo = useUpdateVideo();
  const [editingScript, setEditingScript] = useState(false);
  const [scriptDraft, setScriptDraft] = useState(video.script ?? "");
  const [storyboardDraft, setStoryboardDraft] = useState(video.storyboard ?? "");
  const [voiceoverDraft, setVoiceoverDraft] = useState(video.voiceover ?? "");
  const [planDraft, setPlanDraft] = useState<CinematicPlan | null>(parseCinematicPlan(video.cinematicPlan));
  const [scriptSaveError, setScriptSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!editingScript) {
      setScriptDraft(video.script ?? "");
      setStoryboardDraft(video.storyboard ?? "");
      setVoiceoverDraft(video.voiceover ?? "");
      setPlanDraft(parseCinematicPlan(video.cinematicPlan));
    }
  }, [video.script, video.storyboard, video.voiceover, video.cinematicPlan, editingScript]);

  const startEditingScript = () => {
    setScriptDraft(video.script ?? "");
    setStoryboardDraft(video.storyboard ?? "");
    setVoiceoverDraft(video.voiceover ?? "");
    setPlanDraft(parseCinematicPlan(video.cinematicPlan) ?? { visualStyle: "", characterDescription: "", environment: "", lighting: "", cameraLanguage: "", performanceDirection: "", shots: [], textOverlayPlacement: "", finalHeroShot: "" });
    setScriptSaveError(null);
    setEditingScript(true);
  };

  const updatePlanField = (field: keyof Omit<CinematicPlan, "shots">, value: string) => {
    setPlanDraft((current) => current ? { ...current, [field]: value } : current);
  };

  const updateShotField = (index: number, field: keyof CinematicShot, value: string | number) => {
    setPlanDraft((current) => current ? { ...current, shots: current.shots.map((shot, shotIndex) => shotIndex === index ? { ...shot, [field]: value } : shot) } : current);
  };

  const addShot = () => setPlanDraft((current) => current ? {
    ...current,
    shots: [...current.shots, { shotNumber: current.shots.length + 1, duration: 5, dialogue: "", environment: "", subjectAction: "", facialExpression: "", bodyMovement: "", cameraMovement: "", lensStyle: "", lighting: "", visualEffects: "", transition: "" }],
  } : { visualStyle: "", characterDescription: "", environment: "", lighting: "", cameraLanguage: "", performanceDirection: "", shots: [{ shotNumber: 1, duration: 5, dialogue: "", environment: "", subjectAction: "", facialExpression: "", bodyMovement: "", cameraMovement: "", lensStyle: "", lighting: "", visualEffects: "", transition: "" }], textOverlayPlacement: "", finalHeroShot: "" });

  const removeShot = (index: number) => setPlanDraft((current) => current ? {
    ...current,
    shots: current.shots.filter((_, shotIndex) => shotIndex !== index).map((shot, shotIndex) => ({ ...shot, shotNumber: shotIndex + 1 })),
  } : current);

  const saveScript = () => {
    setScriptSaveError(null);
    updateVideo.mutate(
      { id: projectId, videoId: video.id, data: { script: scriptDraft, storyboard: storyboardDraft, voiceover: voiceoverDraft, ...(planDraft ? { cinematicPlan: JSON.stringify(planDraft) } : {}) } },
      {
        onSuccess: async () => {
          setEditingScript(false);
          await queryClient.invalidateQueries({ queryKey: getListVideosQueryKey(projectId) });
        },
        onError: (error) => setScriptSaveError(error.message || "Unable to save script"),
      },
    );
  };

  const cancelScriptEdit = () => {
    setScriptDraft(video.script ?? "");
    setStoryboardDraft(video.storyboard ?? "");
    setVoiceoverDraft(video.voiceover ?? "");
    setPlanDraft(parseCinematicPlan(video.cinematicPlan));
    setEditingScript(false);
    setScriptSaveError(null);
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.06 }}
      className={`p-5 rounded-xl bg-card border transition-all ${
        isSelected ? "border-primary shadow-lg shadow-primary/10" : "border-border hover:border-border/80"
      }`}
    >
      {/* Thumbnail */}
      <div
        className="h-36 rounded-lg bg-secondary flex items-center justify-center mb-4 relative overflow-hidden group cursor-pointer"
        onClick={onSelect}
      >
        <div className="absolute inset-0 bg-gradient-to-br from-primary/20 to-transparent" />
        {video.videoUrl ? (
          <video src={video.videoUrl} className="absolute inset-0 w-full h-full object-cover" muted />
        ) : (
          <Play className="h-10 w-10 text-primary/60 group-hover:text-primary transition-colors" />
        )}
        <span className={`absolute top-2 right-2 text-[10px] font-bold px-2 py-1 rounded border ${typeColors[video.type] ?? "bg-secondary text-muted-foreground border-border"}`}>
          {video.type}
        </span>
        <div className="absolute bottom-2 left-2">
          <RenderStatusBadge status={video.renderStatus ?? "idle"} />
        </div>
        {/* Archive / Restore button */}
        <button
          onClick={(e) => { e.stopPropagation(); onArchive(); }}
          title={isArchived ? "Restore from archive" : "Archive this blueprint"}
          className="absolute top-2 left-2 opacity-0 group-hover:opacity-100 transition-opacity p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white/60 hover:text-white"
        >
          {isArchived ? <RotateCcw className="w-3 h-3" /> : <Archive className="w-3 h-3" />}
        </button>
      </div>

      {/* Title + meta */}
      <div className="flex items-start justify-between gap-2 cursor-pointer" onClick={onSelect}>
        <div className="flex-1 min-w-0">
          <h3 className="font-bold text-sm leading-snug">{video.title}</h3>
          {video.duration && (
            <p className="text-xs text-muted-foreground mt-0.5">{video.duration}s · {video.status}</p>
          )}
        </div>
        <ChevronDown className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform mt-0.5 ${isSelected ? "rotate-180" : ""}`} />
      </div>

      {/* Score bars */}
      <div className="space-y-2 mt-3">
        <ScoreBar label="Hook Strength"   value={video.hookStrength}       color="bg-violet-500" />
        <ScoreBar label="Engagement"      value={video.engagementPotential} color="bg-cyan-500" />
        <ScoreBar label="Viral Potential" value={video.viralPotential}     color="bg-pink-500" />
      </div>

      {/* Expanded content */}
      <AnimatePresence>
        {isSelected && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            {(() => {
              const plan = parseCinematicPlan(video.cinematicPlan);
              return (
                <>
                  {plan ? (
                    <CinematicBlueprintViewer plan={plan} script={video.script} />
                  ) : video.script ? (
                    <div className="mt-4 pt-4 border-t border-border space-y-3">
                      <div>
                        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Script</div>
                        <pre className="text-xs text-foreground whitespace-pre-wrap leading-relaxed font-sans">{video.script}</pre>
                      </div>
                      {video.storyboard && (
                        <div>
                          <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Storyboard</div>
                          <pre className="text-xs text-muted-foreground whitespace-pre-wrap leading-relaxed font-sans">{video.storyboard}</pre>
                        </div>
                      )}
                    </div>
                  ) : null}
                  <div className="mt-3 rounded-xl border border-border bg-white/2 p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-white/70">Complete Commercial Script &amp; Blueprint</p>
                          <p className="text-[10px] text-white/35 mt-0.5">Edit dialogue, every shot and direction, production brief, storyboard, and voiceover together.</p>
                        </div>
                        {!editingScript && <button type="button" onClick={startEditingScript} className="rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-white/70 hover:bg-white/5">Edit entire script</button>}
                      </div>
                      {editingScript && (
                        <div className="space-y-4 pt-2">
                          <label className="block space-y-1"><span className="text-xs font-semibold text-[#00E676]">Complete actor dialogue / script</span><textarea aria-label="Complete actor dialogue" value={scriptDraft} onChange={(event) => setScriptDraft(event.target.value)} rows={10} spellCheck className="min-h-[180px] w-full resize-y rounded-lg border border-white/15 bg-[#07111d] p-3 text-sm leading-relaxed text-white outline-none focus:border-[#00E676]/60" /></label>
                          {planDraft && <>
                            <div className="grid gap-3 rounded-lg border border-white/10 p-3 md:grid-cols-2">
                              <p className="text-xs font-bold text-[#00E676] md:col-span-2">Production brief</p>
                              {([ ["Visual style", "visualStyle"], ["Overall environment", "environment"], ["Overall lighting", "lighting"], ["Camera language", "cameraLanguage"], ["Character description", "characterDescription"], ["Performance direction", "performanceDirection"], ["Text overlay placement", "textOverlayPlacement"], ["Final hero shot", "finalHeroShot"] ] as [string, keyof Omit<CinematicPlan, "shots">][]).map(([label, field]) => <label key={field} className="block space-y-1"><span className="text-[10px] text-white/55">{label}</span><textarea aria-label={label} value={planDraft[field]} onChange={(event) => updatePlanField(field, event.target.value)} rows={2} className="w-full resize-y rounded-md border border-white/10 bg-[#07111d] p-2 text-xs text-white outline-none focus:border-[#00E676]/50" /></label>)}
                            </div>
                            <div className="space-y-3">
                              <div className="flex items-center justify-between"><p className="text-xs font-bold text-[#00D4FF]">Every shot · {planDraft.shots.length}</p><button type="button" onClick={addShot} className="rounded-md border border-white/10 px-2.5 py-1 text-xs text-white/70 hover:bg-white/5">Add shot</button></div>
                              {planDraft.shots.map((shot, shotIndex) => <div key={shotIndex} className="space-y-3 rounded-lg border border-white/10 bg-[#07111d]/70 p-3">
                                <div className="flex items-center justify-between"><p className="text-xs font-bold text-[#00D4FF]">Shot {shotIndex + 1}</p><button type="button" onClick={() => removeShot(shotIndex)} disabled={planDraft.shots.length <= 1} className="rounded-md border border-red-400/20 px-2 py-1 text-[10px] text-red-300 disabled:opacity-40">Remove shot</button></div>
                                <div className="grid gap-2 md:grid-cols-2">
                                  <label className="space-y-1"><span className="text-[10px] text-white/55">Duration (seconds)</span><input type="number" min="1" value={shot.duration} onChange={(event) => updateShotField(shotIndex, "duration", Number(event.target.value))} className="w-full rounded-md border border-white/10 bg-[#07111d] p-2 text-xs text-white" /></label>
                                  {([ ["Actor dialogue for this shot", "dialogue"], ["Environment", "environment"], ["Subject action", "subjectAction"], ["Facial expression", "facialExpression"], ["Body movement", "bodyMovement"], ["Camera movement", "cameraMovement"], ["Lens style", "lensStyle"], ["Lighting", "lighting"], ["Visual effects", "visualEffects"], ["Transition", "transition"] ] as [string, keyof CinematicShot][]).map(([label, field]) => <label key={field} className="block space-y-1"><span className="text-[10px] text-white/55">{label}</span><textarea aria-label={`Shot ${shotIndex + 1} ${label}`} value={shot[field]} onChange={(event) => updateShotField(shotIndex, field, event.target.value)} rows={field === "dialogue" || field === "subjectAction" ? 3 : 2} className="w-full resize-y rounded-md border border-white/10 bg-[#07111d] p-2 text-xs text-white outline-none focus:border-[#00D4FF]/50" /></label>)}
                                </div>
                              </div>)}
                            </div>
                          </>}
                          {!planDraft && <div className="rounded-lg border border-white/10 p-3 text-xs text-white/55">No cinematic shot blueprint exists for this video. You can still edit the full dialogue, storyboard, and voiceover here.</div>}
                          <label className="block space-y-1"><span className="text-xs font-semibold text-white/70">Complete storyboard</span><textarea aria-label="Complete storyboard" value={storyboardDraft} onChange={(event) => setStoryboardDraft(event.target.value)} rows={6} className="min-h-[120px] w-full resize-y rounded-lg border border-white/15 bg-[#07111d] p-3 text-sm text-white outline-none focus:border-[#00E676]/60" /></label>
                          <label className="block space-y-1"><span className="text-xs font-semibold text-white/70">Voiceover</span><textarea aria-label="Voiceover" value={voiceoverDraft} onChange={(event) => setVoiceoverDraft(event.target.value)} rows={4} className="w-full resize-y rounded-lg border border-white/15 bg-[#07111d] p-3 text-sm text-white outline-none focus:border-[#00E676]/60" /></label>
                          <p className="text-[10px] text-white/35">{scriptDraft.length.toLocaleString()} dialogue characters · Save updates the complete blueprint together.</p>
                          <div className="flex flex-wrap items-center justify-end gap-2"><button type="button" onClick={cancelScriptEdit} disabled={updateVideo.isPending} className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-white/70 disabled:opacity-50">Cancel</button><button type="button" onClick={saveScript} disabled={updateVideo.isPending} className="rounded-lg bg-[#00E676] px-3 py-1.5 text-xs font-bold text-[#04100a] disabled:opacity-45">{updateVideo.isPending ? "Saving..." : "Save entire script"}</button></div>
                          {scriptSaveError && <p role="alert" className="text-xs text-red-400">{scriptSaveError}</p>}
                        </div>
                      )}
                    </div>
                  <ScriptFidelityPanel video={video} projectId={projectId} />
                  <RenderPanel video={video} projectId={projectId} isTrial={isTrial} isStarterPlan={isStarterPlan} />
                </>
              );
            })()}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

// ── Usage Panel ───────────────────────────────────────────────────────────────

const PLAN_LABEL: Record<string, string> = {
  trial:       "Trial",
  starter:     "Starter",
  "get-going": "Get-Going",
  growth:      "Growth",
  agency:      "Agency",
};
const PLAN_COLOR: Record<string, string> = {
  trial:       "bg-yellow-500/15 text-yellow-400 border-yellow-500/30",
  starter:     "bg-blue-500/15 text-blue-400 border-blue-500/30",
  "get-going": "bg-[#00E676]/15 text-[#00E676] border-[#00E676]/30",
  growth:      "bg-violet-500/15 text-violet-400 border-violet-500/30",
  agency:      "bg-orange-500/15 text-orange-400 border-orange-500/30",
};

function UsagePanel({ projectId, plan, defaultCollapsed = false }: { projectId: number; plan: string; defaultCollapsed?: boolean }) {
  const { data: usageData, isLoading } = useGetProjectUsage(projectId);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  if (isLoading || !usageData) return null;

  const isTrial = isLockedPlan(plan);
  const { usage, periodStart } = usageData;

  const metrics: { label: string; feature: string; icon: string }[] = [
    { label: "Promotional Videos", feature: "video_blueprints",  icon: "🎬" },
    { label: "Social Posts",       feature: "social_posts",      icon: "📱" },
    { label: "Email Campaigns",    feature: "email_campaigns",   icon: "📧" },
    { label: "AI Agent Messages",  feature: "agent_messages",    icon: "🤖" },
  ];

  const resetDate = periodStart
    ? new Date(new Date(periodStart).setMonth(new Date(periodStart).getMonth() + 1)).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : null;

  return (
    <div className="mb-6 rounded-2xl border border-white/8 bg-white/2 p-4">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-[#00D4FF]" />
          <span className="text-sm font-bold text-white/70">
            {isTrial ? "Trial Usage" : "Monthly Usage"}
          </span>
          {!isTrial && resetDate && (
            <span className="text-[10px] text-white/25">resets {resetDate}</span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className={`text-[10px] font-bold px-2.5 py-1 rounded-full border ${PLAN_COLOR[plan] ?? "bg-white/10 text-white/60 border-white/20"}`}>
            {PLAN_LABEL[plan] ?? plan}
          </span>
          <button
            onClick={() => setCollapsed((v) => !v)}
            className="text-white/30 hover:text-white/60 transition-colors"
            aria-label={collapsed ? "Expand monthly usage" : "Collapse monthly usage"}
          >
            {collapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {collapsed ? null : (
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {metrics.map(({ label, feature, icon }) => {
          const entry = usage[feature];
          if (!entry) return null;
          const pct = entry.limit != null ? Math.min(100, (entry.used / entry.limit) * 100) : null;
          const remaining = entry.limit != null ? entry.limit - entry.used : null;
          const warn = pct != null && pct >= 80;
          return (
            <div key={feature} className="rounded-xl bg-white/3 border border-white/6 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-white/40 leading-snug">{label}</span>
                <span className="text-[10px]">{icon}</span>
              </div>
              <div className="flex items-baseline gap-1">
                <span className="text-xl font-black text-white">{entry.used}</span>
                {entry.limit != null && (
                  <span className="text-xs text-white/30">/ {entry.limit}</span>
                )}
              </div>
              {pct != null ? (
                <div className="space-y-1">
                  <div className="h-1 bg-white/8 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${warn ? "bg-orange-400" : "bg-[#00E676]"}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {remaining != null && (
                    <p className={`text-[9px] font-medium ${warn ? "text-orange-400" : "text-white/30"}`}>
                      {remaining} remaining
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-[9px] text-white/30">Unlimited</p>
              )}
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function ProjectVideos() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);

  // Generation controls
  const [mode, setMode]                   = useState<"auto" | "prompt" | "my_script">("auto");
  const [myScript, setMyScript]           = useState("");
  const [myScriptSaveError, setMyScriptSaveError] = useState<string | null>(null);
  const [myScriptSaved, setMyScriptSaved] = useState(false);
  const [targetDuration, setTargetDuration] = useState<15 | 30 | 45 | 60 | 90>(45);
  const [blueprintCount, setBlueprintCount] = useState(5);
  // Stable operation identifier: reused on retry of the same logical generation,
  // rotated after each successful submission (prevents duplicate provider charges).
  const generationOpKey = useRef<string>(crypto.randomUUID());
  const [modalOpen, setModalOpen]         = useState(false);
  const [imgModalOpen, setImgModalOpen]   = useState(false);
  const [selectedVideo, setSelectedVideo] = useState<number | null>(null);
  const [blueprintLogoId, setBlueprintLogoId] = useState<number | null>(null);
  const [blueprintLogoName, setBlueprintLogoName] = useState<string | null>(null);
  const [blueprintLogoBusy, setBlueprintLogoBusy] = useState(false);
  const [blueprintLogoError, setBlueprintLogoError] = useState<string | null>(null);
  const blueprintLogoInputRef = useRef<HTMLInputElement | null>(null);

  // Organisation state
  const [searchQuery,   setSearchQuery]   = useState("");
  const [filterType,    setFilterType]    = useState<"all" | "promo" | "product" | "social" | "my_script">("all");
  const [filterStatus,  setFilterStatus]  = useState<"all" | "rendered" | "not_rendered" | "failed">("all");
  const [sortBy,        setSortBy]        = useState<"newest" | "hookStrength" | "engagement">("newest");
  const [showHistory,   setShowHistory]   = useState(false);
  const [showArchived,  setShowArchived]  = useState(false);
  const [archivedIds,   setArchivedIds]   = useState<Set<number>>(() => {
    try {
      const raw = localStorage.getItem(`gf-archived-${projectId}`);
      return raw ? new Set(JSON.parse(raw) as number[]) : new Set<number>();
    } catch { return new Set<number>(); }
  });

  const { data: project } = useGetProject(projectId, { query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId } });
  const { data: videos, isLoading } = useListVideos(projectId, { query: { queryKey: getListVideosQueryKey(projectId), enabled: !!projectId } });
  const generateVideos = useGenerateVideos();
  const queryClient = useQueryClient();

  const { data: currentUserData } = useCurrentUser();
  const isOwner       = currentUserData?.isOwner ?? false;
  const rawPlan       = project?.plan ?? "starter";
  const plan          = isOwner ? "pro" : rawPlan;
  const isTrial       = isLockedPlan(plan);
  const isStarterPlan = plan === "starter";

  const toggleArchive = (videoId: number) => {
    setArchivedIds(prev => {
      const next = new Set(prev);
      if (next.has(videoId)) next.delete(videoId); else next.add(videoId);
      try { localStorage.setItem(`gf-archived-${projectId}`, JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };

  const handleSubmit = (_url: string, instructions: string, locale: string, sampleScript: string): Promise<void> =>
    new Promise((resolve, reject) => {
      generateVideos.mutate(
        { id: projectId, data: { mode, count: blueprintCount, prompt: mode === "my_script" ? (myScript || instructions || sampleScript || undefined) : (instructions || undefined), sampleScript: mode === "my_script" ? undefined : (sampleScript || undefined), targetDuration, targetLocale: locale || undefined, logoAssetId: blueprintLogoId ?? undefined, operationKey: generationOpKey.current } },
        {
          onSuccess: () => { queryClient.invalidateQueries({ queryKey: getListVideosQueryKey(projectId) }); generationOpKey.current = crypto.randomUUID(); resolve(); },
          onError: reject,
        },
      );
    });

  const uploadBlueprintLogo = async (file: File) => {
    setBlueprintLogoBusy(true); setBlueprintLogoError(null);
    try {
      if (!/\.png$/i.test(file.name) && file.type !== "image/png") throw new Error("Choose a transparent PNG.");
      if (file.size > 10 * 1024 * 1024) throw new Error("Logo must be 10 MB or smaller.");
      const form = new FormData();
      form.append("logo", file, file.name);
      const response = await fetch(`/api/projects/${projectId}/logo-assets`, { method: "POST", credentials: "include", body: form });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.id) throw new Error(payload?.error || "Logo upload failed.");
      setBlueprintLogoId(payload.id as number);
      setBlueprintLogoName(payload.name as string ?? file.name);
    } catch (error) {
      setBlueprintLogoError(error instanceof Error ? error.message : "Logo upload failed.");
    } finally {
      setBlueprintLogoBusy(false);
      if (blueprintLogoInputRef.current) blueprintLogoInputRef.current.value = "";
    }
  };

  const allVideos     = videos ?? [];
  const activeVideos  = allVideos.filter(v => !archivedIds.has(v.id));
  const archivedVideos = allVideos.filter(v => archivedIds.has(v.id));

  const filteredVideos = activeVideos
    .filter(v => filterType === "all" || v.type === filterType)
    .filter(v => {
      if (filterStatus === "rendered")     return v.renderStatus === "complete";
      if (filterStatus === "not_rendered") return !v.renderStatus || v.renderStatus === "idle";
      if (filterStatus === "failed")       return v.renderStatus === "failed";
      return true;
    })
    .filter(v => !searchQuery || v.title.toLowerCase().includes(searchQuery.toLowerCase()))
    .sort((a, b) => {
      if (sortBy === "hookStrength") return (b.hookStrength ?? 0) - (a.hookStrength ?? 0);
      if (sortBy === "engagement")   return (b.engagementPotential ?? 0) - (a.engagementPotential ?? 0);
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

  const batches      = groupIntoBatches(filteredVideos);
  const activeBatch  = batches[0] ?? null;
  const historyBatches = batches.slice(1);
  const hasFilters   = !!(searchQuery || filterType !== "all" || filterStatus !== "all" || sortBy !== "newest");

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">

      {/* ── Page header ── */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-black tracking-tight">GrowthForge Commercial Studio</h1>
          <p className="text-muted-foreground mt-1">
            Commercial briefs · AI-produced video · Brand image creation
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex flex-col gap-0.5">
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider px-0.5">Duration</p>
            <div className="flex rounded-xl border border-border overflow-hidden">
              {([15, 30, 45, 60] as const).map((d) => (
                <button key={d} onClick={() => setTargetDuration(d)}
                  className={`px-3 py-2 text-sm font-medium transition-colors ${targetDuration === d ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                  {d}s
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-0.5">
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider px-0.5">Blueprints</p>
            <div className="flex items-center rounded-xl border border-border overflow-hidden">
              <button onClick={() => setBlueprintCount(c => Math.max(1, c - 1))} className="px-3 py-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors">−</button>
              <span className="px-3 py-2 text-sm font-semibold min-w-[2rem] text-center">{blueprintCount}</span>
              <button onClick={() => setBlueprintCount(c => Math.min(12, c + 1))} className="px-3 py-2 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors">+</button>
            </div>
          </div>
          <div className="flex flex-col gap-0.5">
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider px-0.5">Mode</p>
            <div className="flex rounded-xl border border-border overflow-hidden">
              {(["auto", "prompt", "my_script"] as const).map((m) => (
                <button key={m} onClick={() => setMode(m)}
                  className={`px-4 py-2 text-sm font-medium transition-colors ${mode === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                  {m === "auto" ? "Auto" : m === "prompt" ? "Prompt" : "My Script"}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-0.5">
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider px-0.5">Brand logo</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => blueprintLogoInputRef.current?.click()}
                disabled={blueprintLogoBusy}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-white/10 text-xs text-white/70 hover:border-white/25 hover:text-white transition-colors disabled:opacity-40"
              >
                {blueprintLogoBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                {blueprintLogoName ?? "Add logo (optional)"}
              </button>
              {blueprintLogoId && (
                <button type="button" onClick={() => { setBlueprintLogoId(null); setBlueprintLogoName(null); setBlueprintLogoError(null); }} className="text-xs text-white/40 hover:text-white/70 transition-colors">Clear</button>
              )}
              <input
                ref={blueprintLogoInputRef}
                type="file"
                accept="image/png,.png"
                className="hidden"
                onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadBlueprintLogo(file); }}
              />
            </div>
            {blueprintLogoError && <p role="alert" className="text-[10px] text-red-300">{blueprintLogoError}</p>}
            <span className="text-[10px] text-white/35">Transparent PNG - composited on the render; leave empty for no logo.</span>
          </div>
          {mode === "my_script" && (
            <div className="flex flex-col gap-0.5">
              <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider px-0.5">Your exact dialogue</p>
              <div className="flex items-start gap-2">
                <textarea
                  value={myScript}
                  onChange={(e) => { setMyScript(e.target.value); setMyScriptSaveError(null); setMyScriptSaved(false); }}
                  placeholder="Paste your exact dialogue / narration - GrowthForge adds cinematic direction, never rewrites your words."
                  rows={6}
                  className="w-96 px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/30 transition-colors resize-y"
                />
                <button
                  onClick={() => {
                    setMyScriptSaveError(null);
                    setMyScriptSaved(false);
                    generateVideos.mutate(
                      { id: projectId, data: { mode: "my_script", prompt: myScript, targetDuration, logoAssetId: blueprintLogoId ?? undefined, operationKey: generationOpKey.current } },
                      {
                        onSuccess: () => {
                          setMyScript("");
                          generationOpKey.current = crypto.randomUUID();
                          setMyScriptSaved(true);
                          queryClient.invalidateQueries({ queryKey: getListVideosQueryKey(projectId) });
                          window.setTimeout(() => setMyScriptSaved(false), 3000);
                        },
                        onError: (error: unknown) => {
                          const msg = error instanceof Error ? error.message : "Could not save your script.";
                          setMyScriptSaveError(msg.replace(/^HTTP \d+[^:]*:\s*/i, "").trim());
                        },
                      },
                    );
                  }}
                  disabled={!myScript.trim() || generateVideos.isPending}
                  className="flex items-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-40 text-primary-foreground font-bold px-4 py-2 rounded-xl text-sm transition-colors"
                >
                  <Sparkles className="h-4 w-4" /> {generateVideos.isPending ? "Saving..." : "Save Script"}
                </button>
              </div>
              {myScriptSaved && <p className="text-xs text-emerald-300 mt-1">Saved ✓ - your blueprint is in the list below.</p>}
              {myScriptSaveError && <p role="alert" className="text-xs text-red-300 mt-1">{myScriptSaveError}</p>}
            </div>
          )}
          {isTrial ? (
            <a
              href="/plans"
              className="flex items-center gap-2 font-bold px-5 py-2.5 rounded-xl text-sm transition-colors shadow-lg self-end text-black"
              style={{ background: "#00E676", boxShadow: "0 0 20px rgba(0,230,118,0.2)" }}
            >
              <Lock className="h-4 w-4" /> Upgrade to Create
            </a>
          ) : mode === "my_script" ? null : (
            <div className="flex items-center gap-2 self-end">
              <button
                onClick={() => setModalOpen(true)}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors shadow-lg shadow-primary/20"
              >
                <Sparkles className="h-4 w-4" />
                Create {blueprintCount} Commercial Brief{blueprintCount !== 1 ? "s" : ""}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Video packs are one-time purchases for PAID subscribers only. A trial
          account cannot render video, so the wallet/purchase surface is not
          offered on Trial - capacity the customer cannot use must not be sold.
          The API also enforces this server-side in POST /stripe/checkout/video-credits. */}
      {!isTrial && (
        <div className="mt-4 mb-6 w-full">
          <VideoWalletWidget
            targetDuration={targetDuration}
            blueprintCount={blueprintCount}
            mode={mode}
            projectId={projectId}
          />
        </div>
      )}

      {/* ── General usage (collapsed by default within Commercial Studio) ── */}
      <UsagePanel projectId={projectId} plan={plan} defaultCollapsed />

      {/* ── Blueprint library ── */}
      {isLoading ? (
        <div className="flex items-center justify-center py-32">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      ) : allVideos.length > 0 ? (
        <div>
          {/* Filter / Sort / Search bar */}
          <div className="flex flex-col sm:flex-row gap-2 mb-6 flex-wrap">
            {/* Search */}
            <div className="relative flex-1 min-w-[180px] max-w-xs">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-white/30 pointer-events-none" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search blueprints..."
                className="w-full pl-8 pr-8 py-2 rounded-xl bg-white/4 border border-white/8 text-xs text-white placeholder:text-white/25 focus:outline-none focus:border-white/20 transition-colors"
              />
              {searchQuery && (
                <button onClick={() => setSearchQuery("")} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-white/30 hover:text-white/60">
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {/* Type filter */}
            <div className="flex rounded-xl border border-white/8 overflow-hidden shrink-0">
              {(["all", "promo", "product", "social", "my_script"] as const).map((t) => (
                <button key={t} onClick={() => setFilterType(t)}
                  className={`px-3 py-2 text-xs font-medium transition-colors ${filterType === t ? "bg-white/12 text-white" : "text-white/40 hover:text-white/60"}`}>
                  {t === "all" ? "All" : t === "my_script" ? "My Script" : t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>

            {/* Status filter */}
            <div className="flex rounded-xl border border-white/8 overflow-hidden shrink-0">
              {([
                { v: "all",         l: "All" },
                { v: "rendered",    l: "Delivered" },
                { v: "not_rendered",l: "Ready to Produce" },
                { v: "failed",      l: "Needs Attention" },
              ] as const).map((s) => (
                <button key={s.v} onClick={() => setFilterStatus(s.v)}
                  className={`px-3 py-2 text-xs font-medium transition-colors ${filterStatus === s.v ? "bg-white/12 text-white" : "text-white/40 hover:text-white/60"}`}>
                  {s.l}
                </button>
              ))}
            </div>

            {/* Sort */}
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className="px-3 py-2 rounded-xl bg-white/4 border border-white/8 text-xs text-white/60 focus:outline-none focus:border-white/20 transition-colors shrink-0"
            >
              <option value="newest">Newest first</option>
              <option value="hookStrength">Hook Strength</option>
              <option value="engagement">Engagement</option>
            </select>

            {hasFilters && (
              <button
                onClick={() => { setSearchQuery(""); setFilterType("all"); setFilterStatus("all"); setSortBy("newest"); }}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-white/8 text-xs text-white/40 hover:text-white/60 transition-colors shrink-0"
              >
                <X className="w-3 h-3" /> Clear
              </button>
            )}
          </div>

          {filteredVideos.length === 0 ? (
            <div className="text-center py-20">
              <Filter className="w-10 h-10 text-white/15 mx-auto mb-3" />
              <p className="text-sm text-white/40">No blueprints match your filters</p>
              <button
                onClick={() => { setSearchQuery(""); setFilterType("all"); setFilterStatus("all"); setSortBy("newest"); }}
                className="mt-3 text-xs text-[#00E676] hover:text-[#00E676]/80 transition-colors"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <>
              {/* ── Active Workspace - latest generation batch ── */}
              {activeBatch && (
                <div className="mb-10">
                  <div className="flex items-center gap-2 mb-4">
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#00E676] animate-pulse" />
                    <h2 className="text-[10px] font-bold text-white/50 uppercase tracking-widest">Active Workspace</h2>
                    <span className="text-[10px] text-white/25">
                      {formatBatchTime(activeBatch.anchor)} · {activeBatch.videos.length} blueprint{activeBatch.videos.length !== 1 ? "s" : ""}
                    </span>
                  </div>
                  <div className="grid lg:grid-cols-2 gap-4">
                    {activeBatch.videos.map((video, i) => (
                      <VideoCard
                        key={video.id} video={video} index={i}
                        isSelected={selectedVideo === video.id}
                        isArchived={archivedIds.has(video.id)}
                        onSelect={() => setSelectedVideo(selectedVideo === video.id ? null : video.id)}
                        onArchive={() => toggleArchive(video.id)}
                        projectId={projectId} isTrial={isTrial} isStarterPlan={isStarterPlan}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* ── History - older generation batches ── */}
              {historyBatches.length > 0 && (
                <div className="pt-6 border-t border-white/6">
                  <button
                    onClick={() => setShowHistory(!showHistory)}
                    className="flex items-center gap-2 mb-4 w-full text-xs text-white/40 hover:text-white/60 transition-colors"
                  >
                    <Clock className="w-3.5 h-3.5 shrink-0" />
                    <span className="font-bold uppercase tracking-widest">History</span>
                    <span className="text-white/25">
                      {historyBatches.reduce((s, b) => s + b.videos.length, 0)} blueprints across {historyBatches.length} generation{historyBatches.length !== 1 ? "s" : ""}
                    </span>
                    <ChevronDown className={`w-3.5 h-3.5 ml-auto shrink-0 transition-transform ${showHistory ? "rotate-180" : ""}`} />
                  </button>

                  <AnimatePresence>
                    {showHistory && (
                      <motion.div
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        className="overflow-hidden space-y-8"
                      >
                        {historyBatches.map((batch, bi) => (
                          <div key={bi}>
                            <div className="flex items-center gap-2 mb-3">
                              <span className="text-[10px] font-semibold text-white/25 uppercase tracking-wider">
                                {formatBatchTime(batch.anchor)}
                              </span>
                              <span className="text-[10px] text-white/20">
                                · {batch.videos.length} blueprint{batch.videos.length !== 1 ? "s" : ""}
                              </span>
                            </div>
                            <div className="grid lg:grid-cols-2 gap-4">
                              {batch.videos.map((video, i) => (
                                <VideoCard
                                  key={video.id} video={video} index={i}
                                  isSelected={selectedVideo === video.id}
                                  isArchived={archivedIds.has(video.id)}
                                  onSelect={() => setSelectedVideo(selectedVideo === video.id ? null : video.id)}
                                  onArchive={() => toggleArchive(video.id)}
                                  projectId={projectId} isTrial={isTrial} isStarterPlan={isStarterPlan}
                                />
                              ))}
                            </div>
                          </div>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )}
            </>
          )}

          {/* ── Archived blueprints ── */}
          {archivedVideos.length > 0 && (
            <div className="mt-8 pt-6 border-t border-white/6">
              <button
                onClick={() => setShowArchived(!showArchived)}
                className="flex items-center gap-2 mb-4 w-full text-xs text-white/25 hover:text-white/45 transition-colors"
              >
                <Archive className="w-3.5 h-3.5 shrink-0" />
                <span className="font-bold uppercase tracking-widest">Archived</span>
                <span className="text-white/20">{archivedVideos.length} blueprint{archivedVideos.length !== 1 ? "s" : ""}</span>
                <ChevronDown className={`w-3.5 h-3.5 ml-auto shrink-0 transition-transform ${showArchived ? "rotate-180" : ""}`} />
              </button>
              <AnimatePresence>
                {showArchived && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    className="overflow-hidden"
                  >
                    <div className="grid lg:grid-cols-2 gap-4 opacity-55">
                      {archivedVideos.map((video, i) => (
                        <VideoCard
                          key={video.id} video={video} index={i}
                          isSelected={selectedVideo === video.id}
                          isArchived={true}
                          onSelect={() => setSelectedVideo(selectedVideo === video.id ? null : video.id)}
                          onArchive={() => toggleArchive(video.id)}
                          projectId={projectId} isTrial={isTrial} isStarterPlan={isStarterPlan}
                        />
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>
      ) : isTrial ? (
        <VideoStudioTrialGate />
      ) : (
        <div className="flex flex-col items-center justify-center py-32 text-center">
          <VideoIcon className="h-16 w-16 text-primary/30 mb-6" />
          <h2 className="text-2xl font-bold mb-3">Your Studio is Ready</h2>
          <p className="text-muted-foreground mb-8 max-w-sm">
            Create commercial briefs - fully written scripts, cinematic storyboards, and scene-by-scene production notes tailored to your brand.
          </p>
          <button
            onClick={() => setModalOpen(true)}
            className="flex items-center gap-2 bg-primary text-primary-foreground font-bold px-6 py-3 rounded-xl"
          >
            <Sparkles className="h-4 w-4" />
            Generate {mode === "auto" ? "9 Blueprints" : "3 Blueprints"}
          </button>
        </div>
      )}

      {/* ── Modals ── */}
      <GenerateModal
        projectId={projectId}
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={`Generate ${blueprintCount} Blueprint${blueprintCount !== 1 ? "s" : ""}`}
        subtitle="AI will write actor scripts, storyboards, and production notes for each video"
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        instructionsPlaceholder={`Examples:\n* Focus on product demo videos\n* Create viral TikTok hooks\n* Target founder pain points\n* Include customer testimonial style`}
        sampleScriptField
        processingSteps={VIDEO_STEPS}
        onSubmit={handleSubmit}
        ctaLabel={`Generate ${blueprintCount} Blueprint${blueprintCount !== 1 ? "s" : ""}`}
      />
      <GenerateModal
        projectId={projectId}
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        isOpen={imgModalOpen}
        onClose={() => setImgModalOpen(false)}
        title="Generate AI Marketing Images"
        subtitle="AI generates marketing visuals grounded in your brand"
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        instructionsPlaceholder={`Examples:\n* Hero product shot, clean background\n* Social media banner, bold typography\n* Team photo style, warm lighting`}
        processingSteps={IMAGE_STEPS}
        onSubmit={async () => {}}
        ctaLabel="Generate Images"
      />
    </div>
  );
}
