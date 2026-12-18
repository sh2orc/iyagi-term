use std::path::Path;
#[cfg(any(target_os = "linux", test))]
use std::path::PathBuf;

pub const UNIT_CONTENT: &str = "[Unit]\nDescription=IYAGI terminal daemon\nAfter=network-online.target\n\n[Service]\nExecStart=%h/.local/bin/iyagi-termd --no-idle-exit\nRestart=always\nDelegate=yes\n\n[Install]\nWantedBy=default.target\n";

pub fn install_at(path: &Path) -> std::io::Result<bool> {
    // Replacing systemd's mask would allow the service to start again.
    #[cfg(unix)]
    if std::fs::read_link(path).is_ok_and(|target| target == Path::new("/dev/null")) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "iyagi-termd.service is masked; unmask it before installing",
        ));
    }
    if std::fs::read_to_string(path).is_ok_and(|current| current == UNIT_CONTENT) {
        return Ok(false);
    }
    use std::io::Write;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    // Create a fresh file beside the unit so installation is an atomic rename.
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o644));
    }
    let mut temp = builder.prefix(".iyagi-termd-").tempfile_in(parent)?;
    temp.write_all(UNIT_CONTENT.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(true)
}

#[cfg(target_os = "linux")]
pub fn install() -> Result<serde_json::Value, String> {
    let path = unit_path_from(|key| std::env::var_os(key))?;
    let changed = install_at(&path).map_err(|error| error.to_string())?;
    Ok(serde_json::json!({
        "path": path,
        "changed": changed,
        "next_steps": [
            "loginctl enable-linger $USER",
            "systemctl --user daemon-reload",
            "systemctl --user enable --now iyagi-termd"
        ]
    }))
}

#[cfg(not(target_os = "linux"))]
pub fn install() -> Result<serde_json::Value, String> {
    Err("service install is supported on Linux only".to_owned())
}

#[cfg(any(target_os = "linux", test))]
fn unit_path_from(env: impl Fn(&str) -> Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    if let Some(config) = env("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        let config = PathBuf::from(config);
        if !config.is_absolute() {
            return Err("XDG_CONFIG_HOME must be absolute".to_owned());
        }
        return Ok(config.join("systemd/user").join("iyagi-termd.service"));
    }
    let home = env("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "HOME must be an absolute path".to_owned())?;
    Ok(home
        .join(".config/systemd/user")
        .join("iyagi-termd.service"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn install_preserves_a_masked_user_unit() {
        let dir = tempfile::tempdir().unwrap();
        let unit = dir.path().join("iyagi-termd.service");
        std::os::unix::fs::symlink("/dev/null", &unit).unwrap();

        let result = install_at(&unit);
        assert_eq!(std::fs::read_link(&unit).unwrap(), Path::new("/dev/null"));
        assert_eq!(
            result.unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
    }

    #[cfg(unix)]
    #[test]
    fn install_preserves_an_existing_staging_link_and_its_target() {
        let dir = tempfile::tempdir().unwrap();
        let unit = dir.path().join("iyagi-termd.service");
        let target = dir.path().join("unrelated");
        let link = dir.path().join(format!(
            "iyagi-termd.service.iyagi.{}.tmp",
            std::process::id()
        ));
        std::fs::write(&target, "untouched").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(install_at(&unit).unwrap());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "untouched");
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
        assert!(unit.symlink_metadata().unwrap().is_file());
        assert_eq!(std::fs::read_to_string(&unit).unwrap(), UNIT_CONTENT);
        assert!(!install_at(&unit).unwrap());
    }

    #[test]
    fn empty_config_home_installs_in_the_default_user_directory() {
        let home = tempfile::tempdir().unwrap();
        let resolve = |config: Option<&str>| {
            unit_path_from(|key| match key {
                "XDG_CONFIG_HOME" => config.map(Into::into),
                "HOME" => Some(home.path().into()),
                _ => None,
            })
        };
        let expected = home.path().join(".config/systemd/user/iyagi-termd.service");
        assert_eq!(resolve(None).unwrap(), expected);
        assert!(resolve(Some("relative")).is_err());
        let path = resolve(Some("")).unwrap();
        assert_eq!(path, expected);
        assert!(install_at(&path).unwrap());
        assert!(!install_at(&expected).unwrap());
    }

    #[test]
    fn unit_matches_the_headless_linux_contract_and_install_is_idempotent() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("systemd/user").join("iyagi-termd.service");
        assert!(install_at(&path).expect("install"));
        let content = std::fs::read_to_string(&path).expect("unit");
        assert_eq!(content, UNIT_CONTENT);
        assert!(content.contains("\nExecStart=%h/.local/bin/iyagi-termd --no-idle-exit\n"));
        assert!(content.contains("Delegate=yes"));
        assert!(content.contains("WantedBy=default.target"));
        // A clean IPC shutdown should still bring the service back up.
        assert!(content.contains("\nRestart=always\n"));
        std::fs::write(&path, content.replace(" --no-idle-exit", "")).expect("old unit");
        assert!(install_at(&path).expect("upgrade"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), UNIT_CONTENT);
        assert!(!install_at(&path).expect("second install"));
        assert!(!temp
            .path()
            .join("systemd/user/iyagi-termd.service.iyagi")
            .exists());
    }
}
