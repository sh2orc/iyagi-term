use std::collections::HashMap;
use std::fs;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use base64::Engine;
use term_contracts::error::{ErrorCode, RpcError};

/// The app's paste limit (`PASTE_IMAGE_MAX_BYTES`): the app checks it before
/// uploading and says "too large", so a lower limit here would turn a paste
/// that works on a local pane into a generic failure on a remote one.
pub const MAX_UPLOAD_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_UPLOAD_CHUNK_BYTES: usize = 32 * 1024;
const MAX_ENCODED_CHUNK_BYTES: usize = 4 * MAX_UPLOAD_CHUNK_BYTES.div_ceil(3);
const UPLOAD_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
const FILE_PREFIX: &str = "iyagi-upload-";
/// Unfinished uploads kept at once. The app sends one image at a time per
/// paste, so this bounds only abandoned ones (see [`UploadStore::begin`]).
const MAX_OPEN_UPLOADS: usize = 8;

struct Upload {
    file: fs::File,
    temp_path: PathBuf,
    final_path: PathBuf,
    expected_size: u64,
    received: u64,
    next_seq: u64,
    /// So a resent chunk whose answer was lost is recognized, not rejected.
    last_chunk: Vec<u8>,
    created_at: SystemTime,
}

/// The app resends a chunk or `end` once after a lost answer or a failed
/// write (`realClient` retries retryable errors), so both must be repeatable.
pub struct UploadStore {
    root: PathBuf,
    uploads: Mutex<HashMap<String, Upload>>,
    /// Finished uploads, so a resent `end` reports the same file.
    finished: Mutex<HashMap<String, (String, SystemTime)>>,
}

impl UploadStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            uploads: Mutex::new(HashMap::new()),
            finished: Mutex::new(HashMap::new()),
        }
    }

    pub fn begin(&self, name: &str, size: u64) -> Result<String, RpcError> {
        validate_file_name(name)?;
        if size == 0 || size > MAX_UPLOAD_BYTES {
            return Err(invalid(format!(
                "upload size must be between 1 byte and {} MiB",
                MAX_UPLOAD_BYTES >> 20
            )));
        }
        self.prepare_root()?;
        let now = SystemTime::now();
        self.uploads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, upload| !is_stale(upload.created_at, now));
        self.finished
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, (_, finished_at)| !is_stale(*finished_at, now));
        prune_expired(&self.root, now);

        let upload_id = uuid::Uuid::new_v4().simple().to_string();
        let file_name = format!("{FILE_PREFIX}{upload_id}-{name}");
        // The terminal consuming the uploaded path may have a different working directory.
        let root = std::path::absolute(&self.root).map_err(io_error)?;
        let final_path = root.join(&file_name);
        let temp_path = root.join(format!("{file_name}.part"));
        let file = create_private_new(&temp_path).map_err(io_error)?;
        let mut uploads = self.uploads.lock().unwrap_or_else(|p| p.into_inner());
        // An unfinished upload keeps its file open, its `.part` and its last
        // chunk until it ends or turns stale a day later. Ones whose sender
        // went away (a dropped connection, or a resent `begin` whose answer was
        // lost) must not pile up until the daemon runs out of file handles.
        while uploads.len() >= MAX_OPEN_UPLOADS {
            let oldest = uploads
                .iter()
                .min_by_key(|(_, upload)| upload.created_at)
                .map(|(id, _)| id.clone());
            let Some(Upload {
                file, temp_path, ..
            }) = oldest.and_then(|id| uploads.remove(&id))
            else {
                break;
            };
            drop(file); // Windows cannot remove a file that is still open.
            let _ = fs::remove_file(temp_path);
        }
        uploads.insert(
            upload_id.clone(),
            Upload {
                file,
                temp_path,
                final_path,
                expected_size: size,
                received: 0,
                next_seq: 0,
                last_chunk: Vec::new(),
                created_at: now,
            },
        );
        Ok(upload_id)
    }

    pub fn chunk(&self, upload_id: &str, seq: u64, data_b64: &str) -> Result<u64, RpcError> {
        let bytes = decode_chunk(data_b64)?;
        let mut uploads = self.uploads.lock().unwrap_or_else(|p| p.into_inner());
        let upload = uploads.get_mut(upload_id).ok_or_else(|| {
            RpcError::new(
                ErrorCode::InvalidState,
                "upload not found or already completed",
            )
        })?;
        if upload.next_seq.checked_sub(1) == Some(seq) {
            return if bytes == upload.last_chunk {
                Ok(upload.received)
            } else {
                Err(RpcError::new(
                    ErrorCode::RequestConflict,
                    "upload chunk was already written with different bytes",
                ))
            };
        }
        if seq != upload.next_seq {
            return Err(invalid("upload chunk sequence is out of order"));
        }
        let received = upload.received.saturating_add(bytes.len() as u64);
        if received > upload.expected_size || received > MAX_UPLOAD_BYTES {
            return Err(invalid(format!(
                "upload exceeds its declared size or the {} MiB limit",
                MAX_UPLOAD_BYTES >> 20
            )));
        }
        // Write at the accepted length: a failed write (a full disk) may have
        // left part of this chunk behind, and the resent chunk must replace it.
        upload
            .file
            .seek(SeekFrom::Start(upload.received))
            .and_then(|_| upload.file.write_all(&bytes))
            .map_err(io_error)?;
        upload.received = received;
        upload.next_seq = upload.next_seq.saturating_add(1);
        upload.last_chunk = bytes;
        Ok(received)
    }

    pub fn end(&self, upload_id: &str) -> Result<String, RpcError> {
        let mut uploads = self.uploads.lock().unwrap_or_else(|p| p.into_inner());
        let (temp_path, final_path) = {
            let Some(upload) = uploads.get_mut(upload_id) else {
                let finished = self.finished.lock().unwrap_or_else(|p| p.into_inner());
                return finished
                    .get(upload_id)
                    .map(|(path, _)| path.clone())
                    .ok_or_else(|| {
                        RpcError::new(
                            ErrorCode::InvalidState,
                            "upload not found or already completed",
                        )
                    });
            };
            if upload.received != upload.expected_size {
                return Err(RpcError::new(
                    ErrorCode::InvalidState,
                    "upload is incomplete",
                ));
            }
            upload.file.sync_all().map_err(io_error)?;
            (upload.temp_path.clone(), upload.final_path.clone())
        };
        fs::rename(&temp_path, &final_path).map_err(io_error)?;
        uploads.remove(upload_id);
        let path = final_path.to_string_lossy().into_owned();
        self.finished
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(upload_id.to_owned(), (path.clone(), SystemTime::now()));
        Ok(path)
    }

    fn prepare_root(&self) -> Result<(), RpcError> {
        fs::create_dir_all(&self.root).map_err(io_error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
        }
        Ok(())
    }
}

fn validate_file_name(name: &str) -> Result<(), RpcError> {
    if name.is_empty()
        || name.len() > 128
        || matches!(name, "." | "..")
        || name
            .chars()
            .any(|c| c == '/' || c == '\\' || c.is_control())
    {
        return Err(invalid(
            "upload name must be a plain file name of at most 128 bytes",
        ));
    }
    Ok(())
}

fn decode_chunk(data_b64: &str) -> Result<Vec<u8>, RpcError> {
    if data_b64.is_empty() || data_b64.len() > MAX_ENCODED_CHUNK_BYTES {
        return Err(invalid("upload chunk must contain 1 to 32768 raw bytes"));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|_| invalid("upload chunk is not valid base64"))?;
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD_CHUNK_BYTES {
        return Err(invalid("upload chunk must contain 1 to 32768 raw bytes"));
    }
    Ok(bytes)
}

fn create_private_new(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn is_stale(modified: SystemTime, now: SystemTime) -> bool {
    now.duration_since(modified)
        .is_ok_and(|age| age > UPLOAD_RETENTION)
}

fn prune_expired(root: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(FILE_PREFIX) {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .is_some_and(|modified| is_stale(modified, now));
        if stale {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

fn io_error(error: std::io::Error) -> RpcError {
    RpcError::new(
        ErrorCode::DaemonUnavailable,
        format!("upload storage failed: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use serde_json::json;

    #[test]
    fn attachment_from_relative_upload_dir_is_readable_from_another_directory() {
        let root = tempfile::tempdir_in(".").unwrap();
        let relative_root = PathBuf::from(root.path().file_name().unwrap());
        let store = UploadStore::new(relative_root.join("uploads"));
        let id = store.begin("screen.png", 3).unwrap();
        store.chunk(&id, 0, &STANDARD.encode(b"png")).unwrap();
        let path = store.end(&id).unwrap();

        let terminal_dir = tempfile::tempdir().unwrap();
        assert_eq!(fs::read(terminal_dir.path().join(&path)).unwrap(), b"png");
        assert_eq!(store.end(&id).unwrap(), path);
    }

    #[test]
    fn upload_round_trip_enforces_sequence_and_private_permissions() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = UploadStore::new(temp.path().join("uploads"));
        let first = vec![1u8; 20_000];
        let second = vec![2u8; 12_000];
        let upload_id = store
            .begin("screen.png", (first.len() + second.len()) as u64)
            .expect("begin");
        assert_eq!(
            store.chunk(&upload_id, 0, &STANDARD.encode(&first)),
            Ok(first.len() as u64)
        );
        assert!(store
            .chunk(&upload_id, 2, &STANDARD.encode(&second))
            .is_err());
        assert_eq!(
            store.chunk(&upload_id, 1, &STANDARD.encode(&second)),
            Ok((first.len() + second.len()) as u64)
        );
        assert!(store.end("missing").is_err());
        let path = store.end(&upload_id).expect("finish");
        let mut expected = first;
        expected.extend(second);
        assert_eq!(fs::read(&path).expect("uploaded bytes"), expected);
        assert_eq!(store.end(&upload_id), Ok(path.clone()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(temp.path().join("uploads"))
                    .expect("upload dir")
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(path)
                    .expect("upload file")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn upload_rejects_paths_bad_sizes_oversize_chunks_and_early_finish() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = UploadStore::new(temp.path().join("uploads"));
        for name in ["", "../x", "a/b", "a\\b", ".", ".."] {
            assert!(store.begin(name, 1).is_err(), "{name}");
        }
        assert!(store.begin("x.png", 0).is_err());
        assert!(store.begin("x.png", MAX_UPLOAD_BYTES + 1).is_err());
        assert!(decode_chunk(&STANDARD.encode(vec![0u8; MAX_UPLOAD_CHUNK_BYTES + 1])).is_err());
        assert!(decode_chunk("not base64").is_err());

        let upload_id = store.begin("x.png", 2).expect("begin");
        assert!(store
            .chunk(&upload_id, 0, &STANDARD.encode([1, 2, 3]))
            .is_err());
        assert!(store.end(&upload_id).is_err());
        store
            .chunk(&upload_id, 0, &STANDARD.encode([1]))
            .expect("first");
        assert!(store.end(&upload_id).is_err());
        store
            .chunk(&upload_id, 1, &STANDARD.encode([2]))
            .expect("second");
        assert!(store.end(&upload_id).is_ok());
    }

    #[test]
    fn a_resent_chunk_replaces_what_a_failed_write_left_behind() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = UploadStore::new(temp.path().join("uploads"));
        let first = vec![1u8; MAX_UPLOAD_CHUNK_BYTES];
        let second = vec![2u8; 20_000];
        let upload_id = store
            .begin("shot.png", (first.len() + second.len()) as u64)
            .expect("begin");
        store
            .chunk(&upload_id, 0, &STANDARD.encode(&first))
            .expect("first");
        // A write that fails part-way (a full disk) leaves bytes past the
        // accepted length; the app then resends the same chunk.
        let mut uploads = store.uploads.lock().unwrap();
        let file = &mut uploads.get_mut(&upload_id).unwrap().file;
        file.write_all(&second[..5_000]).expect("partial write");
        drop(uploads);
        store
            .chunk(&upload_id, 1, &STANDARD.encode(&second))
            .expect("resent chunk");
        let bytes = fs::read(store.end(&upload_id).expect("finish")).expect("uploaded bytes");
        assert_eq!(bytes.len(), first.len() + second.len());
        assert!(bytes[..first.len()] == first[..] && bytes[first.len()..] == second[..]);
    }

    #[test]
    fn resending_a_step_whose_answer_was_lost_repeats_the_answer() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = UploadStore::new(temp.path().join("uploads"));
        let upload_id = store.begin("shot.png", 4).expect("begin");
        assert_eq!(store.chunk(&upload_id, 0, &STANDARD.encode([1, 2])), Ok(2));
        assert_eq!(store.chunk(&upload_id, 0, &STANDARD.encode([1, 2])), Ok(2));
        assert_eq!(
            store
                .chunk(&upload_id, 0, &STANDARD.encode([9, 9]))
                .map_err(|error| error.code),
            Err(ErrorCode::RequestConflict)
        );
        assert_eq!(store.chunk(&upload_id, 1, &STANDARD.encode([3, 4])), Ok(4));
        assert!(
            store
                .chunk(&upload_id, 0, &STANDARD.encode([1, 2]))
                .is_err(),
            "only the last chunk can be resent"
        );
        let path = store.end(&upload_id).expect("finish");
        assert_eq!(store.end(&upload_id), Ok(path.clone()));
        assert_eq!(fs::read(&path).expect("uploaded bytes"), [1, 2, 3, 4]);
        assert!(store.end("missing").is_err());
    }

    #[test]
    fn an_image_at_the_apps_paste_limit_can_be_uploaded() {
        let app_source = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../src/features/terminal/clipboardImage.ts"),
        )
        .expect("the app's paste limit");
        let app_limit: u64 = app_source
            .split("export const PASTE_IMAGE_MAX_BYTES = ")
            .nth(1)
            .and_then(|rest| rest.split(';').next())
            .expect("PASTE_IMAGE_MAX_BYTES")
            .split('*')
            .map(|factor| factor.trim().parse::<u64>().expect("integer factor"))
            .product();
        assert_eq!(MAX_UPLOAD_BYTES, app_limit);
        let temp = tempfile::tempdir().expect("tempdir");
        let store = UploadStore::new(temp.path().join("uploads"));
        assert!(store.begin("shot.png", app_limit).is_ok());
    }

    #[test]
    fn maximum_chunk_fits_one_rpc_frame() {
        let value = json!({
            "v": 1,
            "id": "upload-chunk",
            "method": "host.upload_chunk",
            "params": {
                "upload_id": "0123456789abcdef0123456789abcdef",
                "seq": 0,
                "data_b64": STANDARD.encode(vec![b'x'; MAX_UPLOAD_CHUNK_BYTES]),
            }
        });
        let frame = term_contracts::rpc::encode_frame(&value).expect("frame");
        assert!(frame.len() <= term_contracts::rpc::MAX_FRAME_BYTES);
    }

    #[test]
    fn abandoned_uploads_give_way_instead_of_holding_files_for_a_day() {
        let temp = tempfile::tempdir().expect("tempdir");
        let root = temp.path().join("uploads");
        let store = UploadStore::new(root.clone());
        let oldest = store.begin("a.png", 8).expect("begin");
        store
            .chunk(&oldest, 0, &STANDARD.encode([1u8; 4]))
            .expect("chunk");
        // Begins whose answers were lost, or whose senders went away.
        let mut newest = String::new();
        for _ in 0..4 * MAX_OPEN_UPLOADS {
            newest = store.begin("b.png", 8).expect("begin");
        }
        assert_eq!(store.uploads.lock().unwrap().len(), MAX_OPEN_UPLOADS);
        let parts = fs::read_dir(&root)
            .expect("upload dir")
            .filter(|entry| {
                entry
                    .as_ref()
                    .is_ok_and(|entry| entry.file_name().to_string_lossy().ends_with(".part"))
            })
            .count();
        assert_eq!(parts, MAX_OPEN_UPLOADS, "given-way uploads leave no .part");
        // The oldest gave way: its sender learns so on its next chunk.
        assert_eq!(
            store
                .chunk(&oldest, 1, &STANDARD.encode([1u8; 4]))
                .map_err(|error| error.code),
            Err(ErrorCode::InvalidState)
        );
        store
            .chunk(&newest, 0, &STANDARD.encode([2u8; 8]))
            .expect("chunk");
        let path = store.end(&newest).expect("end");
        assert_eq!(fs::read(path).expect("uploaded bytes"), vec![2u8; 8]);
    }

    #[test]
    fn retention_uses_a_full_day() {
        let now = SystemTime::now();
        assert!(is_stale(now - Duration::from_secs(25 * 60 * 60), now));
        assert!(!is_stale(now - Duration::from_secs(23 * 60 * 60), now));
    }
}
