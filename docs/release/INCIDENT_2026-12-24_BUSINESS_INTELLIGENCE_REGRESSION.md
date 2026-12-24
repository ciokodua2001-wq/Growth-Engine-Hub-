# INCIDENT 2026-12-24 - P0 business-intelligence geography regression (project 141)

Status: corrected on DEV, awaiting owner live acceptance.
Affected: Business Analysis → Competitor Intelligence → all downstream modules for
free-trial accounts on the WaveSpeed text provider.

## 1. Symptom

Project 141 (`ng.quantivarian.com`, Nigerian K-12 platform, trial account) received
competitor intelligence of BYJU'S, Unacademy, Vedantu, Epic!, Extramarks - Indian /
global companies with no demonstrated relevance to the Nigerian target market.

## 2. Verified evidence (runtime, before the fix)

| Evidence | Source | Value |
| --- | --- | --- |
| Competitor rows for project 141 | `competitors` ids 65-69 | BYJU'S, Unacademy, Vedantu, Epic!, Extramarks |
| Project 141 analysis | `business_analysis` id 623 | `target_customers` has **no geography**; no target-market field existed |
| Website snapshot given to analysis 623 | `analysis_sources` (analysis 623) | 320 chars: site name + title + meta description only |
| Website snapshot given to analysis 612 (2026-11-11, working) | `analysis_sources` (analysis 612) | "Quantivarian Nigeria - AI-Powered Learning for the Nigerian Curriculum ... NERDC-aligned ... Nigerian students" |
| Competitors produced on 2026-11-11 for the same site | `competitors` ids 39-43 (project 89) | uLesson, Passnownow, PrepClass, Gradely, Klas |
| Trial text provider | commit `00d9a37` (2026-12-21) | free-trial accounts → WaveSpeed `qwen/qwen3.7-flash`; paid plans unchanged (Gemini) |
| Competitor prompt at the last known-good commit | `3047bda:.../routes/competitors.ts` | byte-identical wording to pre-fix HEAD (`git diff` on the prompt lines is empty) |
| Website content executed by the fetcher pre-fix | local probe of `fetchWebsiteContent("https://ng.quantivarian.com/")` | 1 597 → pre-fix **320** chars, `Nigeria` not found |

## 3. Root cause chain

1. **Source content changed.** The site was redesigned; its title/meta description no
   longer mention Nigeria. The only surviving market copy is inside a
   `application/ld+json` block (`"areaServed": {"name": "Nigeria"}`, "Nigerian students
   from Pre-Nursery to Senior Secondary", `knowsAbout: WAEC/NECO/JAMB`).
2. **The extractor dropped it.** `htmlToText()` strips every `<script>` (including
   JSON-LD) and every `<noscript>`; the JS-rendered body was empty; the fallback
   paths (`/about`, `/company`, ...) do not exist on the SPA. `MIN_TEXT_CHARS = 10`
   accepted a 320-char context silently - no thin-content disclosure.
3. **No first-class market context.** `business_analysis` had no target-market /
   operating-location / language / currency fields, and `renderGroundingBlock()`
   propagated none. With the website copy gone, the analysis had no market anchor.
4. **Competitor prompt amplified the gap.** It asked for "up to 5 real, well-known
   companies ... in this specific industry" with no geography input, no classification,
   no evidence requirement and no "fewer is acceptable" instruction.
5. **Provider prior filled the vacuum.** Free trials were routed to
   `qwen/qwen3.7-flash` (commit `00d9a37`), whose prior for "education technology"
   skews to Indian edtech giants. Gemini on the same prompt with the Nov-11 site
   copy had produced Nigerian competitors, so this was a compound regression, not a
   single bug.

No web-search / grounding capability ever existed in the codebase
(`git log -S google_search|grounding|tavily|serpapi` → no such feature), so nothing
"research" was removed; competitor discovery has always been model-knowledge based.

## 4. Corrections implemented

- `lib/websiteFetcher.ts` - reads JSON-LD structured data (keys incl. `areaServed`,
  `knowsAbout`, `address*`, `audience`, `offers`, `priceCurrency`, arrays included)
  and `<noscript>` copy; discovers same-origin content pages (`/curriculum`,
  `/pricing`, `/about`, products/services ...) as fallbacks; reports `thinContent`
  when extracted text is under 500 chars; SSRF guard on every hop (`lib/urlSafety.ts`).
- `lib/businessSourceIngestor.ts` - propagates `thinContent` and a non-silent
  `retrievalError`.
- `business_analysis` (+ migration `0029`) - new fields `target_markets`,
  `operating_locations`, `languages`, `currencies`, `context_assumptions`,
  `context_confidence`, `source_limitations`, `context_confirmed_at`.
- `routes/analysis.ts` - analysis prompt now requires those fields with explicit
  rules (never infer from domain/TLD/subdomain/IP/billing currency; "unknown" when
  unstated; assumptions recorded); retrieval limitations disclosed to the model and
  stored; **customer-confirmed context is preserved across regeneration**;
  `PATCH /api/projects/:id/analysis/context` lets the customer confirm/correct market
  context (authoritative from then on); persona and strategy prompts carry the market
  context and only read non-superseded rows.
- `lib/businessIntelligence.ts` - `renderIntelligenceContext()` (single authoritative
  context block) and `buildCompetitorDiscoveryPrompt()` with: geography anchor,
  website evidence (max 2 500 chars, marked UNTRUSTED), relevance ranking over global
  fame, classification `direct | indirect | regional | international_benchmark`,
  per-competitor `market`, `relevanceExplanation`, `evidenceNotes`, `confidence`,
  "fewer than 5 is acceptable - do not pad", and a documented qualitative scoring
  rubric (null when evidence is insufficient). Example values are generic - no
  country or competitor is hardcoded.
- `lib/projectContext.ts` - grounding block now includes target markets, locations,
  languages, currencies, confidence, assumptions, source limitations, customer
  confirmation and classification of current competitors; **superseded personas and
  competitors are excluded** so stale intelligence cannot contaminate new generations.
- `lib/competitorVerifier.ts` - every proposed competitor URL is verified by a
  bounded, SSRF-safe HTTP fetch (≤8 s, ≤300 KB, ≤3 redirects, public hosts only);
  evidence summary + status stored. Unverifiable entries get `confidence: low` and
  **null scores**; `invalid_url` candidates are dropped.
- `competitors` schema (+ 0029) - `market`, `competitor_class`,
  `relevance_explanation`, `evidence_url`, `evidence_summary`, `evidence_status`,
  `confidence`, `score_basis`.
- Competitor PDF report shows classification, market, relevance, evidence, status and
  labels scores "AI qualitative estimate" or "insufficient evidence".
- Website Analysis PDF prints the new context fields; image prompts carry the market.

## 5. Competitor scoring methodology (documented)

`hookStrength`, `conversionPotential`, `differentiationScore` are declared in the
prompt and in the UI/PDF as **AI qualitative estimates from public-facing evidence -
not measured conversion or performance data**. They are returned as integers 0-100 or
`null` when evidence is insufficient. When the competitor's website cannot be
verified, scores are persisted as `null` with `score_basis = "Insufficient verified
evidence - scores not assessed"`.

## 6. Evidence & research methodology

No new paid API was introduced. Competitor candidates come from model knowledge
constrained by the authoritative target market, and are corroborated by fetching the
competitor's own public website. The fetched title/description/snippet, status and URL
are stored per competitor (`evidence_url`, `evidence_summary`, `evidence_status`).

Nigerian candidate validation performed for this incident (free public fetches, not
hardcoded in production):
- uLesson - "No. 1 Learning App for Primary, Junior Secondary & Senior Secondary
  school Students" → K-12 coverage overlap.
- Passnownow - "Nigeria's most used elearning platform" → direct national overlap.
- Myschool.ng - JAMB / WAEC / NECO CBT simulators and past questions → direct overlap
  for exam preparation.

## 7. Before → after (project 141, verified this turn)

| | Before | After (unit/fixture verified) |
| --- | --- | --- |
| Extracted website text | 320 chars, no `Nigeria` | **1 597 chars**; `Nigeria` @620, `NERDC` @1397, `WAEC` @1471, `JAMB` @1486 |
| `thinContent` flag | did not exist | `false` for ng.quantivarian.com |
| Analysis geography fields | absent | target_markets / operating_locations / languages / currencies / confidence / assumptions / source_limitations |
| Competitor prompt geography | none ("well-known companies") | target market + operating location + languages + website evidence |
| Competitor classification | none | direct / indirect / regional / international_benchmark |
| Competitor evidence | none | verified URL + retrieved summary + status + confidence |
| Scores | bare integers | labelled AI qualitative estimate, null when unverified |
| Stale intelligence | superseded rows leaked into grounding | superseded rows excluded |

## 8. Tests

`artifacts/api-server/src/lib/__tests__/businessIntelligence.test.ts` - 25 semantic
tests: JSON-LD/noscript extraction, market context rendering, confirmed-context
authority, prompt geography anchoring, no "well-known companies" wording, no
hardcoded country/competitor, classification/evidence fields, qualitative score
rubric, prompt-injection defence, a 9-case acceptance matrix (Nigeria, Canada, US SaaS,
UK ecommerce, Ghana, multinational, sells-abroad, multilingual, insufficient info),
competitor URL verification and SSRF refusal.

Full suite: **82 test files passed, 7 skipped; 810 tests passed, 8 skipped, 0 failed.**

## 9. Cost

No new paid provider calls were made for this work. Competitor verification uses
outbound HTTP only (free). Trial financial policy unchanged: $0.09 target, $0.11 soft
restriction, $0.14 hard ceiling, WaveSpeed routing, transactional reservations,
idempotency, reconciliation.

## 10. DEV deployment evidence

- Commit: `c6c315f` (pushed to `origin`).
- `scripts/deploy-dev.sh` → `/api/version` = `{"commit":"c6c315f", ..., "env":"development"}`,
  `/api/healthz` = `{"status":"ok"}`, `/api/readyz` = ready (wavespeed trial, gemini paid,
  token encryption, turnstile all ok).
- Migration `0029_business_intelligence_context.sql` applied (8 new `business_analysis`
  columns, 8 new `competitors` columns confirmed present on DEV).
- Project 141 before-correction evidence preserved: analysis 623 intact, five
  pre-correction competitor rows still active until the next discovery run supersedes them.
- Trial quota for project 141 reset for `analysis` and `competitors` only (both were
  1/1 consumed), so the owner can re-run the corrected pipeline. Trial spend to date
  for the account: $0.001054 (ceiling $0.14 unchanged).

### Owner retest sequence (project 141)
1. Re-run Business Analysis → expect `target_markets` to state Nigeria, operating
   location, languages, currencies, confidence and any source limitations.
2. Run Competitor Discovery → expect Nigerian-market competitors classified
   direct/regional, each with market, relevance explanation, evidence status and
   confidence; scores labelled as AI qualitative estimates.
3. Optional: confirm/correct market context via `PATCH /api/projects/141/analysis/context`.
