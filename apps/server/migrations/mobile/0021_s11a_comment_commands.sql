-- The existing account keys outlive device sessions. Keep replay data with the key
-- so a delete can still check its page after the comment and thread are gone.
ALTER TABLE mobile_personal_replies ADD COLUMN receipt TEXT CHECK (receipt IS NULL OR json_valid(receipt));

CREATE INDEX mobile_personal_edit_receipts_comment ON mobile_personal_replies(comment_id)
WHERE json_extract(receipt, '$.target.fields.body') IS NOT NULL;

CREATE TRIGGER mobile_personal_comment_order_cleanup AFTER DELETE ON comments BEGIN
  DELETE FROM mobile_personal_field_orders WHERE target = 'comment:' || OLD.id;
  DELETE FROM mobile_personal_replies
  WHERE comment_id = OLD.id AND json_extract(receipt, '$.target.fields.body') IS NOT NULL;
END;
