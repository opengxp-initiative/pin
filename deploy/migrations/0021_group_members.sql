-- Groups grant duty roles and administration areas. No record is rewritten; only indexes are added.

-- The server reads a person's groups on every authenticated request: one containment lookup on the members array.
CREATE INDEX IF NOT EXISTS records_group_members
  ON records USING gin ((data->'members') jsonb_path_ops) WHERE kind='group';
-- The Groups page and SCIM `displayName eq` filter page groups by name.
CREATE INDEX IF NOT EXISTS records_group_name ON records(workspace, (lower(data->>'name')), id) WHERE kind='group';
