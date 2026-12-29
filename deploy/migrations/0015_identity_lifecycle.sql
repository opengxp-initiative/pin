-- Identity lifecycle: deprovisioning, IdP logout and session lifetimes. No record is rewritten; only indexes change.

-- Revoking everything one person holds (credentials, delegations, grants, step-up tickets) is one indexed lookup.
CREATE INDEX IF NOT EXISTS records_owner ON records(workspace, kind, (data->>'actorId'));
-- A back-channel logout names one IdP login by subject or by session id (`sid`).
CREATE INDEX IF NOT EXISTS records_session_login ON records(workspace, (data->>'provider'), (data->>'sub'))
  WHERE kind='credential';
CREATE INDEX IF NOT EXISTS records_session_sid ON records(workspace, (data->>'sid'))
  WHERE kind='credential' AND data ? 'sid';
-- SCIM `userName` is unique per workspace among provisioned users that were not deleted, whatever the race.
CREATE UNIQUE INDEX IF NOT EXISTS records_scim_username ON records(workspace, lower(data->>'userName'))
  WHERE kind='user' AND data ? 'userName' AND coalesce(data->>'scimDeleted', 'false') <> 'true';
