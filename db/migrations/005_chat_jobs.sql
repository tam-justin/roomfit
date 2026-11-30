-- Chat turns run as background jobs (same queue as product lookups). Job state lives only in rows
-- (chat_messages, product_lookups), never in the queue: POST /rooms/{id}/chat stores the user's message and a
-- running assistant turn (result `running`, base_version = the layout version the user saw) BEFORE it starts the
-- job, and the job fills the turn in. `updated_at` is bumped by the worker as it progresses and when it finishes.
-- `reply_to` links an assistant turn to the user message it answers (the job reads the request text from there).
-- `details` holds the parts of a reply the web needs besides the text (fit candidates, refusal reasons, the
-- stale-version marker).
ALTER TABLE chat_messages ADD COLUMN reply_to bigint REFERENCES chat_messages(id) ON DELETE CASCADE;
ALTER TABLE chat_messages ADD COLUMN details jsonb;
ALTER TABLE chat_messages ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE chat_messages DROP CONSTRAINT chat_messages_result_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_result_check
  CHECK (result IN ('applied', 'refused', 'clarify', 'preview', 'answer', 'error', 'lookup', 'running'));

-- The sweeper looks for running turns by age.
CREATE INDEX chat_messages_running_idx ON chat_messages (created_at) WHERE result = 'running';
