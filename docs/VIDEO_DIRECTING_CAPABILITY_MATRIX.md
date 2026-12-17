# Video Directing Pipeline - Capability Matrix & Verification

Production provider: **MiniMax H3 Lite (Text-to-Video) via WaveSpeed.ai** (`ACTIVE_VIDEO_PROVIDER=minimax`).

This document is the single source of truth for how each directing requirement is wired from the
creative brief → cinematic plan → prompt builder → API request, and what the model can actually do.

---

## 1. MiniMax H3 Lite - verified API contract

Verified against the live WaveSpeed docs (`wavespeed.ai/docs/docs-api/minimax/h3-lite/text-to-video`).

| Parameter | Supported | Notes |
|---|---|---|
| `prompt` | ✅ required | Free-text prompt. This is the **only** creative channel. |
| `aspect_ratio` | ✅ | `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16` (default `16:9`). Our `4:5` maps to `3:4`. |
| `resolution` | ✅ | `480p`, `768p` (default `768p`). We send `768p`. |
| `duration` | ✅ | Whole seconds `4-15` (default `5`). We clamp every shot to `4-15`. |
| `negative_prompt` | ❌ **not supported** | Mitigated by an inline no-text / single-full-frame rule in the prompt. |
| `image` / first-frame | ❌ **not supported on T2V** | Continuity/identity conditioning requires the separate H3 Lite **Image-to-Video** model (not wired). |
| native audio / dialogue | ❌ **not supported** | T2V output is **silent**. Speech/ambience/music must be produced downstream. |

**Consequence:** dialogue, sound design, and hard continuity (identical faces/wardrobe across shots)
are *not* natively achievable in a single T2V call. They are implemented as downstream cues (documented
below) and flagged, not silently faked.

---

## 2. End-to-end trace (UI → prompt → API)

```
videos.tsx (blueprint editor / shot card)
   └─ cinematicPlan JSON (CinematicPlan + CinematicShot[])
        ↓ persisted in videos.cinematicPlan
runMinimaxRender()            videoRenderPipeline.ts
   └─ MinimaxCommercialRenderer.render()
        ├─ parseCinematicPlan()
        ├─ (≥2 shots) one T2V request per shot:
        │      buildMinimaxCommercialPrompt(single-shot plan + shot dialogue)
        │        ├─ plan-level fields (style, character, env, light, camera, performance, soundDesign)
        │        ├─ shot fields (action, props, face, body, camera, lens, light, fx, transition, blocking, soundDesign)
        │        ├─ spoken-line visual-performance framing (dialogue)
        │        ├─ no-text / single-full-frame rule
        │        └─ PHYSICAL_CONTINUITY_RULES (cause-and-effect realism)
        └─ submitT2V() → POST https://api.wavespeed.ai/api/v3/minimax/h3-lite/text-to-video
             { prompt, aspect_ratio, resolution: "768p", duration }
```

Example request body for one shot (duration 5s):

```json
{
  "prompt": "This is clip 1 of 4 of one continuous commercial.\n\nVisual style: ...\nCharacter: ...\n...\nShot 1:\nSubject action: ...\nFacial expression: ...\nCamera movement: ...\nBlocking: ...\nSound design: ...\n\nSpoken line (deliver visually): \"...\"\n\nGenerate ONE single full-frame continuous cinematic shot...\n\n[NO TEXT RULE]\n\n[PHYSICAL REALISM RULES]",
  "aspect_ratio": "16:9",
  "resolution": "768p",
  "duration": 5
}
```

---

## 3. Capability matrix

Legend: ✅ implemented and wired · 🟡 partial (prompt-level only / needs downstream) · ❌ missing / not supported by model

| # | Requirement | Status | How it's wired | Limitation |
|---|---|---|---|---|
| 1 | Dialogue (exchanges, interruption, sarcasm, subtext, reveals, voices, pacing, speaker assignment, uninterrupted sentences) | 🟡 | Script is screenplay-format with named cues; `dialogue.ts` extracts verbatim lines; each shot's `dialogue` becomes a "spoken line" visual-performance direction | MiniMax T2V is **silent** - no speech is actually produced. Speech requires downstream TTS/mixing (not yet wired into the MiniMax path). |
| 2 | Acting (microexpressions, eye movement, blinking, breathing, hesitation, transitions, reactions, listening, restraint) | ✅ (prompt) | `facialExpression`, `bodyMovement`, `performanceDirection` are generated per-shot and injected verbatim into the prompt | Prompt-only; the model interprets, we do not control frame-level micro-expression. |
| 3 | Physical performance (walking, entrances/exits, reaching, sitting, handling, gestures, balance, weight, contact, recovery) | ✅ (prompt) | `subjectAction`, `objectSupport`, `objectHandling` + `PHYSICAL_CONTINUITY_RULES` cause-and-effect block | Prompt-only; no motion-control API (MiniMax has no explicit motion params on T2V). |
| 4 | Relationships (proximity, tension, affection, confrontation, humor, vulnerability, tactics, consent) | ✅ (prompt) | `subjectAction` / `blocking` / `performanceDirection`; director prompt requires consent for intimate beats | Prompt-only. |
| 5 | Audience engagement (anticipation, suspense, stakes, discoveries, reversals, choices, endings) | ✅ (prompt) | Director prompt requires these beats; captured in `subjectAction`/`storyboard`/`finalHeroShot` | Prompt-only. |
| 6 | Cinematography (establishing, CU, MS, OTS, reactions, inserts, tracking, pushes, pans, motivated camera, lighting, composition) | ✅ (prompt) | `cameraMovement`, `lensStyle`, `lighting` per shot; director prompt enumerates the shot types | Prompt-only; no explicit camera/lens params in the T2V API. |
| 7 | Blocking (positions, height, eyelines, screen direction, routes, obstacles, matching across cuts) | ✅ (prompt) | **New `blocking` field** generated per-shot and injected | Prompt-only. |
| 8 | Identity & continuity (faces, voices, hair, skin, wardrobe by day, sleeves, accessories, locations, props, hand ownership, knowledge) | 🟡 | `characterDescription` + `environment` are repeated into every shot prompt as a continuity anchor | **No first-frame/image conditioning on T2V.** Each shot is an independent generation → faces/wardrobe can drift. Real fix = wire H3 Lite **Image-to-Video** (last-frame of shot N as first-frame of N+1). Flagged, not faked. |
| 9 | Sound design (ambience, footsteps, doors, vehicles, handling, breath, dialogue clarity, music, motifs, silence, transitions) | 🟡 | **New `soundDesign` fields** (plan + shot) generated and stored; injected into prompt as scene direction | MiniMax T2V output is **silent**. Sound must be produced/mixed downstream (TTS + foley + music). Fields are cues for that step; not yet rendered to audio. |
| 10 | Editing (pacing, J/L cuts, reaction timing, movement across cuts, continuous scoring, no clipped dialogue, no competing music) | 🟡 | `transition` field captures J/L-cut/reaction intent; clips are spliced via `assembleSequentialClips` | Splice is a **straight concat** - no J/L-cut overlap, no audio crossfade yet. Editing intent is captured, not executed. |
| 11 | Shot planning (complete scenes first, then linked shots with dialogue/action/camera/in-out movement/refs/sound/duration/fallback) | ✅ | `generateSingleVideoBlueprint` writes a full screenplay `script` + `storyboard` first, then a `CinematicShot[]` with durations summing to the target, each carrying dialogue/action/camera/sound/transition; renderer emits one T2V per shot | No explicit "fallback coverage" shots generated yet. |
| 12 | Quality control (inspect footage for drift, wardrobe, wrong names, eyelines, gestures, frozen faces, hands, missing effects, continuity) | ❌ | `fidelityStatus` is set to `unverified`; transcript-vs-approved-dialogue fidelity exists (`dialogue.ts`) | **No automated visual QC.** Needs a vision model frame-inspection pass (not implemented). |

---

## 4. Sample shot sequence (what a generated plan now produces)

This is the shape the generator emits and the MiniMax renderer consumes (one T2V request per shot):

```jsonc
{
  "visualStyle": "Warm naturalistic commercial, shallow depth of field",
  "characterDescription": "Ama, 30s, shoulder-length braids, mustard blouse, gold earrings - identical in every shot",
  "environment": "Bright Lagos kitchen, wooden counters",
  "cameraLanguage": "Handheld 50mm for intimacy; OTS coverage on the reveal",
  "performanceDirection": "Natural, restrained, real microexpressions and listening",
  "soundDesign": "Warm score, recurring brass motif; silence under the price reveal",
  "shots": [
    { "shotNumber": 1, "duration": 5,
      "dialogue": "You didn't start a business to spend all day managing it.",
      "subjectAction": "Ama leans on the counter, thinking",
      "facialExpression": "Calm confidence", "bodyMovement": "Weight shifts, breath settles",
      "cameraMovement": "Slow push-in to a close-up", "lensStyle": "50mm",
      "blocking": "Ama stage-left, eyeline to camera, screen direction L→R",
      "soundDesign": "Kitchen ambience, distant fridge hum", "transition": "Cut" },
    { "shotNumber": 2, "duration": 4,
      "dialogue": "",
      "subjectAction": "Reaction shot: Ama watches her phone light up with orders",
      "facialExpression": "Eyes widen, then a small smile", "bodyMovement": "Still; only breath",
      "cameraMovement": "Insert on the screen, then OTS over her shoulder", "lensStyle": "85mm",
      "blocking": "Camera moves behind her right shoulder; eyeline down to the screen",
      "soundDesign": "Notification chime (post), ambience continues", "transition": "L-cut into next line" }
  ]
}
```

---

## 5. Automated tests

- `artifacts/api-server/src/lib/__tests__/minimaxPrompt.test.ts` - 9 offline tests:
  - `clampShotDuration` window (`4-15`, invalid → 8)
  - plan-level directing fields reach the prompt
  - full per-shot vocabulary (action/props/face/body/camera/lens/light/fx/transition)
  - spoken-line visual-performance framing
  - physical-realism rules appended
  - no-text + single-full-frame rules
  - multi-shot window isolation (shot N does not leak into shot N±1)
  - `blocking` + `soundDesign` flow through

Run: `pnpm --filter @workspace/api-server exec vitest run src/lib/__tests__/minimaxPrompt.test.ts`

---

## 6. Remaining gaps (flagged, not faked)

1. **Dialogue audio** - MiniMax T2V is silent. Wire Google TTS voiceover (already in `videoRenderPipeline.ts`) + per-shot `soundDesign` cues into a downstream mix step.
2. **Hard continuity** - wire H3 Lite **Image-to-Video** using each shot's last frame as the next shot's first frame (last-frame extraction already exists in `minimaxRenderer.finishScene`).
3. **Editing** - replace straight `assembleSequentialClips` with J/L-cut overlap + audio crossfade honoring each shot's `transition` intent.
4. **Visual QC** - add a Gemini-vision frame-inspection pass (identity drift, wardrobe, eyelines, hands, text) and set `fidelityStatus` from it.
