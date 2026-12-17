import { describe, expect, it } from "vitest";
import { buildMinimaxCommercialPrompt, clampShotDuration } from "../minimaxRenderer.js";
import type { CommercialRenderJob } from "../commercialRenderer.js";

const plan = JSON.stringify({
  visualStyle: "Warm naturalistic commercial, shallow depth of field",
  characterDescription: "Ama, a Nigerian woman in her 30s, shoulder-length braids, mustard blouse, gold earrings",
  environment: "Bright Lagos kitchen, wooden counters, morning light",
  lighting: "Soft window key light, gentle fill",
  cameraLanguage: "Handheld 50mm for intimacy, slow push-ins on emotional beats",
  performanceDirection: "Natural, restrained, with genuine microexpressions",
  shots: [
    {
      shotNumber: 1, duration: 5, dialogue: "You didn't start a business to spend all day managing it.",
      environment: "Lagos kitchen", subjectAction: "Ama leans on the counter, thinking",
      objectSupport: "Coffee mug resting on the counter", objectHandling: "Hands wrap around the warm mug",
      facialExpression: "Calm confidence", bodyMovement: "Weight shifts, breath settles",
      cameraMovement: "Slow push-in to a close-up", lensStyle: "50mm",
      lighting: "Soft key from window", visualEffects: "none", transition: "Cut",
    },
  ],
});

describe("clampShotDuration (MiniMax H3 Lite 4-15s window)", () => {
  it("clamps to the supported whole-second window", () => {
    expect(clampShotDuration(3)).toBe(4);
    expect(clampShotDuration(4)).toBe(4);
    expect(clampShotDuration(8)).toBe(8);
    expect(clampShotDuration(15)).toBe(15);
    expect(clampShotDuration(20)).toBe(15);
  });
  it("defaults invalid values to the 8s scene duration", () => {
    expect(clampShotDuration(NaN)).toBe(8);
    expect(clampShotDuration(0)).toBe(8);
    expect(clampShotDuration(undefined)).toBe(8);
  });
});

describe("buildMinimaxCommercialPrompt (offline, no provider calls)", () => {
  const job: CommercialRenderJob = {
    videoId: 1, resolution: "1080p", aspectRatio: "16:9", captionsEnabled: false,
    script: "You didn't start a business to spend all day managing it.",
    cinematicPlan: plan, durationSec: 5, totalDurationSec: 5, segmentStartSec: 0, segmentIndex: 1, segmentCount: 1,
  };

  it("carries every plan-level directing field into the prompt", () => {
    const prompt = buildMinimaxCommercialPrompt(job, 0, 1);
    expect(prompt).toContain("Visual style: Warm naturalistic commercial");
    expect(prompt).toContain("Character: Ama, a Nigerian woman");
    expect(prompt).toContain("Environment: Bright Lagos kitchen");
    expect(prompt).toContain("Lighting: Soft window key light");
    expect(prompt).toContain("Camera language: Handheld 50mm");
    expect(prompt).toContain("Performance: Natural, restrained");
  });

  it("carries the full per-shot directing vocabulary (action, props, face, body, camera, lens, light, fx, transition)", () => {
    const prompt = buildMinimaxCommercialPrompt(job, 0, 1);
    expect(prompt).toContain("Subject action: Ama leans on the counter");
    expect(prompt).toContain("Prop support: Coffee mug resting");
    expect(prompt).toContain("Prop handling: Hands wrap around");
    expect(prompt).toContain("Facial expression: Calm confidence");
    expect(prompt).toContain("Body movement: Weight shifts");
    expect(prompt).toContain("Camera movement: Slow push-in");
    expect(prompt).toContain("Lens: 50mm");
    expect(prompt).toContain("Visual effects: none");
    expect(prompt).toContain("Transition: Cut");
  });

  it("frames the shot dialogue as a visual performance (silent model, audio added downstream)", () => {
    const prompt = buildMinimaxCommercialPrompt(job, 0, 1);
    expect(prompt).toContain("Spoken line (deliver visually)");
    expect(prompt).toContain("You didn't start a business to spend all day managing it.");
    expect(prompt).toContain("natural, believable lip movement");
  });

  it("applies physical-realism cause-and-effect rules", () => {
    const prompt = buildMinimaxCommercialPrompt(job, 0, 1);
    expect(prompt).toContain("PHYSICAL REALISM AND CAUSE-AND-EFFECT");
    expect(prompt).toContain("show a coherent partial action rather than skipping steps");
  });

  it("keeps the no-text / single-full-frame rules", () => {
    const prompt = buildMinimaxCommercialPrompt(job, 0, 1);
    expect(prompt).toContain("absolutely no text, lettering, numerals, logo");
    expect(prompt).toContain("ONE single full-frame continuous cinematic shot");
  });

  it("isolates the requested shot window in a multi-shot plan", () => {
    const multi = JSON.stringify({
      visualStyle: "Vivid", characterDescription: "Two friends",
      shots: [
        { duration: 5, subjectAction: "FIRST scene", dialogue: "Line one." },
        { duration: 5, subjectAction: "SECOND scene", dialogue: "Line two." },
      ],
    });
    const p1 = buildMinimaxCommercialPrompt({ ...job, cinematicPlan: multi, durationSec: 5, totalDurationSec: 10, segmentStartSec: 0, segmentIndex: 1, segmentCount: 2 }, 0, 2);
    const p2 = buildMinimaxCommercialPrompt({ ...job, cinematicPlan: multi, durationSec: 5, totalDurationSec: 10, segmentStartSec: 5, segmentIndex: 2, segmentCount: 2 }, 1, 2);
    expect(p1).toContain("FIRST scene");
    expect(p1).not.toContain("SECOND scene");
    expect(p2).toContain("SECOND scene");
    expect(p2).not.toContain("FIRST scene");
  });

  it("carries the blocking and sound-design fields through to the API prompt", () => {
    const withSound = JSON.stringify({
      visualStyle: "Cinematic", characterDescription: "Two colleagues",
      soundDesign: "Warm score with a recurring brass motif; silence under the reveal",
      shots: [
        {
          duration: 6, dialogue: "We can't keep doing this.",
          blocking: "Mara stage-left seated, Ken stage-right standing; eyeline crosses over the table; screen direction left-to-right",
          soundDesign: "Continuous cafe ambience, distant espresso machine, chair scrape on the turn",
          facialExpression: "Resigned", bodyMovement: "Turns toward Ken", cameraMovement: "Over-the-shoulder push-in",
        },
      ],
    });
    const prompt = buildMinimaxCommercialPrompt({ ...job, cinematicPlan: withSound, script: "We can't keep doing this." }, 0, 1);
    expect(prompt).toContain("Sound design: Warm score with a recurring brass motif");
    expect(prompt).toContain("Blocking: Mara stage-left seated");
    expect(prompt).toContain("Sound design: Continuous cafe ambience");
  });
});
