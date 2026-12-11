-- Exact task revisions no longer use the task-specific ordering clock.
DROP TRIGGER mobile_personal_task_observed;
DROP TRIGGER mobile_personal_task_checked;
DROP TABLE mobile_personal_task_clocks;
DELETE FROM mobile_personal_field_orders WHERE substr(target, 1, 10) = 'task:task:';

CREATE TABLE mobile_personal_task_lines (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  identity TEXT NOT NULL,
  PRIMARY KEY (page_id, position)
) WITHOUT ROWID;

CREATE TRIGGER mobile_personal_task_line_insert AFTER INSERT ON mobile_personal_task_lines BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_task_line_update AFTER UPDATE OF identity ON mobile_personal_task_lines BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;
CREATE TRIGGER mobile_personal_task_line_delete AFTER DELETE ON mobile_personal_task_lines BEGIN
  UPDATE mobile_personal_clock SET seq = seq + 1, replica_seq = replica_seq + 1 WHERE id = 1;
END;

-- Populate the line identity from the existing Yjs state at the next task index refresh.
INSERT OR IGNORE INTO page_tasks_stale (page_id)
SELECT DISTINCT page_id FROM page_tasks;
