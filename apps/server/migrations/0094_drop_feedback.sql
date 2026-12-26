-- The feedback page was removed before any release had it. Notifications go before the webhook events they reference.
-- SQLite leaves dropped rows readable in the file. Overwrite the reports and screenshots with zeros, for these drops only.
PRAGMA secure_delete = ON;--> statement-breakpoint
DROP TABLE `feedback_attachments`;--> statement-breakpoint
DROP TABLE `feedback_follows`;--> statement-breakpoint
DROP TABLE `feedback_notifications`;--> statement-breakpoint
DROP TABLE `feedback_operations`;--> statement-breakpoint
DROP TABLE `feedback_preferences`;--> statement-breakpoint
DROP TABLE `feedback_submissions`;--> statement-breakpoint
DROP TABLE `feedback_webhook_events`;--> statement-breakpoint
PRAGMA secure_delete = OFF;
