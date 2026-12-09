CREATE INDEX `surface_items_live_text` ON `surface_items` (`head`,`scope`) WHERE deleted_at IS NULL AND type IN ('text', 'sticky');
--> statement-breakpoint
-- 0063 named this trigger surface_head_matches_pageBEFORE (a missing space). Same check, the documented name.
DROP TRIGGER IF EXISTS surface_head_matches_pageBEFORE;
--> statement-breakpoint
CREATE TRIGGER surface_head_matches_page BEFORE INSERT ON surface_heads
WHEN NOT EXISTS (
  SELECT 1 FROM pages
  WHERE id = NEW.page_id AND kind IN ('page', 'row') AND page_type = NEW.page_type
)
BEGIN
  SELECT RAISE(ABORT, 'invalid_surface_head');
END;
