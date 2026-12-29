-- The people directory pages through a workspace's users ordered by lower(name), id (keyset). This index serves that
-- order and the name scan without loading every person.
CREATE INDEX IF NOT EXISTS records_user_directory ON records (workspace, (lower(data->>'name')), id) WHERE kind = 'user';
