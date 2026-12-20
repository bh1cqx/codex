CREATE INDEX idx_thread_items_review_mode ON thread_items(thread_id)
WHERE item_type IN ('enteredReviewMode', 'exitedReviewMode', '');
