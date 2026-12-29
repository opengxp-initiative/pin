-- One account per email address in a workspace, compared as the application compares it (email-address.ts):
-- NFKC, then lower case. SCIM adoption and SSO linking by email rely on it.
-- Existing data must not stop a deploy: when duplicates exist, they are recorded in pin_migration_findings and
-- raised as a WARNING, and the index is not created. The application refuses new duplicates either way; once an
-- administrator has resolved the listed accounts, a later migration creates the index.
CREATE TABLE IF NOT EXISTS pin_migration_findings (
  migration text NOT NULL,
  finding jsonb NOT NULL,
  found_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE duplicates jsonb;
BEGIN
  SELECT jsonb_agg(jsonb_build_object('workspace', workspace, 'email', email, 'users', users)) INTO duplicates
    FROM (
      SELECT workspace, lower(normalize(data->>'email', NFKC)) AS email, jsonb_agg(id ORDER BY id) AS users
        FROM records
       WHERE kind = 'user' AND coalesce(data->>'email', '') <> '' AND (data->>'scimDeleted') IS DISTINCT FROM 'true'
       GROUP BY 1, 2
      HAVING count(*) > 1
    ) found;
  IF duplicates IS NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS records_user_email
      ON records (workspace, lower(normalize(data->>'email', NFKC)))
      WHERE kind = 'user' AND coalesce(data->>'email', '') <> '' AND (data->>'scimDeleted') IS DISTINCT FROM 'true';
  ELSE
    INSERT INTO pin_migration_findings (migration, finding)
      VALUES ('0022_user_email_unique', jsonb_build_object('duplicateEmails', duplicates));
    RAISE WARNING 'records_user_email not created: % workspace email(s) are used by more than one account; see pin_migration_findings',
      jsonb_array_length(duplicates);
  END IF;
END $$;
