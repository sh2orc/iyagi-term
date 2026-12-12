use term_contracts::ids::ViewId;
use term_contracts::session::limits::OUTPUT_LOW_BYTES;
use term_pty::flow::{FlowController, GlobalOutputBudget, SentRecord};

#[test]
fn dropping_one_session_releases_only_its_unacknowledged_output() {
    // A whole guaranteed share, so that only the budget can stop the view.
    let chunk = OUTPUT_LOW_BYTES as u64;
    let encoded = GlobalOutputBudget::base64_len(chunk);
    let budget = GlobalOutputBudget::shared_with_limits(2 * chunk, 2 * encoded);
    let mut closing = FlowController::with_budget(budget.clone());
    let mut remaining = FlowController::with_budget(budget.clone());
    let closing_view = ViewId::generate();
    let remaining_view = ViewId::generate();
    closing.attach_view(closing_view.clone(), "closing");
    remaining.attach_view(remaining_view.clone(), "remaining");
    let record = SentRecord {
        seq: 1,
        raw_len: chunk as u32,
    };
    closing.record_sent(&closing_view, record).unwrap();
    remaining.record_sent(&remaining_view, record).unwrap();
    assert!(!remaining.can_send(&remaining_view));

    drop(closing);
    {
        let budget = budget.lock().unwrap();
        assert_eq!(budget.raw_used(), chunk);
        assert_eq!(budget.transport_used(), encoded);
    }
    assert!(remaining.can_send(&remaining_view));
    remaining.on_ack(&remaining_view, "remaining", 1).unwrap();

    let mut other = FlowController::with_budget(budget.clone());
    let other_view = ViewId::generate();
    other.attach_view(other_view.clone(), "other");
    other.record_sent(&other_view, record).unwrap();
    drop(remaining);
    {
        let budget = budget.lock().unwrap();
        assert_eq!(budget.raw_used(), chunk);
        assert_eq!(budget.transport_used(), encoded);
    }
    drop(other);
    assert_eq!(budget.lock().unwrap().raw_used(), 0);
    assert_eq!(budget.lock().unwrap().transport_used(), 0);
}
