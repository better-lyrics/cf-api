-- Invalidations partners must get no matter how long it takes (Spicy lyrics, which partners may not keep
-- past 30 days from our fetch). Other invalidations are dropped after a day of failed callbacks.
ALTER TABLE partner_invalidations ADD COLUMN until_delivered INTEGER NOT NULL DEFAULT 0;
