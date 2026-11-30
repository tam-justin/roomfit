-- Product lookups run in the background (60 s budget; API Gateway caps a request at 29 s):
-- POST /rooms/{id}/product creates one and returns 202, the web polls GET /rooms/{id}/product/{lookupId}.
-- `step` is what the job is doing now (page read, web search, reading pasted text). A lookup started from a chat
-- message points at its pending assistant turn (`chat_message_id`), which the job rewrites with the outcome.
-- The sweeper fails stalled ones and deletes rows past `expires_at` (1 day).
CREATE TABLE product_lookups (
  id              uuid PRIMARY KEY,
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id         uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  input_kind      text NOT NULL CHECK (input_kind IN ('url', 'text')),
  input           text NOT NULL CHECK (length(input) BETWEEN 1 AND 5000),
  state           text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'failed')),
  step            text CHECK (step IN ('page', 'search', 'text')),
  result          jsonb,
  chat_message_id bigint REFERENCES chat_messages(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '1 day'
);
CREATE INDEX product_lookups_user_idx ON product_lookups (user_id, created_at);
CREATE INDEX product_lookups_running_idx ON product_lookups (created_at) WHERE state = 'running';
CREATE INDEX product_lookups_expires_idx ON product_lookups (expires_at);

-- A chat turn waiting for a product lookup.
ALTER TABLE chat_messages DROP CONSTRAINT chat_messages_result_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_result_check
  CHECK (result IN ('applied', 'refused', 'clarify', 'preview', 'answer', 'error', 'lookup'));
