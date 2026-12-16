//! Classify provider failures without carrying raw RPC errors or resource content.
pub(super) use crate::statusline_provider::resource::ReadIssue;
pub(super) use crate::statusline_provider::resource::decode_tree;

#[derive(Debug, thiserror::Error)]
pub(super) enum Failure {
    #[error("The selected provider is unavailable.")]
    LookupUnavailable,
    #[error("The selected provider lookup timed out.")]
    LookupTimedOut,
    #[error("The displayed thread could not supply its current status line state.")]
    Snapshot,
    #[error("Resource read: {0}.")]
    Read(#[from] ReadIssue),
}

impl Failure {
    pub(super) fn metric_kind(&self) -> &'static str {
        match self {
            Self::LookupTimedOut | Self::Read(ReadIssue::TimedOut) => "timeout",
            Self::LookupUnavailable | Self::Snapshot | Self::Read(_) => "error",
        }
    }
}
