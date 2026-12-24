ALTER TABLE `email_changes` ADD `confirm_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- A link that only confirms the current address ends with that address, or with the account being disabled, whoever does it.
CREATE TRIGGER email_confirmation_ended AFTER UPDATE OF email, disabled ON users
WHEN NEW.email IS NOT OLD.email OR NEW.disabled = 1 BEGIN
  DELETE FROM email_changes WHERE user_id = NEW.id AND confirm_only = 1;
END;
