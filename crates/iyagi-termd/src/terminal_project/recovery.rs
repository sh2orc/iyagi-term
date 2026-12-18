//! Keep recovery data in the same SQLite transaction as the live checkpoint.
//! The deleted revision identifies one deletion, even if the ID is reused.
use super::*;
use term_contracts::terminal_project::DeletedProject;

const TTL_MS: i64 = 10 * 60 * 1000;
const MAX_DELETED: usize = 32;

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub(super) fn initialize(db: &Connection) -> Result<(), RpcError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS deleted_projects(
        id TEXT NOT NULL, revision TEXT NOT NULL, name TEXT NOT NULL,
        expires INTEGER NOT NULL, layout BLOB NOT NULL, digest BLOB NOT NULL,
        PRIMARY KEY(id,revision));",
    )
    .map_err(storage)?;
    // A multi-chunk read opens several connections. Avoid acquiring a write
    // lock for each chunk when there is nothing to expire.
    let now = now_ms();
    if db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM deleted_projects WHERE expires<=?)",
            [now],
            |r| r.get::<_, bool>(0),
        )
        .map_err(storage)?
    {
        db.execute("DELETE FROM deleted_projects WHERE expires<=?", [now])
            .map_err(storage)?;
    }
    Ok(())
}

pub(super) fn list(db: &Connection) -> Result<Vec<DeletedProject>, RpcError> {
    let mut stmt = db
        .prepare(
            "SELECT id,revision,name,expires FROM deleted_projects
        WHERE expires>? ORDER BY expires DESC,id LIMIT ?",
        )
        .map_err(storage)?;
    let rows = stmt
        .query_map(params![now_ms(), MAX_DELETED], |r| {
            Ok(DeletedProject {
                id: r.get(0)?,
                revision: r.get(1)?,
                name: r.get(2)?,
                expires_ms: r.get(3)?,
            })
        })
        .map_err(storage)?;
    let mut deleted = Vec::new();
    for row in rows {
        let row = row.map_err(storage)?;
        if valid_id(&row.id)
            && row.id != "default"
            && Uuid::parse_str(&row.revision).is_ok()
            && safe(&row.name, 128)
        {
            deleted.push(row);
        }
    }
    Ok(deleted)
}

fn digest(id: &str, revision: &str, name: &str, expires: i64, raw: &[u8]) -> Vec<u8> {
    Sha256::new()
        .chain_update(id)
        .chain_update(revision)
        .chain_update(expires.to_le_bytes())
        .chain_update(name)
        .chain_update([0])
        .chain_update(raw)
        .finalize()
        .to_vec()
}

pub(super) fn trash(db: &mut Connection, id: &str, revision: &str) -> Result<Reply, RpcError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage)?;
    let (name, raw, hash): (String, Vec<u8>, Vec<u8>) = tx
        .query_row(
            "SELECT name,layout,digest FROM projects WHERE id=? AND revision=?
         AND length(layout)<=? AND length(digest)=32",
            params![id, revision, MAX],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(storage)?
        .ok_or_else(conflict)?;
    if !safe(&name, 128) || Uuid::parse_str(revision).is_err() || hash != Sha256::digest(&raw)[..] {
        return Err(invalid());
    }
    layout::validate(&raw)?;
    if tx
        .query_row("SELECT count(*) FROM deleted_projects", [], |r| {
            r.get::<_, usize>(0)
        })
        .map_err(storage)?
        >= MAX_DELETED
    {
        return Err(conflict());
    }
    let expires = now_ms() + TTL_MS;
    tx.execute(
        "INSERT INTO deleted_projects VALUES(?,?,?,?,?,?)",
        params![
            id,
            revision,
            name,
            expires,
            raw,
            digest(id, revision, &name, expires, &raw)
        ],
    )
    .map_err(storage)?;
    tx.execute("DELETE FROM session_refs WHERE project=?", [id])
        .map_err(storage)?;
    tx.execute("DELETE FROM projects WHERE id=?", [id])
        .map_err(storage)?;
    tx.commit().map_err(storage)?;
    Ok(Reply::Deleted)
}

pub(super) fn restore(db: &mut Connection, id: &str, revision: &str) -> Result<Reply, RpcError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage)?;
    let (name, expires, raw, hash): (String, i64, Vec<u8>, Vec<u8>) = tx
        .query_row(
            "SELECT name,expires,layout,digest FROM deleted_projects
         WHERE id=? AND revision=? AND expires>? AND length(layout)<=? AND length(digest)=32",
            params![id, revision, now_ms(), MAX],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(storage)?
        .ok_or_else(conflict)?;
    if !safe(&name, 128) || hash != digest(id, revision, &name, expires, &raw) {
        return Err(invalid());
    }
    let parsed = layout::validate(&raw)?;
    if tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)",
            [id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(storage)?
    {
        return Err(conflict());
    }
    {
        let mut claimed = tx
            .prepare("SELECT 1 FROM session_refs WHERE key=?")
            .map_err(storage)?;
        for key in &parsed.sessions {
            if claimed.exists([key]).map_err(storage)? {
                return Err(conflict());
            }
        }
    }
    let reply = save_layout(&tx, id, &name, parsed, true)?;
    tx.execute(
        "DELETE FROM deleted_projects WHERE id=? AND revision=?",
        [id, revision],
    )
    .map_err(storage)?;
    tx.commit().map_err(storage)?;
    Ok(reply)
}
