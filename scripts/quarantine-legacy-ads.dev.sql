-- Run against DEV only after verifying the affected accounts and usage.
-- Preserve the original creative and its immutable generation log; change visibility only.
BEGIN;
WITH templates(headline,description,cta,type,hook,conversion) AS (VALUES
('Paste Your URL. Get Your Marketing Team.','AI analyzes your business, generates content, creates videos, and launches campaigns automatically. Replace your marketing agency.','Start Free Analysis','image',89,84),
('Your Competitors Are Using AI. Are You?','GrowthForge AI creates 9 videos, 30 social posts, email sequences, and full ad campaigns from just your website URL. Try free.','Try It Free','image',82,79),
('Stop Paying $10K/Month for Marketing Agencies','AI-powered marketing platform. Competitive analysis, content creation, video production, campaign management - all automated.','See Pricing','video',91,87),
('5 Minutes to Your Full Marketing Department','Enter your website URL. Our AI builds your business intelligence, competitor analysis, content strategy, and campaign plan instantly.','Get Started Free','image',85,81)
), confirmed AS (
 SELECT a.id FROM ad_creatives a JOIN templates t
 ON (a.headline,a.description,a.cta,a.type,a.hook_strength,a.conversion_potential)
  = (t.headline,t.description,t.cta,t.type,t.hook,t.conversion)
 JOIN projects p ON p.id=a.project_id
 WHERE a.id BETWEEN 4 AND 15 AND a.project_id IN (121,134) AND a.status='draft' AND a.image_url IS NULL
 AND EXISTS (SELECT 1 FROM content_integrity_log l WHERE l.project_id=a.project_id AND l.user_id=p.owner_id
  AND l.content_type='ad_creatives' AND l.content_id=a.id::text AND l.summary=a.platform||' ad: '||a.headline
  AND l.generated_at BETWEEN a.created_at AND a.created_at + interval '1 minute'
  AND l.content_hash=encode(sha256(convert_to('{"platform":'||to_json(a.platform)::text||',"headline":'||to_json(a.headline)::text||',"description":'||to_json(a.description)::text||',"cta":'||to_json(a.cta)::text||'}','UTF8')),'hex'))
)
UPDATE ad_creatives a SET status='quarantined_placeholder' FROM confirmed c WHERE a.id=c.id RETURNING a.id,a.project_id;
COMMIT;
