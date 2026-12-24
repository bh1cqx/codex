use super::TurnAdmission;
use crate::error_code::INVALID_REQUEST_ERROR_CODE;
use codex_extension_api::TurnStartAdmission;
use pretty_assertions::assert_eq;

#[test]
fn drain_rejects_new_work_without_waiting_for_admitted_work() {
    let admission = TurnAdmission::default();
    let active = admission.subscribe_active();
    let in_flight = admission.admit().expect("initial request admitted");
    let automatic = admission
        .admit_turn_start()
        .expect("automatic start admitted");
    admission.begin_drain(false);
    assert_eq!(*active.borrow(), 2);
    assert!(admission.admit_turn_start().is_none());

    let error = admission.admit().err().expect("new request rejected");
    assert_eq!(error.code, INVALID_REQUEST_ERROR_CODE);
    assert_eq!(
        error.data,
        Some(serde_json::json!({ "reason": "serverShuttingDown" }))
    );
    drop(in_flight);
    assert_eq!(*active.borrow(), 1);
    drop(automatic);
    assert_eq!(*active.borrow(), 0);
}

#[tokio::test(start_paused = true)]
async fn workspace_pause_waits_for_admitted_work_and_preserves_shutdown_drain() {
    let admission = TurnAdmission::default();
    let mut resumed = admission.admission_updates().unwrap();
    let in_flight = admission.admit().unwrap();
    let pending_pause = admission.pause();
    tokio::pin!(pending_pause);
    tokio::select! {
        biased;
        _ = &mut pending_pause => panic!("pause completed before the existing request"),
        () = async {} => {}
    }
    assert!(admission.admit().is_err());
    assert!(admission.admit_turn_start().is_none());
    drop(in_flight);
    let pause = pending_pause.await.unwrap();
    drop(pause);
    resumed.changed().await.unwrap();
    drop(admission.admit().unwrap());

    // A timed-out switch must reopen admission and wake work blocked by its pause.
    let in_flight = admission.admit().unwrap();
    let pending_pause = admission.pause();
    tokio::pin!(pending_pause);
    tokio::select! {
        biased;
        _ = &mut pending_pause => panic!("pause completed before the existing request"),
        () = async {} => {}
    }
    assert!(admission.admit_turn_start().is_none());
    tokio::time::advance(std::time::Duration::from_secs(/*secs*/ 10)).await;
    assert!(pending_pause.await.is_err());
    resumed.changed().await.unwrap();
    drop(admission.admit_turn_start().unwrap());
    drop(in_flight);

    let pause = admission.pause().await.unwrap();
    admission.begin_drain(false);
    resumed.changed().await.unwrap();
    drop(pause);
    assert!(admission.admit().is_err());
    assert!(admission.admit_turn_start().is_none());
    assert!(!resumed.has_changed().unwrap());
}

#[test]
fn managed_restart_advertises_durable_drain_queues() {
    let admission = TurnAdmission::default();
    let in_flight = admission.admit().unwrap();
    admission.begin_drain(true);
    assert_eq!(
        admission.admit().err().unwrap().data,
        Some(serde_json::json!({"reason":"serverShuttingDown","queueDuringDrain":true}))
    );
    assert!(admission.recovering_queues());
    let active = admission.subscribe_active();
    let enqueue = admission.admit_queue_write().unwrap();
    assert_eq!(*active.borrow(), 2);
    assert!(!admission.runtime_requests_finished());
    drop(in_flight);
    assert!(admission.runtime_requests_finished());
    assert_eq!(*active.borrow(), 1);
    drop(enqueue);
    assert_eq!(*active.borrow(), 0);
    assert!(admission.admit_turn_start().is_none());
}

#[tokio::test]
async fn queue_recovery_waits_for_a_workspace_switch_and_stops_when_draining() {
    let admission = TurnAdmission::default();
    let pause = admission.pause().await.unwrap();
    let pending = admission.admit_recovery();
    tokio::pin!(pending);
    assert!(futures::poll!(&mut pending).is_pending());
    drop(pause);
    drop(pending.await.unwrap());
    let pause = admission.pause().await.unwrap();
    let pending = admission.admit_recovery();
    tokio::pin!(pending);
    assert!(futures::poll!(&mut pending).is_pending());
    admission.begin_drain(true);
    assert!(pending.await.is_err());
    drop(pause);
}
