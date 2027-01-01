# Commercial Video Studio - post-production (logo, captions, branded end card)

Status: **approved and live in production** (`usegrowthforge.com`), commit `b385a53`.
Owner sign-off: manual verification on production completed 2027-01-01.
This document is the record of what shipped, how it was verified, and how to roll back.

## 1. What the feature does

After an AI commercial has rendered, the studio offers three independent
post-production enhancements on top of the pristine render:

| Stage | What it produces |
| --- | --- |
| Logo | The brand logo composited over the render at the position/scale the user set |
| Captions | The reviewed transcript burned in with the chosen preset and position |
| Branded end card | An appended brand outro (headline, CTA, website, logo) |

Each stage, and every **combination** of stages, is its own finished video asset.
The user picks which combinations to export in **Finalize & Export Video**
(8 combinations: `logo`, `captions`, `endCard`, `captions+logo`, `logo+endCard`,
`captions+endCard`, `captions+logo+endCard`).

## 2. Architecture

- **Immutable source.** `videos.video_url` (the original AI render) is never
  rewritten by post-production. Byte-identical before/after every stage -
  asserted in the acceptance suite.
- **One asset per (video × combination × config).**
  `commercial_assemblies` rows are keyed by `variantKey` and a recipe hash stored
  in `options.pipeline`. A matching combination is **reused** (`reused: true`),
  a changed configuration produces a **new** row and a new storage object; older
  assets are never deleted or overwritten, so a later render can never damage a
  finished output.
- **Canonical stage order.** `PIPELINE_ORDER = ["captions", "logo", "endCard"]`.
  The variant key and the client's export key use the same ordering, so an
  export produced in-page and the same combination restored after a refresh
  resolve to one cached asset.
- **Versioned recipe.** `videos.post_enhancements` (jsonb) +
  `videos.post_enhancements_version` hold the saved recipe; the version
  increments on each applied change and drives scoped invalidation.
- **FFmpeg only.** No AI/provider call is made by post-production; no video
  time, credits or blueprints are consumed (asserted on every acceptance run).

Key files:

- `artifacts/api-server/src/lib/postPipeline.ts` - recipe, variant key, compose,
  reuse, invalidation.
- `artifacts/api-server/src/routes/assemble.ts` - `GET /api/projects/:id/videos/:videoId/enhancements`,
  `POST /api/projects/:id/videos/:videoId/enhancements` (apply one stage),
  `POST /api/projects/:id/videos/:videoId/enhancements/export` (build a combination).
- `artifacts/growthforge/src/pages/project/videos.tsx` - per-stage reviewers and
  download buttons, **Finalize & Export Video** section, notices and in-page errors.
- `lib/db/migrations/0037_post_enhancements.sql` - additive migration
  (`ADD COLUMN IF NOT EXISTS`, idempotent).

## 3. Production surfaces (unchanged by design)

- **Asset Library / sharing / scheduling** point at the immutable original render.
  Post-production never rewrites `videos.video_url`, so no surface can silently
  substitute a different version. Each variant remains downloadable by its own
  exact assembly id.
- **Auth.** All enhancement endpoints are behind the normal session guard
  (`401` unauthenticated); no new public endpoint.
- **Storage.** Writes into the existing `growthforge-media` object store; no new
  bucket, credential or environment variable. (`END_CARD_DISABLED=true` remains
  the only kill switch and is not set in production.)

## 4. Deployment (2027-01-01)

- **Promoted commit:** `b385a53` (span `371c615..b385a53`).
- **Production:** `usegrowthforge.com`, `/home/ubuntu/prod/app`, systemd units
  `growthforge-prod-api` + `growthforge-prod-ffmpeg-worker` (both active).
- **DEV:** deployed to the same commit immediately after - feature parity.
- **Migration applied:** `videos.post_enhancements` (jsonb),
  `videos.post_enhancements_version` (int, default 0) → 2/2 columns verified.
- **Dependencies:** none added - `package.json` / `pnpm-lock.yaml` unchanged in
  the promoted range.
- **Data preserved (prod, before → after):** users 2→2, projects 8→8,
  videos 56→56, assets 19→19, commercial_assemblies 4→4, social_posts 16→16.
  No DEV data was copied; the production database was not overwritten.

### Restore point / rollback

| Asset | Location |
| --- | --- |
| Pre-deploy prod commit | git tag `prod-restore-371c615` (pushed) |
| Prod DB backup (encrypted, validated) | `s3://strapli-tech-main/_infra-backups/growthforge-prod/2027/01/growthforge_prod-2027-01-01T19-42-20Z.dump.gpg` |
| DEV DB backup | `s3://strapli-tech-main/_infra-backups/growthforge-dev/2027/01/growthforge_dev-2027-01-01T19-42-22Z.dump.gpg` |
| Previous prod artifacts | `/home/ubuntu/prod/cutover-backup-371c615` (api dist, web dist, systemd units) |

Rollback = restore the previous artifacts from the cutover backup and set the
prod `.source-commit` back to `371c615`, then restart both units. The migration
is additive, so the new columns may safely remain in place.

## 5. Test results

| Suite | Result |
| --- | --- |
| `scripts/accept-combinations.py` (disposable fixture) | **0 failures** |
| `scripts/accept-post-pipeline.py` (disposable fixture) | **0 failures** |
| `vitest run` (api-server, 107 files) | **1020 passed, 8 skipped, 0 failed** |
| `tsc --noEmit` (api-server + frontend) | clean |

What `accept-combinations.py` proves, per run:

- All 8 combinations succeed and each returns its own asset with its own
  download URL.
- Content is correct per combination: logo present only where selected, captions
  burned in only where selected (sampled inside the first transcript segment),
  end-card headline/CTA readable by OCR only where selected.
- Every export is a real MP4 with audio **and** video; non-end-card exports are
  the same length as the render, end-card exports are longer by the card.
- Re-requesting an unchanged combination reuses the existing asset
  (`reused: true`) and adds no row.
- Changing one stage's config invalidates **only** the combinations that
  include it; unaffected combinations keep reusing their assets; the superseded
  asset stays downloadable.
- The original AI render is byte-identical at the start and end of the run.
- Credits, video wallet and plan usage counters are unchanged.
- Asset Library download URL is the original render, not a derived variant, and
  each variant stays addressable by its exact assembly id.

What `accept-post-pipeline.py` additionally proves: apply order does not matter
(logo → captions → end card and end card → captions → logo produce the same
per-stage assets), the saved recipe accumulates all three in any order, and each
stage reports through the correct surface with no error page.

## 6. Production monitoring after deploy (observed)

- 4 post-production assemblies created on production by the owner's manual test
  (video 100, project 149): `logo`, `endCard`, `captions`, `captions+logo+endCard`
  - all `complete`, durations and sizes consistent (15.00 s / 18.65 s with card).
- 3 refused export requests logged before the stages were applied; each carried
  the intended validation message ("Apply your captions first, then export this
  combination"), and the same combination rendered successfully afterwards.
- No in-flight renders, no unexpected error-level events since the deploy.

## 7. Known non-issues / notes

- Requesting an export for a combination whose stages have not been applied is
  refused by design with a user-facing message; it is not a failure.
- A Node `MaxListenersExceededWarning` appears in the prod log from a long-lived
  socket listener. It is pre-existing, unrelated to post-production, and has no
  functional impact.
