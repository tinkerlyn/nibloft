CREATE TABLE `team_approval_receipts` (
	`approval_id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`writer_id` text NOT NULL,
	`reference_hash` text NOT NULL,
	`request_hash` text NOT NULL,
	`incarnation` text NOT NULL,
	`approved_at` integer NOT NULL,
	`ended_at` integer,
	`end_reason` text,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "team_approval_receipts_end" CHECK(("team_approval_receipts"."ended_at" IS NULL) = ("team_approval_receipts"."end_reason" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_approval_receipts_reference_idx` ON `team_approval_receipts` (`team_id`,`writer_id`,`reference_hash`);
--> statement-breakpoint
-- The routes note why an unused approval ends before they remove it. This covers every other removal, such as switching
-- approvals off, so that a receipt never stays open for an approval that is gone.
CREATE TRIGGER team_approval_receipt_ended AFTER DELETE ON team_member_approvals WHEN OLD.activated_at IS NULL BEGIN
  UPDATE team_approval_receipts SET ended_at = CAST(unixepoch('subsec') * 1000 AS integer), end_reason = 'ended'
  WHERE approval_id = OLD.id AND ended_at IS NULL;
END;
--> statement-breakpoint
-- A restored copy doesn't know what was approved after it was made, but it has the team revisions of that time. New ones
-- make every If-Match from before the restore stale, so a late retry can't approve the same request a second time.
CREATE TRIGGER team_revisions_restored AFTER UPDATE OF incarnation ON sync_instance WHEN NEW.incarnation IS NOT OLD.incarnation BEGIN
  UPDATE team_revisions SET revision = lower(hex(randomblob(16)));
END;
