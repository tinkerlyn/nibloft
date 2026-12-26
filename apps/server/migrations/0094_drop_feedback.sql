-- The feedback page was removed before any release had it. Notifications go before the webhook events they reference.
DROP TABLE `feedback_attachments`;--> statement-breakpoint
DROP TABLE `feedback_follows`;--> statement-breakpoint
DROP TABLE `feedback_notifications`;--> statement-breakpoint
DROP TABLE `feedback_operations`;--> statement-breakpoint
DROP TABLE `feedback_preferences`;--> statement-breakpoint
DROP TABLE `feedback_submissions`;--> statement-breakpoint
DROP TABLE `feedback_webhook_events`;