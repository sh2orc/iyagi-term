//! A transient code alone is not evidence that replaying a task is safe.
use term_contracts::mission::{types::*, MissionErrorCode};

/// A provider reset is independent of the task's attempt count. For transient
/// transport errors without a reset, use only two automatic retries with jitter.
/// The Run identity keeps the deadline stable across restarts.
pub fn retry_deadline(run: &Run) -> Option<u64> {
    if run.state != RunState::Failed
        || run.ended_at.is_none()
        || run.dispatch_state == RunDispatchState::Acknowledged
    {
        return None;
    }
    let RetryEvidence::RequestNotSubmitted {
        observed_at_unix_ms,
        retry_after_unix_ms,
    } = run.retry_evidence.as_ref()?
    else {
        return None;
    };
    let retry_after = retry_after_unix_ms.as_ref().map_or(0, |v| v.get());
    let provider_reset = run
        .rate_limit
        .as_ref()
        .filter(|v| super::rate_limits::valid_observation(v))
        .map_or(0, |v| v.resets_at_unix_ms.get());
    let reset = retry_after.max(provider_reset);
    let base = match (run.failure_code?, run.attempt) {
        // Do not guess when credits replenish or poll an unknown window.
        (MissionErrorCode::ProviderRateLimited, _) if reset > observed_at_unix_ms.get() => {
            10_000u64
        }
        (MissionErrorCode::ProviderUnavailable, 1) => 2_000,
        (MissionErrorCode::ProviderUnavailable, 2) => 10_000,
        _ => return None,
    };
    let seed = run
        .id
        .as_str()
        .bytes()
        .fold(0xcbf29ce484222325u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        });
    let deadline = observed_at_unix_ms
        .get()
        .checked_add(base + seed % (base / 5 + 1))?;
    let deadline = deadline.max(reset);
    (deadline <= i64::MAX as u64).then_some(deadline)
}
