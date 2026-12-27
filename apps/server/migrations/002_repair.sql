-- Repairs what version 1 could store wrongly. The UPDATEs are safe to run again.

-- the postgres.js driver encoded JSON twice: a JSON string holding the JSON
UPDATE reader.documents  SET toc = (toc #>> '{}')::json           WHERE json_typeof(toc) = 'string';
UPDATE reader.cleanups   SET map = (map #>> '{}')::json           WHERE json_typeof(map) = 'string';
UPDATE reader.companions SET scope = (scope #>> '{}')::json       WHERE json_typeof(scope) = 'string';
UPDATE reader.recordings SET meta = (meta #>> '{}')::json         WHERE json_typeof(meta) = 'string';
UPDATE reader.settings   SET settings = (settings #>> '{}')::json WHERE json_typeof(settings) = 'string';

-- a device with its clock ahead saved times in the future, which nothing newer could replace
UPDATE reader.documents SET pos_at = LEAST(pos_at, (extract(epoch FROM now()) * 1000)::bigint),
  last_opened = LEAST(last_opened, (extract(epoch FROM now()) * 1000)::bigint)
  WHERE GREATEST(pos_at, last_opened) > extract(epoch FROM now()) * 1000;

-- one recording per clean-up and voice settings: of duplicates keep the fullest (the rest is audio
-- that can be made again)
CREATE TEMP TABLE dup ON COMMIT DROP AS
  SELECT id, owner_id, bytes, keep FROM (
    SELECT id, owner_id, bytes, first_value(id) OVER (
      PARTITION BY document_id, cleanup_id, voice, ks, format ORDER BY stored DESC, created_at, id) AS keep
    FROM reader.recordings) r
  WHERE id <> keep;
UPDATE reader.documents d SET last_recording_id = dup.keep FROM dup WHERE d.last_recording_id = dup.id;
UPDATE reader.users u SET storage_used = GREATEST(0, storage_used - s.bytes)
  FROM (SELECT owner_id, sum(bytes) AS bytes FROM dup GROUP BY owner_id) s WHERE u.id = s.owner_id;
INSERT INTO reader.blob_deletions (key, at)
  SELECT owner_id || '/rec/' || id || '/', (extract(epoch FROM now()) * 1000)::bigint FROM dup;
DELETE FROM reader.recordings WHERE id IN (SELECT id FROM dup);

CREATE UNIQUE INDEX recordings_same ON reader.recordings (document_id, cleanup_id, voice, ks, format) NULLS NOT DISTINCT;
