-- SEO publication traceability. Generated content is segmented from published
-- and verified content: a URL recorded by the customer is 'published', and only
-- a successful live check promotes it to 'verified'.
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS publication_status text NOT NULL DEFAULT 'draft';
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS destination text;
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS published_url text;
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS verification_note text;
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS index_status text NOT NULL DEFAULT 'unknown';
ALTER TABLE seo_blog_posts ADD COLUMN IF NOT EXISTS index_checked_at timestamptz;

ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS publication_status text NOT NULL DEFAULT 'draft';
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS destination text;
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS published_url text;
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS verification_note text;
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS index_status text NOT NULL DEFAULT 'unknown';
ALTER TABLE seo_comparison_pages ADD COLUMN IF NOT EXISTS index_checked_at timestamptz;
