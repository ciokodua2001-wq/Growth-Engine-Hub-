-- Competitor evidence integrity: record why a candidate was (or was not)
-- verified, and which URL it was corrected from.
ALTER TABLE competitors ADD COLUMN IF NOT EXISTS verification_reason text;
ALTER TABLE competitors ADD COLUMN IF NOT EXISTS corrected_from text;
ALTER TABLE competitors ADD COLUMN IF NOT EXISTS verified_at timestamptz;
