CREATE TABLE thread_message_previews (
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    PRIMARY KEY (thread_id, turn_id, item_id)
) WITHOUT ROWID;

-- Older writers update only the full item. Its preview then falls back to that row.
CREATE TRIGGER clear_inserted_item_preview AFTER INSERT ON thread_items BEGIN
    DELETE FROM thread_message_previews
    WHERE thread_id = NEW.thread_id AND turn_id = NEW.turn_id AND item_id = NEW.item_id;
END;
CREATE TRIGGER clear_updated_item_preview AFTER UPDATE OF thread_id, turn_id, item_id, item_json ON thread_items BEGIN
    DELETE FROM thread_message_previews
    WHERE (thread_id, turn_id, item_id) = (OLD.thread_id, OLD.turn_id, OLD.item_id)
       OR (thread_id, turn_id, item_id) = (NEW.thread_id, NEW.turn_id, NEW.item_id);
END;
CREATE TRIGGER clear_deleted_item_preview AFTER DELETE ON thread_items BEGIN
    DELETE FROM thread_message_previews
    WHERE thread_id = OLD.thread_id AND turn_id = OLD.turn_id AND item_id = OLD.item_id;
END;
