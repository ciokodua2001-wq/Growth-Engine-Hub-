import { extractNarrationLines } from "./dialogue.js";
import { normalizeOutputLanguage, languageInfo } from "./outputLanguage.js";
import type { CommercialRenderJob } from "./commercialRenderer.js";
import { withPhysicalContinuity } from "./physicalContinuity.js";

export const CRITICAL_VISUAL_RULES =
  "CRITICAL, NON-NEGOTIABLE VISUAL RULES (obey above all else): Every person has exactly two arms and two hands with five fingers each. Never render a third or extra arm, a hand emerging from behind or in front of a torso, a floating or detached hand, merged fingers, or more than five fingers. There is absolutely no text, lettering, numerals, logo, or interface graphics anywhere in the frame - no signs, labels, captions, subtitles, watermarks, or writing in any language; every screen, tablet, phone, monitor, or device that appears is blank, dark, or softly out of focus with no readable or invented content.";

export const GROK_VIDEO_MODEL = "grok-imagine-video-1.5-lite";
export const GROK_VIDEO_ENDPOINT = "https://api.x.ai/v1/videos/generations";
export const GROK_VIDEO_STATUS_ENDPOINT = "https://api.x.ai/v1/videos";
export const GROK_VIDEO_EDIT_ENDPOINT = "https://api.x.ai/v1/videos/edits";
export const GROK_VIDEO_EDIT_MODEL = "grok-imagine-video";
export const GROK_EDIT_MAX_SOURCE_SECONDS = 8.7;
export const GROK_NO_TEXT_INSTRUCTIONS =
  "Generate ONE single full-frame, continuous cinematic shot that fills the entire frame for the whole duration. Never create split-screen, divided panels, triptychs, grids, contact sheets, storyboards, picture-in-picture, multiple simultaneous views, or any stacked, tiled, layered, or duplicated strips of the same scene (a single subject shown once, full-frame, never repeated vertically or horizontally). The opening frame must be a normal full-frame cinematic image, not a collage or montage. Do not generate, invent, approximate, or display any logo, brand mark, watermark, brand name, product label, brand reveal, caption, subtitle, text overlay, or legible written text. Show no branding in this generated video; logo use is a separate optional action the user may choose after the render is complete. Any computer monitors, laptop screens, phones, dashboards, or software interfaces visible in frame must be rendered out of focus with only soft light and color gradients, or shown at a steep angle where no content is readable; never render legible or invented text, letters, numbers, or UI labels on any screen surface.";

const BRAND_ARTIFACT_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+\.(?:com|org|net|io|co|ng|ai|app|uk|us|ca|de|fr|xyz|dev|me|biz|info)\b/gi, "the brand website"],
  [/\b(?:the |a |an )?(?:logo|logotype|brand mark|brandmark|wordmark|app icon|app badge|watermark|favicon)s?\b/gi, "a brand color accent"],
  [/\b(?:brand reveal|logo reveal|end card|end slate|title card|on-screen (?:brand|cta|logo|text)|text overlay|lower third|website url|domain name|url)\b/gi, "a clean brand color moment"],
  [/\b(?:home screen|app screen|app interface|software interface|screen shows|displayed on (?:the )?screen|visible on (?:the )?screen|on(?:-| )screen)\b/gi, "a softly glowing screen surface"],
];

/** Neutralise any request that would make the video model draw a logo, URL, or
 * on-screen text. AI video cannot reproduce a real logo or real text and will
 * hallucinate a wrong one; brand identity is conveyed by colour/product and the
 * real brand text is composited in post-production. */
export function scrubBrandArtifacts(text: string): string {
  let result = text;
  for (const [pattern, replacement] of BRAND_ARTIFACT_REPLACEMENTS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function grokBillableSeconds(requestedDuration: number | null | undefined, actualDuration?: number): number {
  const duration = actualDuration !== undefined && Number.isFinite(actualDuration)
    ? Math.ceil(actualDuration)
    : requestedDuration ?? 15;
  return Math.min(60, Math.max(1, duration));
}

export interface GrokGenerationRequest {
  model: typeof GROK_VIDEO_MODEL;
  prompt: string;
  duration: number;
  aspect_ratio: "16:9" | "9:16" | "1:1";
  resolution: "720p";
  generate_audio: true;
}

/** xAI currently accepts 16:9, 9:16 and 1:1. 4:5 is made exact by our
 * post-generation frame normalization, starting from the closest portrait. */
export function grokSourceAspectRatio(aspectRatio: CommercialRenderJob["aspectRatio"]): GrokGenerationRequest["aspect_ratio"] {
  if (aspectRatio === "4:5") return "9:16";
  if (aspectRatio === "16:9" || aspectRatio === "9:16" || aspectRatio === "1:1") return aspectRatio;
  throw new Error(`Unsupported output aspect ratio: ${aspectRatio}`);
}

/**
 * Pure request builder; it performs no I/O and reads no credentials.
 */
export function buildGrokGenerationRequest(job: Pick<CommercialRenderJob,
  "script" | "storyboard" | "cinematicPlan" | "aspectRatio" | "durationSec" | "totalDurationSec" | "segmentStartSec" | "segmentIndex" | "segmentCount" | "outputLanguage"
>): GrokGenerationRequest {
  const plan = (() => {
    if (!job.cinematicPlan) return null;
    try { return JSON.parse(job.cinematicPlan) as {
      visualStyle?: string; characterDescription?: string; environment?: string; lighting?: string;
      cameraLanguage?: string; performanceDirection?: string; textOverlayPlacement?: string; finalHeroShot?: string;
      shots?: Array<{ duration?: number; environment?: string; subjectAction?: string; objectSupport?: string; objectHandling?: string; facialExpression?: string; bodyMovement?: string; cameraMovement?: string; lensStyle?: string; lighting?: string; visualEffects?: string; transition?: string; dialogue?: string }>;
    }; }
    catch { return null; }
  })();
  const briefText = plan ? [
    ["Visual style", plan.visualStyle], ["Character", plan.characterDescription],
    ["Overall environment", plan.environment], ["Overall lighting", plan.lighting],
    ["Camera language", plan.cameraLanguage], ["Performance direction", plan.performanceDirection],
  ].filter(([, value]) => typeof value === "string" && value.trim()).map(([label, value]) => `${label}: ${value}`).join("\n") : "";
  const segmentStartSec = job.segmentStartSec ?? 0;
  const segmentEndSec = segmentStartSec + (job.durationSec ?? 15);
  const shots = plan?.shots ?? [];
  const rawShotDuration = shots.reduce((sum, shot) => sum + (Number.isFinite(shot.duration) && shot.duration! > 0 ? shot.duration! : 0), 0);
  const scale = rawShotDuration > 0 && job.totalDurationSec ? job.totalDurationSec / rawShotDuration : 1;
  let shotCursor = 0;
  const shotText = plan?.shots?.map((shot, i) => {
    const shotDuration = (Number.isFinite(shot.duration) && shot.duration! > 0 ? shot.duration! : 5) * scale;
    const shotStart = shotCursor;
    const shotEnd = shotStart + shotDuration;
    shotCursor = shotEnd;
    if (shotEnd <= segmentStartSec || shotStart >= segmentEndSec) return "";
    const parts = [
      ["Duration", shot.duration ? `${shot.duration} seconds` : ""], ["Environment", shot.environment],
      ["Subject action", shot.subjectAction], ["Prop support", shot.objectSupport],
      ["Prop handling", shot.objectHandling],
      ["Facial expression", shot.facialExpression], ["Body movement", shot.bodyMovement],
      ["Camera movement", shot.cameraMovement], ["Lens", shot.lensStyle], ["Lighting", shot.lighting],
      ["Visual effects", shot.visualEffects], ["Transition", shot.transition],
    ].filter(([, value]) => typeof value === "string" && value.trim()).map(([label, value]) => `${label}: ${value}`);
    return parts.length ? `Shot ${i + 1}\n${parts.join("\n")}` : "";
  }).filter(Boolean).join("\n");
  const visualFallback = shots.length ? "" : job.storyboard || job.script;
  const segmentLabel = job.segmentCount ? `Clip ${job.segmentIndex ?? 1} of ${job.segmentCount}, covering seconds ${segmentStartSec}-${segmentEndSec} of one continuous ${job.totalDurationSec ?? segmentEndSec}-second commercial.` : "";
  const content = scrubBrandArtifacts([briefText, visualFallback, shotText, segmentLabel]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n\n"));
  if (!content.trim()) throw new Error("Grok generation requires a non-empty prompt");
  const spokenLines = extractNarrationLines(job.script ?? "");
  const langCode = normalizeOutputLanguage(job.outputLanguage) ?? "en";
  const lang = languageInfo(langCode);
  const languageRule = langCode === "en"
    ? ""
    : `\n\nSPOKEN LANGUAGE (NON-NEGOTIABLE): All intelligible speech in the generated native audio must be spoken in ${lang.name} (${langCode}), with authentic regional pronunciation, accent and intonation. ${lang.guidance} Never substitute English or any other language for the approved dialogue. Preserve brand names, product names, trademarks, acronyms and website URLs exactly as written even where they are not in ${lang.name}; do not translate them.`;
  const dialogueInstruction = spokenLines.length
    ? `STRICT AUDIO RULE: The only intelligible speech allowed is this exact approved dialogue, verbatim and in order: ${spokenLines.map(line => `“${line}”`).join(" ")}. Speak these lines only. Never speak, sing, paraphrase, describe, or narrate any visual action, gesture, expression, shot description, scene direction, camera instruction, character description, prompt text, or stage direction. Do not add any other words or voices. Natural synchronized ambience/music is allowed only without intelligible extra speech and must not obscure the approved lines.`
    : "STRICT AUDIO RULE: Generate only natural synchronized environmental audio/music appropriate to the scene. Absolutely no intelligible speech, narration, lyrics, words, or voices.";
  const prompt = withPhysicalContinuity(`${CRITICAL_VISUAL_RULES}\n\n${content}\n\n${dialogueInstruction}${languageRule}\n\nVisual shot descriptions are silent visual directions, not dialogue. Show each shot sequentially, never as simultaneous panels, never subtitle or caption the dialogue.\n\n${GROK_NO_TEXT_INSTRUCTIONS}`);

  const aspectRatio = grokSourceAspectRatio(job.aspectRatio);

  const duration = job.durationSec ?? 15;
  if (!Number.isInteger(duration) || duration < 1 || duration > 15) {
    throw new Error("Grok video duration must be an integer from 1 to 15 seconds");
  }

  // Generate native, synchronized audio from the approved segment dialogue.
  return {
    model: GROK_VIDEO_MODEL,
    prompt,
    duration,
    aspect_ratio: aspectRatio,
    resolution: "720p",
    generate_audio: true,
  };
}

export interface GrokEditRequest {
  model: typeof GROK_VIDEO_EDIT_MODEL;
  prompt: string;
  video: { url: string };
}

/** Pure builder for the xAI "edit a video from a prompt" endpoint. The edited
 * output inherits the source clip's duration, aspect ratio and resolution
 * (capped at 720p), so no duration/aspect_ratio/resolution fields are sent. */
const EDIT_RULES =
  "CRITICAL, NON-NEGOTIABLE EDIT RULES: Produce ONE single full-frame continuous shot that fills the entire frame. Collapse and remove any split-screen, divided, stacked, tiled, layered, duplicated, or grid panels into a single clean full-frame image of the main subject. Preserve the original subject, framing, lighting, color, motion, and audio. Do not add text, logos, watermarks, captions, or any new element not explicitly requested. Apply only the requested change; leave everything else identical.";

export function buildGrokEditRequest(sourceUrl: string, instruction: string): GrokEditRequest {
  const prompt = instruction.trim();
  if (!prompt) throw new Error("Refinement instruction is required");
  if (!/^https:\/\//.test(sourceUrl)) throw new Error("Edit source must be an https URL");
  const guided = `${EDIT_RULES}\n\nApply this specific change:\n${prompt}`;
  return { model: GROK_VIDEO_EDIT_MODEL, prompt: guided, video: { url: sourceUrl } };
}
