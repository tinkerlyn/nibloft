-- The old desktop sync marked a push in progress by setting sync_state 'applying' in its own commit, and set it back to
-- NULL afterwards. A server killed in between kept it set, and the next push cleared it. Desktop sync is gone, so
-- nothing would: while it stays set, the triggers stop stamping sync_clock and field_clock, which the iPad's revisions
-- follow. Leave the state a finished push left.
UPDATE `sync_state` SET `value` = NULL WHERE `key` = 'applying' AND `value` IS NOT NULL;
