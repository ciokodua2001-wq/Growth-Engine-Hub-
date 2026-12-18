# GrowthForge - Module Functional Audit

Concise module-by-module inventory. Status reflects source inspection + live-browser reproduction on
`dev.usegrowthforge.com` (project 89) on 2026-12-18. Items marked "verify" are identified but not yet
exercised end-to-end.

## Navigation (verified)

Sidebar groups (project-layout.tsx): Intelligence (Overview/Analysis/Competitors/Strategy/SEO), Content
(Content Engine/Social/Email/Ad Creatives/Commercial Studio), Growth (Campaigns/Calendar/Assets/Analytics),
AI (AI Agent), Workspace (Team/Settings).

| Module | Working | Broken / gap | Missing integration | Duplication | External dep | Minimal correction |
|---|---|---|---|---|---|---|
| Overview | loads project + KPIs | - | - | - | - | none |
| Analysis | business analysis | - | - | - | Gemini/Qwen | none |
| Competitors | competitor research | - | - | - | Gemini/Qwen | none |
| Strategy | marketing strategy | - | - | - | Gemini/Qwen | none |
| SEO Strategy | seo.tsx | verify | - | - | Gemini/Qwen | none |
| Content Engine | structured text gen (content.ts) | verify "save→Asset Library" | content not surfaced in Asset Library | text gen shares generators | Gemini/Qwen fallback (unchanged) | register content rows in Asset Library (Phase C) |
| Social Media | post gen + scheduling | - | posts not in Asset Library | - | Gemini/Qwen | reuse existing social generator |
| Email | email campaign gen + Resend send | - | - | - | Resend | rename label → "Email Marketing" |
| Ad Creatives | ad creative gen | - | - | shares generateAdCreatives w/ Forge | Gemini/Qwen | rename label → "Ad Creatives" (unchanged) |
| Commercial Studio | full video pipeline (MiniMax native audio, captions, branding, splice) | - | - | - | WaveSpeed/MiniMax | rename → "Commercial Video Studio" |
| **Creative Image Studio** | image gen exists inside Content Engine/Ads (Gemini image) | **no dedicated tab/page** | image gen not consolidated into its own module | image gen logic likely in content.ts + integrations-google-genai | Gemini image | add dedicated tab + route reusing existing image client (Phase B) |
| Campaigns | create/list, strategist, performance | - | campaign↔asset reference is weak | - | Meta/Google ads | wire campaign→asset reference (Phase E) |
| Calendar | read-only view of scheduled social/email | not a planning workspace | no manual activity CRUD, no asset attach, no AI weekly/monthly planning | none (reuses social/email scheduledAt) | - | build planning workspace on existing scheduling fields (Phase D) |
| Asset Library | lists `assets` table (uploads/logos) only | **not consolidated** - videos/images/content/posts/scripts/emails absent | historical asset discovery missing; signed-URL expiry | - | object storage | aggregate authoritative tables + signed-URL refresh (Phase C) |
| Analytics | endpoint works (200/304) | **static "Live Data" badge shows even on failure**; error state is generic | external metrics not distinguished from internal activity | - | Meta/Google ads | conditional Live Data + error/empty states + real internal counts (Phase A) |
| Forge AI | agent chat + action execution (competitors/social/email/videos/ads) | **generic "Forge failed to respond"** masks 401/403; static "Online" indicator; "autonomous co-pilot" copy overstates | - | performAgentAction duplicates module generators (intended reuse) | Gemini/Qwen | surface real error, truthful Online state, "AI Assistant" copy (Phase A) |
| Team | invitations/roles/access | verify | - | - | Supabase | verify + enforce boundaries (Phase E) |
| Settings | project settings | verify | - | - | - | none |
| Billing/credits | Stripe + credits + trial | verify (out of scope to change) | - | - | Stripe | none |

## Phase A root causes (verified)

1. **Analytics "Failed to load analytics"** - reproduced in the shared browser: every
   `dev.usegrowthforge.com/api/*` call returns **401** (Supabase session expired), not an analytics-
   specific server error. The endpoint itself returns 200/304 for an authenticated caller and its SQL
   columns all exist. The genuine defect is front-end: the **"Live Data" badge is rendered
   unconditionally** even when the request errored, and there is no distinct error/empty/retry state.
2. **Forge "Forge failed to respond"** - `agent.tsx` maps every `onError` to one static toast, discarding
   the backend's real 401/403 message (e.g. "You've used all 10 trial messages", "requires a paid plan").
   The **"Online" indicator is hard-coded green**, and the header/footer make unsupported autonomy claims.

## Working (protected - no changes planned)

Commercial Studio render + post-production (MiniMax H3 native audio, per-shot, captions, branding),
Gemini image generation, auth/billing/credits/storage/ownership, provider fallback (Gemini/Qwen), all
existing routes and deep links.
