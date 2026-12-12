use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;

pub const UNIT_CONTENT: &str = "[Unit]\nDescription=IYAGI terminal daemon\nAfter=network-online.target\n\n[Service]\nExecStart=%h/.local/bin/iyagi-termd\nRestart=always\nDelegate=yes\n\n[Install]\nWantedBy=default.target\n";

pub fn install_at(path: &Path) -> std::io::Result<bool> {
    if std::fs::read_to_string(path).is_ok_and(|current| current == UNIT_CONTENT) {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_file_name(format!(
        "{}.iyagi.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("iyagi-termd.service"),
        std::process::id()
    ));
    {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o644);
        }
        let mut file = options.open(&temp)?;
        file.write_all(UNIT_CONTENT.as_bytes())?;
        file.sync_all()?;
    }
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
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
            "systemctl --user enable --now iyagi-termd"
        ]
    }))
}

#[cfg(not(target_os = "linux"))]
pub fn install() -> Result<serde_json::Value, String> {
    Err("service install is supported on Linux only".to_owned())
}

#[cfg(target_os = "linux")]
fn unit_path_from(env: impl Fn(&str) -> Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    if let Some(config) = env("XDG_CONFIG_HOME").map(PathBuf::from) {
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

    #[test]
    fn unit_matches_the_headless_linux_contract_and_install_is_idempotent() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("systemd/user").join("iyagi-termd.service");
        assert!(install_at(&path).expect("install"));
        let content = std::fs::read_to_string(&path).expect("unit");
        assert_eq!(content, UNIT_CONTENT);
        assert!(content.contains("ExecStart=%h/.local/bin/iyagi-termd"));
        assert!(content.contains("Delegate=yes"));
        assert!(content.contains("WantedBy=default.target"));
        // With remote access off an idle daemon ends itself with status 0
        // (tests/idle_exit.rs); `on-failure` would leave the host down.
        assert!(content.contains("\nRestart=always\n"));
        assert!(!install_at(&path).expect("second install"));
        assert!(!temp
            .path()
            .join("systemd/user/iyagi-termd.service.iyagi")
            .exists());
    }
}
