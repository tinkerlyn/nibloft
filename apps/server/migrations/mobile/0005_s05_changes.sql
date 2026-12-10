-- Read the restore generation and the catalog journal boundaries in the same SQLite snapshot.
CREATE VIEW mobile_catalog_clock AS
SELECT incarnation,
  CAST(coalesce((SELECT max(seq) FROM mobile_catalog_changes), 0) AS TEXT) AS seq,
  CAST(coalesce((SELECT min(seq) - 1 FROM mobile_catalog_changes), 0) AS TEXT) AS floor
FROM sync_instance WHERE id = 1;
