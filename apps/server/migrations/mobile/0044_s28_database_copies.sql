-- The number on the copies of databases that a person's devices get (database/store.ts). Each person has their own: it rises
-- with each copy and each set of changes that one of their devices is sent. Everybody starts above the copies that their
-- devices have already.
CREATE TABLE mobile_database_copies (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
) WITHOUT ROWID;
INSERT INTO mobile_database_copies(user_id, seq)
SELECT users.id, clock.seq FROM users CROSS JOIN mobile_database_clock clock WHERE clock.id = 1;
