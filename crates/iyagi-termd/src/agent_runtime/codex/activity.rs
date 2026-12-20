//! Short display lines for the durable activity tail. Never copy raw argument
//! lists, search queries, stdout, diffs or reasoning into these summaries.
use std::path::Path;

use serde_json::Value;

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

fn path_label<'a>(value: &'a Value, cwd: &Path) -> &'a str {
    let path = Path::new(value.as_str().unwrap_or(""));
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

// Only the executable and familiar verbs. A shell wrapper may contain a
// whole script, including inline credentials. This is never a policy parser.
fn command_name(command: &Value) -> String {
    fn token(s: &str) -> &str {
        if s.contains(['=', ':', '@', '?']) {
            return "";
        }
        s.trim_matches(['\'', '"'])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
    }
    let mut words = command.as_str().unwrap_or("").split_ascii_whitespace();
    let mut name = token(words.next().unwrap_or(""));
    let mut verb = words.next().unwrap_or("");
    if matches!(name, "sh" | "bash" | "zsh" | "fish") && matches!(verb, "-lc" | "-c") {
        name = token(words.next().unwrap_or(""));
        verb = words.next().unwrap_or("");
    }
    if let Some(argv) = command.as_array() {
        name = token(argv.first().and_then(Value::as_str).unwrap_or(""));
        verb = argv.get(1).and_then(Value::as_str).unwrap_or("");
    }
    if name.is_empty()
        || name.len() > 40
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return "…".into();
    }
    const VERBS: &[&str] = &[
        "run",
        "test",
        "build",
        "check",
        "typecheck",
        "lint",
        "dev",
        "fmt",
        "clippy",
        "install",
        "status",
        "diff",
        "log",
        "show",
        "ls-files",
        "rev-parse",
        "branch",
        "commit",
        "vitest",
        "tsc",
        "--version",
        "--files",
    ];
    let mut display = label(name).to_owned();
    for part in std::iter::once(verb).chain(words).take(2) {
        let part = part.trim_matches(['\'', '"']);
        if !VERBS.contains(&part) {
            break;
        }
        display.push(' ');
        display.push_str(part);
    }
    display
}

pub(super) fn declined_command(params: &Value) -> String {
    format!("[command:blocked] {}", command_name(&params["command"]))
}

// Review decisions are separate from execution results. Do not echo the
// review rationale, input, network destination or requested permissions.
pub(super) fn review(params: &Value, cwd: &Path) -> Option<String> {
    let status = match params["review"]["status"].as_str()? {
        "approved" => "approved",
        "denied" => "declined",
        "aborted" => "aborted",
        "timedOut" => "timedOut",
        _ => return None,
    };
    let action = &params["action"];
    let mut parts = Vec::new();
    let category = match action["type"].as_str()? {
        "command" => {
            parts.push(command_name(&action["command"]));
            "review"
        }
        "execve" => {
            parts.push(command_name(&action["program"]));
            "review"
        }
        "applyPatch" => {
            if let Some(files) = action["files"].as_array().filter(|list| !list.is_empty()) {
                parts.push(path_label(&files[0], cwd).to_owned());
                if files.len() > 1 {
                    parts.push(format!("+{}", files.len() - 1));
                }
            }
            "review.patch"
        }
        "mcpToolCall" => {
            if let Some(tool) = action["toolName"].as_str() {
                parts.push(label(tool).to_owned());
            }
            "review.mcp"
        }
        "networkAccess" => "review.network",
        "requestPermissions" => "review.permissions",
        "writeStdin" => "review.input",
        _ => return None,
    };
    if let (Some(start), Some(end)) = (
        params["startedAtMs"].as_u64(),
        params["completedAtMs"].as_u64(),
    ) {
        if let Some(ms) = end.checked_sub(start) {
            parts.push(format!("{ms} ms"));
        }
    }
    Some(summary(category, status, parts))
}

pub(super) fn completed(item: &Value, cwd: &Path) -> Option<String> {
    let kind = item["type"].as_str()?;
    let exit = item["exitCode"].as_i64();
    let mut parts = Vec::new();
    let category = match kind {
        "reasoning" | "userMessage" | "agentMessage" => return None,
        "commandExecution" => {
            parts.push(command_name(&item["command"]));
            let actions = item["commandActions"].as_array();
            let action = &item["commandActions"][0];
            let category = match action["type"].as_str() {
                Some("read") => "read",
                Some("listFiles") => "list",
                Some("search") => "search",
                _ => "command",
            };
            if category != "command" && action["path"].is_string() {
                parts.push(path_label(&action["path"], cwd).to_owned());
            }
            if let Some(actions) = actions.filter(|list| list.len() > 1) {
                parts.push(format!("+{}", actions.len() - 1));
            }
            if let Some(code) = exit {
                parts.push(format!("exit {code}"));
            }
            category
        }
        "fileChange" => {
            if let Some(changes) = item["changes"].as_array() {
                for change in changes.iter().take(3) {
                    let op = match change["kind"]["type"].as_str() {
                        Some("add") => "+",
                        Some("delete") => "−",
                        _ => "~",
                    };
                    parts.push(format!("{op} {}", path_label(&change["path"], cwd)));
                }
                if changes.len() > 3 {
                    parts.push(format!("+{}", changes.len() - 3));
                }
            }
            "files"
        }
        "mcpToolCall" | "dynamicToolCall" => {
            if let Some(tool) = item["tool"].as_str() {
                parts.push(label(tool).to_owned());
            }
            "tool"
        }
        _ => return Some(format!("[{}] completed", label(kind))),
    };
    if let Some(ms) = item["durationMs"].as_u64() {
        parts.push(format!("{ms} ms"));
    }
    let status = match item["status"].as_str() {
        Some("declined") => "declined",
        Some("failed") => "failed",
        _ if exit.is_some_and(|code| code != 0) || item["success"] == false => "failed",
        Some("completed") => "done",
        _ => "ended",
    };
    Some(summary(category, status, parts))
}

fn summary(category: &str, status: &str, parts: Vec<String>) -> String {
    let prefix = format!("[{category}:{status}]");
    if parts.is_empty() {
        prefix
    } else {
        format!("{prefix} {}", parts.join(" · "))
    }
}
