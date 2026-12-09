CREATE TABLE mobile_instance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  instance_id TEXT NOT NULL CHECK (length(instance_id) = 32 AND instance_id NOT GLOB '*[^0-9a-f]*')
);

INSERT INTO mobile_instance (id, instance_id) VALUES (1, lower(hex(randomblob(16))));
