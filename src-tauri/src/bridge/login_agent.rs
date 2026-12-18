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

const LABEL: &str = "ai.iyagi.term.daemon";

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
    NeedsApproval,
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
        let result = plist::from_file::<_, Job>(path);
        if result.as_ref().is_err_and(|error| {
            error
                .as_io()
                .is_some_and(|e| e.kind() == io::ErrorKind::PermissionDenied)
        }) {
            return Err(denied(path));
        }
        if let Ok(job) = result {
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
    // Two app processes with different data directories can manage the same
    // per-user item. Hold the directory, which survives plist replacement.
    let _write_guard = if enabled.is_some() {
        match File::open(&dir) {
            Ok(directory) => {
                directory.lock()?;
                Some(directory)
            }
            Err(e) if enabled == Some(false) && e.kind() == io::ErrorKind::NotFound => {
                return Ok(Registration::Disabled);
            }
            Err(e) => return Err(e),
        }
    } else {
        None
    };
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
    let binary_metadata = match metadata(binary, false) {
        Err(_) if enabled.is_none() => return Ok(Registration::NeedsRepair),
        result => result?,
    };
    let executable = binary_metadata.is_some_and(|m| {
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

// The framework predates macOS 13. The class lookup is optional on older
// runtimes, where installing a user plist remains supported.
#[link(name = "ServiceManagement", kind = "framework")]
extern "C" {}

fn requires_system_approval(path: &Path) -> bool {
    use objc2::runtime::AnyClass;
    use objc2_foundation::NSURL;
    if !objc2::available!(macos = 13.0) {
        return false;
    }
    objc2::rc::autoreleasepool(|_| {
        let Some(service) = AnyClass::get(c"SMAppService") else {
            return false;
        };
        let Some(url) = NSURL::from_file_path(path) else {
            return false;
        };
        // SAFETY: +statusForLegacyURL: accepts an NSURL and returns NSInteger.
        let status: isize = unsafe { objc2::msg_send![service, statusForLegacyURL: &*url] };
        status == 2 // SMAppServiceStatusRequiresApproval
    })
}

#[tauri::command]
pub async fn macos_login_agent(enabled: Option<bool>) -> Result<Registration, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or("Cannot locate the user home directory")?;
        let data = default_data_dir().map_err(|e| e.to_string())?;
        let source = if enabled != Some(false) {
            locate_daemon_binary()
        } else {
            None
        };
        let state =
            registration(&home, &data, enabled, source.as_deref()).map_err(|e| e.to_string())?;
        let plist = home
            .join("Library/LaunchAgents")
            .join(format!("{LABEL}.plist"));
        Ok::<_, String>(
            if state == Registration::Registered && requires_system_approval(&plist) {
                Registration::NeedsApproval
            } else {
                state
            },
        )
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
    fn unreadable_job_reports_permissions_and_can_be_rechecked() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let data = root.join("data");
        let source = root.join("bundled-daemon");
        fs::write(&source, b"fixture daemon").unwrap();
        let check = |enabled| registration(root, &data, enabled, Some(&source));
        assert_eq!(check(Some(true)).unwrap(), Registration::Registered);
        let path = agent_directory(root, false)
            .unwrap()
            .join(format!("{LABEL}.plist"));
        fs::set_permissions(&path, fs::Permissions::from_mode(0o200)).unwrap();
        let failure = check(None);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let error = failure.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(error.to_string().contains(&format!("{LABEL}.plist")));
        assert_eq!(check(None).unwrap(), Registration::Registered);
    }

    #[test]
    fn concurrent_registration_publishes_one_complete_job() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let data = root.join("data");
        let source = root.join("bundled-daemon");
        fs::write(&source, b"fixture daemon").unwrap();
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    start.wait();
                    assert_eq!(
                        registration(root, &data, Some(true), Some(&source)).unwrap(),
                        Registration::Registered
                    );
                });
            }
        });
        let agents = agent_directory(root, false).unwrap();
        assert_eq!(fs::read_dir(&agents).unwrap().count(), 1);
        assert_eq!(
            read_job(&agents.join(format!("{LABEL}.plist"))).unwrap(),
            Some(Job::new(&data).unwrap())
        );
    }

    // Explicit opt-in: exercises the OS login job manager with a unique label
    // and an empty data directory, never touching the user's login plist.
    #[test]
    #[ignore = "requires a macOS GUI session and IYAGI_TERMD_TEST_BINARY"]
    fn launchd_starts_the_daemon_and_a_second_starter_keeps_its_session() {
        use std::process::Command;
        use std::time::{Duration, Instant};

        struct LoadedJob(String);
        impl Drop for LoadedJob {
            fn drop(&mut self) {
                let _ = Command::new("/bin/launchctl")
                    .args(["bootout", &self.0])
                    .output();
            }
        }

        let root = tempfile::tempdir_in("/tmp").unwrap();
        let home = root.path();
        let data = home.join("test data");
        let source =
            PathBuf::from(std::env::var_os("IYAGI_TERMD_TEST_BINARY").expect("built daemon path"));
        registration(home, &data, Some(true), Some(&source)).unwrap();
        let path = agent_directory(home, false)
            .unwrap()
            .join(format!("{LABEL}.plist"));
        let mut plist = plist::Value::from_file(&path).unwrap();
        let label = format!("{LABEL}.test-{}", uuid::Uuid::new_v4());
        let domain = format!("gui/{}", unsafe { libc::geteuid() });
        let target = format!("{domain}/{label}");
        let job = plist.as_dictionary_mut().unwrap();
        job.insert("Label".into(), label.clone().into());
        let environment: plist::Dictionary = [
            ("HOME", home.to_str().unwrap()),
            ("XDG_DATA_HOME", home.to_str().unwrap()),
            ("PATH", "/usr/bin:/bin"),
            ("HTTPS_PROXY", "http://127.0.0.1:9"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), plist::Value::from(v)))
        .collect();
        job.insert("EnvironmentVariables".into(), environment.into());
        let test_plist = home.join(format!("{label}.plist"));
        plist.to_file_xml(&test_plist).unwrap();
        fs::create_dir_all(data.join("runtime")).unwrap();
        fs::write(data.join("runtime/daemon.lock"), "torn old marker").unwrap();
        let boot = Command::new("/bin/launchctl")
            .args(["bootstrap", &domain])
            .arg(&test_plist)
            .output()
            .unwrap();
        assert!(
            boot.status.success(),
            "bootstrap: {}",
            String::from_utf8_lossy(&boot.stderr)
        );
        let _job = LoadedJob(target);
        let deadline = Instant::now() + Duration::from_secs(15);
        while !data.join("runtime/endpoint").is_file() {
            assert!(
                Instant::now() < deadline,
                "daemon did not publish an endpoint"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let token = fs::read(data.join("runtime/token")).unwrap();
        registration(home, &data, Some(false), None).unwrap();
        let other = Command::new(&source)
            .env_clear()
            .env("HOME", home)
            .env("PATH", "/usr/bin:/bin")
            .arg("--data-dir")
            .arg(&data)
            .output()
            .unwrap();
        assert_eq!(
            other.status.code(),
            Some(3),
            "expected the existing daemon to own the directory"
        );
        assert_eq!(fs::read(data.join("runtime/token")).unwrap(), token);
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
