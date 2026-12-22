//! Activity-tail lines for Claude Code tool calls, in the tags the Codex
//! adapter writes (`[read:done] src/main.rs`). Only the tool kind and a file
//! path are shown: never patterns, commands, file contents or tool output.
use std::path::Path;

use serde_json::Value;

// shortcut: same checks as `codex/activity.rs`, which is private to the Codex
// adapter; keep one copy once that module can be shared.
fn label(value: &str) -> &str {
    if value.is_empty()
        || value.len() > 256
        || value.contains(['?', '=', '@', '#'])
        || value.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        || crate::automation::sensitive_metadata(value)
    {
        return "…";
    }
    value
}

fn path_label<'a>(value: &'a str, cwd: &Path) -> &'a str {
    let path = Path::new(value);
    let relative = path.strip_prefix(cwd).unwrap_or(path);
    if relative.is_absolute() || relative.as_os_str().len() > 120 {
        return label(
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(""),
        );
    }
    label(relative.to_str().unwrap_or(""))
}

fn text<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

/// Tag and target of one `tool_use` content block. The target is empty when
/// the call names no file.
pub(super) fn tool_call(block: &Value, cwd: &Path) -> (&'static str, String) {
    let name = text(block, "name").unwrap_or("");
    let input = &block["input"];
    let (category, path) = match name {
        "Read" => ("read", text(input, "file_path")),
        "Glob" | "LS" => ("list", text(input, "path")),
        "Grep" => ("search", text(input, "path")),
        "Edit" | "MultiEdit" | "Write" => ("files", text(input, "file_path")),
        "NotebookEdit" => ("files", text(input, "notebook_path")),
        "Bash" => ("command", None),
        _ => return ("tool", label(name).to_owned()),
    };
    let target = path.map(|path| path_label(path, cwd).to_owned());
    (category, target.unwrap_or_default())
}

/// One finished tool call as an activity line body.
pub(super) fn tool_line(category: &str, target: &str, failed: bool) -> String {
    let status = if failed { "failed" } else { "done" };
    if target.is_empty() {
        format!("[{category}:{status}]")
    } else {
        format!("[{category}:{status}] {target}")
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_file_inside_the_workspace_is_shown_relative_to_it() {
        let cwd = std::env::temp_dir().join("workspace");
        let inside = cwd.join("src").join("main.rs");
        let block =
            json!({"type":"tool_use","name":"Read","input":{"file_path":inside.to_str().unwrap()}});
        let relative = Path::new("src").join("main.rs");
        assert_eq!(
            tool_call(&block, &cwd),
            ("read", relative.to_str().unwrap().to_owned())
        );
    }

    #[test]
    fn patterns_commands_and_contents_never_reach_the_line() {
        let cwd = Path::new("");
        let grep = json!({"name":"Grep","input":{"pattern":"private pattern"}});
        assert_eq!(tool_call(&grep, cwd), ("search", String::new()));
        let bash = json!({"name":"Bash","input":{"command":"curl -H 'Authorization: private'"}});
        assert_eq!(tool_call(&bash, cwd), ("command", String::new()));
        let other =
            json!({"name":"WebFetch","input":{"url":"https://example.invalid/?token=private"}});
        assert_eq!(tool_call(&other, cwd), ("tool", "WebFetch".to_owned()));
        assert_eq!(tool_line("search", "", false), "[search:done]");
        assert_eq!(
            tool_line("files", "src/lib.rs", true),
            "[files:failed] src/lib.rs"
        );
    }
}
