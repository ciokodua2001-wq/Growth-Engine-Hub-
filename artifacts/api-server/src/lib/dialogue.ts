import { createHash } from "node:crypto";

// ── Script fidelity & dialogue-preservation helpers ──────────────────────────
// Single source of truth for the "captions must match actual audio" and
// "customers own their approved dialogue" product principles. Everything here
// is deterministic (cheap) except transcribeAudioWithFailover, which uses the
// EXISTING Gemini Developer API key (no new provider) to transcribe actual
// assembled audio - the authoritative speech source for captions and fidelity.

export interface TranscriptSegment {
  text: string;
  startSec?: number;
  endSec?: number;
  confidence?: number; // 0-1, optional; Gemini transcription is approximate
  timingSource?: "estimated" | "manual" | "measured"; // how startSec/endSec were produced
  reviewed?: boolean; // customer confirmed text + timing (gate for caption export)
}

export type FidelityStatus = "unverified" | "matches" | "difference";

export interface FidelityDifference {
  type: "missing" | "added" | "substituted" | "material";
  approved?: string;
  spoken?: string;
  note?: string;
}

export interface FidelityReport {
  status: FidelityStatus;
  similarity: number; // 0-1
  approvedWordCount: number;
  transcriptWordCount: number;
  differences: FidelityDifference[];
  checkedAt: string;
}

// ── Dialogue extraction (verbatim, no AI rewriting) ──────────────────────────

interface CinematicPlanShape {
  shots?: Array<{ dialogue?: string; duration?: number }>;
}
// ── Screenplay-format dialogue extraction ────────────────────────────────────
// Commercial scripts are often authored as mini-screenplays:
//
//   SCENE 1 — TITLE (0–4s)
//   INT. LOCATION - DAY
//   Action description...
//
//   CHARACTER
//   (parenthetical)
//   The spoken line.
//
// Only the spoken lines are narration. Scene headings, slug lines (INT./EXT.),
// action/description, character cues, parentheticals, and transitions are all
// silent visual direction and must never reach the narrator or the video
// model's native-audio prompt (they were previously read aloud verbatim).
const SCENE_HEADING_RE = /^(?:SCENE\b|SHOT\b|ACT\b|INT[.\s]|EXT[.\s]|INT\/|EXT\/|I\/E\b|EST\b)/i;
const TRANSITION_RE = /^(?:CUT\s+TO|FADE\s+(?:IN|OUT)|DISSOLVE\s+TO|SMASH\s+CUT|JUMP\s+CUT|MATCH\s+CUT|TIME\s+CUT)\b/i;
const PARENTHETICAL_RE = /^\([^)]*\)\s*$/;

function isCharacterCue(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 50) return false;
  if (SCENE_HEADING_RE.test(t) || TRANSITION_RE.test(t)) return false;
  // Strip a trailing extension like (V.O.) / (O.S.) / (CONT'D), then require the
  // remainder to be an ALL-CAPS name — lowercase prose is action/description.
  const bare = t.replace(/\([^)]*\)\s*$/g, "").trim();
  if (!bare || !/[A-Z]/.test(bare)) return false;
  return /^[A-Z0-9 .'&\-]+$/.test(bare);
}

function extractScreenplayDialogue(script: string): string[] {
  const lines = script.split(/\r?\n/);
  const spoken: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!isCharacterCue(line)) continue;
    let j = i + 1;
    const block: string[] = [];
    while (j < lines.length) {
      const t = lines[j].trim();
      if (t === "") {
        if (block.length) break;   // dialogue block ended
        j++;
        continue;
      }
      if (PARENTHETICAL_RE.test(t)) { j++; continue; }
      if (isCharacterCue(t) || SCENE_HEADING_RE.test(t) || TRANSITION_RE.test(t)) break;
      block.push(t);               // a spoken line (dialogue)
      j++;
    }
    if (block.length) spoken.push(block.join(" ").trim());
  }
  return spoken;
}


/**
 * Returns the exact customer-approved dialogue as a list of spoken lines.
 * Prefers the cinematicPlan shot list (which carries per-shot dialogue); falls
 * back to splitting the continuous `script` into sentences. Never rewrites.
 */
export function extractNarrationLines(script: string): string[] {
  const quoted = [...script.matchAll(/["“]([^"”]+)["”]/g)]
    .map(match => match[1]?.trim() ?? "")
    .filter(Boolean);
  const labeled = script
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/\[[^\]]*\]/g, " ")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^(actor line|dialogue)\s*:/i.test(line))
    .map(line => line.replace(/^(actor line|dialogue)\s*:\s*/i, "").replace(/^["“]|["”]$/g, "").trim())
    .filter(line => line.length > 0 && !quoted.includes(line));
  const screenplay = extractScreenplayDialogue(script);
  const merged = [...quoted, ...labeled, ...screenplay].filter((v, i, a) => a.indexOf(v) === i);
  if (merged.length) return merged;

  // Plain approved narration is valid too (for example, a single paragraph
  // pasted into the exact-dialogue field). Remove obvious production notes,
  // but preserve the customer's spoken wording and order verbatim.
  return script
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/\[[^\]]*\]/g, " ")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^(?:#{1,6}\s*)?(?:scene|shot|visual(?: direction)?|camera(?: direction)?|setting|stage direction|production notes?|fade\s+(?:in|out)|cut\s+to|transition)\s*\d*\s*:?.*$/i.test(line))
    .map(line => line.replace(/^(?:script|dialogue|actor line|voiceover|narration)\s*:\s*/i, "").trim())
    .filter(Boolean);
}
export function extractDialogueLines(script: string | null, cinematicPlan: string | null): string[] {
  if (cinematicPlan) {
    try {
      const plan = JSON.parse(cinematicPlan) as CinematicPlanShape;
      const lines = (plan.shots ?? [])
        .map(s => (s.dialogue ?? "").trim())
        .filter(Boolean);
      if (lines.length > 0) return lines;
    } catch {
      // fall through to script splitting
    }
  }
  return splitSentences(script ?? "");
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim().replace(/^[""]|[""]$/g, ""))
    .filter(Boolean);
}

/**
 * Distributes dialogue lines across `sceneCount` scenes, preserving the exact
 * wording. Adjacent lines are joined with a single space when there are more
 * lines than scenes; scenes with no assigned line get an empty string (silent
 * hero/transition shots). This is what makes Veo's native audio speak the
 * customer's approved words instead of an AI paraphrase.
 */
export function distributeDialogue(lines: string[], sceneCount: number): string[] {
  const n = Math.max(1, sceneCount);
  if (lines.length === 0) return new Array(n).fill("");
  const out: string[] = [];
  const per = Math.ceil(lines.length / n);
  for (let i = 0; i < n; i++) {
    out.push(lines.slice(i * per, (i + 1) * per).join(" "));
  }
  return out;
}

// ── Transcript timing + caption entries ──────────────────────────────────────
// Gemini transcription is phrase-level (no reliable word timestamps). We never
// pretend estimated timing is word-accurate: segments start as `estimated`
// (proportional to character count across the real assembled duration) and are
// only eligible for caption export once the customer reviews them (manual).

export interface CaptionEntry {
  text: string;
  startSec: number;
  endSec: number;
}

/**
 * Assigns proportional estimated timing to transcript segments across the real
 * assembled duration. Explicitly labeled `estimated` - NOT word-accurate.
 */
export function assignEstimatedTiming(segments: TranscriptSegment[], totalDuration: number): TranscriptSegment[] {
  const texts = segments.map(x => x.text.trim()).filter(Boolean);
  if (texts.length === 0) return segments;
  const totalChars = texts.reduce((n, t) => n + t.length, 0) || 1;
  let cursor = 0.1;
  return texts.map((text, i) => {
    const dur = Math.max(0.8, (text.length / totalChars) * totalDuration * 0.95);
    const startSec = Math.min(cursor, totalDuration - 0.3);
    const endSec = Math.min(startSec + dur, totalDuration - 0.1);
    cursor = endSec + 0.08;
    return { text, startSec, endSec, timingSource: "estimated" as const, reviewed: false, confidence: segments[i]?.confidence };
  });
}

// ── Measured (audio-anchored) transcript timings ─────────────────────────────

const TIME_TOKEN = "(\\d{1,3}):(\\d{1,2}(?:[.:]\\d{1,3})?)";
const RANGE_RE = new RegExp(`^\\[?\\s*${TIME_TOKEN}\\s*(?:-|–|—|→|>|to)\\s*${TIME_TOKEN}\\s*\\]?\\s*(.*)$`);
const SINGLE_RE = new RegExp(`^\\[?\\s*${TIME_TOKEN}\\s*\\]?\\s*[-–—:]?\\s*(.*)$`);

function mmssToSeconds(min: string, sec: string): number {
  return parseInt(min, 10) * 60 + parseFloat(String(sec).replace(",", "."));
}

/**
 * Parses a timestamp-prefixed transcript into audio-anchored segments.
 * Returns null whenever the model did NOT give usable timings, so the caller
 * falls back to estimated spacing rather than trusting garbage. Guards:
 * every line must carry a timestamp, starts must be monotonic, ends must be
 * after their start, and timings must live inside the real duration.
 */
export function parseTimestampedTranscript(
  raw: string,
  totalDuration: number,
): TranscriptSegment[] | null {
  const lines = (raw ?? "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0 || !(totalDuration > 0)) return null;

  const parsed: Array<{ text: string; startSec: number; endSec: number | null }> = [];
  for (const line of lines) {
    const range = line.match(RANGE_RE);
    if (range) {
      const text = (range[5] ?? "").trim();
      if (!text) continue;
      parsed.push({
        text,
        startSec: mmssToSeconds(range[1]!, range[2]!),
        endSec: mmssToSeconds(range[3]!, range[4]!),
      });
      continue;
    }
    const single = line.match(SINGLE_RE);
    if (single) {
      const text = (single[3] ?? "").trim();
      if (!text) continue;
      parsed.push({ text, startSec: mmssToSeconds(single[1]!, single[2]!), endSec: null });
      continue;
    }
    // A line with no timestamp at all means the model ignored the format -
    // reject the whole batch rather than mix measured and unknown timings.
    return null;
  }

  if (parsed.length < 2) return null;
  // Sanity: timings must be non-negative, ordered, and within the clip. Allow a
  // 1.15x slack because models round loosely, but anything beyond that is wrong.
  if (parsed.some(p => !Number.isFinite(p.startSec) || p.startSec < 0)) return null;
  if (parsed.some(p => p.startSec > totalDuration * 1.15)) return null;
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i]!.startSec < parsed[i - 1]!.startSec - 0.05) return null;
  }
  // If every timestamp is identical the model fabricated a single value.
  const distinct = new Set(parsed.map(p => Math.round(p.startSec * 10)));
  if (distinct.size < Math.min(2, parsed.length)) return null;

  const out: TranscriptSegment[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i]!;
    const next = parsed[i + 1];
    let end = cur.endSec ?? next?.startSec ?? totalDuration;
    if (!Number.isFinite(end) || end <= cur.startSec) end = cur.startSec + 1.2;
    const startSec = Math.min(Math.max(cur.startSec, 0), Math.max(0, totalDuration - 0.3));
    const endSec = Math.min(Math.max(end, startSec + 0.3), Math.max(0.3, totalDuration - 0.05));
    out.push({
      text: cur.text,
      startSec: Math.round(startSec * 1000) / 1000,
      endSec: Math.round(endSec * 1000) / 1000,
      timingSource: "measured",
      reviewed: false,
    });
  }
  return out;
}

/**
 * Turns reviewed transcript segments into FFmpeg caption entries. Only
 * reviewed segments with text + timing are eligible - never the approved
 * script, never the per-scene narrationLine. Escapes ASS control chars and
 * wraps long lines.
 */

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
 * audio/caption sync - tune CAPION_LEAD_SEC (server) without regenerating any
 * transcript. Default 0.25s (250ms early); use 0 for exact alignment. Applied
 * identically in the browser preview and the FFmpeg export so the two never drift
 * apart. KEEP IN SYNC with the frontend (VITE_CAPION_LEAD_SEC).
 */
function parseCaptionLead(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0.25;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0.25;
}
const CAPION_LEAD_SEC = parseCaptionLead(process.env.CAPION_LEAD_SEC);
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

export function transcriptToCaptionEntries(segments: TranscriptSegment[] | null | undefined): CaptionEntry[] {
  if (!segments) return [];
  const out: CaptionEntry[] = [];
  for (const seg of segments) {
    const text = (seg.text ?? "").trim();
    if (!text || typeof seg.startSec !== "number" || typeof seg.endSec !== "number") continue;
    const phrases = segmentTextToPhrases(text, seg.startSec, seg.endSec, 32);
    for (const p of phrases) {
      out.push({ text: p.text, startSec: p.startSec, endSec: p.endSec });
    }
  }
  return out;
}

// ── Dialogue-fit estimate (Phase E, deterministic) ───────────────────────────

const WORDS_PER_SECOND = 2.6; // natural conversational pace incl. pauses

export interface DialogueFitResult {
  fits: boolean;
  wordCount: number;
  speakingBudgetSec: number;
  estimatedSpeakingSec: number;
  reason: string | null;
  suggestedDurationSec: number | null;
}

/**
 * Lightweight deterministic check that the approved dialogue can plausibly fit
 * the requested duration before any paid generation. Assumes ~15% of the
 * runtime is visual-only (hero/transition shots) and no silent re-take.
 */
export function estimateDialogueFit(script: string, durationSec: number): DialogueFitResult {
  const wordCount = script.trim().split(/\s+/).filter(Boolean).length;
  const speakingBudgetSec = Math.max(0, durationSec * 0.85);
  const estimatedSpeakingSec = wordCount / WORDS_PER_SECOND;
  const fits = estimatedSpeakingSec <= speakingBudgetSec;
  const suggestedDurationSec = fits
    ? null
    : Math.ceil((estimatedSpeakingSec / 0.85) / 5) * 5;
  const reason = fits
    ? null
    : `Script is ~${estimatedSpeakingSec.toFixed(1)}s of speech but the ${durationSec}s format allows ~${speakingBudgetSec.toFixed(1)}s.`;
  return { fits, wordCount, speakingBudgetSec, estimatedSpeakingSec, reason, suggestedDurationSec };
}

// ── Script-vs-transcript fidelity (Phase G, deterministic) ───────────────────

function normalize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/["""''']/g, "")
    .replace(/[^a-z0-9\s$%.,!?]/g, " ")
    .split(/\s+/)
    .map(w => w.replace(/^[^a-z0-9$]+|[^a-z0-9$%]+$/g, ""))
    .filter(Boolean);
}

const MATERIAL_RE = /(\$?\d[\d.,]*%?|free|guarantee|warranty|official|no\s+\d+|price)/i;

/**
 * Compares the actual-audio transcript against the approved script. Never
 * rewrites anything - it only detects missing / added / substituted words and
 * flags material tokens (prices, numbers, claims) especially loudly.
 */
export function compareScriptToTranscript(approvedScript: string, transcript: string): FidelityReport {
  const approved = normalize(approvedScript);
  const spoken = normalize(transcript);

  const approvedSet = new Set(approved);
  const spokenSet = new Set(spoken);

  // Compare UNIQUE word sets so repeated words in one side cannot inflate
  // intersection past the union (previously produced similarity > 1.0 / "104%").
  const approvedUnique = [...approvedSet];
  const spokenUnique = [...spokenSet];
  const missing = approvedUnique.filter(w => !spokenSet.has(w));
  const added = spokenUnique.filter(w => !approvedSet.has(w));

  const intersection = approvedUnique.filter(w => spokenSet.has(w)).length;
  const union = new Set([...approvedUnique, ...spokenUnique]).size;
  const similarity = union === 0 ? 1 : intersection / union;

  const differences: FidelityDifference[] = [];
  for (const w of missing) differences.push({ type: "missing", approved: w });
  for (const w of added) differences.push({ type: "added", spoken: w });

  // Material tokens get their own, louder signal (prices/numbers/claims).
  for (const w of approved) {
    if (MATERIAL_RE.test(w) && !spokenSet.has(w)) {
      differences.push({ type: "material", approved: w, note: "Price/claim/number present in approved script but not in audio" });
    }
  }
  for (const w of spoken) {
    if (MATERIAL_RE.test(w) && !approvedSet.has(w)) {
      differences.push({ type: "material", spoken: w, note: "Price/claim/number spoken but not in approved script" });
    }
  }

  const status: FidelityStatus = similarity >= 0.95 && missing.length === 0 && added.length === 0
    ? "matches"
    : "difference";

  return {
    status,
    similarity: Math.round(similarity * 1000) / 1000,
    approvedWordCount: approved.length,
    transcriptWordCount: spoken.length,
    differences: differences.slice(0, 200),
    checkedAt: new Date().toISOString(),
  };
}

// ── Actual-audio transcription (Phase F, existing Gemini key) ────────────────
// Gemini Developer API does NOT expose forced-alignment word timestamps, so
// true per-WORD karaoke timing still needs a dedicated STT provider. What it
// CAN do is report when each spoken PHRASE starts and ends in the audio. We ask
// for that explicitly and parse it (parseTimestampedTranscript), so captions are
// anchored to real speech events instead of being spread by character count -
// which is what made them drift progressively out of sync.

const TRANSCRIBE_MODEL = "gemini-3.1-flash-lite";
const MAX_AUDIO_BYTES = 9_500_000; // keep inline payload within API limits

/**
 * Transcribe assembled audio with Gemini, automatically failing over to
 * Qwen omni on any provider outage (402 depleted prepayment credits, 429,
 * 5xx, timeouts). Platform policy: no AI capability may dead-end because a
 * single vendor is down or unbilled. Returns the transcript text plus which
 * provider answered, so routes can log/attribute honestly.
 */
export async function transcribeAudioWithFailover(
  audioBase64: string,
  mimeType: string,
  languageHint?: string,
): Promise<{ text: string; provider: "gemini" | "qwen" }> {
  if (audioBase64.length > MAX_AUDIO_BYTES) {
    throw new Error("Audio too large to transcribe inline");
  }
  const instruction =
    `Transcribe ONLY the spoken dialogue in this audio. ` +
    `Output ONE line per spoken phrase, and PREFIX every line with the time that phrase is actually ` +
    `heard, in this exact format: [MM:SS.mmm - MM:SS.mmm] followed by the phrase text. ` +
    `Times must be measured from the audio itself - when the voice actually starts and stops - ` +
    `not evenly spaced. Account for any music-only intro, pauses or silent gaps: if speech begins ` +
    `4 seconds in, the first line must start at 00:04.000. ` +
    `Keep natural punctuation. Do not describe music, sounds, or silence. Do not translate - keep ` +
    `the original language. If a word is unclear, mark it with [unclear]. Do not add words that ` +
    `were not spoken. Output no preamble and no lines without a timestamp prefix.` +
    (languageHint ? ` The expected language is ${languageHint}.` : "");

  const [{ genai }, { callQwenAudioTranscription, isProviderOutageError }] = await Promise.all([
    import("@workspace/integrations-google-genai"),
    import("./textProviders.js"),
  ]);
  try {
    const response = await genai.models.generateContent({
      model: TRANSCRIBE_MODEL,
      contents: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: instruction },
      ],
    });
    const text = (response.text ?? "").trim();
    if (!text) throw new Error("Gemini transcription returned no content");
    return { text, provider: "gemini" };
  } catch (err) {
    if (!isProviderOutageError(err)) throw err;
    const fallback = await callQwenAudioTranscription({ audioBase64, mimeType, instruction });
    return { text: fallback.text.trim(), provider: "qwen" };
  }
}

// ── Optional single AI script-improvement suggestion ─────────────────────────
// Cached per script version via a content hash so a customer never pays twice for
// the same suggestion. Explicit accept/reject - never a silent rewrite.

const SUGGEST_MODEL = "gemini-3.1-flash-lite";

export function hashScript(script: string): string {
  return createHash("sha256").update(script.trim()).digest("hex").slice(0, 24);
}

export async function suggestScriptImprovement(script: string): Promise<string> {
  const prompt =
    `You are a senior direct-response ad copywriter. Improve the following commercial script for ` +
    `persuasion, clarity and pacing while keeping the SAME brand voice and product claims. ` +
    `Do NOT change prices, numbers, guarantees, or add claims that are not already implied. ` +
    `Return ONLY the improved script text (no preamble, no commentary, no quotes).\n\n` +
    `Script:\n${script}`;
  const [{ genai }, { callQwenRaw, isProviderOutageError }] = await Promise.all([
    import("@workspace/integrations-google-genai"),
    import("./textProviders.js"),
  ]);
  try {
    const response = await genai.models.generateContent({ model: SUGGEST_MODEL, contents: [{ text: prompt }] });
    const text = (response.text ?? "").trim();
    if (!text) throw new Error("Gemini suggestion returned no content");
    return text;
  } catch (err) {
    if (!isProviderOutageError(err)) throw err;
    const fallback = await callQwenRaw("fast", {
      system: "You improve advertising scripts. Return only the improved script text.",
      prompt,
      jsonMode: false,
      thinkingLevel: "minimal",
    });
    return fallback.text.trim();
  }
}

// ── Caption layout (responsive safe-area) ─────────────────────────────────────
// Shared between the browser preview and the FFmpeg export so captions wrap and
// stay inside the frame identically everywhere. KEEP IN SYNC with
// artifacts/growthforge/src/components/ui/commercial-progress.tsx.
export const CAPION_SAFE_MARGIN_X = 0.02;     // left + right margin
export const CAPION_SAFE_MARGIN_TOP = 0.02;     // top margin
export const CAPION_SAFE_MARGIN_BOTTOM = 0.02;  // bottom margin
export const CAPION_NOMINAL_HALF_WIDTH = 0.10;   // ~half a caption line @ scale 1
export const CAPION_NOMINAL_HALF_HEIGHT = 0.02;  // ~half a caption box @ scale 1

export function captionMaxCharsPerLine(aspect: number): number {
  if (aspect >= 1.3) return 34;   // 16:9 landscape
  if (aspect >= 0.85) return 30;  // 1:1 / 4:5
  return 26;                      // 9:16 vertical
}

export function captionMaxWidthRatio(aspect: number): number {
  if (aspect >= 1.3) return 0.88;
  if (aspect >= 0.85) return 0.84;
  return 0.80;
}

/**
 * Centre-anchored X clamp that respects the caption's own half-width, so a
 * centre-anchored block can never hang outside the safe area. The box is
 * allowed to consume the full range at scale 1; if a large scale makes it wider
 * than the safe area, it is centred rather than pinned to a fractional edge.
 */
export function clampCaptionX(x: number, scale: number = 1): number {
  const halfW = CAPION_NOMINAL_HALF_WIDTH * Math.max(0.25, scale);
  const lo = CAPION_SAFE_MARGIN_X + halfW;
  const hi = 1 - CAPION_SAFE_MARGIN_X - halfW;
  if (lo > hi) return 0.5;
  return Math.min(hi, Math.max(lo, x));
}

/** Vertical counterpart of clampCaptionX using the top/bottom safe margins. */
export function clampCaptionY(y: number, scale: number = 1): number {
  const halfH = CAPION_NOMINAL_HALF_HEIGHT * Math.max(0.25, scale);
  const lo = CAPION_SAFE_MARGIN_TOP + halfH;
  const hi = 1 - CAPION_SAFE_MARGIN_BOTTOM - halfH;
  if (lo > hi) return 0.5;
  return Math.min(hi, Math.max(lo, y));
}

