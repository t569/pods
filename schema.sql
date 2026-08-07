-- One DO == one pod, so `pod` is a single row (rowid 1) and nothing carries a pod_id.
-- `locked` is the group setting: only admins may send.
CREATE TABLE IF NOT EXISTS pod (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  locked     INTEGER NOT NULL DEFAULT 0
);

-- The first person through the door is the pod's admin, the way the person who opens
-- a group chat is its admin. `kicked` retires an identity; the cookie stops resolving.
CREATE TABLE IF NOT EXISTS users (
  id       TEXT PRIMARY KEY,
  alias    TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  kicked   INTEGER NOT NULL DEFAULT 0
);

-- type 'chat' is what someone typed, 'system' is what the pod says about them,
-- 'poll' means `content` is the polls.id to render in this slot, 'file' means
-- `content` is the filename and the bytes are one row over.
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT    NOT NULL REFERENCES users(id),
  content    TEXT    NOT NULL,
  type       TEXT    NOT NULL DEFAULT 'chat',
  created_at INTEGER NOT NULL
);

-- Attachments live in the pod's own database, so the nuke takes them with everything
-- else and no second store has to be remembered. Kept out of the messages table so
-- rendering history never drags a megabyte of bytes through memory per line.
CREATE TABLE IF NOT EXISTS files (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id),
  mime       TEXT    NOT NULL,
  size       INTEGER NOT NULL,
  bytes      BLOB    NOT NULL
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
