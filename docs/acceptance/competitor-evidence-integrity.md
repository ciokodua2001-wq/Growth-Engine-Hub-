# Competitor Intelligence - Evidence Integrity Correction (DEV acceptance)

Project: **213 - ng.quantivarian.com** (trial owner)
DEV build: `44b0140` + the `isEvidenceBacked` legacy guard commit
Date of run: 2026-12-31

## Root cause

1. `routes/competitors.ts` asked the discovery model for *finished* competitor
   intelligence (description, strengths, weaknesses, market gaps, three scores)
   in a single call, and only afterwards fetched the candidate website. Nothing
   the model invented was gated on retrieved evidence, so unreachable sites and
   parked domains were stored with confident findings and scores.
2. `competitorVerifier.ts` accepted any HTTP 200 HTML response with a minimum
   length as "verified", with no identity, relevance, parked-page or content
   checks. `learnng.com` was stored as **verified** while its own evidence
   summary literally read "The domain maybe for sale."; `tuteria.co` was used
   instead of the genuine `tuteria.com`.
3. `competitors.tsx` rendered a missing score with `value ?? 0`, so
   "insufficient evidence" was displayed to the customer as a measured **0**.
4. Report synthesis and the project grounding context both consumed every
   competitor row regardless of verification status, so unsupported claims
   propagated into strategy, content and PDFs.

## What changed

* New `competitorVerifier.ts`: SSRF-guarded HTML retrieval plus classification -
  `parked_domain`, `unrelated_redirect`, `insufficient_content`,
  `identity_mismatch`, `off_topic`, `unreachable`, `blocked`, `non_html`,
  `invalid_url`, `verified`, `verified_corrected`. A wrong domain is corrected
  only when the redirect/alternate host itself carries the same brand identity
  **and** passes the relevance check.
* Discovery is two-stage: stage 1 proposes candidates only and is forbidden
  from emitting findings; stage 2 writes the analysis strictly from the
  retrieved evidence and must return `unknown`/`null` where evidence is silent.
* Unverified candidates keep their status, reason and evidence excerpt but
  carry **no** description, strengths, weaknesses, gaps, pricing, class or
  scores.
* Verified-only grounding for strategy/content prompts, report synthesis, the
  report route (refuses to bill when nothing is verifiable) and the PDF.
* Quota is refunded when a run verifies no competitor.
* UI: verification badge, evidence source link, corrected-URL note, verification
  reason, and `Insufficient evidence` instead of a zero score.
* Legacy rows marked `verified` by the old verifier (no verification record)
  are no longer treated as evidence-backed anywhere.

## Live verification of the five customer-flagged candidates

Run with the production verifier against the real web (market corpus =
Quantivarian's Nigerian K-12 e-learning analysis):

| Candidate | URL tested | Result | Final URL | Retrieved words | Reason |
|---|---|---|---|---|---|
| Tuteria | `https://tuteria.co` | **verified_corrected** | `https://v2.tuteria.com/` | 1665 | Verified from live site, 19 market terms matched |
| Learnng | `https://learnng.com` | **insufficient_content** | `https://learnng.com/` | 20 | Too little readable content to support any finding |
| MobiLearning | `https://mobillearning.org` | **unreachable** | - | 0 | Site could not be reached during verification |
| StudyWale | `https://studywale.com` | **insufficient_content** | `https://studywale.com/` | 0 | Too little readable content to support any finding |
| Learnpath | `https://learnpath.ng` | **unreachable** | - | 0 | Site could not be reached during verification |
| uLearn (control) | `https://ulearngo.com` | **verified** | `https://ulearngo.com/` | 897 | Verified from live site, 13 market terms matched |
| Myschool (control) | `https://myschool.ng` | **verified** | `https://myschool.ng/` | 1359 | Verified from live site, 13 market terms matched |

## Project 213 retest after the fix

`POST /api/projects/213/competitors` → 200. Previous fabricated rows
(92-96, including `learnng.com` as "verified" with 68/72/70) are superseded and
no longer returned or grounded.

| id | Competitor | URL | Status | Scores | Findings |
|---|---|---|---|---|---|
| 97 | Ulearngo | https://ulearngo.com/ | verified (897 words, 34 market terms) | 65 / 60 / 70 | evidence-grounded |
| 98 | Protean Learning | https://proteanlearning.com/ | unreachable | null | none |
| 99 | MySchool | https://myschool.ng/ | verified (1374 words, 26 market terms) | 60 / 55 / 75 | evidence-grounded |
| 100 | ExamSmart | https://examsmartng.com/ | unreachable | null | none |

Quota: one discovery (`competitors = 1`) and one report
(`competitor_report = 1`) - the earlier failed attempt was refunded
automatically (`images` untouched at 1/2).

## Report download

`GET /api/projects/213/competitor-report/pdf` → 200 `application/pdf`, 9 897
bytes. Extracted text includes:

* "2 of 4 candidates verified against a live website. Only verified evidence
  supports findings; scores are AI qualitative estimates, and unavailable scores
  are marked 'insufficient evidence'."
* Per-competitor Evidence status, Verification result, Evidence source,
  Evidence retrieved timestamp, Classification, Market served, Competitive
  relevance, Evidence excerpt.
* For unverified candidates: "NOT VERIFIED - no competitive findings, scores or
  claims are reported for this candidate..." plus
  `Hook Strength: insufficient evidence`.

Report artifact: `docs/acceptance/competitor-report-213.pdf`

## Customer-facing screenshot

`docs/acceptance/competitors-213-dev.png` - DEV Competitor Intelligence page for
project 213 (signed in as the project owner) showing "2 verified against a live
website · 2 could not be verified - no findings or scores are reported for those
candidates", the per-card verification badges, evidence URLs and verification
reasons.

## Tests

`artifacts/api-server`: **941 passed, 8 skipped (949)** on the final build.
New coverage in `businessIntelligence.test.ts`: verifier classification matrix
(parked, insufficient content, unrelated redirect, identity mismatch, off-topic,
unreachable, blocked, non-HTML, invalid URL, corrections), evidence-first prompt
contracts (candidate stage may not emit findings, analysis stage must mark
unknown), and the legacy-record guard.
