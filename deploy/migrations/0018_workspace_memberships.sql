-- Membership in several workspaces of one tenant. No record is rewritten; only indexes are added.

-- A person's memberships are user records in other workspaces naming the person; listing them is one lookup.
CREATE INDEX IF NOT EXISTS records_person ON records(tenant, (data->>'personId')) WHERE kind='user';
-- An IdP back-channel logout also ends sessions that switched away from the workspace where the person signed in.
CREATE INDEX IF NOT EXISTS records_session_origin
  ON records(tenant, (coalesce(data->>'signedInWorkspace', workspace)), (data->>'provider'))
  WHERE kind='credential';
