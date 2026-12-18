//! Private, per-host command library. SQLite holds patterns and delivery receipts.
//! Only a short-lived, session-bound preview may contain substituted arguments.
use super::*;
use rusqlite::{
    functions::FunctionFlags, params, Connection, OptionalExtension, TransactionBehavior,
};
use std::collections::BTreeMap;
use term_contracts::{
    automation::{AutomationFieldRisk as Risk, AutomationThreshold},
    palette::{
        PaletteEntry, PaletteOutcome as Outcome, PaletteRequest as Request, PaletteResult as Reply,
        PaletteScope as Scope,
    },
};
use zeroize::Zeroizing;

const RETAIN: u32 = 10_000;
const TTL_MS: u64 = 90_000;

#[derive(Default)]
pub(crate) struct Previews(Mutex<HashMap<String, Preview>>);
struct Preview {
    session: SessionId,
    expires: u64,
    name: String,
    pattern: String,
    command: Zeroizing<String>,
    high: bool,
}

fn error(reason: &str) -> RpcError {
    rejected(
        ErrorCode::InvalidArgument,
        "palette request rejected",
        reason,
    )
}
fn db_error(_: rusqlite::Error) -> RpcError {
    rejected(
        ErrorCode::DaemonUnavailable,
        "command library unavailable",
        "palette_storage",
    )
}

fn open(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    // SQLite's built-in lower() only folds ASCII. Match the query's Unicode conversion.
    db.create_scalar_function(
        "palette_lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| Ok(ctx.get::<String>(0)?.to_lowercase()),
    )?;
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS templates(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, pattern TEXT NOT NULL, pinned INTEGER NOT NULL,
        at_ms INTEGER NOT NULL, UNIQUE(name,pattern));
        CREATE INDEX IF NOT EXISTS templates_order ON templates(pinned DESC,at_ms DESC);
        CREATE TABLE IF NOT EXISTS receipts(
        ticket TEXT PRIMARY KEY, session TEXT NOT NULL, name TEXT NOT NULL, pattern TEXT NOT NULL,
        at_ms INTEGER NOT NULL, outcome TEXT NOT NULL);",
    )?;
    Ok(db)
}

fn sensitive(text: &str) -> bool {
    safety::risk(text) == Risk::Sensitive
        || text.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn validate(name: &str, pattern: &str) -> Result<(), RpcError> {
    if name.trim().is_empty()
        || name.len() > 160
        || pattern.trim().is_empty()
        || pattern.len() > limits::TEXT_MAX_BYTES
    {
        return Err(error("palette_format"));
    }
    if sensitive(name) || sensitive(pattern) {
        return Err(error("palette_sensitive"));
    }
    Ok(())
}

// Substitute once. A value cannot supply quoting, shell operators, a new
// placeholder or an extra argument. The reviewed pattern controls chaining.
fn render(pattern: &str, values: Option<&BTreeMap<String, String>>) -> Result<String, RpcError> {
    let bad = || error("palette_variables");
    let mut rest = pattern;
    let mut used = HashSet::new();
    let mut result = String::new();
    while let Some((before, tail)) = rest.split_once("{{") {
        let (key, after) = tail.split_once("}}").ok_or_else(bad)?;
        if before.contains("}}")
            || key.is_empty()
            || key.len() > 32
            || key.starts_with(|c: char| c.is_ascii_digit())
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(bad());
        }
        if history::sensitive(&format!("{key}=x")) {
            return Err(error("palette_sensitive"));
        }
        used.insert(key);
        if used.len() > 12 {
            return Err(bad());
        }
        result.push_str(before);
        if let Some(values) = values {
            let value = values.get(key).ok_or_else(bad)?;
            if value.is_empty()
                || value.len() > 256
                || !value
                    .chars()
                    .all(|c| c.is_alphanumeric() || "_./:@+-".contains(c))
            {
                return Err(bad());
            }
            if sensitive(value) {
                return Err(error("palette_sensitive"));
            }
            result.push_str(value);
        }
        rest = after;
    }
    if rest.contains("}}") || values.is_some_and(|v| v.len() != used.len()) {
        return Err(bad());
    }
    result.push_str(rest);
    if result.len() > limits::TEXT_MAX_BYTES {
        return Err(error("palette_format"));
    }
    if sensitive(&result) {
        return Err(error("palette_sensitive"));
    }
    Ok(result)
}

fn outcome(s: &str) -> Outcome {
    match s {
        "sent" => Outcome::Sent,
        "blocked" => Outcome::Blocked,
        "unsent" => Outcome::Unsent,
        _ => Outcome::Uncertain,
    }
}

fn search(
    db: &mut Connection,
    scope: Scope,
    query: &str,
    offset: u32,
    limit: u32,
) -> Result<Reply, RpcError> {
    if query.len() > 512 || !(1..=80).contains(&limit) {
        return Err(error("palette_format"));
    }
    if sensitive(query) {
        return Err(error("palette_sensitive"));
    }
    let (table, columns, order) = match scope {
        Scope::Templates => (
            "templates",
            "id,name,pattern,pinned,at_ms,NULL",
            "pinned DESC,at_ms DESC,rowid DESC",
        ),
        Scope::Recent => (
            "receipts",
            "ticket,name,pattern,0,at_ms,outcome",
            "rowid DESC",
        ),
    };
    let tx = db.transaction().map_err(db_error)?;
    let words: Vec<_> = query.split_whitespace().map(str::to_lowercase).collect();
    if words.len() > 16 {
        return Err(error("palette_format"));
    }
    let mut filter = String::new();
    for i in 0..words.len() {
        filter.push_str(if i == 0 { " WHERE " } else { " AND " });
        filter.push_str("instr(palette_lower(name || ' ' || pattern),?)>0");
    }
    let total = tx
        .query_row(
            &format!("SELECT count(*) FROM {table}{filter}"),
            rusqlite::params_from_iter(&words),
            |r| r.get(0),
        )
        .map_err(db_error)?;
    let mut stmt = tx
        .prepare(&format!(
            "SELECT {columns} FROM {table}{filter} ORDER BY {order} LIMIT {limit} OFFSET {offset}"
        ))
        .map_err(db_error)?;
    let entries = stmt
        .query_map(rusqlite::params_from_iter(&words), |row| {
            let name: String = row.get(1)?;
            let pattern: String = row.get(2)?;
            let safe = validate(&name, &pattern).is_ok();
            Ok(PaletteEntry {
                id: row.get(0)?,
                name: if safe { name } else { "[redacted]".into() },
                pattern: if safe { pattern } else { String::new() },
                pinned: row.get(3)?,
                at_ms: row.get(4)?,
                outcome: row.get::<_, Option<String>>(5)?.as_deref().map(outcome),
            })
        })
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    Ok(Reply::Page { entries, total })
}

fn save(db: &mut Connection, name: &str, pattern: &str, pinned: bool) -> Result<Reply, RpcError> {
    validate(name, pattern)?;
    render(pattern, None)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let id = uuid::Uuid::new_v4().to_string();
    let changed = tx
        .execute(
            "INSERT INTO templates(id,name,pattern,pinned,at_ms)
        SELECT ?1,?2,?3,?4,?5 WHERE (SELECT count(*) FROM templates)<500
        ON CONFLICT(name,pattern) DO NOTHING",
            params![id, name, pattern, pinned, wall_now_ms()],
        )
        .map_err(db_error)?;
    let id = if changed == 0 {
        tx.query_row(
            "SELECT id FROM templates WHERE name=? AND pattern=?",
            params![name, pattern],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| error("palette_full"))?
    } else {
        id
    };
    tx.commit().map_err(db_error)?;
    Ok(Reply::Saved { id })
}

fn deliver(state: &DaemonState, p: &Preview) -> Outcome {
    let Some(session) = state.session(&p.session) else {
        return Outcome::Blocked;
    };
    let workload = &session.workload_id;
    let Some(actor) = actor_for(state, workload) else {
        return Outcome::Blocked;
    };
    let blocked = || {
        if state.providers.paused().unwrap_or(true) || state.guard_view(workload).0.is_suspended() {
            Some("guard-suspended")
        } else if !shell_still_in_front(state, &actor, workload) {
            Some("program-running")
        } else {
            None
        }
    };
    if blocked().is_some() || !only_the_shell_reads(state, &actor, workload) {
        return Outcome::Blocked;
    }
    let Ok(attempt) = claim_shell_injection(state, &actor, &p.session, true) else {
        return Outcome::Blocked;
    };
    match inject::type_text_inner(
        state,
        &actor,
        &p.session,
        attempt,
        &p.command,
        true,
        inject::InputMode::Reviewed,
        blocked,
    ) {
        Ok(()) => {
            crate::model_watch::note_input(state.now_ms(), workload);
            Outcome::Sent
        }
        Err(TypeError::LeftUnsent | TypeError::SubmitTimeout) => Outcome::Unsent,
        Err(TypeError::Failed | TypeError::Unconfirmed) => Outcome::Uncertain,
        Err(_) => Outcome::Blocked,
    }
}

fn execute(
    state: &DaemonState,
    db: &mut Connection,
    session: &SessionId,
    ticket: &str,
    confirmed: bool,
) -> Result<Reply, RpcError> {
    let expired = || error("palette_expired");
    // Commit an uncertain receipt before any PTY side effect. Crash recovery
    // and duplicate RPCs can inspect it, but can never replay the command.
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    if let Some(value) = tx
        .query_row(
            "SELECT outcome FROM receipts WHERE ticket=? AND session=?",
            params![ticket, session.as_str()],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(db_error)?
    {
        return Ok(Reply::Execution {
            outcome: outcome(&value),
        });
    }
    let preview = {
        let mut pending = state.palette.0.lock().unwrap_or_else(|e| e.into_inner());
        let p = pending
            .get(ticket)
            .filter(|p| &p.session == session && p.expires > state.now_ms())
            .ok_or_else(expired)?;
        if p.high && !confirmed {
            return Err(error("palette_confirm"));
        }
        tx.execute(
            "INSERT INTO receipts VALUES(?,?,?,?,?,'uncertain')",
            params![ticket, session.as_str(), p.name, p.pattern, wall_now_ms()],
        )
        .map_err(db_error)?;
        tx.execute("DELETE FROM receipts WHERE rowid <= (SELECT rowid FROM receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?)",[RETAIN]).map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        pending.remove(ticket).ok_or_else(expired)?
    };
    let result = deliver(state, &preview);
    let value = match result {
        Outcome::Sent => "sent",
        Outcome::Blocked => "blocked",
        Outcome::Unsent => "unsent",
        Outcome::Uncertain => "uncertain",
    };
    db.execute(
        "UPDATE receipts SET outcome=? WHERE ticket=?",
        params![value, ticket],
    )
    .map_err(db_error)?;
    Ok(Reply::Execution { outcome: result })
}

pub(crate) fn request(state: &DaemonState, req: Request) -> Result<Reply, RpcError> {
    let mut db = open(&state.paths.db().with_file_name("palette.db")).map_err(db_error)?;
    match req {
        Request::Search {
            scope,
            query,
            offset,
            limit,
        } => search(&mut db, scope, &query, offset, limit),
        Request::Save {
            name,
            pattern,
            pinned,
        } => save(&mut db, name.trim(), &pattern, pinned),
        Request::Pin { id, pinned } => {
            if db
                .execute(
                    "UPDATE templates SET pinned=? WHERE id=?",
                    params![pinned, id],
                )
                .map_err(db_error)?
                == 0
            {
                return Err(error("palette_expired"));
            }
            Ok(Reply::Saved { id })
        }
        Request::Delete { id } => {
            db.execute("DELETE FROM templates WHERE id=?", [&id])
                .map_err(db_error)?;
            Ok(Reply::Saved { id })
        }
        Request::Preview {
            session_id,
            name,
            pattern,
            values,
        } => {
            validate(&name, &pattern)?;
            let command = render(&pattern, Some(&values))?;
            let high = safety::risk(&command) == Risk::High
                || versions::confirmation_required(AutomationThreshold::Risky, &command, true);
            if state.session(&session_id).is_none() {
                return Err(error("palette_session"));
            }
            let ticket = uuid::Uuid::new_v4().to_string();
            let now = state.now_ms();
            let mut pending = state.palette.0.lock().unwrap_or_else(|e| e.into_inner());
            pending.retain(|_, p| p.expires > now);
            if pending.len() >= 128 {
                return Err(error("palette_full"));
            }
            pending.insert(
                ticket.clone(),
                Preview {
                    session: session_id,
                    name,
                    pattern,
                    command: Zeroizing::new(command.clone()),
                    expires: now.saturating_add(TTL_MS),
                    high,
                },
            );
            Ok(Reply::Preview {
                ticket,
                command,
                high_risk: high,
            })
        }
        Request::Execute {
            ticket,
            session_id,
            risk_confirmed,
        } => execute(state, &mut db, &session_id, &ticket, risk_confirmed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tokens_before_and_after_expansion() {
        let values = BTreeMap::from([("dir".to_string(), "src/a".to_string())]);
        assert_eq!(
            render("cd {{dir}} && ls {{dir}}", Some(&values)).unwrap(),
            "cd src/a && ls src/a"
        );
        for pattern in [
            "echo {{oops",
            "echo {{}}",
            "echo {{dir}} }}",
            "echo {{token}}",
            "echo {{a b}}",
        ] {
            assert!(render(pattern, None).is_err());
        }
        for value in [
            "",
            "a b",
            "a;exit",
            "$(cmd)",
            "next\nline",
            "sk-0123456789abcdef",
        ] {
            let args = BTreeMap::from([("dir".to_string(), value.to_string())]);
            assert!(render("ls {{dir}}", Some(&args)).is_err());
        }
        assert!(render("ls {{missing}}", Some(&values)).is_err());
        assert!(render("pwd", Some(&values)).is_err());
        assert!(validate("token=shouldnotstore", "pwd").is_err());
        assert!(validate("demo", "echo a\nb").is_err());
        assert!(validate("demo", "export API_KEY=shouldnotstore").is_err());
    }

    #[test]
    fn search_matches_unicode_names_and_clears_an_empty_result() {
        let mut db = open(std::path::Path::new(":memory:")).unwrap();
        save(&mut db, "ÉCOLE", "echo café", false).unwrap();
        for (query, expected) in [("absent", 0), ("ÉCOLE", 1), ("école CAFÉ", 1), ("", 1)] {
            let Reply::Page { entries, total } =
                search(&mut db, Scope::Templates, query, 0, 50).unwrap()
            else {
                panic!()
            };
            assert_eq!(total, expected, "query: {query}");
            assert_eq!(entries.len(), expected as usize);
        }
    }

    #[test]
    fn search_pages_large_history_and_orders_pins_without_search_wildcards() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = open(&dir.path().join("test.db")).unwrap();
        save(&mut db, "A", "echo 10%", true).unwrap();
        save(&mut db, "B", "echo world", false).unwrap();
        save(&mut db, "B", "echo world", false).unwrap();
        let Reply::Page { entries, total } = search(&mut db, Scope::Templates, "", 0, 50).unwrap()
        else {
            panic!()
        };
        assert_eq!(total, 2);
        assert_eq!(entries[0].name, "A");
        let Reply::Page { total, .. } = search(&mut db, Scope::Templates, "% ECHO", 0, 50).unwrap()
        else {
            panic!()
        };
        assert_eq!(total, 1);
        db.execute_batch(
            "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5000)
            INSERT INTO receipts SELECT x,'session','demo','echo ' || x,x,'sent' FROM n;",
        )
        .unwrap();
        let Reply::Page { entries, total } =
            search(&mut db, Scope::Recent, "demo", 4900, 50).unwrap()
        else {
            panic!()
        };
        assert_eq!((entries.len(), total, entries[0].at_ms), (50, 5000, 100));
        assert!(search(&mut db, Scope::Recent, "", 0, 81).is_err());
    }
}
