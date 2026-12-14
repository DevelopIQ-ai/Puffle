export const TRANSCRIPT_HISTORY_MIGRATION = `
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM puffle_data_migrations
     WHERE migration_id = '2026-10-28-transcript-history-catchup'
  ) THEN
    UPDATE console_chats chat SET transcript_recovery_due_at = now()
     WHERE chat.environment IS NOT NULL
       AND chat.run_status IN ('done', 'failed', 'waiting')
       AND (chat.transcript_projection_version IS NULL OR chat.transcript_projection_version = 1)
       AND chat.transcript_recovery_due_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM transcript_turn_projection_revocations revoked
          WHERE revoked.org_id = chat.org_id AND revoked.environment = chat.environment
            AND revoked.source_session_id = chat.session_id
       );
    INSERT INTO puffle_data_migrations (migration_id)
      VALUES ('2026-10-28-transcript-history-catchup');
  END IF;
END $$;
`;
