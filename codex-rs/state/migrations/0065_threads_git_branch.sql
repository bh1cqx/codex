CREATE INDEX idx_threads_git_branch_updated_at_ms
    ON threads(git_branch, archived, updated_at_ms DESC, id DESC)
    WHERE git_branch IS NOT NULL;
