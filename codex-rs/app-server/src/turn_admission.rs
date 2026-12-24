//! Tracks client runtime changes and turn starts admitted before a shutdown drain.
//! Reopening a temporary workspace pause wakes pending work to retry admission.

use codex_app_server_protocol::JSONRPCErrorError;
use codex_extension_api::TurnStartAdmission;
use std::sync::Arc;
use std::sync::Mutex;
use tokio::sync::watch;

use crate::error_code::invalid_request;
use crate::error_code::server_draining_error;

#[derive(Debug, Default)]
struct AdmissionState {
    closed: bool,
    drain_queue_recovery: bool,
    paused: bool,
    active: usize,
    queue_writes: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct TurnAdmission {
    state: Arc<Mutex<AdmissionState>>,
    active_tx: watch::Sender<usize>,
    resumed_tx: watch::Sender<()>,
}

impl Default for TurnAdmission {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(AdmissionState::default())),
            active_tx: watch::channel(0).0,
            resumed_tx: watch::channel(()).0,
        }
    }
}

pub(crate) struct TurnPermit {
    admission: TurnAdmission,
    queue_write: bool,
}
pub(crate) struct TurnAdmissionPause(TurnAdmission);

impl TurnAdmission {
    pub(crate) async fn pause(&self) -> Result<TurnAdmissionPause, JSONRPCErrorError> {
        let mut active = self.subscribe_active();
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.closed || state.paused {
                return Err(invalid_request("Runtime changes are already paused"));
            }
            state.paused = true;
        }
        let pause = TurnAdmissionPause(self.clone());
        tokio::time::timeout(
            std::time::Duration::from_secs(/*secs*/ 10),
            active.wait_for(|active| *active == 0),
        )
        .await
        .map_err(|_| invalid_request("Work is still starting; retry the workspace switch"))?
        .map_err(|_| invalid_request("Turn admission is unavailable"))?;
        Ok(pause)
    }

    pub(crate) fn begin_drain(&self, drain_queue_recovery: bool) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.closed = true;
        state.drain_queue_recovery = drain_queue_recovery;
        self.resumed_tx.send_replace(());
    }

    pub(crate) fn recovering_queues(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain_queue_recovery
    }

    /// Recovery can wait through an account switch and validate against the new login.
    pub(crate) async fn admit_recovery(&self) -> Result<TurnPermit, JSONRPCErrorError> {
        let mut resumed = self.resumed_tx.subscribe();
        loop {
            match self.admit() {
                Err(error) if error.data.is_none() => {
                    let _ = resumed.changed().await;
                }
                result => return result,
            }
        }
    }

    pub(crate) fn subscribe_active(&self) -> watch::Receiver<usize> {
        self.active_tx.subscribe()
    }

    /// After a drain closes runtime admission, only queue writes can raise the active count.
    pub(crate) fn runtime_requests_finished(&self) -> bool {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.active == state.queue_writes
    }

    // Admit and close take the same short lock. The permit keeps shutdown from
    // finishing while an earlier request is still preparing or submitting work.
    pub(crate) fn admit(&self) -> Result<TurnPermit, JSONRPCErrorError> {
        self.permit(false)
    }

    /// Queue mutations must finish before a graceful shutdown disconnects the request.
    pub(crate) fn admit_queue_write(&self) -> Result<TurnPermit, JSONRPCErrorError> {
        self.permit(true)
    }

    fn permit(&self, queue_write: bool) -> Result<TurnPermit, JSONRPCErrorError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.closed && !queue_write {
            let mut error = server_draining_error();
            if state.drain_queue_recovery {
                error.data = Some(
                    serde_json::json!({"reason":"serverShuttingDown","queueDuringDrain":true}),
                );
            }
            return Err(error);
        }
        if state.paused {
            return Err(invalid_request(
                "Workspace change in progress; retry when it completes",
            ));
        }
        state.active += 1;
        if queue_write {
            state.queue_writes += 1;
        }
        self.active_tx.send_replace(state.active);
        Ok(TurnPermit {
            admission: self.clone(),
            queue_write,
        })
    }
}

impl Drop for TurnAdmissionPause {
    fn drop(&mut self) {
        let mut state = self
            .0
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.paused = false;
        if !state.closed {
            self.0.resumed_tx.send_replace(());
        }
    }
}

impl TurnStartAdmission for TurnAdmission {
    fn admit_turn_start(&self) -> Option<Box<dyn Send>> {
        self.admit()
            .ok()
            .map(|permit| Box::new(permit) as Box<dyn Send>)
    }

    fn admission_updates(&self) -> Option<watch::Receiver<()>> {
        Some(self.resumed_tx.subscribe())
    }
}

impl Drop for TurnPermit {
    fn drop(&mut self) {
        let mut state = self
            .admission
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.active -= 1;
        if self.queue_write {
            state.queue_writes -= 1;
        }
        self.admission.active_tx.send_replace(state.active);
    }
}

#[cfg(test)]
#[path = "turn_admission_tests.rs"]
mod tests;
