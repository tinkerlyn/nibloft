-- Who reads a row can follow the row its access column points to (0098). The pages below such a row come and go with that,
-- in the catalog and the library links of an iPad, so each change of it leaves an entry in the journal. Changes nothing that
-- is stored: without an access column none of these triggers writes anything.

-- One entry with the row and the project it entered or left, for those with a share of that project itself
-- (changes/relevance.ts). Only for rows that the catalog can tell something of. Kinds of their own, here and for the library
-- links: a page's would also reach those who have the list of projects, or a page below one, but none of its rows.
CREATE TRIGGER mobile_catalog_row_scope_insert AFTER INSERT ON row_scopes
WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = NEW.row_id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = NEW.row_id)
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, parent_id) VALUES ('project_row', NEW.row_id, NEW.scope_row_id);
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes SELECT 'project', NEW.scope_row_id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

-- Also of a row whose last subpage went before it did: who read that one then is found through the project left now.
CREATE TRIGGER mobile_catalog_row_scope_delete AFTER DELETE ON row_scopes
WHEN EXISTS (SELECT 1 FROM pages WHERE parent_id = OLD.row_id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_row_references WHERE page_id = OLD.row_id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_changes WHERE parent_id = OLD.row_id)
  OR EXISTS (SELECT 1 FROM mobile_catalog_changes WHERE previous_parent_id = OLD.row_id AND entity IN ('page_move', 'page_delete'))
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id, parent_id) VALUES ('project_row', OLD.row_id, OLD.scope_row_id);
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes SELECT 'project', OLD.scope_row_id, seq FROM mobile_library_link_access WHERE id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

-- The setting itself: everybody with one of the projects gets a part of the database, or loses it. Library links are only
-- between pages below rows here, and those rows come and go with it, above.
CREATE TRIGGER mobile_catalog_access_column_insert AFTER INSERT ON access_columns
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('project_setting', NEW.scope_database_id);
END;

CREATE TRIGGER mobile_catalog_access_column_delete AFTER DELETE ON access_columns
BEGIN
  INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('project_setting', OLD.scope_database_id);
END;

-- A page made or put below such a row: the reach of a reader of its project doesn't hold the row, so its own scope is not enough.
CREATE TRIGGER mobile_library_link_below_row_insert AFTER INSERT ON pages
WHEN NEW.kind <> 'row' AND EXISTS (SELECT 1 FROM row_scopes WHERE row_id = NEW.parent_id)
BEGIN
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes
    SELECT 'project', s.scope_row_id, a.seq FROM row_scopes s CROSS JOIN mobile_library_link_access a WHERE s.row_id = NEW.parent_id AND a.id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;

CREATE TRIGGER mobile_library_link_below_row_move AFTER UPDATE OF parent_id ON pages
WHEN NEW.kind <> 'row' AND NEW.parent_id IS NOT OLD.parent_id AND EXISTS (SELECT 1 FROM row_scopes WHERE row_id = NEW.parent_id)
BEGIN
  UPDATE mobile_library_link_access SET seq = seq + 1;
  INSERT INTO mobile_library_link_scopes
    SELECT 'project', s.scope_row_id, a.seq FROM row_scopes s CROSS JOIN mobile_library_link_access a WHERE s.row_id = NEW.parent_id AND a.id = 1
    ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq;
END;
