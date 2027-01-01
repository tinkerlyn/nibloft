-- The frame of an item in the list of pages became another one for those who have the item by itself (catalog/rights.ts).
-- No row changed with that, so a device would only get it with the next change of the item. An entry for each item that can
-- be in somebody's list has their lists compared once. Changes nothing else that is stored.
INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, parent_id, structural)
SELECT 'page', p.id, p.workspace_id, p.parent_id, 0
FROM pages p WHERE p.kind = 'row' AND p.id IN (SELECT page_id FROM mobile_catalog_row_references);
