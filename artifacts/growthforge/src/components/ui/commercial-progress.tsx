/**
 * CommercialProductionProgress
 *
 * Replaces the old time-based render spinner with a real, API-driven production
 * progress system. Covers the full pipeline:
 *
 *   Blueprint stages (pre-complete, shown in sequence)
 *   → Scene generation  (polls GET /scenes, per-scene retry)
 *   → Assembly          (polls GET /assemblies, simulated sub-stages)
 *   → Complete          (inline video player + download)
 */

import { useState, useEffect, useCallback, useRef, useMemo, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useToast } from "@/hooks/use-toast";
import { motion, AnimatePresence } from "framer-motion";
import {
  Check, AlertCircle, RefreshCw, Download, Image as ImageIcon,
  Loader2, Clock, Film, Music, Sparkles, BarChart2,
  Target, FileText, Clapperboard, Play,
  Lock as LockIcon,
  Share2, Copy, Type,
  Facebook, Twitter, Linkedin, MessageCircle,
  Maximize, Minimize, X as CloseIcon,
} from "lucide-react";

// ── API types ─────────────────────────────────────────────────────────────────

interface SceneRecord {
  id: number;
  sceneIndex: number;
  sceneName: string | null;
  sceneType: string | null;
  status: "pending" | "submitted" | "processing" | "succeed" | "failed";
  errorMessage: string | null;
  retryCount: number;
}

interface ScenesResponse {
  totalScenes: number;
  progress: { completed: number; inProgress: number; pending: number; failed: number; percentComplete: number };
  allComplete: boolean;
  scenes: SceneRecord[];
}

interface AssemblyRecord {
  id: number;
  outputFormat: string;
  status: "pending" | "processing" | "complete" | "failed";
  videoUrl: string | null;
  errorMessage: string | null;
}

interface ProjectLogoAsset { id: number; name: string; url: string | null; mimeType: string | null; type: string }

interface AssembliesResponse {
  overallStatus: "idle" | "processing" | "complete" | "partial" | "failed";
  assemblies: AssemblyRecord[];
}

// ── Stage definitions ─────────────────────────────────────────────────────────

type StageId =
  | "analysis" | "strategy" | "script" | "blueprint"
  | "scene_0" | "scene_1" | "scene_2" | "scene_3" | "scene_4" | "scene_5"
  | "rendering" | "music" | "finalizing" | "complete";

interface Stage {
  id: StageId;
  label: string;
  detail: string;
  icon: React.ElementType;
  weight: number; // contribution to overall %
}

const STAGES: Stage[] = [
  { id: "analysis",   label: "Reading Your Brand",            detail: "Immersing in your business, audience, and competitive landscape to ground every frame...", icon: BarChart2,     weight: 3 },
  { id: "strategy",   label: "Crafting the Message",          detail: "Identifying the sharpest angles, emotional hooks, and calls-to-action for your audience...", icon: Target,        weight: 3 },
  { id: "script",     label: "Writing the Script",            detail: "Building a high-converting 30-second narrative with a proven Hook → Problem → CTA arc...",   icon: FileText,      weight: 3 },
  { id: "blueprint",  label: "Designing the Production",      detail: "Laying out 6 cinematic scenes with camera language, lighting mood, and performance notes...", icon: Clapperboard,  weight: 3 },
  { id: "scene_0",    label: "Filming Scene 1 - Hook",        detail: "Producing the opening moment that stops the scroll and demands attention in 3 seconds...",   icon: Film,          weight: 10 },
  { id: "scene_1",    label: "Filming Scene 2 - Problem",     detail: "Capturing the viewer's challenge with empathy and visual authenticity...",                    icon: Film,          weight: 10 },
  { id: "scene_2",    label: "Filming Scene 3 - Solution",    detail: "Revealing your product as the elegant, obvious answer to what they've been missing...",       icon: Film,          weight: 10 },
  { id: "scene_3",    label: "Filming Scene 4 - Benefits",    detail: "Bringing the three most powerful benefits to life through cinematic storytelling...",          icon: Film,          weight: 10 },
  { id: "scene_4",    label: "Filming Scene 5 - Proof",       detail: "Instilling confidence with transformation moments and social proof that converts...",         icon: Film,          weight: 10 },
  { id: "scene_5",    label: "Filming Scene 6 - Call to Act", detail: "Closing with brand authority and urgency that drives immediate viewer response...",           icon: Film,          weight: 10 },
  { id: "rendering",  label: "Assembling Your Commercial",    detail: "Joining all 6 scenes with cinematic crossfades and professional color normalization...",      icon: Film,          weight: 5 },
  { id: "music",      label: "Adding the Score",              detail: "Weaving in background music at the perfect volume - supporting tone without distraction...",  icon: Music,         weight: 5 },
  { id: "finalizing", label: "Preparing for Delivery",        detail: "Encoding to H.264 High Profile with faststart - instant playback on every platform...",      icon: Sparkles,      weight: 5 },
  { id: "complete",   label: "Commercial Delivered",          detail: "Your commercial is ready to publish, share, and drive results.",                            icon: Check,         weight: 0 },
];

const TOTAL_WEIGHT = STAGES.reduce((s, st) => s + st.weight, 0);

// ── Helpers ───────────────────────────────────────────────────────────────────

function stageIndex(id: StageId): number { return STAGES.findIndex(s => s.id === id); }

function computeProgress(
  completedStageIds: Set<StageId>,
  currentStageId: StageId,
  sceneProgress: number, // 0-100 from /scenes API
  assemblyProgress: number, // 0-100 from /assemblies API
): number {
  let pct = 0;
  for (const stage of STAGES) {
    if (stage.weight === 0) continue;
    if (completedStageIds.has(stage.id)) {
      pct += stage.weight;
    } else if (stage.id === currentStageId) {
      if (stage.id.startsWith("scene_")) pct += stage.weight * (sceneProgress / 100) * 0.8;
      else if (["rendering","music","finalizing"].includes(stage.id)) pct += stage.weight * (assemblyProgress / 100) * 0.7;
      else pct += stage.weight * 0.4;
    }
  }
  return Math.min(99, Math.round((pct / TOTAL_WEIGHT) * 100));
}

function formatETA(minutes: number): string {
  if (minutes < 1) return "< 1 min";
  if (minutes < 60) return `~${Math.round(minutes)} min`;
  return `~${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m`;
}

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

const SCENE_ETA_MINUTES = 8;
const ASSEMBLY_ETA_MINUTES = 4;
const MAX_SCENE_RETRIES = 10;

// ── Sub-components ────────────────────────────────────────────────────────────

function SceneTile({ scene }: { scene: SceneRecord }) {
  const name = scene.sceneName ?? `Scene ${scene.sceneIndex + 1}`;
  const isSuccess = scene.status === "succeed";
  // Anything that isn't succeeded yet - including a scene that's silently
  // being retried behind the scenes - reads as "still filming" to the
  // customer. We never surface failure/retry language here: the system
  // keeps working automatically until the scene comes back succeeded, and
  // customers should simply trust the video is on its way.
  const isInProgress = !isSuccess;

  return (
    <div className={`relative rounded-xl border p-2.5 transition-all duration-500 ${
      isSuccess ? "border-[#00E676]/30 bg-[#00E676]/6"
      : isInProgress ? "border-[#00D4FF]/25 bg-[#00D4FF]/5"
      : "border-white/6 bg-white/2"
    }`}>
      {/* Status icon */}
      <div className={`w-6 h-6 rounded-full flex items-center justify-center mx-auto mb-1.5 ${
        isSuccess ? "bg-[#00E676] text-black"
        : isInProgress ? "bg-[#00D4FF]/15 border border-[#00D4FF]/30"
        : "bg-white/5 border border-white/10"
      }`}>
        {isSuccess ? <Check className="w-3 h-3" />
          : isInProgress ? (
            <motion.div
              className="w-1.5 h-1.5 rounded-full bg-[#00D4FF]"
              animate={{ scale: [1, 1.5, 1], opacity: [1, 0.5, 1] }}
              transition={{ repeat: Infinity, duration: 1.4 }}
            />
          ) : <div className="w-1.5 h-1.5 rounded-full bg-white/15" />}
      </div>

      {/* Label */}
      <p className={`text-[9px] font-semibold text-center truncate ${
        isSuccess ? "text-[#00E676]"
        : isInProgress ? "text-[#00D4FF]"
        : "text-white/30"
      }`}>
        {name.split(" - ")[1] ?? name}
      </p>
    </div>
  );
}

// ── Caption overlay helpers ───────────────────────────────────────────────────

function wrapCaptionText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const c = line ? `${line} ${w}` : w;
    if (c.length <= maxChars) { line = c; }
    else { if (line) lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

function buildSubtitleTimings(
  voiceover: string,
  duration: number,
): Array<{ text: string; startSec: number; endSec: number }> {
  if (!voiceover || duration <= 0) return [];
  const raw = voiceover.replace(/([.!?])\s+/g, "$1\n").split(/\n/).map(s => s.trim()).filter(Boolean);
  if (raw.length === 0) return [];
  const totalChars = raw.reduce((sum, s) => sum + s.length, 0);
  const entries: Array<{ text: string; startSec: number; endSec: number }> = [];
  let t = 0.1;
  for (const sentence of raw) {
    if (t >= duration - 0.3) break;
    const dur = Math.max(1.0, (sentence.length / totalChars) * duration * 0.95);
    const end = Math.min(t + dur, duration - 0.1);
    entries.push({ text: wrapCaptionText(sentence, 32), startSec: t, endSec: end });
    t = end + 0.08;
  }
  return entries;
}

// Word-level timings for the "karaoke" live preview - mirrors the proportional
// per-word distribution the server uses when burning the real word-highlight
// animation in, so what customers preview closely matches the final export.
interface KaraokeSentenceTiming { words: string[]; startSec: number; endSec: number }

function buildKaraokeTimings(voiceover: string, duration: number): KaraokeSentenceTiming[] {
  if (!voiceover || duration <= 0) return [];
  const raw = voiceover.replace(/([.!?])\s+/g, "$1\n").split(/\n/).map(s => s.trim()).filter(Boolean);
  if (raw.length === 0) return [];
  const totalChars = raw.reduce((sum, s) => sum + s.length, 0);
  const entries: KaraokeSentenceTiming[] = [];
  let t = 0.1;
  for (const sentence of raw) {
    if (t >= duration - 0.3) break;
    const dur = Math.max(1.0, (sentence.length / totalChars) * duration * 0.95);
    const end = Math.min(t + dur, duration - 0.1);
    entries.push({ words: sentence.split(/\s+/).filter(Boolean), startSec: t, endSec: end });
    t = end + 0.08;
  }
  return entries;
}

/** Which word within an active karaoke sentence is "live" right now. */
function activeKaraokeWordIndex(entry: KaraokeSentenceTiming, t: number): number {
  const span = entry.endSec - entry.startSec;
  const totalChars = entry.words.reduce((sum, w) => sum + w.length, 0) || 1;
  let wt = entry.startSec;
  for (let i = 0; i < entry.words.length; i++) {
    const isLast = i === entry.words.length - 1;
    const share = Math.max(0.12, (entry.words[i]!.length / totalChars) * span);
    const wEnd = isLast ? entry.endSec : wt + share;
    if (t < wEnd || isLast) return i;
    wt = wEnd;
  }
  return entry.words.length - 1;
}

/** Builds preview timings from the REVIEWED actual-audio transcript segments
 *  (real timing windows), so the browser preview matches the FFmpeg export -
 *  both are sourced from the transcript, never the voiceover/script. */

export interface TimedPhrase {
  text: string;
  startSec: number;
  endSec: number;
  words: string[];
}

/**
 * Splits a transcript segment into concise, readable phrase-level captions
 * (max ~32 characters / ~5-7 words) and distributes the segment's start/end
 * window proportionally by word count.
 */
/**
 * Global caption lead (seconds). Captions are shifted EARLIER by this amount so
 * the text anticipates the spoken phrase. This is the single calibration knob for
 * audio/caption sync - tune VITE_CAPION_LEAD_SEC (frontend build) without
 * regenerating any transcript. Default 0.25s (250ms early); use 0 for exact
 * alignment. Applied identically in the browser preview and the FFmpeg export so
 * the two never drift apart. KEEP IN SYNC with the server (CAPION_LEAD_SEC).
 */
function parseCaptionLead(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0.25;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0.25;
}
const CAPION_LEAD_SEC = parseCaptionLead(import.meta.env.VITE_CAPION_LEAD_SEC);
const MIN_CAPTION_START_SEC = 0.05;

export function segmentTextToPhrases(
  text: string,
  startSec: number,
  endSec: number,
  maxChars = 32,
  leadSec = CAPION_LEAD_SEC,
): TimedPhrase[] {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return [];

  // Shift the whole phrase window earlier by the caption lead so the text leads
  // the audio instead of trailing it. Clamp to a small positive floor so a lead
  // never emits a negative timestamp.
  const effStart = Math.max(MIN_CAPTION_START_SEC, startSec - leadSec);
  const effEnd = Math.max(effStart + 0.1, endSec - leadSec);

  // Split on sentence terminators (. ! ?)
  const rawSentences = trimmed.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
  const phraseList: string[] = [];

  for (const sent of rawSentences) {
    if (sent.length <= maxChars) {
      phraseList.push(sent);
    } else {
      // Split on clauses (, ; :) or mid-point space
      const clauseParts = sent.split(/(?<=[,;:])\s+/).map(c => c.trim()).filter(Boolean);
      for (const cp of clauseParts) {
        if (cp.length <= maxChars) {
          phraseList.push(cp);
        } else {
          const words = cp.split(/\s+/);
          const mid = Math.ceil(words.length / 2);
          const p1 = words.slice(0, mid).join(" ");
          const p2 = words.slice(mid).join(" ");
          if (p1) phraseList.push(p1);
          if (p2) phraseList.push(p2);
        }
      }
    }
  }

  if (phraseList.length === 0) return [];

  const wordsPerPhrase = phraseList.map(p => Math.max(1, p.split(/\s+/).length));
  const totalWords = wordsPerPhrase.reduce((a, b) => a + b, 0);
  const totalDuration = Math.max(0.5, effEnd - effStart);

  const phrases: TimedPhrase[] = [];
  let currStart = effStart;

  for (let i = 0; i < phraseList.length; i++) {
    const pText = phraseList[i]!;
    const wCount = wordsPerPhrase[i]!;
    const dur = (wCount / totalWords) * totalDuration;
    const currEnd = i < phraseList.length - 1 ? currStart + dur : effEnd;

    phrases.push({
      text: pText,
      startSec: Math.round(currStart * 1000) / 1000,
      endSec: Math.round(currEnd * 1000) / 1000,
      words: pText.split(/\s+/).filter(Boolean),
    });
    currStart = currEnd;
  }

  return phrases;
}

function buildTranscriptTimings(
  transcript: Array<{ text?: string; startSec?: number; endSec?: number }> | null | undefined,
  aspect: number = 0.5625,
): { subtitle: Array<{ text: string; startSec: number; endSec: number }>; karaoke: KaraokeSentenceTiming[] } {
  const segs = (transcript ?? [])
    .filter(x => (x.text ?? "").trim() && typeof x.startSec === "number" && typeof x.endSec === "number");

  const subtitle: Array<{ text: string; startSec: number; endSec: number }> = [];
  const karaoke: KaraokeSentenceTiming[] = [];
  const maxChars = captionMaxCharsPerLine(aspect);

  for (const seg of segs) {
    const rawText = seg.text!.trim();
    const phrases = segmentTextToPhrases(rawText, seg.startSec!, seg.endSec!, 32);
    for (const p of phrases) {
      subtitle.push({
        text: wrapCaptionText(p.text, maxChars),
        startSec: p.startSec,
        endSec: p.endSec,
      });
      karaoke.push({
        words: p.words,
        startSec: p.startSec,
        endSec: p.endSec,
      });
    }
  }

  return { subtitle, karaoke };
}

// ── Curated caption style catalogue (mirrors ffmpegAssembler.ts CAPTION_STYLES) ─

export type CaptionPreset =
  | "clean" | "boldPop" | "karaoke" | "neonGlow" | "cinematic"
  | "gradientChip" | "retroVHS" | "socialBubble";

const CAPTION_PRESET_ORDER: CaptionPreset[] = [
  "clean", "boldPop", "karaoke", "neonGlow", "cinematic", "gradientChip", "retroVHS", "socialBubble",
];

const CAPTION_PRESET_LABELS: Record<CaptionPreset, string> = {
  clean: "Clean", boldPop: "Bold Pop", karaoke: "Karaoke", neonGlow: "Neon Glow",
  cinematic: "Cinematic", gradientChip: "Gradient Chip", retroVHS: "Retro VHS", socialBubble: "Social Bubble",
};

const KARAOKE_HIGHLIGHT_COLOR = "#00E676";

/** Mirrors ffmpegAssembler CAPTION_STYLES.sizeMul so the preview font matches export. */
const CAPTION_SIZE_MUL: Record<CaptionPreset, number> = {
  clean: 1.0, boldPop: 1.15, karaoke: 1.05, neonGlow: 1.05,
  cinematic: 0.9, gradientChip: 0.95, retroVHS: 1.05, socialBubble: 1.0,
};

type OutputFormat = "landscape" | "square" | "vertical";

/** Maps the server's provider-agnostic aspect-ratio strings to picker keys. */
const AR_TO_FORMAT: Record<string, OutputFormat> = {
  "16:9": "landscape",
  "1:1": "square",
  "9:16": "vertical",
};

const ALL_OUTPUT_FORMATS: OutputFormat[] = ["landscape", "square", "vertical"];

/** Base text styling for each preset (position/size are applied separately). */
const CAPTION_PRESET_STYLES: Record<CaptionPreset, CSSProperties> = {
  clean: {
    color: "#FFFFFF", fontWeight: 600,
    textShadow: "-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000, -2px 0 0 #000, 2px 0 0 #000",
  },
  boldPop: {
    color: "#FFEA00", fontWeight: 900,
    textShadow: "-2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 2px 2px 0 #000",
  },
  karaoke: {
    color: "#FFFFFF", fontWeight: 800,
    textShadow: "-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000",
  },
  neonGlow: {
    color: "#00FFFF", fontWeight: 800,
    textShadow: "0 0 8px rgba(0,255,255,0.85), -1px -1px 0 #fff, 1px -1px 0 #fff, -1px 1px 0 #fff, 1px 1px 0 #fff",
  },
  cinematic: {
    color: "rgba(255,255,255,0.92)", fontStyle: "italic", fontWeight: 400,
    textShadow: "0 2px 10px rgba(0,0,0,0.95), 0 0 30px rgba(0,0,0,0.6)",
  },
  gradientChip: {
    color: "#FFFFFF", fontWeight: 700,
    background: "linear-gradient(135deg, #e9479b, #7c3aed)",
    padding: "4px 12px", borderRadius: "8px", boxShadow: "0 2px 10px rgba(0,0,0,0.35)",
  },
  retroVHS: {
    color: "#FFEA00", fontWeight: 800, fontStyle: "italic", textTransform: "uppercase",
    textShadow: "-2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 2px 2px 0 #000",
  },
  socialBubble: {
    color: "#FFFFFF", fontWeight: 700, background: "#1f3d99",
    padding: "4px 12px", borderRadius: "14px", boxShadow: "0 2px 10px rgba(0,0,0,0.35)",
  },
};

/** Live overlay for a plain (non-karaoke) caption preset - positioned & scaled by the drag box. */

// ── Caption layout (responsive safe-area) ─────────────────────────────────────
// Shared between the browser preview and the FFmpeg export so captions wrap and
// stay inside the frame identically everywhere. KEEP IN SYNC with
// artifacts/api-server/src/lib/dialogue.ts.
const CAPION_SAFE_MARGIN_X = 0.02;     // left + right margin
const CAPION_SAFE_MARGIN_TOP = 0.02;     // top margin
const CAPION_SAFE_MARGIN_BOTTOM = 0.02;  // bottom margin
const CAPION_NOMINAL_HALF_WIDTH = 0.10;   // ~half a caption line @ scale 1
const CAPION_NOMINAL_HALF_HEIGHT = 0.02;  // ~half a caption box @ scale 1

function captionMaxCharsPerLine(aspect: number): number {
  if (aspect >= 1.3) return 34;   // 16:9 landscape
  if (aspect >= 0.85) return 30;  // 1:1 / 4:5
  return 26;                      // 9:16 vertical
}

function captionMaxWidthRatio(aspect: number): number {
  if (aspect >= 1.3) return 0.88;
  if (aspect >= 0.85) return 0.84;
  return 0.80;
}

function clampCaptionX(x: number, scale: number): number {
  const halfW = CAPION_NOMINAL_HALF_WIDTH * scale;
  const lo = CAPION_SAFE_MARGIN_X + halfW;
  const hi = 1 - CAPION_SAFE_MARGIN_X - halfW;
  if (lo >= hi) return 0.5;
  return Math.min(hi, Math.max(lo, x));
}

function clampCaptionY(y: number, scale: number): number {
  const halfH = CAPION_NOMINAL_HALF_HEIGHT * scale;
  const lo = CAPION_SAFE_MARGIN_TOP + halfH;
  const hi = 1 - CAPION_SAFE_MARGIN_BOTTOM - halfH;
  if (lo >= hi) return 0.85;
  return Math.min(hi, Math.max(lo, y));
}

const CAPION_X_MIN = CAPION_SAFE_MARGIN_X + CAPION_NOMINAL_HALF_WIDTH;
const CAPION_X_MAX = 1 - CAPION_SAFE_MARGIN_X - CAPION_NOMINAL_HALF_WIDTH;
const CAPION_Y_MIN = CAPION_SAFE_MARGIN_TOP + CAPION_NOMINAL_HALF_HEIGHT;
const CAPION_Y_MAX = 1 - CAPION_SAFE_MARGIN_BOTTOM - CAPION_NOMINAL_HALF_HEIGHT;

function getCaptionOverlayStyle(x: number, y: number, scale: number, preset: CaptionPreset, aspect: number): CSSProperties {
  const cx = clampCaptionX(x, scale);
  const cy = clampCaptionY(y, scale);
  const maxWidthPct = (captionMaxWidthRatio(aspect) * 100).toFixed(1);
  return {
    position: "absolute",
    left: `${cx * 100}%`,
    top: `${cy * 100}%`,
    transform: `translate(-50%, -50%) scale(${scale})`,
    width: `${maxWidthPct}%`,
    maxWidth: `${maxWidthPct}%`,
    textAlign: "center",
    lineHeight: 1.45,
    letterSpacing: "0.01em",
    fontSize: `${(3.5 * (CAPTION_SIZE_MUL[preset] ?? 1)).toFixed(2)}cqw`,
    whiteSpace: "pre-wrap",
    ...CAPTION_PRESET_STYLES[preset],
  };
}

function clampNum(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

// ── Main component ────────────────────────────────────────────────────────────

export interface CommercialProgressVideo {
  id: number;
  title: string;
  script?: string | null;
  storyboard?: string | null;
  cinematicPlan?: string | null;
  renderStatus?: string | null;
  videoUrl?: string | null;
  voiceover?: string | null;
  dialogueTranscript?: Array<{ text?: string; startSec?: number; endSec?: number }> | null;
}

interface Props {
  video: CommercialProgressVideo;
  projectId: number;
  isTrial?: boolean;
  onBack?: () => void;
}

type Phase = "idle" | "blueprint" | "scenes" | "assembling" | "complete" | "error";

export default function CommercialProductionProgress({ video, projectId, isTrial = false, onBack }: Props) {
  const apiBase = `/api/projects/${projectId}/videos/${video.id}`;

  // ── State ──────────────────────────────────────────────────────────────────
  const [phase, setPhase] = useState<Phase>("idle");
  const [completedStages, setCompletedStages] = useState<Set<StageId>>(new Set());
  const { toast } = useToast();
  const [currentStage, setCurrentStage] = useState<StageId>("analysis");
  const [scenes, setScenes] = useState<SceneRecord[]>([]);
  const [assemblies, setAssemblies] = useState<AssemblyRecord[]>([]);
  const [finalVideoUrl, setFinalVideoUrl] = useState<string | null>(video.videoUrl ?? null);
  const [error, setError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const musicUrlRef = useRef<string | null>(null); // keeps startAssembly closure fresh; always null now that custom upload UI is removed - assembly always uses the default ambient track
  const startedRef = useRef(false);
  const mountedRef = useRef(true);
  // Tracks scene IDs we've already auto-triggered a client-side retry for,
  // so we don't fire multiple retries from successive poll ticks.
  const autoRetriedRef = useRef<Set<number>>(new Set());
  // Counts silent assembly retries - mirrors the scene auto-retry philosophy:
  // the customer never sees a stitching failure, we just quietly try again.
  const assemblyAutoRetryCountRef = useRef(0);

  const [selectedFormats, setSelectedFormats] = useState<OutputFormat[]>(["landscape"]);
  const selectedFormatsRef = useRef<OutputFormat[]>(["landscape"]);

  // Which formats the currently active render provider can actually produce -
  // fetched from the server so the picker never drifts out of sync with a
  // manual ACTIVE_VIDEO_PROVIDER flip (e.g. Veo has no native square/1:1
  // mode). Defaults to all 3 until the check resolves, and fails open (keeps
  // all 3) if the request errors, rather than ever blocking production.
  const [availableFormats, setAvailableFormats] = useState<OutputFormat[]>(ALL_OUTPUT_FORMATS);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/video-provider-capabilities");
        if (!r.ok || cancelled) return;
        const data = (await r.json()) as { supportedAspectRatios?: string[] };
        const formats = (data.supportedAspectRatios ?? [])
          .map(ar => AR_TO_FORMAT[ar])
          .filter((f): f is OutputFormat => Boolean(f));
        if (cancelled || formats.length === 0) return;

        setAvailableFormats(formats);

        // A previously-selected format may no longer be supported (e.g. the
        // operator switched providers between visits) - fall back rather
        // than let a stale selection submit an unsupported aspect ratio.
        const current = selectedFormatsRef.current;
        const stillValid = current.filter(f => formats.includes(f));
        const next = stillValid.length > 0 ? stillValid : [formats.includes("landscape") ? "landscape" : formats[0]!];
        selectedFormatsRef.current = next;
        setSelectedFormats(next);
      } catch {
        // Non-fatal - keep the default 3-option picker if the check fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ── Caption editor state (post-render, browser-side) ───────────────────────
  // Default OFF ("leave blank") - captions are entirely opt-in.
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [captionPreset, setCaptionPreset] = useState<CaptionPreset>("clean");
  // Normalized to the full video frame, 0..1 - (0.5, 0.85) = centered, near the bottom.
  const [captionX, setCaptionX] = useState(0.5);
  const [captionY, setCaptionY] = useState(0.85);
  const [captionScale, setCaptionScale] = useState(1.0);
  // Automatic branded end card (on by default; copy derived from the project's
  // business intelligence, editable, and previewed live).
  const [endCardEnabled, setEndCardEnabled] = useState(true);
  const [endCardHeadline, setEndCardHeadline] = useState("");
  const [endCardCta, setEndCardCta] = useState("");
  const [endCardWebsite, setEndCardWebsite] = useState("");
  const [endCardDuration, setEndCardDuration] = useState(3);
  const [endCardPreview, setEndCardPreview] = useState<{
    previewDataUrl: string;
    content: { brandName: string; headline: string; cta: string; website: string; hasCustomLogo: boolean };
    layout: { headlineLines: string[] };
  } | null>(null);
  const [endCardPreviewLoading, setEndCardPreviewLoading] = useState(false);
  const [logoAssets, setLogoAssets] = useState<ProjectLogoAsset[]>([]);
  const [logoAssetId, setLogoAssetId] = useState<number | null>(null);
  const [logoX, setLogoX] = useState(0.82);
  const [logoY, setLogoY] = useState(0.82);
  const [logoScale, setLogoScale] = useState(0.2);
  const [logoExportBusy, setLogoExportBusy] = useState(false);
  const [logoExportUrl, setLogoExportUrl] = useState<string | null>(null);
  const [logoExportAssemblyId, setLogoExportAssemblyId] = useState<number | null>(null);
  const [logoBaseVideoUrl, setLogoBaseVideoUrl] = useState<string | null>(null);
  const logoBaseAssemblyIdRef = useRef<number | null>(null);
  const logoCacheRef = useRef<string | null>(null);
  // Edit vs Play caption modes: PAUSED = editing (shows the SELECTED transcript
  // segment as a real sample); PLAYING = live time-synced captions (hidden
  // outside speech intervals). Never a generic placeholder.
  const [isVideoPlaying, setIsVideoPlaying] = useState(false);
  const [editSegmentIndex, setEditSegmentIndex] = useState(0);
  // Synchronous derived segments - guarantees derivedSegments is NEVER empty []
  // when dialogueTranscript or script is present, so edit mode preview can never fail.
  // Intrinsic aspect ratio (videoWidth/videoHeight) - used to size the stage so
  // the caption overlay anchors to the VISIBLE video rect, not pillarbox/letterbox.
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const derivedSegments = useMemo(() => {
    const { subtitle } = buildTranscriptTimings(video.dialogueTranscript, videoAspect ?? 0.5625);
    if (subtitle.length > 0) return subtitle;
    const fallback = (video.script || video.voiceover || "Sample caption text").trim();
    return [{ text: wrapCaptionText(fallback, 40), startSec: 0, endSec: 15 }];
  }, [video.dialogueTranscript, video.script, video.voiceover, videoAspect]);

  // Track state for transcript corrections
  const [localTranscript, setLocalTranscript] = useState(video.dialogueTranscript);
  useEffect(() => {
    setLocalTranscript(video.dialogueTranscript);
    if (!video.dialogueTranscript && video.id && projectId) {
      fetch(`/api/projects/${projectId}/videos/${video.id}/script`, { credentials: "include" })
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (Array.isArray(d?.transcript) && d.transcript.length > 0) {
            setLocalTranscript(d.transcript);
          }
        })
        .catch(() => {});
    }
  }, [video.dialogueTranscript, video.id, projectId]);

  const activeSegments = useMemo(() => {
    const { subtitle } = buildTranscriptTimings(localTranscript, videoAspect ?? 0.5625);
    if (subtitle.length > 0) return subtitle;
    return derivedSegments;
  }, [localTranscript, derivedSegments, videoAspect]);
  const [currentCaptionText, setCurrentCaptionText] = useState<string | null>(null);
  const [currentKaraokeWords, setCurrentKaraokeWords] = useState<Array<{ word: string; active: boolean }> | null>(null);
  // Static fallback shown whenever the video is paused / hasn't reached a
  // timed caption window yet - set once when timings are built so a client
  // can preview + drag + resize a style immediately after picking it,
  // without needing to hit Play first.
  const [previewCaptionText, setPreviewCaptionText] = useState<string | null>(null);
  const [previewKaraokeWords, setPreviewKaraokeWords] = useState<string[] | null>(null);
  const [finalAssemblyId, setFinalAssemblyId] = useState<number | null>(null);
  // Cached captioned render - reused across Share/Download clicks as long as
  // the caption settings haven't changed since it was produced.
  const [captionedAssemblyId, setCaptionedAssemblyId] = useState<number | null>(null);
  const [captionedVideoUrl, setCaptionedVideoUrl] = useState<string | null>(null);
  // "preparing" only ever shows calm, non-alarming language - never "error"/"retry"
  // (matches the same philosophy as scene/assembly auto-retry elsewhere in this file).
  // A "Share the standard version now" escape hatch is always available while preparing,
  // so customers are never stuck waiting on the captioned render.
  const [captionPrepState, setCaptionPrepState] = useState<"idle" | "preparing">("idle");
  const captionFingerprintRef = useRef<string | null>(null);
  const captionFailReasonRef = useRef<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // Unclear speech review state
  const unclearSegmentIndex = useMemo(() => {
    return (localTranscript ?? []).findIndex(s => /\[(?:unclear|inaudible|mumbled|\?)\]/i.test(s.text ?? ""));
  }, [localTranscript]);

  const unclearSegment = unclearSegmentIndex >= 0 ? localTranscript![unclearSegmentIndex] : null;
  const [correctionText, setCorrectionText] = useState("");
  const [isSavingCorrection, setIsSavingCorrection] = useState(false);

  useEffect(() => {
    if (unclearSegment) {
      setCorrectionText(unclearSegment.text?.replace(/\[(?:unclear|inaudible|mumbled|\?)\]/gi, "").replace(/\s+/g, " ").trim() ?? "");
    }
  }, [unclearSegment]);

  const handleReplaySegment = useCallback((startSec?: number, endSec?: number, speed = 1.0) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = startSec ?? 0;
    v.playbackRate = speed;
    void v.play();
    if (typeof endSec === "number") {
      const checkEnd = () => {
        if (v.currentTime >= endSec) {
          v.pause();
          v.playbackRate = 1.0;
          v.removeEventListener("timeupdate", checkEnd);
        }
      };
      v.addEventListener("timeupdate", checkEnd);
    }
  }, []);
  // Custom "theater mode" fullscreen - a CSS-only, full-viewport overlay used
  // INSTEAD of the browser's native Fullscreen API. Mobile browsers commonly
  // force native video fullscreen into landscape orientation regardless of
  // the video's own aspect ratio, which pillarboxes (and visually rotates)
  // portrait 9:16 videos. Theater mode sidesteps that entirely: it never
  // calls requestFullscreen(), so there's no OS/browser orientation lock -
  // the video simply fills the current viewport at its own aspect ratio via
  // object-fit: contain, correctly edge-to-edge for 9:16 on a portrait phone.
  const [isTheaterMode, setIsTheaterMode] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoStageRef = useRef<HTMLDivElement>(null);

  // Drag the logo anywhere in the frame. Mirrors the ffmpeg composite exactly
  // (centre-anchored at x/y, width = scale x frame width, aspect preserved), so
  // the preview is a true 1:1 promise of what renders.
  const startLogoDrag = (event: ReactPointerEvent<HTMLImageElement>) => {
    event.preventDefault();
    const stage = videoStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const moveTo = (moveEvent: PointerEvent) => {
      const x = (moveEvent.clientX - rect.left) / rect.width;
      const y = (moveEvent.clientY - rect.top) / rect.height;
      setLogoX(Math.min(1, Math.max(0, x)));
      setLogoY(Math.min(1, Math.max(0, y)));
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
  const subtitleTimingsRef = useRef<Array<{ text: string; startSec: number; endSec: number }>>([]);
  const karaokeTimingsRef = useRef<KaraokeSentenceTiming[]>([]);
  // Mirrors of drag-related state so pointer-move handlers always read the
  // latest values without needing to be re-created (and re-attached) every render.
  const captionXRef = useRef(0.5);
  const captionYRef = useRef(0.85);
  const captionScaleRef = useRef(1.0);
  useEffect(() => { captionXRef.current = captionX; }, [captionX]);
  useEffect(() => { captionYRef.current = captionY; }, [captionY]);
  useEffect(() => { captionScaleRef.current = captionScale; }, [captionScale]);
  // Persist caption settings across refresh (Phase 2 requirement).
  useEffect(() => {
    try {
      const raw = localStorage.getItem("gf-caption-settings");
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.captionPreset) setCaptionPreset(saved.captionPreset);
        if (typeof saved.captionX === "number") setCaptionX(saved.captionX);
        if (typeof saved.captionY === "number") setCaptionY(saved.captionY);
        if (typeof saved.captionScale === "number") setCaptionScale(saved.captionScale);
      }
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem("gf-caption-settings", JSON.stringify({ captionPreset, captionX, captionY, captionScale }));
    } catch { /* ignore */ }
  }, [captionPreset, captionX, captionY, captionScale]);

  // Lock page scroll while theater mode is open, and allow Escape to close it.
  useEffect(() => {
    if (!isTheaterMode) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") setIsTheaterMode(false); };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [isTheaterMode]);

  // ── Detect resume state on mount ───────────────────────────────────────────
  useEffect(() => {
    mountedRef.current = true;

    const rs = video.renderStatus ?? "idle";

    // Already complete
    if (video.videoUrl && rs === "complete") {
      setFinalVideoUrl(video.videoUrl);
      const all = new Set(STAGES.map(s => s.id) as StageId[]);
      setCompletedStages(all);
      setCurrentStage("complete");
      setPhase("complete");
      return;
    }

    // In progress - restore from API
    if (rs === "processing" || rs === "queued") {
      setPhase("scenes");
      setCurrentStage("scene_0");
      void pollScenes();
    }

    return () => { mountedRef.current = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Caption overlay timing ─────────────────────────────────────────────────
  useEffect(() => {
    const v = videoRef.current;
    if (!v || phase !== "complete") return;

    const buildTimings = () => {
      const aspect = (v.videoWidth && v.videoHeight) ? (v.videoWidth / v.videoHeight) : 0.5625;
      const { subtitle, karaoke } = buildTranscriptTimings(localTranscript ?? video.dialogueTranscript, aspect);
      subtitleTimingsRef.current = subtitle;
      karaokeTimingsRef.current = karaoke;
      setPreviewCaptionText(subtitle[0]?.text ?? null);
      setPreviewKaraokeWords(karaoke[0]?.words ?? null);
      if (v.videoWidth && v.videoHeight) setVideoAspect(aspect);
    };

    // Frame-accurate caption sync. The browser's `timeupdate` event fires only
    // ~4x/sec, so a caption could appear up to ~250ms after the audio it belongs
    // to. A requestAnimationFrame loop while playing reads `currentTime` every
    // frame so captions flip exactly as the spoken phrase begins. State is only
    // touched when the caption text or the karaoke active word actually changes,
    // so this never re-renders React once per frame.
    let lastCaptionText: string | null = null;
    let lastKaraokeKey: string | null = null;
    const syncCaption = (t: number) => {
      const entry = subtitleTimingsRef.current.find(e => t >= e.startSec && t < e.endSec) ?? null;
      const text = entry?.text ?? null;
      if (text !== lastCaptionText) {
        lastCaptionText = text;
        setCurrentCaptionText(text);
      }

      const kEntry = karaokeTimingsRef.current.find(e => t >= e.startSec && t < e.endSec) ?? null;
      if (!kEntry) {
        if (lastKaraokeKey !== null) {
          lastKaraokeKey = null;
          setCurrentKaraokeWords(null);
        }
        return;
      }
      const activeIdx = activeKaraokeWordIndex(kEntry, t);
      const key = `${kEntry.startSec}:${activeIdx}`;
      if (key !== lastKaraokeKey) {
        lastKaraokeKey = key;
        setCurrentKaraokeWords(kEntry.words.map((word, i) => ({ word, active: i === activeIdx })));
      }
    };

    const onPlay = () => setIsVideoPlaying(true);
    const onPause = () => setIsVideoPlaying(false);
    const onTimeUpdate = () => {
      setIsVideoPlaying(!v.paused);
      syncCaption(v.currentTime);
    };

    let rafId = 0;
    const tick = () => {
      if (v.paused) { rafId = 0; return; }
      syncCaption(v.currentTime);
      rafId = requestAnimationFrame(tick);
    };
    const startRaf = () => { if (!rafId) rafId = requestAnimationFrame(tick); };
    const stopRaf = () => { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } };
    const onPlayWithRaf = () => { onPlay(); startRaf(); };
    const onPauseWithRaf = () => { onPause(); stopRaf(); };

    v.addEventListener("loadedmetadata", buildTimings);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("seeked", onTimeUpdate);
    v.addEventListener("play", onPlayWithRaf);
    v.addEventListener("pause", onPauseWithRaf);
    buildTimings();
    onTimeUpdate(); // seed from the current position so paused/scrubbed preview is correct

    return () => {
      stopRaf();
      v.removeEventListener("loadedmetadata", buildTimings);
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("seeked", onTimeUpdate);
      v.removeEventListener("play", onPlayWithRaf);
      v.removeEventListener("pause", onPauseWithRaf);
    };
  }, [phase, finalVideoUrl, video.dialogueTranscript, localTranscript, isTheaterMode]);

  // ── End card preview (same renderer the assembler uses) ────────────────────
  useEffect(() => {
    if (phase !== "complete" || !endCardEnabled) return;
    const t = setTimeout(async () => {
      setEndCardPreviewLoading(true);
      try {
        const params = new URLSearchParams();
        if (endCardHeadline.trim()) params.set("headline", endCardHeadline.trim());
        if (endCardCta.trim()) params.set("cta", endCardCta.trim());
        if (endCardWebsite.trim()) params.set("website", endCardWebsite.trim());
        const r = await fetch(`/api/projects/${projectId}/endcard?${params.toString()}`);
        if (!r.ok) return;
        const data = await r.json();
        if (mountedRef.current) setEndCardPreview(data);
      } catch { /* preview is best-effort */ }
      finally { if (mountedRef.current) setEndCardPreviewLoading(false); }
    }, 450);
    return () => clearTimeout(t);
  }, [phase, projectId, endCardEnabled, endCardHeadline, endCardCta, endCardWebsite]);

  const endCardPayload = useCallback(() => ({
    enabled: endCardEnabled,
    ...(endCardHeadline.trim() ? { headline: endCardHeadline.trim() } : {}),
    ...(endCardCta.trim() ? { cta: endCardCta.trim() } : {}),
    ...(endCardWebsite.trim() ? { website: endCardWebsite.trim() } : {}),
    durationSec: endCardDuration,
  }), [endCardEnabled, endCardHeadline, endCardCta, endCardWebsite, endCardDuration]);

  // ── Elapsed timer ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (phase === "idle" || phase === "complete" || phase === "error") return;
    const t = setInterval(() => setElapsedSec(s => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  // ── Blueprint warm-up (pre-complete stages) ────────────────────────────────
  const runBlueprintStages = useCallback(async () => {
    const preStages: StageId[] = ["analysis", "strategy", "script", "blueprint"];
    for (let i = 0; i < preStages.length; i++) {
      if (!mountedRef.current) return;
      setCurrentStage(preStages[i]!);
      await new Promise(r => setTimeout(r, 900 + Math.random() * 400));
      if (!mountedRef.current) return;
      setCompletedStages(prev => new Set([...prev, preStages[i]!]));
    }
  }, []);

  // ── Scene polling ──────────────────────────────────────────────────────────
  const pollScenes = useCallback(async () => {
    const INTERVAL = 10_000;
    while (mountedRef.current) {
      try {
        const r = await fetch(`${apiBase}/scenes`);
        if (!r.ok) throw new Error(`/scenes HTTP ${r.status}`);
        const data = (await r.json()) as ScenesResponse;
        if (!mountedRef.current) return;

        setScenes(data.scenes);

        // Update the active scene stage label
        const activeScene = data.scenes.find(
          s => s.status === "submitted" || s.status === "processing",
        ) ?? data.scenes.find(s => s.status === "pending");
        if (activeScene) {
          setCurrentStage(`scene_${activeScene.sceneIndex}` as StageId);
        }

        // Mark completed scenes
        const completedIndices = data.scenes.filter(s => s.status === "succeed").map(s => s.sceneIndex);
        setCompletedStages(prev => {
          const next = new Set(prev);
          for (const idx of completedIndices) next.add(`scene_${idx}` as StageId);
          return next;
        });

        // All scenes done → move to assembly
        if (data.allComplete) {
          setCompletedStages(prev => {
            const next = new Set(prev);
            STAGES.slice(0, 10).forEach(s => next.add(s.id));
            return next;
          });
          setCurrentStage("rendering");
          setPhase("assembling");
          assemblyAutoRetryCountRef.current = 0;
          await startAssembly();
          return;
        }
      } catch (err) {
        if (!mountedRef.current) return;
        // Non-fatal - just keep polling
      }
      await new Promise(r => setTimeout(r, INTERVAL));
    }
  }, [apiBase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load project-owned transparent PNG logo assets for the optional post-render editor.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/projects/${projectId}/assets`, { credentials: "include" })
      .then(r => r.ok ? r.json() : [])
      .then((assets: ProjectLogoAsset[]) => {
        if (!cancelled) setLogoAssets((Array.isArray(assets) ? assets : []).filter(a => a.mimeType?.toLowerCase() === "image/png").map(a => ({ ...a, url: `/api/projects/${projectId}/assets/${a.id}/content` })));
      })
      .catch(() => { if (!cancelled) setLogoAssets([]); });
    return () => { cancelled = true; };
  }, [projectId]);

  const logoSourceAssemblyId = logoBaseAssemblyIdRef.current ?? finalAssemblyId;
  const logoFingerprint = `${logoSourceAssemblyId}|${logoAssetId}|${logoX.toFixed(3)}|${logoY.toFixed(3)}|${logoScale.toFixed(3)}`;
  const exportWithLogo = useCallback(async () => {
    if (captionsEnabled) {
      toast({ title: "Turn off post-render captions first", description: "Logo processing starts from the original render. Export captions separately if both overlays are needed." });
      return;
    }
    const sourceAssemblyId = logoBaseAssemblyIdRef.current ?? finalAssemblyId;
    if (!sourceAssemblyId || !logoAssetId) return;
    if (logoCacheRef.current === logoFingerprint && logoExportUrl) return;
    setLogoExportBusy(true);
    try {
      const response = await fetch(`${apiBase}/assemblies/${sourceAssemblyId}/logo`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetId: logoAssetId, x: logoX, y: logoY, scale: logoScale }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.url) throw new Error(payload.error || "Logo export failed");
      logoCacheRef.current = logoFingerprint;
      setLogoExportUrl(payload.url);
      if (payload.assemblyId) setLogoExportAssemblyId(payload.assemblyId);
      if (payload.assemblyId) setFinalAssemblyId(payload.assemblyId);
      setFinalVideoUrl(payload.url);
      setCopied(false);
      toast({ title: "Logo added", description: "Exported from your existing render; no AI generation was used." });
    } catch (error) {
      toast({ title: "Could not add logo", description: error instanceof Error ? error.message : "Please try again.", variant: "destructive" });
    } finally { setLogoExportBusy(false); }
  }, [apiBase, finalAssemblyId, logoAssetId, logoX, logoY, logoScale, logoFingerprint, logoExportUrl, captionsEnabled, toast]);

  useEffect(() => {
    logoCacheRef.current = null;
    setLogoExportUrl(null);
    setLogoExportAssemblyId(null);
  }, [logoFingerprint]);

  // ── Share / copy-link / download handlers ──────────────────────────────────

  // Returns the proxy download URL for the current clean (caption-free) assembly.
  // Proxy route handles GCS auth + forces Content-Disposition: attachment.
  const getProxyDownloadUrl = useCallback((assemblyId: number | null) => {
    if (!assemblyId) return null;
    return `${apiBase}/assemblies/${assemblyId}/download`;
  }, [apiBase]);

  // Polls /assemblies for a specific assembly, within a bounded time budget.
  // Returns null (never throws) on failure/timeout - callers always have a
  // silent, ready-made fallback (the plain video) so nobody is ever stuck.
  const pollForAssembly = useCallback(async (assemblyId: number, budgetMs: number) => {
    const startedAt = Date.now();
    while (mountedRef.current && !skipCaptionWaitRef.current && Date.now() - startedAt < budgetMs) {
      await new Promise(r => setTimeout(r, 4_000));
      try {
        const pr = await fetch(`${apiBase}/assemblies`);
        if (!pr.ok) continue;
        const data = (await pr.json()) as AssembliesResponse;
        const target = data.assemblies.find(a => a.id === assemblyId);
        if (target?.status === "complete" && target.videoUrl) return target;
        if (target?.status === "failed") return null;
      } catch { /* transient - keep polling within budget */ }
    }
    return null;
  }, [apiBase]);

  /**
   * Ensures a captioned render exists for the CURRENT caption settings,
   * reusing a cached one if the style/position/scale haven't changed since
   * it was produced. Returns null (never throws) if it can't be produced in
   * time - callers fall back to sharing the plain video rather than blocking.
   */
  const ensureCaptionedAssembly = useCallback(async (): Promise<{ id: number; videoUrl: string } | null> => {
    const fingerprint = `${captionPreset}|${captionX.toFixed(3)}|${captionY.toFixed(3)}|${captionScale.toFixed(3)}`;
    if (captionedAssemblyId && captionedVideoUrl && captionFingerprintRef.current === fingerprint) {
      return { id: captionedAssemblyId, videoUrl: captionedVideoUrl };
    }

    setCaptionPrepState("preparing");
    try {
      const r = await fetch(`${apiBase}/assemble`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outputFormats: selectedFormatsRef.current.length > 0 ? selectedFormatsRef.current : ["landscape"],
          captionsEnabled: true,
          captionPreset,
          captionX,
          captionY,
          captionScale,
          transitionType: "fade",
          transitionDuration: 0.5,
          endCard: endCardPayload(),
          ...(musicUrlRef.current ? { backgroundMusicUrl: musicUrlRef.current } : {}),
          force: true,
        }),
      });
      if (!r.ok) {
        let reason = "We couldn't prepare your captioned video. Check that the transcript is reviewed and has no unresolved [unclear] speech, then try again.";
        try {
          const err = (await r.json()) as { message?: string; error?: string };
          reason = err?.message || err?.error || reason;
        } catch { /* ignore JSON parse failure */ }
        captionFailReasonRef.current = reason;
        return null;
      }
      const { assemblyIds } = (await r.json()) as { assemblyIds: number[] };
      const targetId = assemblyIds[0];
      if (!targetId) { captionFailReasonRef.current = "We couldn't start your captioned render - please try again."; return null; }

      const result = await pollForAssembly(targetId, 90_000);
      if (!result?.videoUrl) { captionFailReasonRef.current = "The captioned render didn't finish in time - please try again."; return null; }

      captionFingerprintRef.current = fingerprint;
      setCaptionedAssemblyId(result.id);
      setCaptionedVideoUrl(result.videoUrl);
      captionFailReasonRef.current = null;
      return { id: result.id, videoUrl: result.videoUrl };
    } catch {
      captionFailReasonRef.current = "We couldn't prepare your captioned video - please try again.";
      return null;
    } finally {
      setCaptionPrepState("idle");
    }
  }, [apiBase, captionPreset, captionX, captionY, captionScale, captionedAssemblyId, captionedVideoUrl, pollForAssembly]);

  /**
   * Resolves which video to actually hand to Share/Download: the captioned
   * render when captions are on, silently falling back to the plain video if
   * the captioned one isn't ready/available yet - so these actions never
   * present an error state or leave the customer stuck.
   */
  const resolveShareTarget = useCallback(async (): Promise<{ assemblyId: number | null; videoUrl: string | null }> => {
    if (!captionsEnabled && logoExportAssemblyId && logoExportUrl) return { assemblyId: logoExportAssemblyId, videoUrl: logoExportUrl };
    if (!captionsEnabled) {
      return { assemblyId: finalAssemblyId, videoUrl: finalVideoUrl };
    }
    const captioned = await ensureCaptionedAssembly();
    if (captioned) return { assemblyId: captioned.id, videoUrl: captioned.videoUrl };
    return { assemblyId: finalAssemblyId, videoUrl: finalVideoUrl };
  }, [captionsEnabled, ensureCaptionedAssembly, finalAssemblyId, finalVideoUrl, logoExportAssemblyId, logoExportUrl]);

  /** Bails out of waiting for the captioned render - shares/downloads the plain video right now. */
  const skipCaptionWaitRef = useRef(false);

  const handleDownload = useCallback(async () => {
    setDownloading(true);
    skipCaptionWaitRef.current = false;
    try {
      if (!captionsEnabled && logoExportAssemblyId && logoExportUrl) {
        const logoUrl = getProxyDownloadUrl(logoExportAssemblyId);
        if (logoUrl) {
          const res = await fetch(logoUrl);
          if (!res.ok) throw new Error(`Server returned ${res.status}`);
          const blob = await res.blob();
          const objectUrl = URL.createObjectURL(blob);
          const a = document.createElement("a"); a.href = objectUrl; a.download = `${video.title ?? "commercial"}-logo.mp4`;
          document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(objectUrl); return;
        }
      }
      let assemblyId: number | null = finalAssemblyId;
      if (captionsEnabled) {
        const captioned = await ensureCaptionedAssembly();
        if (skipCaptionWaitRef.current) return; // user already bailed out via the escape hatch
        if (!captioned) {
          // Never silently hand back a caption-less video when captions were requested.
          toast({
            title: "Captions not available",
            description: captionFailReasonRef.current ?? "We couldn't prepare your captioned video - please try again.",
          });
          return;
        }
        assemblyId = captioned.id;
      }
      const proxyUrl = getProxyDownloadUrl(assemblyId);
      if (!proxyUrl) return;
      const res = await fetch(proxyUrl);
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = `${video.title ?? "commercial"}${captionsEnabled ? "-captioned" : ""}.mp4`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Calm fallback - never surface "error"/"failed" language.
      toast({ title: "Still preparing", description: "Your download will be ready shortly - feel free to try again in a moment." });
    } finally {
      setDownloading(false);
      setCaptionPrepState("idle");
    }
  }, [ensureCaptionedAssembly, getProxyDownloadUrl, finalAssemblyId, captionsEnabled, video.title, toast, logoExportAssemblyId, logoExportUrl]);

  const handleShare = useCallback(async () => {
    skipCaptionWaitRef.current = false;
    const { assemblyId, videoUrl } = await resolveShareTarget();
    if (skipCaptionWaitRef.current) return; // user already bailed out via the escape hatch
    if (!videoUrl) return;
    const proxyUrl = getProxyDownloadUrl(assemblyId);

    // Try native file-share first (mobile share sheet sends the actual video)
    if (proxyUrl && navigator.share && typeof navigator.canShare === "function") {
      try {
        const res = await fetch(proxyUrl);
        if (res.ok) {
          const blob = await res.blob();
          const file = new File([blob], `${video.title ?? "commercial"}.mp4`, { type: "video/mp4" });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ title: video.title ?? "GrowthForge Commercial", files: [file] });
            return;
          }
        }
      } catch { /* fall through to URL share */ }
    }

    // URL share (desktop / browsers without file-share)
    if (navigator.share) {
      try {
        await navigator.share({ title: video.title, text: "Check out this commercial made with GrowthForge AI", url: videoUrl });
        return;
      } catch { /* user cancelled */ }
    }

    // Clipboard fallback
    await navigator.clipboard.writeText(videoUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2_500);
  }, [resolveShareTarget, getProxyDownloadUrl, video.title]);

  // Copy Link stays instant - it never triggers a new captioned render, only
  // uses one if already cached, so this lightweight action never makes anyone wait.
  const handleCopyLink = useCallback(async () => {
    const url = (captionsEnabled && captionedVideoUrl) ? captionedVideoUrl : finalVideoUrl;
    if (!url) return;
    await navigator.clipboard.writeText(url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2_500);
  }, [captionsEnabled, captionedVideoUrl, finalVideoUrl]);

  type SocialPlatform = "facebook" | "x" | "linkedin" | "whatsapp";

  // Direct platform share intents.
  //
  // IMPORTANT, verified platform limitation (not a bug): wa.me / Facebook's
  // sharer / Twitter's intent / LinkedIn's share-offsite links are web
  // "share intent" URLs - by design, every one of them can only carry a
  // link + text, never an attached file. There is no client-side way to
  // make a plain link open WhatsApp/Facebook/etc. WITH the real MP4 bytes
  // attached. On a phone, a raw link to a video often previews strangely
  // (or not at all) in the receiving app - which reads as "sharing some
  // weird format" even though nothing is actually broken.
  //
  // The one path that DOES attach the real .mp4 file is the OS's native
  // share sheet (navigator.share with a File), same mechanism the main
  // "Share" button uses - the user just picks the app themselves from the
  // sheet instead of us being able to pre-select it. So on devices that
  // support file sharing, every platform button below now shares the real
  // file through that same native path; only when file sharing truly isn't
  // available (mainly desktop browsers) do we fall back to the plain link.
  const handleSocialShare = useCallback(async (platform: SocialPlatform) => {
    const url = (captionsEnabled && captionedVideoUrl) ? captionedVideoUrl : finalVideoUrl;
    if (!url) return;

    const proxyUrl = getProxyDownloadUrl((captionsEnabled && captionedAssemblyId) ? captionedAssemblyId : finalAssemblyId);
    if (proxyUrl && navigator.share && typeof navigator.canShare === "function") {
      try {
        const res = await fetch(proxyUrl);
        if (res.ok) {
          const blob = await res.blob();
          const file = new File([blob], `${video.title ?? "commercial"}.mp4`, { type: "video/mp4" });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ title: video.title ?? "GrowthForge Commercial", files: [file] });
            return;
          }
        }
      } catch { /* fall through to the platform link below */ }
    }

    const encodedUrl = encodeURIComponent(url);
    const text = encodeURIComponent(`Check out this commercial made with GrowthForge AI: ${video.title ?? ""}`);
    const shareLinks: Record<SocialPlatform, string> = {
      facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
      x: `https://twitter.com/intent/tweet?text=${text}&url=${encodedUrl}`,
      linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
      whatsapp: `https://wa.me/?text=${text}%20${encodedUrl}`,
    };
    window.open(shareLinks[platform], "_blank", "noopener,noreferrer,width=600,height=650");
  }, [captionsEnabled, captionedVideoUrl, finalVideoUrl, captionedAssemblyId, finalAssemblyId, getProxyDownloadUrl, video.title]);

  // Escape hatch shown while a captioned render is preparing - immediately
  // shares/downloads the plain video instead of waiting any longer.
  const handleShareWithoutCaptions = useCallback(async () => {
    skipCaptionWaitRef.current = true;
    setCaptionPrepState("idle");
    const proxyUrl = getProxyDownloadUrl(finalAssemblyId);
    if (navigator.share && proxyUrl) {
      try {
        const res = await fetch(proxyUrl);
        if (res.ok) {
          const blob = await res.blob();
          const file = new File([blob], `${video.title ?? "commercial"}.mp4`, { type: "video/mp4" });
          if (navigator.canShare?.({ files: [file] })) {
            await navigator.share({ title: video.title ?? "GrowthForge Commercial", files: [file] });
            return;
          }
        }
      } catch { /* fall through */ }
    }
    if (finalVideoUrl) {
      await navigator.clipboard.writeText(finalVideoUrl).catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 2_500);
    }
  }, [finalAssemblyId, finalVideoUrl, getProxyDownloadUrl, video.title]);

  // ── Caption drag / resize ───────────────────────────────────────────────────
  // Any settings change invalidates the cached captioned render so the next
  // Share/Download re-renders with the latest position/size/style.
  const invalidateCaptionCache = useCallback(() => {
    captionFingerprintRef.current = null;
  }, []);

  const handleCaptionDragStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const stage = videoStageRef.current;
    if (!stage) return;
    // Pointer capture is the key fix for the "jumps all over the place" touch
    // behavior: without it, a fast finger drag can slide off the tiny handle
    // element, at which point the browser hands the gesture to whatever's
    // now underneath (often triggering a native scroll/zoom) instead of
    // keeping it locked to this handle for the rest of the drag.
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const rect = stage.getBoundingClientRect();
    const startPointerX = e.clientX;
    const startPointerY = e.clientY;
    const startX = captionXRef.current;
    const startY = captionYRef.current;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startPointerX) / rect.width;
      const dy = (ev.clientY - startPointerY) / rect.height;
      setCaptionX(clampCaptionX(startX + dx, captionScaleRef.current));
      setCaptionY(clampCaptionY(startY + dy, captionScaleRef.current));
    };
    const onUp = () => {
      target.releasePointerCapture(e.pointerId);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      invalidateCaptionCache();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [invalidateCaptionCache]);

  const handleCaptionResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Same pointer-capture fix as the drag handle above - locks the entire
    // drag gesture to this handle so it can't be hijacked by a native
    // scroll/zoom gesture mid-drag on touch devices.
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const startPointerY = e.clientY;
    const startScale = captionScaleRef.current;

    const onMove = (ev: PointerEvent) => {
      const dy = startPointerY - ev.clientY; // drag the handle up to grow, down to shrink
      setCaptionScale(clampNum(startScale + dy / 140, 0.5, 2.0));
    };
    const onUp = () => {
      target.releasePointerCapture(e.pointerId);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      invalidateCaptionCache();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [invalidateCaptionCache]);

  /** Fully resets the caption editor - position, size, AND style - back to
   * the default "clean" look, so a client who's been experimenting can get
   * back to a plain, regular caption in one click. */
  const handleResetCaptionPosition = useCallback(() => {
    setCaptionX(0.5);
    setCaptionY(0.85);
    setCaptionScale(1.0);
    setCaptionPreset("clean");
    invalidateCaptionCache();
  }, [invalidateCaptionCache]);

  const handleSaveCorrection = useCallback(async (index: number, newText: string) => {
    if (!localTranscript) return;
    setIsSavingCorrection(true);
    try {
      const updated = localTranscript.map((seg, i) => {
        if (i !== index) return seg;
        return { ...seg, text: newText, reviewed: true };
      });
      const res = await fetch(`${apiBase}/transcript`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ segments: updated }),
      });
      if (res.ok) {
        const data = await res.json();
        setLocalTranscript(data.transcript ?? updated);
        invalidateCaptionCache();
      }
    } catch { /* non-fatal */ }
    finally { setIsSavingCorrection(false); }
  }, [apiBase, localTranscript, invalidateCaptionCache]);

  // ── Assembly trigger (single attempt; no silent re-submission) ─────────────
  const startAssembly = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/assemble`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outputFormats: selectedFormatsRef.current.length > 0 ? selectedFormatsRef.current : ["landscape"],
          transitionType: "fade",
          transitionDuration: 0.5,
          endCard: endCardPayload(),
          ...(musicUrlRef.current ? { backgroundMusicUrl: musicUrlRef.current } : {}),
        }),
      });
      if (!r.ok) {
        throw new Error(`Assembly start failed (${r.status})`);
      }
      // Kick off assembly polling
      await pollAssembly();
    } catch (err) {
      if (!mountedRef.current) return;
      setError("This is taking longer than expected. Please try again in a few minutes.");
      setPhase("error");
    }
  }, [apiBase]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Assembly polling with simulated sub-stages ─────────────────────────────
  const pollAssembly = useCallback(async () => {
    const INTERVAL = 6_000;
    // 15 minutes - the render box is small enough that even a "fast" x264
    // preset can occasionally run 5-8+ min for one clip (see ffmpegAssembler
    // comments). This budget just needs to comfortably outlast that AND the
    // server's own dedup-on-retry safety net (assemble.ts now always checks
    // for a just-completed match before starting fresh, so a timeout that
    // still fires here resolves instantly instead of doubling the wait).
    const MAX_WAIT_MS = 15 * 60 * 1000;
    const assemblySubStages: StageId[] = ["rendering", "music", "finalizing"];
    let subStageIdx = 0;
    const startedAt = Date.now();

    // Failed/idle/time-out results are surfaced; never re-submit automatically.
    const retryOrGiveUp = async (): Promise<void> => {
      if (!mountedRef.current) return;
      setError("This is taking longer than expected. Please try again in a few minutes.");
      setPhase("error");
    };

    while (mountedRef.current) {
      if (Date.now() - startedAt > MAX_WAIT_MS) {
        await retryOrGiveUp();
        return;
      }

      try {
        const r = await fetch(`${apiBase}/assemblies`);
        if (!r.ok) throw new Error(`/assemblies HTTP ${r.status}`);
        const data = (await r.json()) as AssembliesResponse;
        if (!mountedRef.current) return;

        setAssemblies(data.assemblies);

        // Advance simulated sub-stages each poll, marking previous ones complete
        if (data.overallStatus === "processing") {
          const currentSub = assemblySubStages[Math.min(subStageIdx, assemblySubStages.length - 1)]!;
          setCurrentStage(currentSub);
          if (subStageIdx > 0) {
            setCompletedStages(prev => {
              const updated = new Set(prev);
              for (let i = 0; i < subStageIdx; i++) {
                updated.add(assemblySubStages[i]! as StageId);
              }
              return updated;
            });
          }
          subStageIdx = Math.min(subStageIdx + 1, assemblySubStages.length - 1);
        }

        if (data.overallStatus === "complete") {
          assemblyAutoRetryCountRef.current = 0;
          // Pick the primary selected format first, then any completed assembly
          const primaryAssembly =
            data.assemblies.find(
              a => selectedFormatsRef.current.includes(a.outputFormat as OutputFormat) && a.status === "complete" && a.videoUrl,
            ) ?? data.assemblies.find(a => a.status === "complete" && a.videoUrl);
          const url = primaryAssembly?.videoUrl ?? null;
          setFinalAssemblyId(primaryAssembly?.id ?? null);
          logoBaseAssemblyIdRef.current = primaryAssembly?.id ?? null;
          setLogoBaseVideoUrl(url);

          setCompletedStages(prev => {
            const next = new Set(prev);
            STAGES.forEach(s => { if (s.id !== "complete") next.add(s.id); });
            return next;
          });
          setCurrentStage("complete");
          setFinalVideoUrl(url);
          setPhase("complete");
          return;
        }

        // "failed" (a stitching error) or "idle" (no assembly row exists -
        // unexpected after POST /assemble) are both silently retried rather
        // than surfaced to the customer.
        if (data.overallStatus === "failed" || data.overallStatus === "idle") {
          await retryOrGiveUp();
          return;
        }

      } catch {
        // Transient poll error (e.g. a network blip) - not a real assembly
        // failure, so just keep polling quietly.
        if (!mountedRef.current) return;
      }
      await new Promise(r => setTimeout(r, INTERVAL));
    }
  }, [apiBase]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Production start ───────────────────────────────────────────────────────
  const startProduction = useCallback(async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    setPhase("blueprint");
    setError(null);
    setElapsedSec(0);

    // Step 1: Blueprint stages (visual warmup)
    await runBlueprintStages();
    if (!mountedRef.current) return;

    // Step 2: Generate scenes via SceneManager
    setCurrentStage("scene_0");
    setPhase("scenes");
    try {
      // Send the selected output format as-is - the server (scenes.ts) maps it
      // to the real Kling/Wan aspect ratio (e.g. "vertical" -> "9:16") and
      // persists it so scene generation and final assembly stay in sync.
      const selectedFormat = selectedFormatsRef.current[0] ?? "landscape";
      const r = await fetch(`${apiBase}/scenes/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aspectRatio: selectedFormat }),
      });
      if (!r.ok) {
        const body = (await r.json().catch(() => ({}))) as { error?: string; message?: string };
        throw new Error("Legacy scene generation is no longer available. Use the Grok Commercial Studio.");
      }
      // Kick off polling
      await pollScenes();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "Production failed";
      setError(msg);
      setPhase("error");
      startedRef.current = false;
    }
  }, [apiBase, runBlueprintStages, pollScenes]);

  // ── Progress calculation ───────────────────────────────────────────────────
  const sceneProgressPct = scenes.length > 0
    ? Math.round((scenes.filter(s => s.status === "succeed").length / scenes.length) * 100)
    : 0;

  const assemblyProgressPct = assemblies.length > 0
    ? (assemblies.some(a => a.status === "complete") ? 100
      : assemblies.some(a => a.status === "processing") ? 50 : 10)
    : 0;

  const isComplete = phase === "complete";
  const overallPct = isComplete
    ? 100
    : computeProgress(completedStages, currentStage, sceneProgressPct, assemblyProgressPct);

  // ETA
  const remainingScenes = scenes.filter(s => s.status !== "succeed" && s.status !== "failed").length;
  const assemblyNotStarted = phase !== "assembling" && phase !== "complete";
  const etaMinutes = remainingScenes * SCENE_ETA_MINUTES + (assemblyNotStarted ? ASSEMBLY_ETA_MINUTES : phase === "assembling" ? 3 : 0);

  // Only surface the "needs attention" banner when a scene is truly stuck -
  // We intentionally never surface a "failed"/"needs retry" state to the
  // customer - the system retries silently in the background until each
  // scene succeeds, so the UI always reads as ordinary, ongoing progress.
  const allScenesSucceeded = scenes.length > 0 && scenes.every(s => s.status === "succeed");
  const activeSceneCount = scenes.filter(s => s.status === "submitted" || s.status === "processing").length;

  // ── Render ─────────────────────────────────────────────────────────────────

  // ── Idle: show launch button (or trial gate) ──────────────────────────────
  if (phase === "idle") {
    const hasBlueprint = !!(video.script || video.storyboard || video.cinematicPlan);

    // Trial users see a locked upgrade card instead
    if (isTrial) {
      return (
        <div className="mt-4 pt-4 border-t border-white/8">
          <div className="rounded-xl bg-[#00E676]/5 border border-[#00E676]/20 p-4">
            <div className="flex items-center gap-2 mb-2">
              <LockIcon className="w-4 h-4 text-[#00E676]" />
              <span className="text-sm font-bold text-[#00E676]">Commercial Production - Paid Plans Only</span>
            </div>
            <p className="text-xs text-white/50 mb-3">
              Your trial includes full Commercial Blueprints - scripts, storyboards, and scene-by-scene production notes.
              Upgrade to produce broadcast-ready MP4 commercials with AI-generated scenes, narration, and cinematic transitions.
            </p>
            <a
              href="/plans"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-black bg-[#00E676] hover:bg-[#00E676]/90 transition-colors"
            >
              <Sparkles className="w-3 h-3" /> Upgrade to Produce
            </a>
          </div>
        </div>
      );
    }

    return (
      <div className="mt-4 pt-4 border-t border-white/8 space-y-4">
        <div className="rounded-xl bg-gradient-to-br from-[#00E676]/6 to-[#00D4FF]/4 border border-[#00E676]/20 p-4">
          <div className="flex items-center gap-2 mb-3">
            <div className="w-8 h-8 rounded-lg bg-[#00E676]/15 border border-[#00E676]/30 flex items-center justify-center">
              <Film className="w-4 h-4 text-[#00E676]" />
            </div>
            <div>
              <p className="text-sm font-bold text-white">GrowthForge Commercial Studio</p>
              <p className="text-[10px] text-white/40">30-second commercial · 6 cinematic scenes · AI-produced</p>
            </div>
          </div>

          {!hasBlueprint ? (
            <div className="rounded-lg bg-yellow-500/8 border border-yellow-500/20 p-3 mb-3">
              <p className="text-xs text-yellow-400 font-medium">Create a brief first</p>
              <p className="text-[10px] text-white/45 mt-0.5">Generate a Commercial Brief first - we'll use it as the production blueprint for your commercial.</p>
            </div>
          ) : (
            <>
              {/* ── Aspect ratio ──────────────────────────────────────────── */}
              <div className="mb-3">
                <p className="text-[10px] font-semibold text-white/40 uppercase tracking-wider mb-1.5">Aspect Ratio</p>
                <div className="flex gap-1.5">
                  {([
                    { key: "landscape" as const, label: "Landscape", sub: "16:9", w: 16, h: 9 },
                    { key: "square"    as const, label: "Square",    sub: "1:1",  w: 9,  h: 9 },
                    { key: "vertical"  as const, label: "Vertical",  sub: "9:16", w: 9,  h: 16 },
                  ])
                    .filter(({ key }) => availableFormats.includes(key))
                    .map(({ key, label, sub, w, h }) => {
                    const active = selectedFormats.includes(key);
                    return (
                      <button
                        key={key}
                        onClick={() => {
                          setSelectedFormats([key]);
                          selectedFormatsRef.current = [key];
                        }}
                        className={`flex-1 flex flex-col items-center gap-1.5 py-2.5 rounded-lg border transition-all ${
                          active
                            ? "border-[#00E676]/50 bg-[#00E676]/10 text-[#00E676] ring-1 ring-[#00E676]/30"
                            : "border-white/8 bg-white/2 text-white/25 hover:border-white/18 hover:text-white/45 cursor-pointer"
                        }`}
                      >
                        <div
                          className={`rounded border ${active ? "border-[#00E676]/50 bg-[#00E676]/15" : "border-white/15 bg-white/5"}`}
                          style={{ width: `${w * 2.2}px`, height: `${h * 2.2}px` }}
                        />
                        <span className="text-[9px] font-bold leading-none">{label}</span>
                        <span className={`text-[8px] leading-none ${active ? "text-[#00E676]/60" : "text-white/20"}`}>{sub}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

            </>
          )}

          <button
            disabled
            className="w-full py-2.5 rounded-xl font-bold text-sm text-black bg-[#00E676]/40 cursor-not-allowed flex items-center justify-center gap-2"
          >
            <Film className="w-4 h-4" />
            Grok Commercial Studio is the only available path
          </button>
        </div>

        {onBack && (
          <button onClick={onBack} className="text-xs text-white/30 hover:text-white/50 transition-colors">
            ← Back
          </button>
        )}
      </div>
    );
  }

  // ── Complete: show video player + caption editor + export options ──────────
  if (phase === "complete" && finalVideoUrl) {
    return (
      <div className="mt-4 pt-4 border-t border-white/8 space-y-3">

        {/* Video player with live, draggable caption preview - exactly what will be shared/published.
            Theater mode (the outer backdrop below) is a CSS-only full-viewport overlay, used INSTEAD
            of the browser's native Fullscreen API - native video fullscreen on mobile commonly forces
            landscape orientation regardless of the video's own aspect ratio, which is exactly what
            pillarboxed/rotated the 9:16 video in testing. This approach never touches orientation,
            so a 9:16 video fills a portrait phone screen edge-to-edge, exactly as expected. */}
        <div className={isTheaterMode ? "fixed inset-0 z-[999] bg-black flex items-center justify-center" : ""}>
        <div
          ref={videoStageRef}
          className={isTheaterMode ? "relative select-none" : "relative mx-auto rounded-xl overflow-hidden border border-[#00E676]/30 bg-black select-none"}
          style={{
            containerType: "inline-size",
            aspectRatio: videoAspect ? String(videoAspect) : undefined,
            ...(isTheaterMode
              ? { height: videoAspect ? `min(90vh, ${(90 / videoAspect).toFixed(2)}vw)` : undefined, maxWidth: "90vw", maxHeight: "90vh" }
              : { height: "320px", maxWidth: "100%" }),
          }}
        >
          <video
            ref={videoRef}
            controls
            controlsList="nofullscreen"
            playsInline
            style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }}
            src={logoBaseVideoUrl ?? finalVideoUrl}
          />
          {logoAssetId && logoAssets.find(asset => asset.id === logoAssetId)?.url && (
            <img
              src={logoAssets.find(asset => asset.id === logoAssetId)!.url!}
              alt="Logo preview"
              draggable={false}
              onPointerDown={startLogoDrag}
              style={{
                position: "absolute", left: `${logoX * 100}%`, top: `${logoY * 100}%`,
                width: `${logoScale * 100}%`, objectFit: "contain",
                transform: "translate(-50%, -50%)",
                cursor: "grab", touchAction: "none", userSelect: "none",
                filter: "drop-shadow(0 1px 2px rgba(0,0,0,.45))",
              }}
            />
          )}
          <button
            type="button"
            onClick={() => setIsTheaterMode(v => !v)}
            title={isTheaterMode ? "Exit full screen" : "Full screen"}
            className="absolute top-2 right-2 z-10 p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white border border-white/20 transition-colors"
          >
            {isTheaterMode ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
          {isTheaterMode && (
            <button
              type="button"
              onClick={() => setIsTheaterMode(false)}
              title="Close full screen"
              className="absolute top-2 left-2 z-10 p-1.5 rounded-lg bg-black/60 hover:bg-black/80 text-white border border-white/20 transition-colors"
            >
              <CloseIcon className="w-4 h-4" />
            </button>
          )}
          {captionsEnabled && (() => {
            // Show a caption box the moment captions are turned on / a style is
            // picked - never gated on the video actually being mid-playback.
            // While playing, the live time-synced line/word takes over; while
            // paused (or before Play is first pressed) it falls back to the
            // first line so clients can position, resize, and preview a style
            // immediately, exactly as requested.
            // EDITING (paused): show the SELECTED transcript segment - real text,
            // no placeholder. PLAYING: follow live time-sync, hide outside speech.
            const editingSegment = activeSegments[editSegmentIndex] ?? activeSegments[0]!;
            const activeText = isVideoPlaying
              ? currentCaptionText
              : editingSegment.text;

            const displayCaptionText = captionPreset !== "karaoke" ? activeText : null;
            const displayKaraokeWords = captionPreset === "karaoke"
              ? (isVideoPlaying && currentKaraokeWords?.length
                  ? currentKaraokeWords
                  : (activeText ? activeText.split(/\s+/).filter(Boolean).map((w: string, i: number) => ({ word: w, active: i === 0 })) : null))
              : null;
            return (
              // Outer wrapper is pointerEvents:none so it never blocks the native
              // video controls underneath - only the small drag/resize handles
              // (explicitly pointerEvents:auto below) are actually interactive.
              <div style={{ ...getCaptionOverlayStyle(captionX, captionY, captionScale, captionPreset, videoAspect ?? 0.5625), pointerEvents: "none" }}>
                {/* inline-block so the wrapper shrinks to the actual caption box size -
                    otherwise the drag/resize handles below would anchor to the full
                    (much wider) text-centering column instead of the visible box. */}
                <div style={{ position: "relative", display: "inline-block" }}>
                  <div
                    onPointerDown={handleCaptionDragStart}
                    title="Drag to move"
                    style={{
                      position: "absolute", top: -20, left: "50%", transform: "translateX(-50%)",
                      width: 24, height: 16, borderRadius: 4, background: "rgba(0,0,0,0.6)",
                      border: "1px solid rgba(255,255,255,0.45)", cursor: "grab", pointerEvents: "auto",
                      display: "flex", alignItems: "center", justifyContent: "center", fontSize: "9px", color: "#fff",
                      touchAction: "none",
                    }}
                  >
                    ⠿
                  </div>
                  <div style={{ border: "1px dashed rgba(255,255,255,0.35)", borderRadius: "6px", padding: "4px 6px" }}>
                    {displayKaraokeWords ? (
                      <span>
                        {displayKaraokeWords.map((w: { word: string; active: boolean }, i: number) => (
                          <span key={i} style={{ color: w.active ? KARAOKE_HIGHLIGHT_COLOR : undefined }}>
                            {w.word}{i < displayKaraokeWords.length - 1 ? " " : ""}
                          </span>
                        ))}
                      </span>
                    ) : (
                      displayCaptionText?.split("\n").map((line: string, i: number) => (
                        <span key={i} style={{ display: "block" }}>{line}</span>
                      ))
                    )}
                  </div>
                  {/* Resize handle - drag to grow/shrink the caption. Always
                      rendered (not conditional on any live text) so it's never
                      missing while captions are on. */}
                  <div
                    onPointerDown={handleCaptionResizeStart}
                    title="Drag to resize"
                    style={{
                      position: "absolute", right: -14, bottom: -14, width: 28, height: 28,
                      borderRadius: "50%", background: "rgba(0,0,0,0.35)",
                      pointerEvents: "auto", zIndex: 2, touchAction: "none",
                      display: "flex", alignItems: "center", justifyContent: "center", cursor: "nwse-resize",
                    }}
                  >
                    {/* Larger invisible touch target (28px) wrapping a visible 14px green
                        dot - keeps the handle easy to grab on mobile without looking oversized. */}
                    <div style={{
                      width: 14, height: 14, borderRadius: "50%",
                      background: "#00E676", border: "2px solid #051",
                    }} />
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
        </div>

        {/* Caption editor - post-render, before Share/Publish. Default is OFF ("leave blank"). */}
        {unclearSegment && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 space-y-2.5 mb-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                <span className="text-[10px] font-bold text-amber-300 uppercase tracking-wider">Unclear Actor Speech Detected</span>
              </div>
              <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-semibold">Review Needed</span>
            </div>
            <p className="text-[10px] text-white/80 leading-snug">
              Segment {unclearSegmentIndex + 1}: <span className="font-mono text-amber-200 bg-black/40 px-1.5 py-0.5 rounded border border-amber-500/20">"{unclearSegment.text}"</span>
            </p>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => handleReplaySegment(unclearSegment.startSec, unclearSegment.endSec, 1.0)}
                className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-white text-[10px] font-semibold border border-white/10 transition-all flex items-center gap-1"
              >
                <Play className="w-2.5 h-2.5 text-[#00E676]" /> Replay
              </button>
              <button
                type="button"
                onClick={() => handleReplaySegment(unclearSegment.startSec, unclearSegment.endSec, 0.75)}
                className="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-[10px] font-semibold border border-amber-500/30 transition-all"
              >
                🐢 0.75x Slow
              </button>
              <button
                type="button"
                onClick={() => handleReplaySegment(unclearSegment.startSec, unclearSegment.endSec, 0.5)}
                className="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 text-[10px] font-semibold border border-amber-500/30 transition-all"
              >
                🐢 0.5x Slow
              </button>
            </div>
            <div className="space-y-1.5 pt-1 border-t border-amber-500/20">
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={correctionText}
                  onChange={e => setCorrectionText(e.target.value)}
                  className="flex-1 bg-black/50 border border-white/20 rounded px-2 py-1 text-[11px] text-white focus:outline-none focus:border-[#00E676]"
                />
                <button
                  type="button"
                  onClick={() => void handleSaveCorrection(unclearSegmentIndex, correctionText)}
                  disabled={isSavingCorrection || !correctionText.trim()}
                  className="px-2.5 py-1 rounded bg-[#00E676] text-black font-bold text-[10px] hover:bg-[#14F195] transition-all disabled:opacity-40"
                >
                  {isSavingCorrection ? "Saving..." : "Save Correction"}
                </button>
              </div>
              <p className="text-[9px] text-amber-300/80 italic leading-snug">
                💡 Note: Editing captions updates subtitles on screen. It does not alter the actor's spoken audio in the clip.
              </p>
            </div>
          </div>
        )}

        <div className="rounded-xl bg-white/3 border border-white/8 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Type className="w-3 h-3 text-white/50" />
                <span className="text-[10px] font-semibold text-white/50 uppercase tracking-wider">Captions</span>
              </div>
              <button
                onClick={() => setCaptionsEnabled(v => !v)}
                className={`w-8 h-4 rounded-full transition-all relative ${captionsEnabled ? "bg-[#00E676]" : "bg-white/10"}`}
              >
                <div className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${captionsEnabled ? "left-4" : "left-0.5"}`} />
              </button>
            </div>
            {captionsEnabled && (
              <>
                <div>
                  <p className="text-[9px] text-white/30 uppercase tracking-wider mb-1.5">Style</p>
                  <div className="grid grid-cols-4 gap-1">

                {CAPTION_PRESET_ORDER.map(p => (
                      <button
                        key={p}
                        onClick={() => setCaptionPreset(p)}
                        className={`py-2 rounded text-[9px] font-bold transition-all overflow-hidden ${
                          captionPreset === p
                            ? "bg-[#00E676]/15 border border-[#00E676]/50"
                            : "bg-black/30 border border-white/8 hover:border-white/25"
                        }`}
                      >
                        <span style={{ ...CAPTION_PRESET_STYLES[p], fontSize: "9px", display: "inline-block" }}>
                          {p === "karaoke" ? (
                            <>Kara<span style={{ color: KARAOKE_HIGHLIGHT_COLOR }}>oke</span></>
                          ) : (
                            CAPTION_PRESET_LABELS[p]
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <p className="text-[9px] text-white/30 uppercase tracking-wider">Preview segment (paused)</p>
                    <p className="text-[9px] font-semibold text-white/50">{isVideoPlaying ? "Following playback" : `Editing segment ${editSegmentIndex + 1}`}</p>
                  </div>
                  <div className="flex gap-1 flex-wrap mb-2">
                    {activeSegments.map((seg: { text: string; startSec: number; endSec: number }, i: number) => (
                      <button
                        key={i}
                        onClick={() => setEditSegmentIndex(i)}
                        title={seg.text}
                        className={`px-2 py-1 rounded text-[9px] font-bold border transition-all ${
                          editSegmentIndex === i ? "bg-[#00E676]/15 border-[#00E676]/50" : "bg-black/30 border-white/8 hover:border-white/25"
                        }`}
                      >
                        {i + 1}
                      </button>
                    ))}
                  </div>
                  <div className="space-y-1.5">
                    <label className="block">
                      <span className="flex justify-between text-[9px] text-white/40"><span>Size</span><span>{Math.round(captionScale * 100)}%</span></span>
                      <input type="range" min={0.25} max={3.0} step={0.05} value={captionScale} onChange={e => setCaptionScale(Number(e.target.value))} className="w-full accent-[#00E676]" />
                    </label>
                    <label className="block">
                      <span className="flex justify-between text-[9px] text-white/40"><span>Vertical position</span><span>{Math.round(captionY * 100)}%</span></span>
                      <input type="range" min={CAPION_Y_MIN} max={CAPION_Y_MAX} step={0.01} value={captionY} onChange={e => setCaptionY(Number(e.target.value))} className="w-full accent-[#00E676]" />
                    </label>
                    <label className="block">
                      <span className="flex justify-between text-[9px] text-white/40"><span>Horizontal position</span><span>{Math.round(captionX * 100)}%</span></span>
                      <input type="range" min={CAPION_X_MIN} max={CAPION_X_MAX} step={0.01} value={captionX} onChange={e => setCaptionX(Number(e.target.value))} className="w-full accent-[#00E676]" />
                    </label>
                  </div>
                </div>
                <div className="flex items-center justify-between pt-0.5">
                  <p className="text-[9px] text-white/30">Drag the ⠿ handle above the caption to move it, or the green dot to resize it.</p>
                  <button
                    onClick={handleResetCaptionPosition}
                    className="shrink-0 ml-2 text-[9px] font-semibold text-white/40 hover:text-white/70 transition-colors underline"
                  >
                    Reset to Clean
                  </button>
                </div>
              </>
            )}
          </div>

        {/* Branded end card - on by default, derived from business intelligence */}
        <div className="rounded-xl bg-white/3 border border-white/8 p-3 space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-semibold text-white/50 uppercase tracking-wider">Branded end card</span>
            <span className="text-[9px] text-[#00E676]">Auto-filled from your business analysis</span>
            <button
              type="button"
              role="switch"
              aria-checked={endCardEnabled}
              aria-label="Branded end card"
              onClick={() => setEndCardEnabled(v => !v)}
              className={`ml-auto w-8 h-4 rounded-full transition-all relative ${endCardEnabled ? "bg-[#00E676]" : "bg-white/10"}`}
            >
              <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${endCardEnabled ? "left-4" : "left-0.5"}`} />
            </button>
          </div>
          {endCardEnabled ? (
            <>
              {endCardPreview?.previewDataUrl && (
                <img
                  src={endCardPreview.previewDataUrl}
                  alt="Branded end card preview"
                  className="w-full rounded-lg border border-white/10"
                />
              )}
              {endCardPreviewLoading && (
                <p className="text-[9px] text-white/35 flex items-center gap-1"><Loader2 className="w-2.5 h-2.5 animate-spin" /> Updating preview...</p>
              )}
              <label className="block space-y-1">
                <span className="text-[9px] text-white/40">Headline</span>
                <input
                  type="text"
                  value={endCardHeadline}
                  onChange={e => setEndCardHeadline(e.target.value)}
                  placeholder={endCardPreview?.content.headline ?? "Derived from your business analysis"}
                  maxLength={110}
                  className="w-full rounded bg-black/30 border border-white/10 px-2 py-1.5 text-[11px] text-white placeholder:text-white/25"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block space-y-1">
                  <span className="text-[9px] text-white/40">Call to action</span>
                  <input
                    type="text"
                    value={endCardCta}
                    onChange={e => setEndCardCta(e.target.value)}
                    placeholder={endCardPreview?.content.cta ?? "Get started today"}
                    maxLength={40}
                    className="w-full rounded bg-black/30 border border-white/10 px-2 py-1.5 text-[11px] text-white placeholder:text-white/25"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[9px] text-white/40">Website</span>
                  <input
                    type="text"
                    value={endCardWebsite}
                    onChange={e => setEndCardWebsite(e.target.value)}
                    placeholder={endCardPreview?.content.website || "yourdomain.com"}
                    maxLength={160}
                    className="w-full rounded bg-black/30 border border-white/10 px-2 py-1.5 text-[11px] text-white placeholder:text-white/25"
                  />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="flex justify-between text-[9px] text-white/40"><span>Card length</span><span>{endCardDuration.toFixed(1)}s</span></span>
                <input type="range" min={1.5} max={6} step={0.5} value={endCardDuration} onChange={e => setEndCardDuration(Number(e.target.value))} className="w-full accent-[#00E676]" aria-label="End card length" />
              </label>
              <p className="text-[9px] text-white/30">Logo{endCardPreview?.content.hasCustomLogo ? " included" : " uses a brand monogram"}, headline, CTA and website are rendered into the video. Leave a field blank to keep the derived value.</p>
            </>
          ) : (
            <p className="text-[9px] text-white/35">End card off - the commercial will end on the last scene.</p>
          )}
        </div>
        {/* Share / download - captions (if enabled) are applied automatically before either action */}
        <div className="rounded-xl bg-white/3 border border-white/8 p-3 space-y-2">
          <div className="flex items-center gap-1.5">
            <ImageIcon className="w-3.5 h-3.5 text-white/50" />
            <span className="text-[10px] font-semibold text-white/50 uppercase tracking-wider">Logo (optional, post-render)</span>
            <span className="ml-auto text-[9px] text-[#00E676]">No AI generation cost</span>
          </div>
          <select value={logoAssetId ?? ""} onChange={e => setLogoAssetId(e.target.value ? Number(e.target.value) : null)} className="w-full rounded bg-black/30 border border-white/10 px-2 py-1.5 text-[11px] text-white">
            <option value="">No logo</option>
            {logoAssets.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
          </select>
          {logoAssetId && <div className="space-y-1.5">
            <label className="block text-[9px] text-white/40">Size · {Math.round(logoScale * 100)}% of video width
              <input type="range" min={0.02} max={1.0} step={0.01} value={logoScale} onChange={e => setLogoScale(Number(e.target.value))} className="w-full accent-[#00E676]" />
            </label>
            <label className="block text-[9px] text-white/40">Horizontal position · {Math.round(logoX * 100)}%
              <input type="range" min={0} max={1} step={0.01} value={logoX} onChange={e => setLogoX(Number(e.target.value))} className="w-full accent-[#00E676]" />
            </label>
            <label className="block text-[9px] text-white/40">Vertical position · {Math.round(logoY * 100)}%
              <input type="range" min={0} max={1} step={0.01} value={logoY} onChange={e => setLogoY(Number(e.target.value))} className="w-full accent-[#00E676]" />
            </label>
            <p className="text-[9px] text-white/35">Adjust the logo on the video preview above, then apply it to an export. Choose a transparent PNG logo attached to this project.</p>
            <button onClick={() => void exportWithLogo()} disabled={logoExportBusy || !finalAssemblyId} className="w-full rounded-lg bg-[#00E676] text-black text-[11px] font-bold px-3 py-2 disabled:opacity-50">
              {logoExportBusy ? <><Loader2 className="inline w-3 h-3 mr-1 animate-spin" /> Applying logo...</> : logoExportUrl ? "Re-apply logo to updated position" : "Apply logo to export"}
            </button>
          </div>}
          {logoAssets.length === 0 && <p className="text-[9px] text-white/35">No transparent PNG logo assets found. Upload one to this project to use it here.</p>}
        </div>
        <div className="space-y-2">
          {captionPrepState === "preparing" && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#00D4FF]/8 border border-[#00D4FF]/20">
              <span className="text-[10px] text-[#00D4FF] flex items-center gap-1.5">
                <Loader2 className="w-3 h-3 animate-spin" /> Getting your captioned video ready - this usually takes under a minute...
              </span>
              <button
                onClick={() => void handleShareWithoutCaptions()}
                className="shrink-0 text-[10px] font-bold text-white/60 hover:text-white/90 underline transition-colors"
              >
                Share standard version now
              </button>
            </div>
          )}
          <div className="flex gap-2">
            <button
              onClick={() => void handleShare()}
              disabled={captionPrepState === "preparing"}
              className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-xs font-bold bg-[#00E676] text-black hover:bg-[#14F195] transition-all disabled:opacity-60"
            >
              <Share2 className="w-3.5 h-3.5" /> Share
            </button>
            <button
              onClick={() => void handleCopyLink()}
              className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-xs font-semibold bg-white/6 border border-white/12 text-white/70 hover:bg-white/10 transition-all"
            >
              {copied
                ? <><Check className="w-3.5 h-3.5 text-[#00E676]" /> Copied!</>
                : <><Copy className="w-3.5 h-3.5" /> Copy Link</>}
            </button>
          </div>

          {/* Direct social platform share - real share-intent links (open in a
              new tab), so this works everywhere, not just on devices/browsers
              that support the native Web Share sheet used by the Share button above. */}
          <div className="flex gap-1.5">
            <button
              onClick={() => handleSocialShare("whatsapp")}
              title="Share to WhatsApp"
              className="flex-1 flex items-center justify-center py-2 rounded-lg bg-white/5 border border-white/10 text-[#25D366] hover:bg-white/10 transition-all"
            >
              <MessageCircle className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleSocialShare("facebook")}
              title="Share to Facebook"
              className="flex-1 flex items-center justify-center py-2 rounded-lg bg-white/5 border border-white/10 text-[#1877F2] hover:bg-white/10 transition-all"
            >
              <Facebook className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleSocialShare("x")}
              title="Share to X"
              className="flex-1 flex items-center justify-center py-2 rounded-lg bg-white/5 border border-white/10 text-white hover:bg-white/10 transition-all"
            >
              <Twitter className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleSocialShare("linkedin")}
              title="Share to LinkedIn"
              className="flex-1 flex items-center justify-center py-2 rounded-lg bg-white/5 border border-white/10 text-[#0A66C2] hover:bg-white/10 transition-all"
            >
              <Linkedin className="w-4 h-4" />
            </button>
          </div>

          <button
            onClick={() => void handleDownload()}
            disabled={downloading || !finalAssemblyId || captionPrepState === "preparing"}
            className="w-full flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-xs font-semibold bg-white/5 border border-white/10 text-white/55 hover:bg-white/8 transition-all disabled:opacity-40"
          >
            {downloading
              ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /> Downloading...</>
              : <><Download className="w-3.5 h-3.5" /> Download{captionsEnabled ? " with captions" : ""}</>}
          </button>
        </div>
      </div>
    );
  }

  // ── Complete but no landscape URL yet (other formats still rendering) ──────
  if (phase === "complete" && !finalVideoUrl) {
    return (
      <div className="mt-4 pt-4 border-t border-white/8 p-4 rounded-xl bg-[#00E676]/6 border border-[#00E676]/20">
        <p className="text-sm font-bold text-[#00E676]">Commercial delivered</p>
        <p className="text-xs text-white/50 mt-1">Refresh the page to view and download your commercial.</p>
      </div>
    );
  }

  // ── Error state ────────────────────────────────────────────────────────────
  if (phase === "error") {
    const scenesAllDone = scenes.length > 0 && scenes.every(s => s.status === "succeed");
    return (
      <div className="mt-4 pt-4 border-t border-white/8 space-y-3">
        <div className="rounded-xl bg-red-500/8 border border-red-500/25 p-4">
          <div className="flex items-start gap-2 mb-3">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <div>
              <p className="text-xs font-bold text-red-400">Production is currently unavailable</p>
              <p className="text-[10px] text-white/50 mt-0.5 break-words">Your brief and script are saved. Video generation with Grok Imagine is temporarily disabled; please try again later.</p>
            </div>
          </div>
          <div className="flex gap-2 flex-wrap">
            {scenesAllDone ? (
              <button
                onClick={() => {
                  setError(null);
                  setAssemblies([]);
                  setPhase("assembling");
                  assemblyAutoRetryCountRef.current = 0;
                  void startAssembly();
                }}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-[#00D4FF]/15 hover:bg-[#00D4FF]/25 text-[#00D4FF] border border-[#00D4FF]/25 transition-colors"
              >
                <RefreshCw className="w-3 h-3" /> Retry Assembly
              </button>
            ) : (
              <button
                onClick={() => {
                  startedRef.current = false;
                  assemblyAutoRetryCountRef.current = 0;
                  setPhase("idle");
                  setError(null);
                  setCompletedStages(new Set());
                  setScenes([]);
                  setAssemblies([]);
                  setElapsedSec(0);
                }}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/25 transition-colors"
              >
                <RefreshCw className="w-3 h-3" /> Try Again
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── Production in progress ─────────────────────────────────────────────────
  const currentStageObj = STAGES.find(s => s.id === currentStage) ?? STAGES[0]!;

  return (
    <div className="mt-4 pt-4 border-t border-white/8 space-y-4">

      {/* Header: progress + ETA */}
      <div className="rounded-xl bg-[#00D4FF]/5 border border-[#00D4FF]/15 px-4 py-3 space-y-2.5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <motion.div
              animate={{ rotate: 360 }}
              transition={{ repeat: Infinity, duration: 2, ease: "linear" }}
            >
              <Loader2 className="w-3.5 h-3.5 text-[#00D4FF]" />
            </motion.div>
            <span className="text-xs font-bold text-[#00D4FF]">Producing your commercial...</span>
          </div>
          <div className="flex items-center gap-3">
            {etaMinutes > 0 && (
              <div className="flex items-center gap-1 text-[10px] text-white/30">
                <Clock className="w-3 h-3" />
                <span>{formatETA(etaMinutes)} remaining</span>
              </div>
            )}
            <span className="text-[10px] text-white/25 tabular-nums">{formatElapsed(elapsedSec)}</span>
          </div>
        </div>

        {/* Progress bar */}
        <div className="space-y-1">
          <div className="h-1.5 rounded-full bg-white/5 overflow-hidden">
            <motion.div
              className="h-full rounded-full"
              style={{ background: "linear-gradient(90deg, #00E676, #00D4FF)" }}
              initial={{ width: "0%" }}
              animate={{ width: `${overallPct}%` }}
              transition={{ duration: 1, ease: "easeOut" }}
            />
          </div>
          <div className="flex justify-between text-[9px] text-white/25">
            <span>{currentStageObj.label}</span>
            <span>{overallPct}%</span>
          </div>
        </div>
      </div>

      {/* Scene grid - shown once scene generation starts */}
      {scenes.length > 0 && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <p className="text-[10px] font-bold text-white/35 uppercase tracking-wider">
              Scenes in Production · {scenes.filter(s => s.status === "succeed").length}/{scenes.length} filmed
            </p>
            {activeSceneCount > 0 && (
              <span className="text-[9px] text-[#00D4FF]/70">{activeSceneCount} filming in parallel</span>
            )}
          </div>
          <div className="grid grid-cols-6 gap-1.5">
            {scenes.map(scene => (
              <SceneTile key={scene.id} scene={scene} />
            ))}
          </div>
        </div>
      )}

      {/* Stage list */}
      <div className="space-y-0.5 max-h-64 overflow-y-auto scrollbar-thin">
        {STAGES.map((stage, i) => {
          const isComplete_ = completedStages.has(stage.id);
          const isActive = stage.id === currentStage && !isComplete_;
          const isPending = !isComplete_ && !isActive;
          const isFinalComplete = stage.id === "complete" && phase === "complete";
          const Icon = stage.icon;

          return (
            <motion.div
              key={stage.id}
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: i * 0.03 }}
              className={`flex items-start gap-3 px-3 py-2 rounded-xl transition-all duration-400 ${
                isComplete_ || isFinalComplete
                  ? "bg-[#00E676]/5 border border-[#00E676]/15"
                  : isActive
                  ? "bg-white/4 border border-white/12"
                  : "bg-transparent border border-transparent"
              }`}
            >
              {/* Icon bubble */}
              <div className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5 transition-all ${
                isComplete_ ? "bg-[#00E676] text-black"
                : isActive ? "bg-white/10 border-2 border-[#00D4FF]/50"
                : "bg-white/4 border border-white/8"
              }`}>
                {isComplete_ ? (
                  <Check className="w-3 h-3" />
                ) : isActive ? (
                  <motion.div
                    className="w-1.5 h-1.5 rounded-full bg-[#00D4FF]"
                    animate={{ scale: [1, 1.5, 1] }}
                    transition={{ repeat: Infinity, duration: 1.3 }}
                  />
                ) : (
                  <Icon className="w-3 h-3 text-white/15" />
                )}
              </div>

              {/* Text */}
              <div className="flex-1 min-w-0">
                <p className={`text-xs font-medium transition-colors leading-tight ${
                  isComplete_ ? "text-[#00E676]"
                  : isActive ? "text-white"
                  : "text-white/20"
                }`}>
                  {stage.label}
                </p>
                <AnimatePresence>
                  {isActive && (
                    <motion.p
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      className="text-[10px] text-white/35 mt-0.5 leading-snug"
                    >
                      {stage.detail}
                    </motion.p>
                  )}
                </AnimatePresence>
              </div>

              {/* Status badge */}
              <div className="shrink-0 mt-0.5">
                {isComplete_ && <span className="text-[9px] text-[#00E676]/50">done</span>}
                {isActive && <span className="text-[9px] text-white/25">running...</span>}
              </div>
            </motion.div>
          );
        })}
      </div>

      {/* Footer note */}
      <p className="text-[10px] text-white/20 text-center">
        AI scene production takes 8-15 min per scene. You can safely leave this page - your commercial keeps running in the background.
      </p>
    </div>
  );
}
