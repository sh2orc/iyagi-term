use std::path::Path;

pub fn shell_quote(value: &str) -> String {
    #[cfg(unix)]
    {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
    #[cfg(windows)]
    {
        if value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '\\' | '/' | '.' | '_' | '-'))
        {
            value.to_string()
        } else {
            format!("\"{}\"", value.replace('"', ""))
        }
    }
}

pub fn from_token(binary: &str, agent: Option<&str>) -> String {
    match agent {
        Some(name) => format!("{binary} hook --agent {name}"),
        None => format!("{binary} hook"),
    }
}

pub fn from_path(path: &Path, agent: Option<&str>) -> String {
    from_token(&shell_quote(&path.to_string_lossy()), agent)
}

pub fn current_exe(agent: Option<&str>) -> String {
    std::env::current_exe()
        .ok()
        .and_then(|path| {
            if path.is_absolute() {
                Some(path)
            } else {
                std::fs::canonicalize(path).ok()
            }
        })
        .map(|path| from_path(&path, agent))
        .unwrap_or_else(|| from_token("iyagi-termd", agent))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_preserves_spaces_and_marks_the_agent() {
        let command = from_path(Path::new("/Applications/IYAGI App/iyagi-termd"), None);
        assert!(command.ends_with(" hook"));
        assert!(command.starts_with('\''));
        assert_eq!(
            from_token("iyagi-termd", Some("codex")),
            "iyagi-termd hook --agent codex"
        );
    }
}
