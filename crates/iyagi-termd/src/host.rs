use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use base64::Engine;
use term_contracts::error::{ErrorCode, RpcError};

pub const MAX_UPLOAD_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_UPLOAD_CHUNK_BYTES: usize = 32 * 1024;
const MAX_ENCODED_CHUNK_BYTES: usize = 4 * ((MAX_UPLOAD_CHUNK_BYTES + 2) / 3);
const UPLOAD_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
const FILE_PREFIX: &str = "iyagi-upload-";

struct Upload {
    file: fs::File,
    temp_path: PathBuf,
    final_path: PathBuf,
    expected_size: u64,
    received: u64,
    next_seq: u64,
    created_at: SystemTime,
}

pub struct UploadStore {
    root: PathBuf,
    uploads: Mutex<HashMap<String, Upload>>,
}

impl UploadStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            uploads: Mutex::new(HashMap::new()),
        }
    }

    pub fn begin(&self, name: &str, size: u64) -> Result<String, RpcError> {
        validate_file_name(name)?;
        if size == 0 || size > MAX_UPLOAD_BYTES {
            return Err(invalid("upload size must be between 1 byte and 20 MiB"));
        }
        self.prepare_root()?;
        let now = SystemTime::now();
        self.uploads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, upload| !is_stale(upload.created_at, now));
        prune_expired(&self.root, now);

        let upload_id = uuid::Uuid::new_v4().simple().to_string();
        let file_name = format!("{FILE_PREFIX}{upload_id}-{name}");
        let final_path = self.root.join(&file_name);
        let temp_path = self.root.join(format!("{file_name}.part"));
        let file = create_private_new(&temp_path).map_err(io_error)?;
        self.uploads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(
                upload_id.clone(),
                Upload {
                    file,
                    temp_path,
                    final_path,
                    expected_size: size,
                    received: 0,
                    next_seq: 0,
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
        if seq != upload.next_seq {
            return Err(invalid("upload chunk sequence is out of order"));
        }
        let received = upload.received.saturating_add(bytes.len() as u64);
        if received > upload.expected_size || received > MAX_UPLOAD_BYTES {
            return Err(invalid(
                "upload exceeds its declared size or the 20 MiB limit",
            ));
        }
        upload.file.write_all(&bytes).map_err(io_error)?;
        upload.received = received;
        upload.next_seq = upload.next_seq.saturating_add(1);
        Ok(received)
    }

    pub fn end(&self, upload_id: &str) -> Result<String, RpcError> {
        let mut uploads = self.uploads.lock().unwrap_or_else(|p| p.into_inner());
        let (temp_path, final_path) = {
            let upload = uploads.get_mut(upload_id).ok_or_else(|| {
                RpcError::new(
                    ErrorCode::InvalidState,
                    "upload not found or already completed",
                )
            })?;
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
        Ok(final_path.to_string_lossy().into_owned())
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
        assert!(store.end(&upload_id).is_err());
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
    fn retention_uses_a_full_day() {
        let now = SystemTime::now();
        assert!(is_stale(now - Duration::from_secs(25 * 60 * 60), now));
        assert!(!is_stale(now - Duration::from_secs(23 * 60 * 60), now));
    }
}
