-- plankit database schema (D1 / SQLite)
--
-- Two tables only. `folders` is just names. `items` is the index: one row per
-- thing you've dumped in. For files, the actual bytes live in R2 — this row
-- only records *where* (file_key / thumb_key) and the metadata to display it.

CREATE TABLE IF NOT EXISTS folders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id     INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  type          TEXT NOT NULL CHECK (type IN ('text', 'file')),
  title         TEXT,            -- optional, user-given name for the item
  text_content  TEXT,            -- set when type = 'text'
  file_key      TEXT,            -- R2 key of the blob, when type = 'file'
  thumb_key     TEXT,            -- R2 key of the thumbnail, if one exists
  filename      TEXT,            -- original filename, when type = 'file'
  mime_type     TEXT,
  size_bytes    INTEGER,
  content_text  TEXT,            -- extracted text of small text-based files, for search
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at    TEXT             -- set when moved to trash; NULL = live
);

-- If upgrading an existing database, add the column once:
--   ALTER TABLE items ADD COLUMN content_text TEXT;

-- Most reads are "give me everything in this folder, newest first".
CREATE INDEX IF NOT EXISTS idx_items_folder
  ON items (folder_id, created_at DESC);

-- Public share links. One row per link; deleting it revokes the link.
CREATE TABLE IF NOT EXISTS shares (
  token       TEXT PRIMARY KEY,
  item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  expires_at  TEXT,            -- NULL = never expires
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_shares_item ON shares (item_id);
