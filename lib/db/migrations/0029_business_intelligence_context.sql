-- 0029: authoritative business intelligence context + evidence-grounded competitors.
-- P0 2026-12-24: competitor discovery produced companies from the wrong market
-- (BYJU'S/Unacademy/Vedantu for a Nigerian K-12 platform) because the analysis
-- had no first-class target-market fields, the extracted website copy was only a
-- 320-char meta description (JSON-LD was stripped), and the competitor prompt
-- asked for "well-known companies" with no geography anchor.
ALTER TABLE business_analysis
  ADD COLUMN IF NOT EXISTS target_markets text,
  ADD COLUMN IF NOT EXISTS operating_locations text,
  ADD COLUMN IF NOT EXISTS languages text,
  ADD COLUMN IF NOT EXISTS currencies text,
  ADD COLUMN IF NOT EXISTS context_assumptions text,
  ADD COLUMN IF NOT EXISTS context_confidence text,
  ADD COLUMN IF NOT EXISTS source_limitations text,
  ADD COLUMN IF NOT EXISTS context_confirmed_at timestamptz;

ALTER TABLE competitors
  ADD COLUMN IF NOT EXISTS market text,
  ADD COLUMN IF NOT EXISTS competitor_class text,
  ADD COLUMN IF NOT EXISTS relevance_explanation text,
  ADD COLUMN IF NOT EXISTS evidence_url text,
  ADD COLUMN IF NOT EXISTS evidence_summary text,
  ADD COLUMN IF NOT EXISTS evidence_status text,
  ADD COLUMN IF NOT EXISTS confidence text,
  ADD COLUMN IF NOT EXISTS score_basis text;
