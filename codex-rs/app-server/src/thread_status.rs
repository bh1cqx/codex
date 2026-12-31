#[cfg(test)]
use crate::outgoing_message::OutgoingEnvelope;
#[cfg(test)]
use crate::outgoing_message::OutgoingMessage;
use crate::outgoing_message::OutgoingMessageSender;
use codex_app_server_protocol::ServerNotification;
use codex_app_server_protocol::ThreadActiveFlag;
use codex_app_server_protocol::ThreadStatus;
use codex_app_server_protocol::ThreadStatusChangedNotification;
use codex_protocol::ThreadId;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;
#[cfg(test)]
use tokio::sync::mpsc;
use tokio::sync::watch;

#[derive(Clone)]
pub(crate) struct ThreadWatchManager {
    state: Arc<Mutex<ThreadWatchState>>,
    outgoing: Option<Arc<OutgoingMessageSender>>,
    running_turn_counts_tx: watch::Sender<RunningTurnCounts>,
}

pub(crate) struct ThreadWatchActiveGuard {
    manager: ThreadWatchManager,
    thread_id: String,
    guard_type: ThreadWatchActiveGuardType,
    generation: Arc<()>,
    handle: tokio::runtime::Handle,
}

impl ThreadWatchActiveGuard {
    fn new(
        manager: ThreadWatchManager,
        thread_id: String,
        guard_type: ThreadWatchActiveGuardType,
        generation: Arc<()>,
    ) -> Self {
        Self {
            manager,
            thread_id,
            guard_type,
            generation,
            handle: tokio::runtime::Handle::current(),
        }
    }
}

impl Drop for ThreadWatchActiveGuard {
    fn drop(&mut self) {
        let manager = self.manager.clone();
        let thread_id = self.thread_id.clone();
        let guard_type = self.guard_type;
        let generation = Arc::clone(&self.generation);
        self.handle.spawn(async move {
            manager
                .note_active_guard_released(thread_id, guard_type, generation)
                .await;
        });
    }
}

#[derive(Clone, Copy)]
enum ThreadWatchActiveGuardType {
    Permission,
    UserInput,
}

impl Default for ThreadWatchManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ThreadWatchManager {
    pub(crate) fn new() -> Self {
        let (running_turn_counts_tx, _running_turn_count_rx) =
            watch::channel(RunningTurnCounts::default());
        Self {
            state: Arc::new(Mutex::new(ThreadWatchState::default())),
            outgoing: None,
            running_turn_counts_tx,
        }
    }

    pub(crate) fn new_with_outgoing(outgoing: Arc<OutgoingMessageSender>) -> Self {
        let (running_turn_counts_tx, _running_turn_count_rx) =
            watch::channel(RunningTurnCounts::default());
        Self {
            state: Arc::new(Mutex::new(ThreadWatchState::default())),
            outgoing: Some(outgoing),
            running_turn_counts_tx,
        }
    }

    pub(crate) async fn upsert_thread(&self, thread_id: &str) {
        let thread_id = thread_id.to_string();
        self.mutate_and_publish(move |state| {
            state.upsert_thread(thread_id, /*emit_notification*/ true)
        })
        .await;
    }

    pub(crate) async fn upsert_thread_silently(&self, thread_id: &str) {
        let thread_id = thread_id.to_string();
        self.mutate_and_publish(move |state| {
            state.upsert_thread(thread_id, /*emit_notification*/ false)
        })
        .await;
    }

    pub(crate) async fn remove_thread(&self, thread_id: &str) {
        let thread_id = thread_id.to_string();
        self.mutate_and_publish(move |state| state.remove_thread(&thread_id))
            .await;
    }

    pub(crate) async fn loaded_status_for_thread(&self, thread_id: &str) -> ThreadStatus {
        self.state.lock().await.loaded_status_for_thread(thread_id)
    }

    pub(crate) async fn loaded_statuses_for_threads(
        &self,
        thread_ids: impl IntoIterator<Item = String>,
    ) -> HashMap<String, ThreadStatus> {
        let state = self.state.lock().await;
        thread_ids
            .into_iter()
            .filter_map(|thread_id| {
                state
                    .status_for(&thread_id)
                    .map(|status| (thread_id, status))
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) async fn running_turn_count(&self) -> usize {
        self.state
            .lock()
            .await
            .runtime_by_thread_id
            .values()
            .filter(|runtime| runtime.running_turn.is_some())
            .count()
    }

    pub(crate) fn subscribe_running_turn_counts(&self) -> watch::Receiver<RunningTurnCounts> {
        self.running_turn_counts_tx.subscribe()
    }

    pub(crate) async fn note_turn_started(
        &self,
        thread_id: &str,
        turn_id: &str,
        child_agent: bool,
    ) {
        self.update_runtime_for_thread(thread_id, |runtime| {
            runtime.is_loaded = true;
            runtime.running_turn = Some(turn_id.to_owned());
            runtime.child_agent = child_agent;
            runtime.has_system_error = false;
        })
        .await;
    }

    pub(crate) async fn note_daemon_pause_requested(&self, thread_id: &str, turn_id: String) {
        self.mutate_and_publish(|state| {
            // A snapshot can arm the core turn before its start reaches the listener.
            let runtime = state
                .runtime_by_thread_id
                .entry(thread_id.to_owned())
                .or_default();
            if !runtime.pause_requests.contains(&turn_id) {
                state.running_turns.pause_requested_turns +=
                    usize::from(runtime.running_turn.as_ref() == Some(&turn_id));
                runtime.pause_requests.push(turn_id);
            }
            None
        })
        .await;
    }

    pub(crate) async fn note_turn_completed(&self, thread_id: &str, _failed: bool) {
        self.clear_active_state(thread_id).await;
    }

    pub(crate) async fn note_turn_interrupted(&self, thread_id: &str) {
        self.clear_active_state(thread_id).await;
    }

    pub(crate) async fn note_thread_shutdown(&self, thread_id: &str) {
        self.update_runtime_for_thread(thread_id, |runtime| {
            runtime.running_turn = None;
            runtime.clear_requests();
            runtime.is_loaded = false;
        })
        .await;
    }

    pub(crate) async fn note_system_error(&self, thread_id: &str) {
        self.update_runtime_for_thread(thread_id, |runtime| {
            runtime.running_turn = None;
            runtime.clear_requests();
            runtime.has_system_error = true;
        })
        .await;
    }

    async fn clear_active_state(&self, thread_id: &str) {
        self.update_runtime_for_thread(thread_id, move |runtime| {
            runtime.running_turn = None;
            runtime.clear_requests();
        })
        .await;
    }

    pub(crate) async fn note_permission_requested(
        &self,
        thread_id: &str,
    ) -> ThreadWatchActiveGuard {
        self.note_pending_request(thread_id, ThreadWatchActiveGuardType::Permission)
            .await
    }

    pub(crate) async fn note_user_input_requested(
        &self,
        thread_id: &str,
    ) -> ThreadWatchActiveGuard {
        self.note_pending_request(thread_id, ThreadWatchActiveGuardType::UserInput)
            .await
    }

    async fn note_pending_request(
        &self,
        thread_id: &str,
        guard_type: ThreadWatchActiveGuardType,
    ) -> ThreadWatchActiveGuard {
        let mut generation = None;
        self.update_runtime_for_thread(thread_id, |runtime| {
            let counter = Self::pending_counter(runtime, guard_type);
            *counter = counter.saturating_add(1);
            generation = Some(Arc::clone(
                runtime
                    .request_generation
                    .get_or_insert_with(|| Arc::new(())),
            ));
        })
        .await;
        ThreadWatchActiveGuard::new(
            self.clone(),
            thread_id.to_string(),
            guard_type,
            generation.expect("request guard registered"),
        )
    }

    async fn mutate_and_publish<F>(&self, mutate: F)
    where
        F: FnOnce(&mut ThreadWatchState) -> Option<ThreadStatusChangedNotification>,
    {
        let notification = {
            let mut state = self.state.lock().await;
            let notification = mutate(&mut state);
            let counts = state.running_turns;
            self.running_turn_counts_tx.send_if_modified(|current| {
                if *current == counts {
                    false
                } else {
                    *current = counts;
                    true
                }
            });
            notification
        };

        if let Some(notification) = notification
            && let Some(outgoing) = &self.outgoing
        {
            outgoing
                .send_server_notification(ServerNotification::ThreadStatusChanged(notification))
                .await;
        }
    }

    pub(crate) async fn subscribe(&self, thread_id: ThreadId) -> watch::Receiver<ThreadStatus> {
        self.state.lock().await.subscribe(thread_id.to_string())
    }

    async fn note_active_guard_released(
        &self,
        thread_id: String,
        guard_type: ThreadWatchActiveGuardType,
        generation: Arc<()>,
    ) {
        self.mutate_and_publish(move |state| {
            let current = state
                .runtime_by_thread_id
                .get(&thread_id)?
                .request_generation
                .as_ref()?;
            if !Arc::ptr_eq(current, &generation) {
                return None;
            }
            state.update_runtime(&thread_id, |runtime| {
                *Self::pending_counter(runtime, guard_type) -= 1;
            })
        })
        .await;
    }

    async fn update_runtime_for_thread<F>(&self, thread_id: &str, update: F)
    where
        F: FnOnce(&mut RuntimeFacts),
    {
        let thread_id = thread_id.to_string();
        self.mutate_and_publish(move |state| state.update_runtime(&thread_id, update))
            .await;
    }

    fn pending_counter(
        runtime: &mut RuntimeFacts,
        guard_type: ThreadWatchActiveGuardType,
    ) -> &mut u32 {
        match guard_type {
            ThreadWatchActiveGuardType::Permission => &mut runtime.pending_permission_requests,
            ThreadWatchActiveGuardType::UserInput => &mut runtime.pending_user_input_requests,
        }
    }
}

pub(crate) fn resolve_thread_status(
    status: ThreadStatus,
    has_in_progress_turn: bool,
) -> ThreadStatus {
    // Running-turn events can arrive before the watch runtime state is observed by
    // the listener loop. In that window we prefer to reflect a real active turn as
    // `Active` instead of `Idle`/`NotLoaded`.
    if has_in_progress_turn && matches!(status, ThreadStatus::Idle | ThreadStatus::NotLoaded) {
        return ThreadStatus::Active {
            active_flags: Vec::new(),
        };
    }

    status
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RunningTurnCounts {
    pub(crate) total: usize,
    pub(crate) waiting_for_user: usize,
    pub(crate) child_agent_turns: usize,
    pub(crate) pause_requested_turns: usize,
}

#[derive(Default)]
struct ThreadWatchState {
    runtime_by_thread_id: HashMap<String, RuntimeFacts>,
    status_watcher_by_thread_id: HashMap<String, watch::Sender<ThreadStatus>>,
    running_turns: RunningTurnCounts,
}

impl ThreadWatchState {
    fn upsert_thread(
        &mut self,
        thread_id: String,
        emit_notification: bool,
    ) -> Option<ThreadStatusChangedNotification> {
        let previous_status = self.status_for(&thread_id);
        let runtime = self
            .runtime_by_thread_id
            .entry(thread_id.clone())
            .or_default();
        runtime.is_loaded = true;
        self.update_status_watcher_for_thread(&thread_id);
        if emit_notification {
            self.status_changed_notification(thread_id, previous_status)
        } else {
            None
        }
    }

    fn remove_thread(&mut self, thread_id: &str) -> Option<ThreadStatusChangedNotification> {
        let previous_status = self.status_for(thread_id);
        if let Some(runtime) = self.runtime_by_thread_id.remove(thread_id) {
            self.running_turns.total -= usize::from(runtime.running_turn.is_some());
            self.running_turns.child_agent_turns -=
                usize::from(runtime.running_turn.is_some() && runtime.child_agent);
            self.running_turns.waiting_for_user -= usize::from(runtime.waiting_for_user());
            self.running_turns.pause_requested_turns -= usize::from(runtime.pause_requested());
        }
        if let Some(sender) = self.status_watcher_by_thread_id.remove(thread_id) {
            sender.send_replace(ThreadStatus::NotLoaded);
        }
        if previous_status.is_some() && previous_status != Some(ThreadStatus::NotLoaded) {
            Some(ThreadStatusChangedNotification {
                thread_id: thread_id.to_string(),
                status: ThreadStatus::NotLoaded,
            })
        } else {
            None
        }
    }

    fn update_runtime<F>(
        &mut self,
        thread_id: &str,
        mutate: F,
    ) -> Option<ThreadStatusChangedNotification>
    where
        F: FnOnce(&mut RuntimeFacts),
    {
        let previous_status = self.status_for(thread_id);
        let runtime = self
            .runtime_by_thread_id
            .entry(thread_id.to_string())
            .or_default();
        self.running_turns.total -= usize::from(runtime.running_turn.is_some());
        self.running_turns.child_agent_turns -=
            usize::from(runtime.running_turn.is_some() && runtime.child_agent);
        self.running_turns.waiting_for_user -= usize::from(runtime.waiting_for_user());
        self.running_turns.pause_requested_turns -= usize::from(runtime.pause_requested());
        runtime.is_loaded = true;
        mutate(runtime);
        self.running_turns.total += usize::from(runtime.running_turn.is_some());
        self.running_turns.child_agent_turns +=
            usize::from(runtime.running_turn.is_some() && runtime.child_agent);
        self.running_turns.waiting_for_user += usize::from(runtime.waiting_for_user());
        self.running_turns.pause_requested_turns += usize::from(runtime.pause_requested());
        self.update_status_watcher_for_thread(thread_id);
        self.status_changed_notification(thread_id.to_string(), previous_status)
    }

    fn status_for(&self, thread_id: &str) -> Option<ThreadStatus> {
        self.runtime_by_thread_id
            .get(thread_id)
            .map(loaded_thread_status)
    }

    fn loaded_status_for_thread(&self, thread_id: &str) -> ThreadStatus {
        self.status_for(thread_id)
            .unwrap_or(ThreadStatus::NotLoaded)
    }

    fn subscribe(&mut self, thread_id: String) -> watch::Receiver<ThreadStatus> {
        let status = self.loaded_status_for_thread(&thread_id);
        let sender = self
            .status_watcher_by_thread_id
            .entry(thread_id)
            .or_insert_with(|| watch::channel(status.clone()).0);
        sender.subscribe()
    }

    fn update_status_watcher_for_thread(&mut self, thread_id: &str) {
        let status = self.loaded_status_for_thread(thread_id);
        let remove_watcher = if let Some(sender) = self.status_watcher_by_thread_id.get(thread_id) {
            let _ = sender.send_if_modified(|current| {
                if *current == status {
                    false
                } else {
                    *current = status;
                    true
                }
            });
            sender.receiver_count() == 0
        } else {
            false
        };
        if remove_watcher {
            self.status_watcher_by_thread_id.remove(thread_id);
        }
    }

    fn status_changed_notification(
        &self,
        thread_id: String,
        previous_status: Option<ThreadStatus>,
    ) -> Option<ThreadStatusChangedNotification> {
        let status = self.status_for(&thread_id)?;

        if previous_status.as_ref() == Some(&status) {
            return None;
        }

        Some(ThreadStatusChangedNotification { thread_id, status })
    }
}

#[derive(Clone, Default)]
struct RuntimeFacts {
    is_loaded: bool,
    running_turn: Option<String>,
    pause_requests: Vec<String>,
    child_agent: bool,
    request_generation: Option<Arc<()>>,
    pending_permission_requests: u32,
    pending_user_input_requests: u32,
    has_system_error: bool,
}

impl RuntimeFacts {
    fn clear_requests(&mut self) {
        self.pending_permission_requests = 0;
        self.pending_user_input_requests = 0;
        self.request_generation = None;
    }

    fn pause_requested(&self) -> bool {
        self.running_turn
            .as_ref()
            .is_some_and(|turn| self.pause_requests.contains(turn))
    }

    fn waiting_for_user(&self) -> bool {
        self.running_turn.is_some()
            && (self.pending_permission_requests > 0 || self.pending_user_input_requests > 0)
    }
}

fn loaded_thread_status(runtime: &RuntimeFacts) -> ThreadStatus {
    if !runtime.is_loaded {
        return ThreadStatus::NotLoaded;
    }

    let mut active_flags = Vec::new();
    if runtime.pending_permission_requests > 0 {
        active_flags.push(ThreadActiveFlag::WaitingOnApproval);
    }
    if runtime.pending_user_input_requests > 0 {
        active_flags.push(ThreadActiveFlag::WaitingOnUserInput);
    }

    if runtime.running_turn.is_some() || !active_flags.is_empty() {
        return ThreadStatus::Active { active_flags };
    }

    if runtime.has_system_error {
        return ThreadStatus::SystemError;
    }

    ThreadStatus::Idle
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use tokio::time::Duration;
    use tokio::time::timeout;

    const INTERACTIVE_THREAD_ID: &str = "00000000-0000-0000-0000-000000000001";
    const NON_INTERACTIVE_THREAD_ID: &str = "00000000-0000-0000-0000-000000000002";

    #[tokio::test]
    async fn drain_counts_only_pause_requests_for_the_current_running_turn() {
        let manager = ThreadWatchManager::new();
        let counts = manager.subscribe_running_turn_counts();
        let id = INTERACTIVE_THREAD_ID;
        manager
            .note_daemon_pause_requested(id, "first".into())
            .await;
        assert_eq!(counts.borrow().pause_requested_turns, 0);
        manager.note_turn_started(id, "first", false).await;
        assert_eq!(counts.borrow().pause_requested_turns, 1);
        manager
            .note_daemon_pause_requested(id, "first".into())
            .await;
        assert_eq!(counts.borrow().pause_requested_turns, 1);
        manager.note_turn_completed(id, false).await;
        assert_eq!(counts.borrow().pause_requested_turns, 0);
        manager.note_turn_started(id, "second", false).await;
        manager
            .note_daemon_pause_requested(id, "first".into())
            .await;
        assert_eq!(counts.borrow().pause_requested_turns, 0);
        manager
            .note_daemon_pause_requested(id, "second".into())
            .await;
        manager
            .note_daemon_pause_requested(id, "first".into())
            .await;
        assert_eq!(counts.borrow().pause_requested_turns, 1);
        manager.remove_thread(id).await;
        assert_eq!(*counts.borrow(), RunningTurnCounts::default());
    }

    #[tokio::test]
    async fn loaded_status_defaults_to_not_loaded_for_untracked_threads() {
        let manager = ThreadWatchManager::new();

        assert_eq!(
            manager
                .loaded_status_for_thread("00000000-0000-0000-0000-000000000003")
                .await,
            ThreadStatus::NotLoaded,
        );
    }

    #[tokio::test]
    async fn tracks_non_interactive_thread_status() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(NON_INTERACTIVE_THREAD_ID).await;

        manager
            .note_turn_started(NON_INTERACTIVE_THREAD_ID, "first-turn", true)
            .await;

        assert_eq!(
            manager
                .loaded_status_for_thread(NON_INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Active {
                active_flags: vec![],
            },
        );
    }

    #[tokio::test]
    async fn status_updates_track_single_thread() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Active {
                active_flags: vec![],
            },
        );

        let permission_guard = manager
            .note_permission_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Active {
                active_flags: vec![ThreadActiveFlag::WaitingOnApproval],
            },
        );

        let user_input_guard = manager
            .note_user_input_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Active {
                active_flags: vec![
                    ThreadActiveFlag::WaitingOnApproval,
                    ThreadActiveFlag::WaitingOnUserInput,
                ],
            },
        );

        drop(permission_guard);
        wait_for_status(
            &manager,
            INTERACTIVE_THREAD_ID,
            ThreadStatus::Active {
                active_flags: vec![ThreadActiveFlag::WaitingOnUserInput],
            },
        )
        .await;

        drop(user_input_guard);
        wait_for_status(
            &manager,
            INTERACTIVE_THREAD_ID,
            ThreadStatus::Active {
                active_flags: vec![],
            },
        )
        .await;

        manager
            .note_turn_completed(INTERACTIVE_THREAD_ID, false)
            .await;
        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Idle,
        );
    }

    #[test]
    fn resolves_in_progress_turn_to_active_status() {
        let status = resolve_thread_status(ThreadStatus::Idle, /*has_in_progress_turn*/ true);
        assert_eq!(
            status,
            ThreadStatus::Active {
                active_flags: Vec::new(),
            }
        );

        let status =
            resolve_thread_status(ThreadStatus::NotLoaded, /*has_in_progress_turn*/ true);
        assert_eq!(
            status,
            ThreadStatus::Active {
                active_flags: Vec::new(),
            }
        );
    }

    #[test]
    fn keeps_status_when_no_in_progress_turn() {
        assert_eq!(
            resolve_thread_status(ThreadStatus::Idle, /*has_in_progress_turn*/ false),
            ThreadStatus::Idle
        );
        assert_eq!(
            resolve_thread_status(
                ThreadStatus::SystemError,
                /*has_in_progress_turn*/ false
            ),
            ThreadStatus::SystemError
        );
    }

    #[tokio::test]
    async fn system_error_sets_idle_flag_until_next_turn() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        manager.note_system_error(INTERACTIVE_THREAD_ID).await;

        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::SystemError,
        );

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Active {
                active_flags: vec![],
            },
        );
    }

    #[tokio::test]
    async fn shutdown_marks_thread_not_loaded() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        manager.note_thread_shutdown(INTERACTIVE_THREAD_ID).await;

        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::NotLoaded,
        );
    }

    #[tokio::test]
    async fn loaded_statuses_distinguish_shutdown_from_untracked_threads() {
        const UNTRACKED_THREAD_ID: &str = "00000000-0000-0000-0000-000000000003";

        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        manager.upsert_thread(NON_INTERACTIVE_THREAD_ID).await;
        manager
            .note_thread_shutdown(NON_INTERACTIVE_THREAD_ID)
            .await;

        let statuses = manager
            .loaded_statuses_for_threads(vec![
                INTERACTIVE_THREAD_ID.to_string(),
                NON_INTERACTIVE_THREAD_ID.to_string(),
                UNTRACKED_THREAD_ID.to_string(),
            ])
            .await;

        assert_eq!(
            statuses.get(INTERACTIVE_THREAD_ID),
            Some(&ThreadStatus::Active {
                active_flags: vec![],
            }),
        );
        assert_eq!(
            statuses.get(NON_INTERACTIVE_THREAD_ID),
            Some(&ThreadStatus::NotLoaded),
        );
        assert_eq!(statuses.get(UNTRACKED_THREAD_ID), None);
    }

    #[tokio::test]
    async fn has_running_turns_tracks_runtime_running_flag_only() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;

        assert_eq!(manager.running_turn_count().await, 0);

        let _permission_guard = manager
            .note_permission_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(manager.running_turn_count().await, 0);

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert_eq!(manager.running_turn_count().await, 1);

        manager
            .note_turn_completed(INTERACTIVE_THREAD_ID, false)
            .await;
        assert_eq!(manager.running_turn_count().await, 0);
    }

    #[tokio::test]
    async fn a_late_guard_release_cannot_clear_a_replacement_turns_question() {
        let manager = ThreadWatchManager::new();
        let counts = manager.subscribe_running_turn_counts();
        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        let old = manager
            .note_user_input_requested(INTERACTIVE_THREAD_ID)
            .await;
        manager.note_turn_interrupted(INTERACTIVE_THREAD_ID).await;
        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        let _new = manager
            .note_user_input_requested(INTERACTIVE_THREAD_ID)
            .await;
        manager
            .note_active_guard_released(
                old.thread_id.clone(),
                old.guard_type,
                Arc::clone(&old.generation),
            )
            .await;
        assert_eq!(counts.borrow().waiting_for_user, 1);
        manager.remove_thread(INTERACTIVE_THREAD_ID).await;
        manager
            .note_active_guard_released(
                old.thread_id.clone(),
                old.guard_type,
                Arc::clone(&old.generation),
            )
            .await;
        assert!(
            manager
                .loaded_statuses_for_threads([INTERACTIVE_THREAD_ID.to_string()])
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn counts_running_turns_with_outstanding_user_requests_once_each() {
        let manager = ThreadWatchManager::new();
        let mut counts = manager.subscribe_running_turn_counts();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        let approval = manager
            .note_permission_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(counts.borrow().waiting_for_user, 0);

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        manager
            .note_turn_started(NON_INTERACTIVE_THREAD_ID, "first-turn", true)
            .await;
        let input = manager
            .note_user_input_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(
            *counts.borrow_and_update(),
            RunningTurnCounts {
                total: 2,
                child_agent_turns: 1,
                pause_requested_turns: 0,
                waiting_for_user: 1
            }
        );
        let other = manager
            .note_user_input_requested(NON_INTERACTIVE_THREAD_ID)
            .await;
        assert_eq!(counts.borrow().waiting_for_user, 2);

        drop(approval);
        drop(input);
        timeout(
            Duration::from_secs(1),
            counts.wait_for(|c| c.waiting_for_user == 1),
        )
        .await
        .expect("both request guards released")
        .expect("watch open");
        manager.remove_thread(NON_INTERACTIVE_THREAD_ID).await;
        assert_eq!(
            *counts.borrow(),
            RunningTurnCounts {
                total: 1,
                child_agent_turns: 0,
                pause_requested_turns: 0,
                waiting_for_user: 0
            }
        );
        drop(other);
        manager.note_turn_interrupted(INTERACTIVE_THREAD_ID).await;
        assert_eq!(*counts.borrow(), RunningTurnCounts::default());
    }

    #[tokio::test]
    async fn running_turn_watch_notifies_only_when_progress_changes() {
        let manager = ThreadWatchManager::new();
        let mut count = manager.subscribe_running_turn_counts();

        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert!(count.has_changed().expect("watch remains open"));
        assert_eq!(count.borrow_and_update().total, 1);

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert!(!count.has_changed().expect("watch remains open"));

        manager
            .note_turn_started(NON_INTERACTIVE_THREAD_ID, "first-turn", true)
            .await;
        assert!(count.has_changed().expect("watch remains open"));
        assert_eq!(count.borrow_and_update().total, 2);
        assert_eq!(count.borrow().child_agent_turns, 1);
        assert_eq!(manager.running_turn_count().await, 2);

        let _permission_guard = manager
            .note_permission_requested(INTERACTIVE_THREAD_ID)
            .await;
        assert!(count.has_changed().expect("watch remains open"));
        assert_eq!(count.borrow_and_update().waiting_for_user, 1);
        assert_eq!(count.borrow().child_agent_turns, 1);
        assert_eq!(count.borrow().total, 2);

        manager.remove_thread(NON_INTERACTIVE_THREAD_ID).await;
        assert!(count.has_changed().expect("watch remains open"));
        assert_eq!(count.borrow_and_update().total, 1);
        assert_eq!(manager.running_turn_count().await, 1);

        manager.note_thread_shutdown(INTERACTIVE_THREAD_ID).await;
        assert!(count.has_changed().expect("watch remains open"));
        assert_eq!(count.borrow_and_update().total, 0);
    }

    #[tokio::test]
    async fn status_change_emits_notification() {
        let (outgoing_tx, mut outgoing_rx) = mpsc::channel(8);
        let manager = ThreadWatchManager::new_with_outgoing(Arc::new(OutgoingMessageSender::new(
            outgoing_tx,
            codex_analytics::AnalyticsEventsClient::disabled(),
        )));

        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        assert_eq!(
            recv_status_changed_notification(&mut outgoing_rx).await,
            ThreadStatusChangedNotification {
                thread_id: INTERACTIVE_THREAD_ID.to_string(),
                status: ThreadStatus::Idle,
            },
        );

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert_eq!(
            recv_status_changed_notification(&mut outgoing_rx).await,
            ThreadStatusChangedNotification {
                thread_id: INTERACTIVE_THREAD_ID.to_string(),
                status: ThreadStatus::Active {
                    active_flags: vec![],
                },
            },
        );

        manager.remove_thread(INTERACTIVE_THREAD_ID).await;
        assert_eq!(
            recv_status_changed_notification(&mut outgoing_rx).await,
            ThreadStatusChangedNotification {
                thread_id: INTERACTIVE_THREAD_ID.to_string(),
                status: ThreadStatus::NotLoaded,
            },
        );
    }

    #[tokio::test]
    async fn silent_upsert_skips_initial_notification() {
        let (outgoing_tx, mut outgoing_rx) = mpsc::channel(8);
        let manager = ThreadWatchManager::new_with_outgoing(Arc::new(OutgoingMessageSender::new(
            outgoing_tx,
            codex_analytics::AnalyticsEventsClient::disabled(),
        )));

        manager.upsert_thread_silently(INTERACTIVE_THREAD_ID).await;

        assert_eq!(
            manager
                .loaded_status_for_thread(INTERACTIVE_THREAD_ID)
                .await,
            ThreadStatus::Idle,
        );
        assert!(
            timeout(Duration::from_millis(100), outgoing_rx.recv())
                .await
                .is_err(),
            "silent upsert should not emit thread/status/changed"
        );

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;
        assert_eq!(
            recv_status_changed_notification(&mut outgoing_rx).await,
            ThreadStatusChangedNotification {
                thread_id: INTERACTIVE_THREAD_ID.to_string(),
                status: ThreadStatus::Active {
                    active_flags: vec![],
                },
            },
        );
    }

    #[tokio::test]
    async fn removing_a_thread_closes_its_status_watch() {
        let manager = ThreadWatchManager::new();
        let thread_id = ThreadId::from_string(INTERACTIVE_THREAD_ID).unwrap();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        let status = manager.subscribe(thread_id).await;

        manager.remove_thread(INTERACTIVE_THREAD_ID).await;
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;

        assert_eq!(*status.borrow(), ThreadStatus::NotLoaded);
        assert!(status.has_changed().is_err());
    }

    #[tokio::test]
    async fn status_watchers_receive_only_their_thread_updates() {
        let manager = ThreadWatchManager::new();
        manager.upsert_thread(INTERACTIVE_THREAD_ID).await;
        manager.upsert_thread(NON_INTERACTIVE_THREAD_ID).await;
        let interactive_thread_id = ThreadId::from_string(INTERACTIVE_THREAD_ID)
            .expect("interactive thread id should parse");
        let non_interactive_thread_id = ThreadId::from_string(NON_INTERACTIVE_THREAD_ID)
            .expect("non-interactive thread id should parse");
        let mut interactive_rx = manager.subscribe(interactive_thread_id).await;
        let mut non_interactive_rx = manager.subscribe(non_interactive_thread_id).await;

        manager
            .note_turn_started(INTERACTIVE_THREAD_ID, "first-turn", false)
            .await;

        timeout(Duration::from_secs(1), interactive_rx.changed())
            .await
            .expect("timed out waiting for interactive status update")
            .expect("interactive status watcher should remain open");
        assert_eq!(
            *interactive_rx.borrow(),
            ThreadStatus::Active {
                active_flags: vec![],
            },
        );
        assert!(
            timeout(Duration::from_millis(100), non_interactive_rx.changed())
                .await
                .is_err(),
            "unrelated thread watcher should not receive an update"
        );
        assert_eq!(*non_interactive_rx.borrow(), ThreadStatus::Idle);
    }

    async fn wait_for_status(
        manager: &ThreadWatchManager,
        thread_id: &str,
        expected_status: ThreadStatus,
    ) {
        timeout(Duration::from_secs(1), async {
            loop {
                let status = manager.loaded_status_for_thread(thread_id).await;
                if status == expected_status {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed out waiting for status");
    }

    async fn recv_status_changed_notification(
        outgoing_rx: &mut mpsc::Receiver<OutgoingEnvelope>,
    ) -> ThreadStatusChangedNotification {
        let envelope = timeout(Duration::from_secs(1), outgoing_rx.recv())
            .await
            .expect("timed out waiting for outgoing notification")
            .expect("outgoing channel closed unexpectedly");
        let OutgoingEnvelope::Broadcast { message } = envelope else {
            panic!("expected broadcast notification");
        };
        let OutgoingMessage::AppServerNotification(envelope) = message else {
            panic!("expected thread/status/changed notification");
        };
        let ServerNotification::ThreadStatusChanged(notification) = envelope.notification else {
            panic!("expected thread/status/changed notification");
        };
        notification
    }
}
