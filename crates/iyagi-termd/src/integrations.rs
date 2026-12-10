use term_integrations::hooks_json::{HooksError, HooksStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntegrationOperation {
    Install,
    Remove,
    Status,
}

pub fn execute(target: &str, operation: IntegrationOperation) -> Result<HooksStatus, String> {
    match target {
        "claude-hooks" => {
            let path = term_integrations::claude_hooks::claude_settings_path()
                .map_err(|error| error.to_string())?;
            let command = term_integrations::hook_command::current_exe(None);
            run(
                operation,
                &path,
                &command,
                term_integrations::claude_hooks::status,
                term_integrations::claude_hooks::apply,
                term_integrations::claude_hooks::remove,
            )
        }
        "codex-hooks" => {
            let path = term_integrations::codex_hooks::codex_hooks_path()
                .map_err(|error| error.to_string())?;
            let command = term_integrations::hook_command::current_exe(Some("codex"));
            run(
                operation,
                &path,
                &command,
                term_integrations::codex_hooks::status,
                term_integrations::codex_hooks::apply,
                term_integrations::codex_hooks::remove,
            )
        }
        _ => Err("integration must be claude-hooks or codex-hooks".to_owned()),
    }
}

fn run(
    operation: IntegrationOperation,
    path: &std::path::Path,
    command: &str,
    status: fn(&std::path::Path, &str) -> Result<HooksStatus, HooksError>,
    apply: fn(&std::path::Path, &str) -> Result<HooksStatus, HooksError>,
    remove: fn(&std::path::Path, &str) -> Result<HooksStatus, HooksError>,
) -> Result<HooksStatus, String> {
    let operation = match operation {
        IntegrationOperation::Install => apply,
        IntegrationOperation::Remove => remove,
        IntegrationOperation::Status => status,
    };
    operation(path, command).map_err(|error| error.to_string())
}
