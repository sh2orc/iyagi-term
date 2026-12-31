//! Artifact row bookkeeping (`orch_artifacts` / `orch_uploads`): upload
//! progression, atomic commit, and reads. File bytes live on disk under the
//! daemon's data root; this module owns only the rows (single writer).

use std::collections::HashSet;

use rusqlite::{params, types::ValueRef, Connection, OptionalExtension, TransactionBehavior};
use term_contracts::mission::types::Id;

use super::types::{MissionStoreError, MissionStoreResult};

/// The daemon takes ownership of expired uploads until both files are gone.
/// This label cannot collide with a client connection UUID or daemon.display.
const CLEANUP_CLIENT: &str = "daemon.cleanup";

#[derive(Debug, Clone, PartialEq)]
pub struct UploadRow {
    pub id: Id,
    pub client_id: String,
    pub mission_id: Option<Id>,
    pub expected_bytes: i64,
    pub next_offset: i64,
    pub expected_sha256: String,
    pub media_type: String,
    pub temp_relative_path: String,
    pub committed_artifact_id: Option<Id>,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ArtifactRow {
    pub id: Id,
    pub mission_id: Option<Id>,
    pub staging_client_id: Option<String>,
    pub sha256: String,
    pub bytes: i64,
    pub media_type: String,
    pub relative_path: String,
    pub content_state: String,
    pub pinned: bool,
    pub created_at: String,
}

fn row_to_upload(row: &rusqlite::Row<'_>) -> rusqlite::Result<UploadRow> {
    let mission_id: Option<String> = row.get("mission_id")?;
    let committed: Option<String> = row.get("committed_artifact_id")?;
    Ok(UploadRow {
        id: Id::parse(&row.get::<_, String>("id")?).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })?,
        client_id: row.get("client_id")?,
        mission_id: mission_id
            .map(|value| Id::parse(&value))
            .transpose()
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    1,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?,
        expected_bytes: row.get("expected_bytes")?,
        next_offset: row.get("next_offset")?,
        expected_sha256: row.get("expected_sha256")?,
        media_type: row.get("media_type")?,
        temp_relative_path: row.get("temp_relative_path")?,
        committed_artifact_id: committed
            .map(|value| Id::parse(&value))
            .transpose()
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?,
        expires_at: row.get("expires_at")?,
    })
}

fn row_to_artifact(row: &rusqlite::Row<'_>) -> rusqlite::Result<ArtifactRow> {
    let mission_id: Option<String> = row.get("mission_id")?;
    let staging: Option<String> = row.get("staging_client_id")?;
    Ok(ArtifactRow {
        id: Id::parse(&row.get::<_, String>("id")?).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
        })?,
        mission_id: mission_id
            .map(|value| Id::parse(&value))
            .transpose()
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    4,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?,
        staging_client_id: staging,
        sha256: row.get("sha256")?,
        bytes: row.get("bytes")?,
        media_type: row.get("media_type")?,
        relative_path: row.get("relative_path")?,
        content_state: row.get("content_state")?,
        pinned: row.get::<_, i64>("pinned")? != 0,
        created_at: row.get("created_at")?,
    })
}

pub fn insert_upload(conn: &mut Connection, upload: &UploadRow) -> MissionStoreResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO orch_uploads (id, client_id, mission_id, expected_bytes, next_offset,
            expected_sha256, media_type, temp_relative_path, committed_artifact_id, expires_at)
         VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, NULL, ?8)",
        params![
            upload.id.as_str(),
            upload.client_id,
            upload.mission_id.as_ref().map(|id| id.as_str()),
            upload.expected_bytes,
            upload.expected_sha256,
            upload.media_type,
            upload.temp_relative_path,
            upload.expires_at,
        ],
    )
    .map_err(|e| match (&e, &upload.mission_id) {
        // A new upload has no committed artifact. Its only foreign key is the mission.
        (rusqlite::Error::SqliteFailure(ffi, _), Some(id))
            if ffi.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY =>
        {
            MissionStoreError::NotFound {
                what: "mission",
                id: id.to_string(),
            }
        }
        (rusqlite::Error::SqliteFailure(ffi, _), _)
            if matches!(
                ffi.extended_code,
                rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
                    | rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
            ) =>
        {
            MissionStoreError::InvalidState(format!("upload {} already exists", upload.id))
        }
        _ => MissionStoreError::Sqlite(e),
    })?;
    tx.commit()?;
    Ok(())
}

pub fn get_upload(conn: &Connection, id: &Id) -> MissionStoreResult<Option<UploadRow>> {
    let row = conn
        .query_row(
            "SELECT id, client_id, mission_id, expected_bytes, next_offset, expected_sha256,
                media_type, temp_relative_path, committed_artifact_id, expires_at
             FROM orch_uploads WHERE id = ?1 AND client_id != ?2",
            params![id.as_str(), CLEANUP_CLIENT],
            row_to_upload,
        )
        .optional()?;
    Ok(row)
}

/// Advance the append cursor. The caller verified the bytes; this only
/// records progression (offset CAS inside the single writer).
pub fn advance_upload(
    conn: &mut Connection,
    id: &Id,
    from_offset: i64,
    to_offset: i64,
) -> MissionStoreResult<()> {
    let updated = conn.execute(
        "UPDATE orch_uploads SET next_offset = ?3 WHERE id = ?1 AND next_offset = ?2
         AND client_id != ?4",
        params![id.as_str(), from_offset, to_offset, CLEANUP_CLIENT],
    )?;
    if updated != 1 {
        return Err(MissionStoreError::InvalidState(format!(
            "upload {id} cursor moved (expected next_offset {from_offset})"
        )));
    }
    Ok(())
}

/// Atomically register the committed artifact and link the upload (repeat
/// commits return the stored artifact id — idempotent).
pub fn commit_upload(
    conn: &mut Connection,
    upload_id: &Id,
    artifact: &ArtifactRow,
) -> MissionStoreResult<ArtifactRow> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let committed: Option<String> = tx
        .query_row(
            "SELECT committed_artifact_id FROM orch_uploads WHERE id = ?1 AND client_id != ?2",
            params![upload_id.as_str(), CLEANUP_CLIENT],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| MissionStoreError::NotFound {
            what: "upload",
            id: upload_id.to_string(),
        })?;
    if let Some(existing) = committed {
        let row = tx
            .query_row(
                "SELECT id, mission_id, staging_client_id, sha256, bytes, media_type,
                    relative_path, content_state, pinned, created_at
                 FROM orch_artifacts WHERE id = ?1",
                params![existing],
                row_to_artifact,
            )
            .optional()?;
        tx.commit()?;
        return row.ok_or_else(|| {
            MissionStoreError::Corrupt(format!(
                "upload {upload_id} points at missing artifact {existing}"
            ))
        });
    }
    tx.execute(
        "INSERT INTO orch_artifacts (id, mission_id, staging_client_id, sha256, bytes,
            media_type, relative_path, content_state, pinned, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            artifact.id.as_str(),
            artifact.mission_id.as_ref().map(|id| id.as_str()),
            artifact.staging_client_id,
            artifact.sha256,
            artifact.bytes,
            artifact.media_type,
            artifact.relative_path,
            artifact.content_state,
            if artifact.pinned { 1 } else { 0 },
            artifact.created_at,
        ],
    )?;
    tx.execute(
        "UPDATE orch_uploads SET committed_artifact_id = ?2 WHERE id = ?1",
        params![upload_id.as_str(), artifact.id.as_str()],
    )?;
    tx.commit()?;
    Ok(artifact.clone())
}

pub fn get_artifact(conn: &Connection, id: &Id) -> MissionStoreResult<Option<ArtifactRow>> {
    let row = conn
        .query_row(
            "SELECT id, mission_id, staging_client_id, sha256, bytes, media_type,
                relative_path, content_state, pinned, created_at
             FROM orch_artifacts WHERE id = ?1",
            params![id.as_str()],
            row_to_artifact,
        )
        .optional()?;
    Ok(row)
}

/// Expired uncommitted uploads (1 h) for the sweep. Returns temp paths.
pub fn expired_uploads(conn: &Connection, now_iso: &str) -> MissionStoreResult<Vec<(Id, String)>> {
    let mut statement = conn.prepare(
        "SELECT id, temp_relative_path FROM orch_uploads
         WHERE committed_artifact_id IS NULL AND expires_at < ?1",
    )?;
    let rows = statement
        .query_map(params![now_iso], |row| {
            Ok((
                Id::parse(&row.get::<_, String>(0)?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        5,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?,
                row.get::<_, String>(1)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Upload label of daemon-generated display bodies (`mission.activity`
/// windows): copies of the run's durable tail, never mission evidence.
pub const DISPLAY_CLIENT: &str = "daemon.display";

/// Display bodies created before `cutoff_iso`, as `(upload, relative path)`.
pub fn stale_display_bodies(
    conn: &Connection,
    cutoff_iso: &str,
) -> MissionStoreResult<Vec<(Id, String)>> {
    let mut statement = conn.prepare(
        "SELECT u.id, a.relative_path FROM orch_uploads AS u
         JOIN orch_artifacts AS a ON a.id = u.committed_artifact_id
         WHERE u.client_id = ?1 AND a.pinned = 0 AND a.created_at < ?2",
    )?;
    let rows = statement
        .query_map(params![DISPLAY_CLIENT, cutoff_iso], |row| {
            Ok((
                Id::parse(&row.get::<_, String>(0)?).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?,
                row.get::<_, String>(1)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Close a display body whose file was removed: the artifact row stays as
/// `expired` (metadata and hash remain readable), its upload row goes.
pub fn expire_display_body(conn: &mut Connection, upload_id: &Id) -> MissionStoreResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE orch_artifacts SET content_state = 'expired'
         WHERE id = (SELECT committed_artifact_id FROM orch_uploads
                     WHERE id = ?1 AND client_id = ?2)",
        params![upload_id.as_str(), DISPLAY_CLIENT],
    )?;
    tx.execute(
        "DELETE FROM orch_uploads WHERE id = ?1 AND client_id = ?2",
        params![upload_id.as_str(), DISPLAY_CLIENT],
    )?;
    tx.commit()?;
    Ok(())
}

/// Add every id written in `text` (the hyphenated form ids are stored in).
pub fn collect_ids(text: &[u8], ids: &mut HashSet<String>) {
    let mut at = 0;
    while let Some(window) = text.get(at..at + 36) {
        let is_id = window.iter().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        });
        if is_id {
            ids.insert(String::from_utf8_lossy(window).to_ascii_lowercase());
            at += 36;
        } else {
            at += 1;
        }
    }
}

/// Every id a record outside the artifact tables names. It reads all tables,
/// so one added later cannot be forgotten here.
pub fn named_ids(conn: &Connection) -> MissionStoreResult<HashSet<String>> {
    let tables = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT IN ('orch_artifacts', 'orch_uploads')",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut ids = HashSet::new();
    for table in tables {
        let mut statement = conn.prepare(&format!("SELECT * FROM \"{table}\""))?;
        let columns = statement.column_count();
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            for column in 0..columns {
                if let ValueRef::Text(value) | ValueRef::Blob(value) = row.get_ref(column)? {
                    collect_ids(value, &mut ids);
                }
            }
        }
    }
    Ok(ids)
}

/// Unpinned mission bodies created before `cutoff_iso` that `named` lacks, as
/// `(id, bytes)`.
pub fn unnamed_artifacts(
    conn: &Connection,
    cutoff_iso: &str,
    named: &HashSet<String>,
) -> MissionStoreResult<Vec<(Id, u64)>> {
    let mut statement = conn.prepare(
        "SELECT id, bytes FROM orch_artifacts WHERE content_state = 'available'
         AND pinned = 0 AND mission_id IS NOT NULL AND created_at < ?1",
    )?;
    let mut rows = statement.query([cutoff_iso])?;
    let mut unnamed = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if !named.contains(&id) {
            let id = Id::parse(&id).map_err(|e| MissionStoreError::Corrupt(e.to_string()))?;
            unnamed.push((id, row.get::<_, i64>(1)?.max(0) as u64));
        }
    }
    Ok(unnamed)
}

/// Ended missions that hold an unpinned body created before `cutoff_iso`.
pub fn ended_missions_with_bodies(
    conn: &Connection,
    cutoff_iso: &str,
) -> MissionStoreResult<Vec<Id>> {
    let mut statement = conn.prepare(
        "SELECT m.id FROM orch_missions AS m
         WHERE m.state IN ('completed','failed','cancelled')
         AND json_extract(m.document_json, '$.content_pinned_at') IS NULL AND EXISTS (
             SELECT 1 FROM orch_artifacts AS a WHERE a.mission_id = m.id
             AND a.content_state = 'available' AND a.pinned = 0 AND a.created_at < ?1)",
    )?;
    let ids = statement.query_map([cutoff_iso], |row| row.get::<_, String>(0))?;
    ids.map(|id| Id::parse(&id?).map_err(|e| MissionStoreError::Corrupt(e.to_string())))
        .collect()
}

/// Expire a mission's unpinned bodies created before `cutoff_iso` while their
/// files still exist; [`closed_bodies`] lists them until the files are gone.
/// The user may have pinned the mission since the sweep read its list.
fn close_bodies(conn: &Connection, mission: &Id, cutoff_iso: &str) -> MissionStoreResult<()> {
    conn.execute(
        "UPDATE orch_artifacts SET content_state = 'expired' WHERE mission_id = ?1
         AND content_state = 'available' AND pinned = 0 AND created_at < ?2
         AND NOT EXISTS (SELECT 1 FROM orch_missions WHERE id = ?1
             AND json_extract(document_json, '$.content_pinned_at') IS NOT NULL)",
        params![mission.as_str(), cutoff_iso],
    )?;
    Ok(())
}

/// Whether the retention period already took everything a pin could keep.
pub fn only_expired_bodies(conn: &Connection, mission: &Id) -> MissionStoreResult<bool> {
    Ok(conn.query_row(
        "SELECT COUNT(*) > 0 AND SUM(content_state = 'available') = 0
         FROM orch_artifacts WHERE mission_id = ?1 AND pinned = 0",
        [mission.as_str()],
        |row| row.get(0),
    )?)
}

/// Expired artifacts whose files are still to be deleted, as `(id, bytes)`.
pub fn closed_bodies(conn: &Connection) -> MissionStoreResult<Vec<(Id, u64)>> {
    // An artifact keeps the id of its upload.
    let mut statement = conn.prepare(
        "SELECT a.id, a.bytes FROM orch_artifacts AS a JOIN orch_uploads AS u ON u.id = a.id
         WHERE a.content_state = 'expired'",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    rows.map(|row| {
        let (id, bytes) = row?;
        let id = Id::parse(&id).map_err(|e| MissionStoreError::Corrupt(e.to_string()))?;
        Ok((id, bytes.max(0) as u64))
    })
    .collect()
}

/// Close artifacts whose files were removed: their rows stay as `expired`,
/// their upload rows go.
fn expire_artifacts(conn: &mut Connection, ids: &[Id]) -> MissionStoreResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for id in ids {
        tx.execute(
            "UPDATE orch_artifacts SET content_state = 'expired' WHERE id = ?1",
            [id.as_str()],
        )?;
        // An artifact keeps the id of its upload.
        tx.execute(
            "DELETE FROM orch_uploads WHERE id = ?1 AND committed_artifact_id = ?1",
            [id.as_str()],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// A commit may have won since the sweep read the list. Keep the row
/// discoverable by the next sweep if unlinking fails or the daemon exits.
fn claim_expired_upload(conn: &mut Connection, id: &Id) -> MissionStoreResult<()> {
    let claimed = conn.execute(
        "UPDATE orch_uploads SET client_id = ?2
         WHERE id = ?1 AND committed_artifact_id IS NULL AND expires_at < ?3
         AND NOT EXISTS (SELECT 1 FROM orch_artifacts WHERE id = ?1)",
        params![id.as_str(), CLEANUP_CLIENT, crate::time::now_iso8601()],
    )?;
    if claimed != 1 {
        return Err(MissionStoreError::InvalidState(format!(
            "upload {id} is not available for cleanup"
        )));
    }
    Ok(())
}

pub fn drop_upload(conn: &mut Connection, id: &Id) -> MissionStoreResult<()> {
    let deleted = conn.execute(
        "DELETE FROM orch_uploads WHERE id = ?1 AND client_id = ?2 AND committed_artifact_id IS NULL",
        params![id.as_str(), CLEANUP_CLIENT],
    )?;
    if deleted != 1 {
        return Err(MissionStoreError::InvalidState(format!(
            "upload {id} is no longer pending"
        )));
    }
    Ok(())
}

/// Writer-side upload operations (one command enum keeps the channel small).
pub enum UploadOp {
    Insert(UploadRow),
    Advance {
        id: Id,
        from_offset: i64,
        to_offset: i64,
    },
    ClaimExpired(Id),
    Drop(Id),
    /// [`expire_display_body`].
    ExpireDisplay(Id),
    /// [`expire_artifacts`].
    Expire(Vec<Id>),
    /// [`close_bodies`].
    Close {
        mission: Id,
        cutoff_iso: String,
    },
}

pub fn apply_upload_op(conn: &mut Connection, op: &UploadOp) -> MissionStoreResult<()> {
    match op {
        UploadOp::Insert(upload) => insert_upload(conn, upload),
        UploadOp::Advance {
            id,
            from_offset,
            to_offset,
        } => advance_upload(conn, id, *from_offset, *to_offset),
        UploadOp::ClaimExpired(id) => claim_expired_upload(conn, id),
        UploadOp::Drop(id) => drop_upload(conn, id),
        UploadOp::ExpireDisplay(id) => expire_display_body(conn, id),
        UploadOp::Expire(ids) => expire_artifacts(conn, ids),
        UploadOp::Close {
            mission,
            cutoff_iso,
        } => close_bodies(conn, mission, cutoff_iso),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_found_in_every_table_except_the_artifact_tables() {
        let id = |n: u8| format!("0000000{n}-0000-4000-8000-000000000000");
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE orch_artifacts (id TEXT); INSERT INTO orch_artifacts VALUES ('{}');
             CREATE TABLE orch_uploads (id TEXT); INSERT INTO orch_uploads VALUES ('{}');
             CREATE TABLE \"later table\" (n INTEGER, document TEXT, raw BLOB);
             INSERT INTO \"later table\" VALUES (1, '{{\"a\":\"{}\",\"b\":\"x{}{}-\"}}', NULL);
             INSERT INTO \"later table\" VALUES (2, NULL, CAST('{}' AS BLOB));",
            id(1),
            id(2),
            id(3),
            id(4),
            id(5),
            id(6),
        ))
        .unwrap();
        assert_eq!(
            named_ids(&conn).unwrap(),
            HashSet::from([id(3), id(4), id(5), id(6)])
        );

        let mut found = HashSet::new();
        collect_ids(b"ABCDEF01-0000-4000-8000-00000000000", &mut found);
        assert!(found.is_empty(), "one digit short");
        collect_ids(b"ABCDEF01-0000-4000-8000-000000000000", &mut found);
        assert_eq!(
            found,
            HashSet::from(["abcdef01-0000-4000-8000-000000000000".to_owned()])
        );
    }
}
