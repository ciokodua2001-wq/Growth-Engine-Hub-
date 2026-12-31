# Creative Image Studio - automatic branded composition, DEV acceptance (project 213)

DEV build: `b484647` (contains the blank-brief composition fix from `39e6048`
and the paid-path canvas normalisation).

## Before (asset 26, generated 2026-12-31 00:17 UTC, commit d652726)

`docs/acceptance/creative-studio/trial-213-blank-brief-before.jpg` - 1152×648
JPEG, plain classroom photograph, **no text whatsoever** (tesseract OCR returns
an empty string). The blank brief returned `needsOverlay: false`, so the route
skipped `composeStudioCreative()` and returned the raw provider background.

## After (regenerated 2026-12-31 01:11 UTC on the fixed build)

Request: `POST /api/projects/213/images/generate`, prompt blank, orientation
landscape, count 1.

Response composition summary:

```json
{ "applied": true, "businessName": "QUANTIVARIAN",
  "headline": "QUANTIVARIAN delivers a digital learning ecosystem for students from Pre-Nursery to Senior Secondary",
  "cta": "Learn More", "website": "ng.quantivarian.com", "logo": false }
```

`docs/acceptance/creative-studio/trial-213-blank-brief-after.jpg` - 1152×648
JPEG, 142 540 bytes. Tesseract OCR of the downloaded file returns the composed
design itself, so the branding is embedded in the downloadable image (not a
front-end overlay):

```
QUANTIVARIAN
QUANTIVARIAN delivers a
digital learning ecosystem
for students from
Pre-Nursery to Senior
Secondary
Students gain predictable access to
synchronized, interactive study
materials
ng.quantivarian.com
```

## Provider used for the free/trial path

Project 213 is a **trial** project (`users.plan = 'trial'`,
`users.subscription_status = 'trial'`). `routes/images.ts` sets
`isTrial = sub?.effectivePlan === "trial"` and the trial branch calls
`generateStudioImageAndUpload()` → `runWavespeedImageOperation()` (WaveSpeed
FLUX Schnell). `generateImageBuffer()` (Gemini) is referenced **only** in the
paid branch (`else`) of the same route, so a trial project cannot reach it.

Evidence from this run:

* `social_image_operations` row id 55, `project_id = 213`,
  `operation_key = u:0A9I0CAL2KBVRIoJmgkQpBJzgANqx2gh:p:213`, `status =
  completed`, created 2026-12-31 01:11:04 UTC - the WaveSpeed operation record.
* `trial_usage.image_generation` went 1 → 2 (the trial allowance), i.e. the
  spend came from the trial ledger, not a paid provider budget.
* Prior operation row id 54 (the defective 00:17 run) used the same path.

The earlier Gemini call during this session was made against **project 146
("PEMEX DEV Multilingual es-MX", `plan = get-going`, subscription `active`)**
- a paid-plan project where the Gemini branch is the correct provider. No
trial project was ever sent to Gemini.
