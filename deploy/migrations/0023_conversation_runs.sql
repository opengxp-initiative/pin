-- Thread history, idle expiry and the last completed turn share this lookup.
CREATE INDEX IF NOT EXISTS records_conversation_runs
  ON records (workspace, (data->>'conversationId'), (data->>'createdAt') DESC, id DESC)
  WHERE kind='run';
