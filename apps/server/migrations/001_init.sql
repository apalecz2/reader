-- The library, per owner. Times are epoch milliseconds (bigint), as in packages/shared.
-- Blobs (book files, attached files, recording segments) live in the blob store (blobs.ts), keyed
-- under the owner's id; these tables index them.

CREATE TABLE reader.users (
  id           uuid PRIMARY KEY,              -- Supabase's auth user id; a fixed id when self-hosted
  created_at   bigint NOT NULL,
  storage_used bigint NOT NULL DEFAULT 0      -- bytes in the blob store, kept with every write
);

-- What an account may use beyond the basics; no row = not allowed (granted by hand: docs/cloud-plan.md)
CREATE TABLE reader.entitlements (
  user_id    uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  feature    text NOT NULL,                   -- 'cloud_files' (store book files), 'storage' (quota), 'cloud_render'
  quota      bigint,                          -- bytes for storage; null = unlimited
  expires_at bigint,                          -- null = no end
  PRIMARY KEY (user_id, feature)
);

-- A user's stored files by hash: one object per (owner, hash), shared by their documents and companions
CREATE TABLE reader.blobs (
  owner_id uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  sha256   text NOT NULL,
  size     bigint NOT NULL,
  at       bigint NOT NULL,
  PRIMARY KEY (owner_id, sha256)
);

CREATE TABLE reader.documents (
  id        text PRIMARY KEY,
  owner_id  uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  sha256    text NOT NULL,                    -- the file's identity; the file may be only on the owner's devices
  name text NOT NULL, size bigint NOT NULL, kind text NOT NULL,
  title text NOT NULL, author text NOT NULL DEFAULT '', words integer NOT NULL,
  toc json NOT NULL DEFAULT '[]', cover text,
  added_at bigint NOT NULL, last_opened bigint NOT NULL, finished_at bigint,
  pos_index integer, pos_at bigint,
  last_cleanup_id text, last_recording_id text,
  UNIQUE (owner_id, sha256)
);
CREATE INDEX documents_owner ON reader.documents (owner_id, last_opened DESC);

-- map is json, not jsonb: stored as sent (a few MB for a long book), never queried inside
CREATE TABLE reader.cleanups (
  id          text PRIMARY KEY,
  owner_id    uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES reader.documents ON DELETE CASCADE,
  name text NOT NULL, origin text NOT NULL,
  created_at bigint NOT NULL, updated_at bigint NOT NULL,
  rev integer NOT NULL DEFAULT 1, marks integer NOT NULL DEFAULT 0,
  map json
);
CREATE INDEX cleanups_doc ON reader.cleanups (document_id);
CREATE INDEX cleanups_owner ON reader.cleanups (owner_id);

CREATE TABLE reader.companions (
  id          text PRIMARY KEY,
  owner_id    uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES reader.documents ON DELETE CASCADE,
  kind text NOT NULL, title text NOT NULL, body text NOT NULL DEFAULT '',
  sha256 text, file_kind text, scope json,
  created_at bigint NOT NULL, updated_at bigint NOT NULL, rev integer NOT NULL DEFAULT 1
);
CREATE INDEX companions_doc ON reader.companions (document_id);
CREATE INDEX companions_owner ON reader.companions (owner_id);

-- stored / bytes: segments held, kept with each segment write (no COUNT over segments per request)
CREATE TABLE reader.recordings (
  id          text PRIMARY KEY,
  owner_id    uuid NOT NULL REFERENCES reader.users ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES reader.documents ON DELETE CASCADE,
  cleanup_id  text REFERENCES reader.cleanups ON DELETE CASCADE,
  voice text NOT NULL, ks double precision NOT NULL, format text NOT NULL,
  created_at bigint NOT NULL, updated_at bigint NOT NULL,
  stored integer NOT NULL DEFAULT 0, bytes bigint NOT NULL DEFAULT 0,
  meta json
);
CREATE INDEX recordings_doc ON reader.recordings (document_id);
CREATE INDEX recordings_owner ON reader.recordings (owner_id);
CREATE INDEX recordings_cleanup ON reader.recordings (cleanup_id);

CREATE TABLE reader.segments (
  recording_id text NOT NULL REFERENCES reader.recordings ON DELETE CASCADE,
  key  text NOT NULL,
  size integer NOT NULL,
  PRIMARY KEY (recording_id, key)
);

-- Blob keys or prefixes (ending in /) to delete: written in the same transaction as the rows they
-- belonged to, drained by the sweeper (sweeper.ts), so a crash between the two loses nothing.
CREATE TABLE reader.blob_deletions (
  id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key text NOT NULL,
  at  bigint NOT NULL,
  tries integer NOT NULL DEFAULT 0
);

-- Settings that follow the user between devices
CREATE TABLE reader.settings (
  user_id    uuid PRIMARY KEY REFERENCES reader.users ON DELETE CASCADE,
  settings   json NOT NULL,
  updated_at bigint NOT NULL
);

-- On Supabase: the reader schema isn't exposed through the Data API, and RLS with no policies
-- refuses the anon and authenticated roles anyway. The API's own connection owns the tables.
ALTER TABLE reader.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.cleanups ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.companions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.recordings ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.blob_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reader.settings ENABLE ROW LEVEL SECURITY;
