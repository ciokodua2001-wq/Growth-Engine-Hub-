-- 0028: one wallet per billing account + durable renewal intent.
DO $$
BEGIN
  DELETE FROM video_wallets a
  USING video_wallets b
  WHERE a.user_id = b.user_id AND a.id > b.id;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS video_wallets_user_id_unique ON video_wallets (user_id);

-- Renewal intents are persisted BEFORE entitlement writes so a rolled-back
-- transaction can never destroy the only recovery record.
ALTER TABLE subscription_renewal_fulfillments
  ADD COLUMN IF NOT EXISTS intent_persisted_at timestamptz;
