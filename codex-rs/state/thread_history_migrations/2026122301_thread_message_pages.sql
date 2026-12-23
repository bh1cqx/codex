CREATE INDEX idx_thread_items_message_page
    ON thread_items(thread_id, rollout_ordinal)
    WHERE item_type IN ('userMessage', 'agentMessage', '');
