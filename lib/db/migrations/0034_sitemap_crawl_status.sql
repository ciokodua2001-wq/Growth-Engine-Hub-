ALTER TABLE seo_sitemaps ADD COLUMN IF NOT EXISTS crawl_status text NOT NULL DEFAULT 'complete';
