ALTER TABLE queued_items ADD COLUMN restart_client_id TEXT;

CREATE UNIQUE INDEX queued_items_restart_client_idx
    ON queued_items(thread_id, restart_client_id)
    WHERE restart_client_id IS NOT NULL;
