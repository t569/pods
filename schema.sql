-- One DO == one pod, so `pod` is a single row (rowid 1) and nothing carries a pod_id.
CREATE TABLE IF NOT EXISTS pod (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id    TEXT PRIMARY KEY,
  alias TEXT NOT NULL
);

-- type 'chat' is what someone typed, 'system' is what the pod says about them,
-- 'poll' means `content` is the polls.id to render in this slot.
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT    NOT NULL REFERENCES users(id),
  content    TEXT    NOT NULL,
  type       TEXT    NOT NULL DEFAULT 'chat',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS polls (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  options  TEXT NOT NULL -- JSON array of labels; the index is the vote value
);

-- One vote per person per poll: the primary key makes changing your mind an upsert
-- instead of a second ballot.
CREATE TABLE IF NOT EXISTS votes (
  poll_id INTEGER NOT NULL REFERENCES polls(id),
  user_id TEXT    NOT NULL REFERENCES users(id),
  choice  INTEGER NOT NULL,
  PRIMARY KEY (poll_id, user_id)
);
