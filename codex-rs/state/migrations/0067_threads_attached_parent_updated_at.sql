DROP INDEX idx_threads_attached_parent;
CREATE INDEX idx_threads_attached_parent
    ON threads(attached_thread_parent_id, archived, updated_at_ms DESC, id DESC)
    WHERE attached_thread_parent_id IS NOT NULL;
