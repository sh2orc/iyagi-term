//! User login registration, independent of the live daemon. launchd reads
//! RunAtLoad jobs when creating the GUI login domain. Removing the plist
//! affects the next login without booting out a daemon that owns live PTYs.
use super::daemon_manager::{
    default_data_dir, locate_daemon_binary, stable_daemon_copy, stable_daemon_path,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, DirBuilder, File};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LABEL: &str = "ai.iyagi.term.daemon";
static REGISTRATION: Mutex<()> = Mutex::new(());

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Job {
    label: String,
    program_arguments: [PathBuf; 3],
    run_at_load: bool,
}

impl Job {
    fn new(data: &Path) -> io::Result<Self> {
        if !data.is_absolute() {
            return Err(io::Error::other(
                "The daemon data directory must be absolute",
            ));
        }
        Ok(Self {
            label: LABEL.into(),
            program_arguments: [stable_daemon_path(data), "--data-dir".into(), data.into()],
            run_at_load: true,
        })
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Registration {
    Disabled,
    Registered,
    NeedsRepair,
}

fn denied(path: &Path) -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!("Check ownership and permissions of {}", path.display()),
    )
}

// Refuse symlinks, special files and locations another user could modify.
fn metadata(path: &Path, directory: bool) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(m)
            if m.uid() == unsafe { libc::geteuid() }
                && m.mode() & 0o022 == 0
                && if directory { m.is_dir() } else { m.is_file() } =>
        {
            Ok(Some(m))
        }
        Ok(_) => Err(denied(path)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn agent_directory(home: &Path, create: bool) -> io::Result<PathBuf> {
    let library = home.join("Library");
    let agents = library.join("LaunchAgents");
    for path in [&library, &agents] {
        if metadata(path, true)?.is_none() && create {
            match DirBuilder::new().mode(0o700).create(path) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    metadata(path, true)?;
                }
                result => result?,
            }
        }
    }
    Ok(agents)
}

fn read_job(path: &Path) -> io::Result<Option<Job>> {
    let Some(meta) = metadata(path, false)? else {
        return Ok(None);
    };
    if meta.len() <= 32 * 1024 {
        if let Ok(job) = plist::from_file::<_, Job>(path) {
            let data = &job.program_arguments[2];
            if job.label == LABEL
                && data.is_absolute()
                && job.program_arguments[0] == stable_daemon_path(data)
                && job.program_arguments[1] == Path::new("--data-dir")
            {
                return Ok(Some(job));
            }
        }
    }
    Err(io::Error::other(format!(
        "Unrecognized login item at {}. Inspect the file before retrying.",
        path.display()
    )))
}

fn registration(
    home: &Path,
    data: &Path,
    enabled: Option<bool>,
    source: Option<&Path>,
) -> io::Result<Registration> {
    let dir = agent_directory(home, enabled == Some(true))?;
    let path = dir.join(format!("{LABEL}.plist"));
    let existing = read_job(&path)?;
    if enabled == Some(false) {
        if existing.is_some() {
            fs::remove_file(&path)?;
            File::open(&dir)?.sync_all()?;
        }
        return Ok(Registration::Disabled);
    }
    let expected = Job::new(data)?;
    let binary = &expected.program_arguments[0];
    if enabled.is_none() && existing.is_none() {
        return Ok(Registration::Disabled);
    }
    metadata(data, true)?;
    metadata(&data.join("bin"), true)?;
    let bundled_size = source.and_then(|p| fs::metadata(p).ok()).map(|m| m.len());
    let executable = metadata(binary, false)?.is_some_and(|m| {
        m.mode() & 0o100 != 0 && m.len() > 0 && bundled_size.is_none_or(|size| m.len() == size)
    });
    if enabled.is_none() {
        return Ok(if existing.as_ref() == Some(&expected) && executable {
            Registration::Registered
        } else {
            Registration::NeedsRepair
        });
    }
    let source = source.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "Cannot locate the bundled iyagi-termd",
        )
    })?;
    if !source.is_file() || fs::metadata(source)?.len() == 0 {
        return Err(io::Error::other(
            "The bundled iyagi-termd is missing or empty",
        ));
    }
    metadata(&binary.with_extension("stamp"), false)?;
    stable_daemon_copy(source, data)?;
    File::open(binary)?.sync_all()?;
    File::open(data.join("bin"))?.sync_all()?;
    if existing.as_ref() != Some(&expected) {
        let mut tmp = tempfile::Builder::new()
            .prefix(".iyagi-launch-")
            .tempfile_in(&dir)?;
        plist::to_writer_xml(tmp.as_file_mut(), &expected).map_err(io::Error::other)?;
        tmp.as_file().sync_all()?;
        if existing.is_some() {
            tmp.persist(&path)?;
        } else {
            tmp.persist_noclobber(&path)?;
        }
        File::open(&dir)?.sync_all()?;
    }
    Ok(Registration::Registered)
}

#[tauri::command]
pub async fn macos_login_agent(enabled: Option<bool>) -> Result<Registration, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = REGISTRATION.lock().unwrap_or_else(|e| e.into_inner());
        let home = std::env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or("Cannot locate the user home directory")?;
        let data = default_data_dir().map_err(|e| e.to_string())?;
        let source = if enabled != Some(false) {
            locate_daemon_binary()
        } else {
            None
        };
        registration(&home, &data, enabled, source.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn registration_is_atomic_repeatable_and_removing_keeps_the_shared_daemon() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let data = root.join("Application Support/Iyagi & CLI");
        let source = root.join("bundled-daemon");
        fs::write(&source, b"fixture daemon").unwrap();
        let set = |value| registration(root, &data, value, Some(&source)).unwrap();
        assert_eq!(set(None), Registration::Disabled);
        assert_eq!(set(Some(false)), Registration::Disabled);
        assert!(!root.join("Library").exists());

        assert_eq!(set(Some(true)), Registration::Registered);
        let dir = agent_directory(root, false).unwrap();
        let path = dir.join(format!("{LABEL}.plist"));
        let job = read_job(&path).unwrap().unwrap();
        assert_eq!(job, Job::new(&data).unwrap());
        assert_eq!(job.program_arguments[2], data);
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        let inode = fs::metadata(&path).unwrap().ino();
        assert_eq!(set(Some(true)), Registration::Registered);
        assert_eq!(fs::metadata(&path).unwrap().ino(), inode);

        let binary = stable_daemon_path(&data);
        fs::remove_file(&binary).unwrap();
        assert_eq!(set(None), Registration::NeedsRepair);
        assert!(registration(root, &data, Some(true), None).is_err());
        assert_eq!(set(Some(true)), Registration::Registered);
        fs::write(&binary, "torn").unwrap();
        assert_eq!(set(None), Registration::NeedsRepair);
        assert_eq!(set(Some(true)), Registration::Registered);
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(set(None), Registration::NeedsRepair);
        assert_eq!(set(Some(true)), Registration::Registered);
        fs::write(dir.join(".iyagi-launch-interrupted"), b"<plist").unwrap();
        assert_eq!(set(None), Registration::Registered);
        assert_eq!(set(Some(false)), Registration::Disabled);
        assert_eq!(set(Some(false)), Registration::Disabled);
        assert!(!path.exists());
        assert_eq!(fs::read(binary).unwrap(), b"fixture daemon");
    }

    #[test]
    fn failures_leave_foreign_files_and_user_permissions_intact() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let data = root.join("data");
        let dir = agent_directory(root, true).unwrap();
        let path = dir.join(format!("{LABEL}.plist"));
        let set = |value| registration(root, &data, value, None);
        assert!(set(Some(true)).is_err());
        assert!(!path.exists());
        fs::write(&path, b"foreign contents").unwrap();
        assert!(set(Some(true)).is_err());
        assert!(set(Some(false)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"foreign contents");
        fs::remove_file(&path).unwrap();
        let other = root.join("important");
        fs::write(&other, "preserve").unwrap();
        symlink(&other, &path).unwrap();
        assert!(set(Some(false)).is_err());
        assert_eq!(fs::read_to_string(&other).unwrap(), "preserve");
        fs::remove_file(&path).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(
            set(Some(true)).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o777);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(set(None).unwrap(), Registration::Disabled);
    }
}
