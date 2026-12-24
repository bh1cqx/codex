-- Older saved agents may have their parent in session metadata without a spawn edge.
ALTER TABLE threads ADD COLUMN spawn_source_parent_id TEXT GENERATED ALWAYS AS (
    CASE WHEN json_valid(source)
         THEN lower(json_extract(source, '$.subagent.thread_spawn.parent_thread_id'))
    END
) VIRTUAL;

CREATE INDEX idx_threads_spawn_source_parent ON threads(spawn_source_parent_id)
    WHERE spawn_source_parent_id IS NOT NULL;
