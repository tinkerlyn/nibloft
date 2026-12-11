-- Online sharing uses the S06 receipt store. Index only sharing rows for the per-account quota.
CREATE INDEX mobile_command_receipts_sharing_quota ON mobile_command_receipts(user_id, issued_at)
WHERE command_id GLOB 'sharing:*';
