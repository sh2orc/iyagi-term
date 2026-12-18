//! Bounded, revision-checked project checkpoints. Incomplete uploads never reach disk.
//! Deleting a checkpoint does not detach a view, stop a process or touch a journal.
mod layout;
mod recovery;
use crate::{automation::sensitive_metadata, state::DaemonState};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use term_contracts::{
    error::ErrorCode,
    terminal_project::{
        TerminalProject, TerminalProjectRequest as Request, TerminalProjectResult as Reply,
    },
    RpcError,
};
use uuid::Uuid;

const MAX: usize = 512_000;
const CHUNK: usize = 36_000;
const PROJECTS: usize = 16;
pub(crate) type Uploads = Mutex<HashMap<String, Upload>>;
pub(crate) struct Upload {
    created: Instant,
    key: (String, String, Option<String>),
    bytes: Vec<u8>,
}
fn invalid() -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, "invalid terminal project")
}
fn conflict() -> RpcError {
    RpcError::new(
        ErrorCode::InvalidState,
        "project revision changed or capacity reached",
    )
}
fn storage(_: rusqlite::Error) -> RpcError {
    RpcError::new(ErrorCode::DaemonUnavailable, "project storage unavailable")
}
fn safe(value: &str, max: usize) -> bool {
    !value.trim().is_empty()
        && value.len() <= max
        && !value
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        && !value.split_once("://").is_some_and(|(_, tail)| {
            tail.split('/')
                .next()
                .is_some_and(|host| host.contains('@'))
        })
        && !sensitive_metadata(value)
}
fn valid_id(id: &str) -> bool {
    id == "default" || Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}
fn open(state: &DaemonState) -> Result<Connection, RpcError> {
    let db = Connection::open(state.paths.db().with_file_name("terminal-projects.db"))
        .map_err(storage)?;
    db.busy_timeout(Duration::from_secs(2)).map_err(storage)?;
    db.execute_batch("PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,revision TEXT NOT NULL,tabs INTEGER NOT NULL,updated INTEGER NOT NULL,layout BLOB NOT NULL,digest BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS session_refs(project TEXT NOT NULL,key TEXT NOT NULL,PRIMARY KEY(key,project));").map_err(storage)?;
    recovery::initialize(&db)?;
    Ok(db)
}

pub(crate) fn expire_deleted(state: &DaemonState) {
    if state
        .paths
        .db()
        .with_file_name("terminal-projects.db")
        .exists()
        && open(state).is_err()
    {
        eprintln!("project recovery cleanup deferred");
    }
}

fn change(
    db: &mut Connection,
    id: String,
    expected: Option<String>,
    save: Option<(String, Vec<u8>)>,
) -> Result<Reply, RpcError> {
    let parsed = save
        .as_ref()
        .map(|(_, raw)| layout::validate(raw))
        .transpose()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage)?;
    let current: Option<String> = tx
        .query_row("SELECT revision FROM projects WHERE id=?", [&id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(storage)?;
    if current != expected {
        return Err(conflict());
    }
    tx.execute("DELETE FROM session_refs WHERE project=?", [&id])
        .map_err(storage)?;
    let reply = if let (Some((name, _)), Some(parsed)) = (save, parsed) {
        save_layout(&tx, &id, &name, parsed, current.is_none())?
    } else {
        tx.execute("DELETE FROM projects WHERE id=?", [id])
            .map_err(storage)?;
        Reply::Deleted
    };
    tx.commit().map_err(storage)?;
    Ok(reply)
}

fn save_layout(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    name: &str,
    parsed: layout::Layout,
    creating: bool,
) -> Result<Reply, RpcError> {
    let layout::Layout {
        tabs,
        raw,
        sessions: refs,
    } = parsed;
    if creating
        && tx
            .query_row("SELECT count(*) FROM projects", [], |r| {
                r.get::<_, usize>(0)
            })
            .map_err(storage)?
            >= PROJECTS
    {
        return Err(conflict());
    }
    let revision = Uuid::new_v4().to_string();
    let now = recovery::now_ms();
    tx.execute(
        if creating {
            "INSERT INTO projects VALUES(?,?,?,?,?,?,?)"
        } else {
            "INSERT OR REPLACE INTO projects VALUES(?,?,?,?,?,?,?)"
        },
        params![
            id,
            name,
            revision,
            tabs,
            now,
            raw,
            &Sha256::digest(&raw)[..]
        ],
    )
    .map_err(storage)?;
    let mut insert = tx
        .prepare("INSERT INTO session_refs VALUES(?,?)")
        .map_err(storage)?;
    for key in refs {
        insert.execute(params![id, key]).map_err(storage)?;
    }
    Ok(Reply::Saved { revision })
}

pub(crate) fn request(state: &DaemonState, req: Request) -> Result<Reply, RpcError> {
    match req {
        Request::Write {
            id,
            name,
            revision,
            upload,
            offset,
            data_b64,
            complete,
        } => {
            if !valid_id(&id)
                || !safe(&name, 128)
                || Uuid::parse_str(&upload).is_err()
                || revision
                    .as_ref()
                    .is_some_and(|r| Uuid::parse_str(r).is_err())
            {
                return Err(invalid());
            }
            let chunk = STANDARD.decode(data_b64).map_err(|_| invalid())?;
            let offset = offset as usize;
            if chunk.is_empty()
                || chunk.len() > CHUNK
                || offset + chunk.len() > MAX
                || (!complete && chunk.len() != CHUNK)
            {
                return Err(invalid());
            }
            let mut uploads = state
                .project_uploads
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            uploads.retain(|_, v| v.created.elapsed() < Duration::from_secs(60));
            let key = (id, name, revision);
            if offset == 0 {
                // A complete single chunk is removed before unlocking and needs no pending slot.
                if (!complete && uploads.len() >= 4) || uploads.contains_key(&upload) {
                    return Err(conflict());
                }
                uploads.insert(
                    upload.clone(),
                    Upload {
                        created: Instant::now(),
                        key: key.clone(),
                        bytes: Vec::new(),
                    },
                );
            }
            let part = uploads.get_mut(&upload).ok_or_else(conflict)?;
            if part.key != key || part.bytes.len() != offset {
                return Err(conflict());
            }
            part.bytes.extend(chunk);
            if !complete {
                return Ok(Reply::Pending);
            }
            let done = uploads.remove(&upload).ok_or_else(conflict)?;
            drop(uploads);
            change(&mut open(state)?, key.0, key.2, Some((key.1, done.bytes)))
        }
        Request::List {} => {
            // Read both lists at one revision even if another window restores a project.
            let mut db = open(state)?;
            let tx = db.transaction().map_err(storage)?;
            let mut stmt = tx
                .prepare(
                    "SELECT id,name,revision,tabs,length(layout),updated FROM projects
                 ORDER BY updated DESC,id LIMIT 16",
                )
                .map_err(storage)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(TerminalProject {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        revision: r.get(2)?,
                        tabs: r.get(3)?,
                        bytes: r.get(4)?,
                        updated_ms: r.get(5)?,
                    })
                })
                .map_err(storage)?;
            let mut projects = Vec::new();
            for row in rows {
                let mut p = row.map_err(storage)?;
                if !valid_id(&p.id) || Uuid::parse_str(&p.revision).is_err() {
                    continue;
                }
                if !safe(&p.name, 128) {
                    p.name = "[redacted]".to_owned();
                }
                projects.push(p);
            }
            drop(stmt);
            let deleted = Some(recovery::list(&tx)?);
            tx.commit().map_err(storage)?;
            Ok(Reply::List { projects, deleted })
        }
        Request::Read {
            id,
            revision,
            offset,
        } => {
            let (raw, digest): (Vec<u8>, Vec<u8>) = open(state)?
                .query_row(
                    "SELECT layout,digest FROM projects WHERE id=? AND revision=?
                 AND length(layout)<=? AND length(digest)=32",
                    params![id, revision, MAX],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(storage)?
                .ok_or_else(conflict)?;
            let start = offset as usize;
            if start >= raw.len() || digest != Sha256::digest(&raw)[..] {
                return Err(invalid());
            }
            Ok(Reply::Chunk {
                data_b64: STANDARD.encode(&raw[start..(start + CHUNK).min(raw.len())]),
            })
        }
        Request::Trash { id, revision } if valid_id(&id) && id != "default" => {
            recovery::trash(&mut open(state)?, &id, &revision)
        }
        Request::Restore { id, revision } if valid_id(&id) && id != "default" => {
            recovery::restore(&mut open(state)?, &id, &revision)
        }
        Request::Delete { id, revision } if valid_id(&id) && id != "default" => {
            change(&mut open(state)?, id, Some(revision), None)
        }
        Request::Claimed { except, keys } if keys.len() <= 32 && valid_id(&except) => {
            let db = open(state)?;
            let mut stmt = db
                .prepare("SELECT 1 FROM session_refs WHERE key=? AND project<>? LIMIT 1")
                .map_err(storage)?;
            let mut found = Vec::new();
            for key in keys {
                if key.len() > 1024 {
                    return Err(invalid());
                }
                if stmt.exists(params![key, except]).map_err(storage)? {
                    found.push(key);
                }
            }
            Ok(Reply::Claimed { keys: found })
        }
        _ => Err(invalid()),
    }
}
