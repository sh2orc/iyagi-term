//! Connection authentication (spec `01-contracts.md` §3).
//!
//! * control role — bearer of the per-start token file (`<data>/runtime/token`,
//!   0600 on Unix). The daemon never logs it.
//! * data role — a one-shot `data_token` issued with a control `hello`
//!   result (5 s TTL, single use), bound to the issuing control connection.
//!
//! Comparison of the control token is constant-time (length-independent
//! early exit would leak the token length only, which the base64 encoding
//! fixes anyway; the comparison itself does not short-circuit).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use iroh::EndpointId;
use term_contracts::ids::ConnectionId;

/// Constant-time equality over the raw token bytes.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let max = a.len().max(b.len());
    let mut diff: u32 = (a.len() ^ b.len()) as u32;
    for i in 0..max {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= (x ^ y) as u32;
    }
    diff == 0
}

pub const PAIRING_CODE_TTL_MS: u64 = 5 * 60 * 1000;
pub const PAIRING_CODE_MAX_FAILURES: u8 = 5;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairingCodeError {
    Expired,
    Spent,
    Invalid,
    Exhausted,
}

#[derive(Debug, Clone)]
pub struct PairingCode {
    code: String,
    expires_at_ms: u64,
    failures: u8,
    spent: bool,
}

impl PairingCode {
    pub fn new(code: String, now_ms: u64) -> Self {
        Self {
            code,
            expires_at_ms: now_ms.saturating_add(PAIRING_CODE_TTL_MS),
            failures: 0,
            spent: false,
        }
    }

    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }

    pub fn redeem(&mut self, candidate: &str, now_ms: u64) -> Result<(), PairingCodeError> {
        if self.spent {
            return Err(PairingCodeError::Spent);
        }
        if now_ms >= self.expires_at_ms {
            return Err(PairingCodeError::Expired);
        }
        let candidate = candidate.trim().to_ascii_uppercase();
        if constant_time_eq(&candidate, &self.code) {
            self.spent = true;
            return Ok(());
        }
        self.failures = self.failures.saturating_add(1);
        if self.failures >= PAIRING_CODE_MAX_FAILURES {
            self.spent = true;
            Err(PairingCodeError::Exhausted)
        } else {
            Err(PairingCodeError::Invalid)
        }
    }
}

#[derive(Default)]
struct PeerAuthFailures {
    attempts: VecDeque<Instant>,
    blocked_until: Option<Instant>,
}

impl PeerAuthFailures {
    fn prune(&mut self, now: Instant) {
        while self
            .attempts
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= Duration::from_secs(60))
        {
            self.attempts.pop_front();
        }
        if self.blocked_until.is_some_and(|until| until <= now) {
            self.blocked_until = None;
        }
    }
}

#[derive(Default)]
pub struct RemoteAuthLimiter {
    peers: Mutex<HashMap<EndpointId, PeerAuthFailures>>,
}

impl RemoteAuthLimiter {
    pub fn is_blocked(&self, peer: &EndpointId, now: Instant) -> bool {
        let mut peers = self.peers.lock().unwrap_or_else(|p| p.into_inner());
        let Some(entry) = peers.get_mut(peer) else {
            return false;
        };
        entry.prune(now);
        entry.blocked_until.is_some_and(|until| until > now)
    }

    pub fn record_failure(&self, peer: &EndpointId, now: Instant) {
        let mut peers = self.peers.lock().unwrap_or_else(|p| p.into_inner());
        let entry = peers.entry(peer.clone()).or_default();
        entry.prune(now);
        if entry.blocked_until.is_some_and(|until| until > now) {
            return;
        }
        entry.attempts.push_back(now);
        if entry.attempts.len() > 5 {
            entry.attempts.clear();
            entry.blocked_until = Some(now + Duration::from_secs(60));
        }
    }
}

/// One-shot data tokens: issue on control hello, redeem on data hello.
pub struct DataTokens {
    ttl: Duration,
    entries: Mutex<HashMap<String, (ConnectionId, Instant)>>,
}

impl DataTokens {
    pub fn new(ttl: Duration) -> Self {
        DataTokens {
            ttl,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Fresh random 32-byte token, base64-encoded, bound to `control`.
    /// Prunes expired entries opportunistically.
    pub fn issue(&self, control: ConnectionId) -> String {
        let bytes: [u8; 32] = rand::random();
        let token = base64::engine::general_purpose::STANDARD.encode(bytes);
        let mut entries = self.lock();
        let now = Instant::now();
        entries.retain(|_, (_, exp)| *exp > now);
        entries.insert(token.clone(), (control, now + self.ttl));
        token
    }

    /// Redeem: single-use (removed even when expired) and TTL-checked.
    /// Returns the issuing control connection on success.
    pub fn redeem(&self, token: &str) -> Option<ConnectionId> {
        let mut entries = self.lock();
        let (control, expires) = entries.remove(token)?;
        if Instant::now() > expires {
            return None;
        }
        Some(control)
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (ConnectionId, Instant)>> {
        self.entries.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_basics() {
        assert!(constant_time_eq("secret", "secret"));
        assert!(!constant_time_eq("secret", "secreT"));
        assert!(!constant_time_eq("secret", "secre"));
        assert!(!constant_time_eq("", "x"));
        assert!(constant_time_eq("", ""));
    }

    #[test]
    fn data_tokens_are_single_use_and_expire() {
        let tokens = DataTokens::new(Duration::from_millis(50));
        let control = ConnectionId::generate();
        let t = tokens.issue(control.clone());
        assert_eq!(tokens.redeem(&t), Some(control.clone()));
        assert_eq!(tokens.redeem(&t), None, "single use");
        assert_eq!(tokens.len(), 0);

        let t2 = tokens.issue(control.clone());
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(tokens.redeem(&t2), None, "expired token is rejected");
    }

    #[test]
    fn issue_prunes_expired_entries() {
        let tokens = DataTokens::new(Duration::from_millis(20));
        let control = ConnectionId::generate();
        tokens.issue(control.clone());
        tokens.issue(control.clone());
        assert_eq!(tokens.len(), 2);
        std::thread::sleep(Duration::from_millis(40));
        tokens.issue(control);
        assert_eq!(tokens.len(), 1, "expired entries pruned on issue");
    }

    #[test]
    fn pairing_code_expires_and_is_single_use() {
        let mut expired = PairingCode::new("ABCDEFGH".into(), 1_000);
        assert_eq!(
            expired.redeem("ABCDEFGH", 1_000 + PAIRING_CODE_TTL_MS),
            Err(PairingCodeError::Expired)
        );
        let mut one_shot = PairingCode::new("ABCDEFGH".into(), 1_000);
        assert_eq!(one_shot.redeem("abcdefgh", 1_001), Ok(()));
        assert_eq!(
            one_shot.redeem("ABCDEFGH", 1_002),
            Err(PairingCodeError::Spent)
        );
    }

    #[test]
    fn five_bad_pairing_attempts_discard_the_code() {
        let mut code = PairingCode::new("ABCDEFGH".into(), 1_000);
        for offset in 1..PAIRING_CODE_MAX_FAILURES {
            assert_eq!(
                code.redeem("BADBADBA", 1_000 + u64::from(offset)),
                Err(PairingCodeError::Invalid)
            );
        }
        assert_eq!(
            code.redeem("BADBADBA", 1_005),
            Err(PairingCodeError::Exhausted)
        );
        assert_eq!(code.redeem("ABCDEFGH", 1_006), Err(PairingCodeError::Spent));
    }

    #[test]
    fn sixth_remote_auth_failure_blocks_the_endpoint_for_sixty_seconds() {
        let limiter = RemoteAuthLimiter::default();
        let peer = iroh::SecretKey::generate().public();
        let now = Instant::now();
        for offset in 0..5 {
            limiter.record_failure(&peer, now + Duration::from_secs(offset));
        }
        assert!(!limiter.is_blocked(&peer, now + Duration::from_secs(5)));
        limiter.record_failure(&peer, now + Duration::from_secs(5));
        assert!(limiter.is_blocked(&peer, now + Duration::from_secs(6)));
        assert!(limiter.is_blocked(&peer, now + Duration::from_secs(64)));
        assert!(!limiter.is_blocked(&peer, now + Duration::from_secs(66)));
        let other = iroh::SecretKey::generate().public();
        assert!(!limiter.is_blocked(&other, now + Duration::from_secs(6)));
    }
}
