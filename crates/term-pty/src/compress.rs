//! Closed-segment gzip compression (resource plan §3.10).
//!
//! Retention compresses a closed segment `<id>.mtj.<k>` into
//! `<id>.mtj.<k>.gz` once its session has no live writer and no attached
//! view; the writer never sees a `.gz` name, so the hot output path is
//! untouched. Readers open segments through [`open_segment`], which
//! substitutes an in-memory decode for a `.gz` file — a segment is capped
//! (16 MiB by default, hard-capped here), so the decode is bounded and the
//! byte offsets inside the decompressed bytes are the offsets the writer
//! published. Budget accounting stays two-sided on purpose: the global
//! journal budget counts logical (reserved) bytes, and compression releases
//! the difference as soon as the smaller file is durable, so released bytes
//! always sum to what the writer reserved.

use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

/// A reader over a segment, raw file or decompressed gzip alike.
pub trait ReadSeek: Read + Seek {}
impl<T: Read + Seek> ReadSeek for T {}

/// Hard cap for one decompressed segment. The rolling writer closes at
/// `journal_segment_bytes` (16 MiB by default) plus at most one record, so
/// anything larger than this is not a segment we wrote.
const MAX_DECOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

/// Compression level for the retention pass — gzip's default 6.
#[inline]
fn compress_level() -> Compression {
    Compression::new(6)
}

/// `<path>.gz` — the compressed name of a segment file.
pub fn gz_variant(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".gz");
    PathBuf::from(os)
}

/// True when `path` itself names a compressed segment.
pub fn is_gz(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "gz")
}

/// Open a journal segment for reading. A raw name whose file is missing
/// falls back to its `.gz` variant, so callers may keep passing the
/// canonical raw name; a path that already ends in `.gz` is decompressed
/// directly. Returns the reader and the logical (uncompressed) length.
pub fn open_segment(path: &Path) -> io::Result<(Box<dyn ReadSeek>, u64)> {
    let from_gz = |gz: &Path| {
        let bytes = decompress(gz)?;
        let len = bytes.len() as u64;
        Ok::<_, io::Error>((Box::new(io::Cursor::new(bytes)) as Box<dyn ReadSeek>, len))
    };
    if is_gz(path) {
        return from_gz(path);
    }
    match File::open(path) {
        Ok(file) => {
            let len = file.metadata()?.len();
            Ok((Box::new(file), len))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let gz = gz_variant(path);
            if gz.is_file() {
                from_gz(&gz)
            } else {
                // Keep the original NotFound for the raw name: the rotation
                // race handling in `scan_window_segments` matches on it.
                Err(error)
            }
        }
        Err(error) => Err(error),
    }
}

fn decompress(path: &Path) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let mut bytes = Vec::new();
    GzDecoder::new(BufReader::new(file))
        .take(MAX_DECOMPRESSED_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_DECOMPRESSED_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "decompressed journal segment exceeds the 64 MiB cap",
        ));
    }
    Ok(bytes)
}

/// Compress `raw` (a closed segment) into `raw.gz` durably, then unlink
/// `raw`. Returns `(raw_len, gz_len)`. Every failure leaves the raw segment
/// in place; a leftover temp file (crash mid-compression) is invisible to
/// segment listing and the next retention pass removes it.
pub fn compress_segment(raw: &Path) -> io::Result<(u64, u64)> {
    let gz = gz_variant(raw);
    let mut tmp = gz.clone().into_os_string();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    let source = File::open(raw)?;
    let raw_len = source.metadata()?.len();
    let mut encoder = GzEncoder::new(File::create(&tmp)?, compress_level());
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    io::copy(&mut reader, &mut encoder)?;
    let mut file = encoder.finish()?;
    file.flush()?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, &gz)?;
    if let Err(error) = sync_parent(&gz) {
        // The rename may not be durable: undo it and keep the raw segment.
        let _ = std::fs::remove_file(&gz);
        let _ = sync_parent(&gz);
        return Err(error);
    }
    let gz_len = std::fs::metadata(&gz).map(|meta| meta.len()).unwrap_or(0);
    std::fs::remove_file(raw)?;
    sync_parent(&gz)?;
    Ok((raw_len, gz_len))
}

fn sync_parent(path: &Path) -> io::Result<()> {
    // Directory fsync exists on unix; Windows has no per-directory handle
    // to sync (the rename itself is what needs durability there), so a
    // failed open must not fail the whole compression.
    #[cfg(unix)]
    {
        let Some(parent) = path.parent() else {
            return Ok(());
        };
        File::open(parent)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

/// Logical (uncompressed) size of a segment file without decompressing it:
/// the gzip ISIZE trailer. A raw path returns its metadata length; a gz path
/// whose trailer cannot be read falls back to the compressed size — an
/// under-estimate, which only makes replay budgets conservative.
pub fn segment_logical_bytes(path: &Path) -> u64 {
    let len = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    if !is_gz(path) || len < 4 {
        return len;
    }
    File::open(path)
        .and_then(|mut file| {
            file.seek(SeekFrom::End(-4))?;
            let mut trailer = [0u8; 4];
            file.read_exact(&mut trailer)?;
            Ok(u32::from_le_bytes(trailer))
        })
        .map(|size| match size {
            u32::MAX => len,
            size => u64::from(size),
        })
        .unwrap_or(len)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compress_then_open_returns_the_same_bytes_and_logical_len() {
        let dir = tempfile_dir();
        let raw = dir.join("s.mtj.0");
        let body: Vec<u8> = "iyagi journal segment payload. ".repeat(4096).into_bytes();
        std::fs::write(&raw, &body).unwrap();
        let (raw_len, gz_len) = compress_segment(&raw).unwrap();
        assert_eq!(raw_len, body.len() as u64);
        assert!(
            gz_len < raw_len / 4,
            "repetitive payload must compress well"
        );
        assert!(!raw.exists(), "the raw segment is unlinked after success");

        let (mut reader, len) = open_segment(&raw).unwrap();
        assert_eq!(len, raw_len);
        let mut back = Vec::new();
        reader.read_to_end(&mut back).unwrap();
        assert_eq!(back, body);
    }

    #[test]
    fn open_by_the_gz_name_reads_the_same_bytes() {
        let dir = tempfile_dir();
        let raw = dir.join("s.mtj.1");
        std::fs::write(&raw, b"0123456789abcdef").unwrap();
        compress_segment(&raw).unwrap();
        let gz = gz_variant(&raw);
        assert!(gz.is_file());
        let (mut reader, len) = open_segment(&gz).unwrap();
        assert_eq!(len, 16);
        let mut back = Vec::new();
        reader.read_to_end(&mut back).unwrap();
        assert_eq!(back, b"0123456789abcdef");
    }

    #[test]
    fn a_corrupt_gzip_is_rejected_and_reports_invalid_data() {
        let dir = tempfile_dir();
        let raw = dir.join("s.mtj.0");
        std::fs::write(&raw, vec![7u8; 2048]).unwrap();
        compress_segment(&raw).unwrap();
        let gz = gz_variant(&raw);
        // Flip one byte in the compressed body (offset 32, past the header).
        let mut bytes = std::fs::read(&gz).unwrap();
        bytes[32] ^= 0xff;
        std::fs::write(&gz, &bytes).unwrap();
        let error = match open_segment(&raw) {
            Err(error) => error,
            Ok(_) => panic!("a corrupt gzip must fail the open"),
        };
        assert!(
            matches!(
                error.kind(),
                io::ErrorKind::InvalidData
                    | io::ErrorKind::InvalidInput
                    | io::ErrorKind::UnexpectedEof
            ),
            "corrupt gzip must fail the open, got {error:?}"
        );
    }

    #[test]
    fn logical_bytes_read_the_isize_trailer() {
        let dir = tempfile_dir();
        let raw = dir.join("s.mtj.0");
        std::fs::write(&raw, vec![b'x'; 100_000]).unwrap();
        compress_segment(&raw).unwrap();
        assert_eq!(segment_logical_bytes(&gz_variant(&raw)), 100_000);
        // A raw path reports its own length.
        let plain = dir.join("plain.mtj.1");
        std::fs::write(&plain, vec![1u8; 42]).unwrap();
        assert_eq!(segment_logical_bytes(&plain), 42);
    }

    #[test]
    fn a_failed_compress_leaves_the_raw_segment_intact() {
        let dir = tempfile_dir();
        let raw = dir.join("s.mtj.0");
        std::fs::write(&raw, b"payload").unwrap();
        // A directory blocking the temp file makes the compress fail.
        std::fs::create_dir(gz_variant(&raw).with_extension("gz.tmp")).unwrap();
        assert!(compress_segment(&raw).is_err());
        assert_eq!(std::fs::read(&raw).unwrap(), b"payload");
        std::fs::remove_dir_all(gz_variant(&raw).with_extension("gz.tmp")).unwrap();
    }

    fn tempfile_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mtj-gz-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
