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

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT    NOT NULL REFERENCES users(id),
  content    TEXT    NOT NULL,
  type       TEXT    NOT NULL DEFAULT 'chat',
  created_at INTEGER NOT NULL
);
