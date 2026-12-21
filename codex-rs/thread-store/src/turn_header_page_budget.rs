//! Keeps metadata-only turn pages small enough to share one JSON-RPC response.

// Leave headroom below the native transport's 128 MiB message limit.
const TURN_HEADER_PAGE_BYTES: usize = 8 * 1024 * 1024;

// Fixed fields, timestamps, page metadata and the RPC envelope.
const HEADER_OVERHEAD: usize = 1024;

/// Accounts for empty-item turn rows and the two page cursors in compact JSON.
#[derive(Clone, Copy)]
pub struct TurnHeaderPageBudget {
    remaining: usize,
    first: bool,
}

impl Default for TurnHeaderPageBudget {
    fn default() -> Self {
        Self {
            remaining: TURN_HEADER_PAGE_BYTES - HEADER_OVERHEAD,
            first: true,
        }
    }
}

impl TurnHeaderPageBudget {
    /// Keeps at least one complete row so that even an oversized turn makes progress.
    /// `error_bytes` is the length of the serialized error object, if present.
    pub fn admit(
        &mut self,
        id: &str,
        client_id: Option<&str>,
        root_id: Option<&str>,
        error_bytes: usize,
    ) -> bool {
        // A legacy ID also appears inside a JSON cursor encoded as an outer JSON string.
        // Allow six bytes per ID byte in the row and seven for the doubly escaped cursor.
        let bytes = id
            .len()
            .saturating_mul(13)
            .saturating_add(client_id.unwrap_or_default().len().saturating_mul(6))
            .saturating_add(root_id.unwrap_or_default().len().saturating_mul(6))
            .saturating_add(error_bytes)
            .saturating_add(HEADER_OVERHEAD);
        if !self.first && bytes > self.remaining {
            return false;
        }
        self.remaining = self.remaining.saturating_sub(bytes);
        self.first = false;
        true
    }
}
