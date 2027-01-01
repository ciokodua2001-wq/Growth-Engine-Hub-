-- Versioned post-processing recipe for a finished commercial.
--
-- The recipe is the single source of truth for which enhancements a user asked
-- for (watermark logo, burned captions, branded end card). Every export is
-- recomposed from this recipe onto the pristine render in one canonical order,
-- so applying an end card can no longer discard a logo or captions that were
-- applied earlier - regardless of the order the user applied them in.
ALTER TABLE videos ADD COLUMN IF NOT EXISTS post_enhancements jsonb;
ALTER TABLE videos ADD COLUMN IF NOT EXISTS post_enhancements_version integer NOT NULL DEFAULT 0;
