ALTER TABLE mobile_step_up_flows ADD COLUMN request_route TEXT;
ALTER TABLE mobile_step_up_flows ADD COLUMN request_digest TEXT;
ALTER TABLE mobile_step_up_flows ADD COLUMN request_effect TEXT;
ALTER TABLE mobile_step_up_grants ADD COLUMN request_route TEXT;
ALTER TABLE mobile_step_up_grants ADD COLUMN request_digest TEXT;

CREATE TRIGGER mobile_invalidate_operator_approval
AFTER UPDATE OF role, disabled ON users
WHEN OLD.role = 'admin' AND NOT OLD.disabled AND (NEW.role <> 'admin' OR NEW.disabled)
BEGIN
  DELETE FROM mobile_step_up_grants WHERE user_id = NEW.id AND action_class = 'operator-request';
  DELETE FROM mobile_step_up_flows WHERE user_id = NEW.id AND action_class = 'operator-request';
END;
