-- Devices keep the browser's order of open tasks: page by page, the most recently changed page first.
-- Any save of a page with open tasks can move them, so it invalidates the personal fast path.
-- Only a full list, where the save can change which 2,000 tasks are listed, also advances the wake clock.
DROP TRIGGER mobile_personal_clock_task_order;
CREATE TRIGGER mobile_personal_clock_task_order AFTER UPDATE OF updated_at ON pages
WHEN NEW.updated_at IS NOT OLD.updated_at
  AND EXISTS (SELECT 1 FROM page_tasks WHERE page_id = NEW.id AND checked = 0)
BEGIN
  UPDATE mobile_personal_clock SET
    seq = seq + EXISTS (SELECT 1 FROM page_tasks WHERE checked = 0 LIMIT 1 OFFSET 2000),
    replica_seq = replica_seq + 1
  WHERE id = 1;
END;
