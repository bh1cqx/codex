-- Older writers only recorded the client ID in the payload before a drain.
ALTER TABLE queued_items ADD COLUMN pending_client_id TEXT GENERATED ALWAYS AS (
    COALESCE(restart_client_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.UserInput.client_id') END)
) VIRTUAL;

CREATE INDEX queued_items_pending_client_idx ON queued_items(thread_id, pending_client_id)
    WHERE pending_client_id IS NOT NULL;
