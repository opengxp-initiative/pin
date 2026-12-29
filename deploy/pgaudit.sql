-- Audit the database owner (migrations and administration) with pgaudit. Run it as that owner, once per database,
-- after the server runs with shared_preload_libraries=pgaudit (deploy/compose.yml). Idempotent.
-- Not a migration on purpose: development and test databases run without pgaudit, and the setting is per server.
-- The runtime role is not audited here: its writes go through the application and the Trail. Bound parameters are
-- not logged (pgaudit.log_parameter stays off), so routine values do not reach the server log; literal values typed
-- into an owner session do, which is the point of this log.
DO $$
BEGIN
  IF current_setting('shared_preload_libraries') NOT LIKE '%pgaudit%' THEN
    RAISE NOTICE 'pgaudit is not preloaded on this server; audit logging stays off';
    RETURN;
  END IF;
  CREATE EXTENSION IF NOT EXISTS pgaudit;
  EXECUTE format('ALTER ROLE %I SET pgaudit.log = %L', current_user, 'ddl, role, write, misc_set');
  EXECUTE format('ALTER ROLE %I SET pgaudit.log_catalog = off', current_user);
  EXECUTE format('ALTER ROLE %I SET pgaudit.log_relation = on', current_user);
  -- A superuser session can silently switch pgaudit off with SET pgaudit.log; pgaudit does not log that statement.
  -- Core statement logging records it (and pgaudit's misc_set records an attempt to switch core logging off),
  -- so whichever goes first is logged. Owner sessions are rare, so logging all of them stays small.
  EXECUTE format('ALTER ROLE %I SET log_statement = %L', current_user, 'all');
  RAISE NOTICE 'pgaudit enabled for role %', current_user;
END $$;
