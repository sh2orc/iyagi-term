//! One lane per connection for mission RPCs: answered off the request loop, in wire order.
//!
//! A mission RPC used to be awaited on its connection's request loop. A start asks Git a dozen
//! times and records the working tree (0.35 s on a repository with many changes, several
//! starts back to back that many times over), and for that long every later request on the
//! connection waited: typed input, resizes, attach. Answering them off the loop one by one
//! would let a cancel overtake the start sent before it, so each request takes its place here
//! when it is dispatched (the loop dispatches in wire order) and begins when the one ahead of
//! it has finished.
//!
//! What a disconnect does stays as it was: a request that has begun is finished and announced,
//! and the ones waiting behind it never run (on the loop they were not even read).

use std::collections::HashMap;
use std::future::Future;
use std::sync::{LazyLock, Mutex, MutexGuard};

use term_contracts::ids::ConnectionId;
use tokio::sync::oneshot;

/// Past this many requests in one lane a new one waits on the request loop again, as all of
/// them did before: the socket then holds the sender back instead of this queue growing.
/// The value is the default of the other per-connection budgets (`max_pending_inputs`).
const MAX_WAITING: usize = 64;

struct Lane {
    /// Resolves when the last request in the lane finishes; an error when it was dropped.
    tail: oneshot::Receiver<()>,
    waiting: usize,
}

static LANES: LazyLock<Mutex<HashMap<ConnectionId, Lane>>> = LazyLock::new(Mutex::default);

fn lanes() -> MutexGuard<'static, HashMap<ConnectionId, Lane>> {
    LANES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A place in a connection's lane. Dropped without finishing (its connection is closing), it
/// refuses the requests behind it.
pub(super) struct Turn {
    conn: ConnectionId,
    ahead: Option<oneshot::Receiver<()>>,
    done: Option<oneshot::Sender<()>>,
    /// The lane is over `MAX_WAITING`: await this turn on the request loop.
    pub(super) crowded: bool,
}

/// Takes the next place in `conn`'s lane. Call it while dispatching, before any await: that is
/// what makes the order wire order.
pub(super) fn enter(conn: &ConnectionId) -> Turn {
    let (done, tail) = oneshot::channel();
    let mut lanes = lanes();
    let (ahead, waiting) = match lanes.get_mut(conn) {
        Some(lane) => {
            lane.waiting += 1;
            (Some(std::mem::replace(&mut lane.tail, tail)), lane.waiting)
        }
        None => {
            lanes.insert(conn.clone(), Lane { tail, waiting: 1 });
            (None, 1)
        }
    };
    Turn {
        conn: conn.clone(),
        ahead,
        done: Some(done),
        crowded: waiting > MAX_WAITING,
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut lanes = lanes();
        if let Some(lane) = lanes.get_mut(&self.conn) {
            lane.waiting -= 1;
            if lane.waiting == 0 {
                lanes.remove(&self.conn);
            }
        }
    }
}

/// Runs `work` when `turn` comes. `None` when the request ahead never finished, or `work` did
/// not: nothing ran to its end, and the requests behind this one are refused as well.
pub(super) async fn run<T: Send + 'static>(
    mut turn: Turn,
    work: impl Future<Output = T> + Send + 'static,
) -> Option<T> {
    if let Some(ahead) = turn.ahead.take() {
        ahead.await.ok()?;
    }
    // On a task of its own: the wait above is what a disconnect cancels. Work that has begun
    // commits either way, so it also runs on to tell the other connections.
    let value = tokio::spawn(work).await.ok()?;
    if let Some(done) = turn.done.take() {
        let _ = done.send(());
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{route, Outcome};
    use crate::state::ConnRole;
    use std::sync::Arc;
    use term_contracts::rpc::RpcRequest;

    /// Lets every task that can run do so (the tests run on one thread).
    async fn settle() {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn turns_come_in_the_order_they_were_taken_and_one_at_a_time() {
        let conn = ConnectionId::generate();
        let log = Arc::new(Mutex::new(Vec::new()));
        let note = |line: &'static str| {
            let log = Arc::clone(&log);
            move || log.lock().unwrap().push(line)
        };
        let (release, gate) = oneshot::channel::<()>();
        let (begins, ends, second) = (
            note("first begins"),
            note("first ends"),
            note("second runs"),
        );
        let first = tokio::spawn(run(enter(&conn), async move {
            begins();
            gate.await.ok();
            ends();
            1
        }));
        let behind = tokio::spawn(run(enter(&conn), async move {
            second();
            2
        }));
        // Another connection has a lane of its own.
        assert_eq!(
            run(enter(&ConnectionId::generate()), async { 3 }).await,
            Some(3)
        );
        settle().await;
        assert_eq!(*log.lock().unwrap(), ["first begins"]);

        release.send(()).unwrap();
        assert_eq!(first.await.unwrap(), Some(1));
        assert_eq!(behind.await.unwrap(), Some(2));
        assert_eq!(
            *log.lock().unwrap(),
            ["first begins", "first ends", "second runs"]
        );
        assert!(!lanes().contains_key(&conn), "an empty lane is forgotten");
    }

    #[tokio::test]
    async fn a_turn_dropped_unfinished_refuses_the_ones_behind_it() {
        let conn = ConnectionId::generate();
        let (dropped, behind, last) = (enter(&conn), enter(&conn), enter(&conn));
        drop(dropped);
        let ran = Arc::new(Mutex::new(false));
        let mark = Arc::clone(&ran);
        let work = async move { *mark.lock().unwrap() = true };
        assert_eq!(run(behind, work).await, None);
        assert_eq!(run(last, async {}).await, None);
        assert!(!*ran.lock().unwrap(), "a refused request ran");
        // The lane is empty again: a new request starts a new one.
        assert!(!lanes().contains_key(&conn));
        assert_eq!(run(enter(&conn), async { 7 }).await, Some(7));
    }

    /// A disconnect aborts the waiter (`completions.shutdown()` in `ipc.rs`).
    #[tokio::test]
    async fn work_that_has_begun_finishes_when_its_waiter_is_aborted() {
        let conn = ConnectionId::generate();
        let (began, has_begun) = oneshot::channel::<()>();
        let (release, gate) = oneshot::channel::<()>();
        let (finished, has_finished) = oneshot::channel::<()>();
        let waiter = tokio::spawn(run(enter(&conn), async move {
            began.send(()).unwrap();
            gate.await.ok();
            finished.send(()).unwrap();
        }));
        let behind = tokio::spawn(run(enter(&conn), async {}));
        has_begun.await.unwrap();
        waiter.abort();
        assert!(waiter.await.unwrap_err().is_cancelled());
        assert_eq!(behind.await.unwrap(), None, "the request behind it ran");
        release.send(()).unwrap();
        has_finished
            .await
            .expect("work that had begun was dropped with its waiter");
    }

    #[tokio::test]
    async fn a_crowded_lane_sends_the_next_request_back_to_the_request_loop() {
        let conn = ConnectionId::generate();
        let waiting: Vec<Turn> = (0..MAX_WAITING).map(|_| enter(&conn)).collect();
        assert!(waiting.iter().all(|turn| !turn.crowded));
        assert!(enter(&conn).crowded);
        drop(waiting);
        assert!(!enter(&conn).crowded);
    }

    /// The wiring in `dispatch_mission`: off the request loop, and refused behind a dropped one.
    #[tokio::test]
    async fn a_mission_request_behind_a_dropped_one_is_refused_with_its_own_id() {
        let dir = tempfile::tempdir().unwrap();
        let state = crate::Daemon::start(dir.path().into(), tokio::runtime::Handle::current())
            .unwrap()
            .state;
        let conn = ConnectionId::generate();
        let list = |id: &'static str| {
            let request = RpcRequest::new(
                id,
                "mission.list",
                serde_json::json!({ "cursor": null, "limit": 10, "archived": false }),
            );
            let (state, conn) = (Arc::clone(&state), conn.clone());
            async move { route(state, &conn, ConnRole::Control, None, &request, &mut 0).await }
        };
        let deferred = |outcome| match outcome {
            Outcome::Deferred(reply) => reply,
            _ => panic!("mission.list held the connection's request loop"),
        };
        let first = deferred(list("first").await);
        let second = deferred(list("second").await);
        drop(first);
        let refused = second.await;
        assert_eq!(refused["id"], "second", "{refused}");
        assert_eq!(refused["error"]["code"], "INTERNAL", "{refused}");
        let answered = deferred(list("third").await).await;
        assert_eq!(answered["id"], "third", "{answered}");
        assert!(answered["result"]["items"].is_array(), "{answered}");
    }
}
