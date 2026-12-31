//! 연결한 터미널의 마지막 답변. AI CLI의 화면은 다시 그린 글자의 모음이라(Codex는 한 글자씩
//! 끊긴다) 그대로 넘길 수 없다 — CLI가 스스로 남기는 대화 기록의 끝에서 마지막 차례의 답만 읽는다.
//! 사용자가 그 터미널을 연결했을 때만 부른다. 기록이 없는 프로그램(셸·OpenCode 등)은 화면 글자로
//! 대신한다.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use term_contracts::ids::SessionId;

use crate::agent_model::iso8601_utc_ms;
use crate::agent_session::{claude_home, codex_home, kimi_code_home, kimi_home};
use crate::model_watch::{claude_transcript_path, find_codex_rollout};
use crate::state::DaemonState;

/// 마지막 차례에 넘길 답이 없다(오류·중단으로 끝났거나 도구만 썼다).
const NO_ANSWER: &str = "no-answer";
/// 답 하나와 그 뒤의 기록이 들어가는 크기.
const TAIL_MAX: u64 = 4 * 1024 * 1024;

/// 기록 한 줄이 마지막 답변에 대해 말하는 것. 끝에서부터 거꾸로 읽는다.
#[derive(Debug, PartialEq, Eq)]
enum Step {
    Skip,
    Text(String),
    /// 사용자가 CLI에 내린 명령(`/model`·`!ls`)의 기록. 답 뒤에 있으면 지나가고, 답 앞이면 그 답을
    /// 부른 차례의 시작이다.
    Command,
    /// 마지막 답변의 앞이다.
    Stop,
    Failed,
}

type Reader = fn(&Value) -> Step;

/// `since`가 있으면 명령 기록 너머의 답은 그 벽시계 시각 뒤에 쓴 것만 돌려준다(`None`이면 마지막 답).
pub(super) fn last(
    state: &DaemonState,
    session_id: &SessionId,
    after_seq: u64,
    since: Option<u64>,
) -> Result<String, &'static str> {
    let session = state.session(session_id).ok_or("session-gone")?;
    let agent = state
        .workload_entry(&session.workload_id)
        .and_then(|entry| {
            let guard = entry.lock().unwrap_or_else(|p| p.into_inner());
            guard.agent.clone()
        });
    let record =
        agent.and_then(|agent| transcript(&agent.agent, agent.pid, agent.session_id.as_deref()));
    if let Some((path, reader)) = record {
        let tail = crate::agent_model::read_tail(&path, TAIL_MAX).ok_or(NO_ANSWER)?;
        return read(&tail, reader, since).ok_or(NO_ANSWER);
    }
    // shortcut: 화면 글자는 끝 3,500자뿐이고 전체 화면 앱에서는 거칠다, 그런 CLI를 자주 연결하면 그
    // CLI의 기록 판독기를 더한다.
    crate::handoff::prepare(
        state,
        json!({ "session_id": session_id, "after_seq": after_seq.to_string() }),
    )
    .ok()
    .and_then(|page| page["recent"].as_str().map(str::to_owned))
    .filter(|text| !text.trim().is_empty())
    .ok_or(NO_ANSWER)
}

fn transcript(agent: &str, pid: u32, session: Option<&str>) -> Option<(PathBuf, Reader)> {
    match agent {
        // 작업 디렉터리로 짐작하지 않는다 — Claude가 도중에 옮기면 다른 폴더를 가리킨다.
        "claude" => Some((
            claude_transcript_path(&claude_home()?, session?, None)?,
            claude,
        )),
        "codex" => Some((
            find_codex_rollout(&codex_home()?, session?, Some(pid))?,
            codex,
        )),
        "kimi" => [kimi_code_home(), kimi_home()]
            .into_iter()
            .flatten()
            .find_map(|home| kimi_wire(&home, session?))
            .map(|path| (path, kimi as Reader)),
        "mcode" => {
            let path = crate::mcode_model::locate(pid)?.dir.join("messages.jsonl");
            path.is_file().then_some((path, mcode))
        }
        _ => None,
    }
}

fn kimi_wire(home: &Path, session: &str) -> Option<PathBuf> {
    if !term_contracts::agent_session::valid_session_id(session) {
        return None;
    }
    std::fs::read_dir(home.join("sessions"))
        .ok()?
        .take(4_096)
        .flatten()
        .map(|entry| entry.path().join(session).join("agents/main/wire.jsonl"))
        .find(|path| path.is_file())
}

fn read(tail: &str, reader: Reader, since: Option<u64>) -> Option<String> {
    let mut parts = Vec::new();
    let mut past_command = false;
    for line in tail.lines().rev() {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match reader(&row) {
            Step::Skip => {}
            Step::Text(text) => {
                // `/compact`처럼 답 없이 끝난 명령의 차례가 이미 다룬 옛 답을 다시 보내지 않게 한다.
                let old = |since| {
                    row["timestamp"]
                        .as_str()
                        .and_then(iso8601_utc_ms)
                        .is_none_or(|at| at <= since)
                };
                if parts.is_empty() && past_command && since.is_some_and(old) {
                    return None;
                }
                parts.push(text);
            }
            Step::Command if parts.is_empty() => past_command = true,
            Step::Command | Step::Stop => break,
            Step::Failed => return None,
        }
    }
    parts.reverse();
    let text = parts.join("\n\n");
    (!text.trim().is_empty()).then_some(text)
}

/// 답변 블록의 글. 도구 호출이 섞인 메시지는 답이 아니라 중간 말이다.
fn blocks(content: &Value, tool: &str) -> Step {
    let Some(blocks) = content.as_array() else {
        return content
            .as_str()
            .map_or(Step::Skip, |text| Step::Text(text.to_owned()));
    };
    if blocks.iter().any(|block| block["type"] == tool) {
        return Step::Stop;
    }
    let text = blocks
        .iter()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    if text.is_empty() {
        Step::Skip
    } else {
        Step::Text(text)
    }
}

fn claude(row: &Value) -> Step {
    if row["isSidechain"] == true || row["isMeta"] == true {
        return Step::Skip;
    }
    match row["type"].as_str() {
        Some("assistant") if row["isApiErrorMessage"] == true => Step::Failed,
        Some("assistant") => blocks(&row["message"]["content"], "tool_use"),
        Some("user") if local_command(row) => Step::Command,
        Some("user") => Step::Stop,
        _ => Step::Skip,
    }
}

/// Claude는 화면에서 끝나는 명령과 그 출력, `/compact`의 요약도 사용자 행으로 남긴다.
fn local_command(row: &Value) -> bool {
    row["isCompactSummary"] == true
        || row["message"]["content"].as_str().is_some_and(|text| {
            ["<command-name>", "<local-command-", "<bash-"]
                .iter()
                .any(|tag| text.trim_start().starts_with(tag))
        })
}

fn codex(row: &Value) -> Step {
    let payload = &row["payload"];
    if row["type"] != "event_msg" {
        return Step::Skip;
    }
    let nested = payload["root_turn_id"]
        .as_str()
        .is_some_and(|root| payload["turn_id"].as_str().is_some_and(|turn| turn != root));
    match payload["type"].as_str() {
        Some("task_complete") if !nested => payload["last_agent_message"]
            .as_str()
            .map_or(Step::Failed, |text| Step::Text(text.to_owned())),
        Some("turn_aborted") if !nested => Step::Failed,
        Some("task_started") => Step::Stop,
        _ => Step::Skip,
    }
}

fn kimi(row: &Value) -> Step {
    let event = &row["event"];
    match (row["type"].as_str(), event["type"].as_str()) {
        (Some("turn.ended"), _) if row["reason"] != "completed" => Step::Failed,
        (Some("turn.prompt"), _) => Step::Stop,
        (Some("context.append_loop_event"), Some("step.begin")) => Step::Stop,
        (Some("context.append_loop_event"), Some("content.part"))
            if event["part"]["type"] == "text" =>
        {
            event["part"]["text"]
                .as_str()
                .map_or(Step::Skip, |text| Step::Text(text.to_owned()))
        }
        _ => Step::Skip,
    }
}

fn mcode(row: &Value) -> Step {
    let message = &row["message"];
    match message["role"].as_str() {
        Some("assistant")
            if matches!(message["stopReason"].as_str(), Some("error" | "aborted")) =>
        {
            Step::Failed
        }
        Some("assistant") => blocks(&message["content"], "toolCall"),
        Some("user" | "toolResult") => Step::Stop,
        _ => Step::Skip,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(rows: &[Value]) -> String {
        rows.iter().map(|row| format!("{row}\n")).collect()
    }

    #[test]
    fn claude_answer_is_the_text_after_the_last_tool_result() {
        let say = |text: &str| json!({"type":"assistant","message":{"content":[{"type":"text","text":text}]}});
        let mut rows = vec![
            json!({"type":"user","message":{"content":"do it"}}),
            say("I will look first."),
            json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}),
            json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hm"}]}}),
            say("Fixed a.rs."),
            json!({"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"sub-agent"}]}}),
            json!({"type":"user","isMeta":true,"message":{"content":"reminder"}}),
            say("Tests pass."),
            json!({"type":"system","subtype":"turn_duration"}),
        ];
        assert_eq!(
            read(&lines(&rows), claude, None).as_deref(),
            Some("Fixed a.rs.\n\nTests pass.")
        );
        // 멈춘 차례·오류로 끝난 차례는 넘길 답이 없다.
        rows.push(json!({"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}));
        assert_eq!(read(&lines(&rows), claude, None), None);
        rows.push(json!({"type":"assistant","isApiErrorMessage":true,"message":{"content":[{"type":"text","text":"API Error: 529"}]}}));
        assert_eq!(read(&lines(&rows), claude, None), None);
    }

    #[test]
    fn claude_answer_is_found_behind_the_commands_run_after_it() {
        let user = |text: &str| json!({"type":"user","message":{"content":text}});
        let say = |at: &str, text: &str| json!({"type":"assistant","timestamp":at,"message":{"content":[{"type":"text","text":text}]}});
        let old = "2026-12-24T01:00:00.000Z";
        let since = iso8601_utc_ms(old);
        let model = [
            json!({"type":"user","isMeta":true,"message":{"content":"<local-command-caveat>…"}}),
            user("<command-name>/model</command-name>"),
            user("<local-command-stdout>Set model</local-command-stdout>"),
        ];
        let mut rows = vec![user("do it"), say(old, "Fixed a.rs.")];
        rows.extend(model.clone());
        rows.push(user("<bash-input>ls</bash-input>"));
        rows.push(user(
            "<bash-stdout>a.rs</bash-stdout><bash-stderr></bash-stderr>",
        ));
        let answer = |rows: &[Value], since| read(&lines(rows), claude, since);
        assert_eq!(answer(&rows, None).as_deref(), Some("Fixed a.rs."));
        // 저절로 보낼 때는 이미 다룬 답이면 보내지 않는다.
        assert_eq!(answer(&rows, since), None);
        assert_eq!(
            answer(&rows, since.map(|at| at - 1)).as_deref(),
            Some("Fixed a.rs.")
        );
        // 명령이 부른 답에 그 앞 차례의 답을 붙이지 않는다.
        rows.push(say("2026-12-24T01:00:05.000Z", "One file."));
        assert_eq!(answer(&rows, since).as_deref(), Some("One file."));

        // `/compact`는 요약과 명령을 남긴다. 새 질문 뒤에 아직 답이 없으면 옛 답을 찾지 않는다.
        rows.push(
            json!({"type":"user","isCompactSummary":true,"message":{"content":"This session…"}}),
        );
        rows.push(user("<command-name>/compact</command-name>"));
        assert_eq!(answer(&rows, None).as_deref(), Some("One file."));
        rows.push(user("next"));
        rows.extend(model);
        assert_eq!(answer(&rows, None), None);
    }

    #[test]
    fn codex_answer_is_the_last_agent_message_of_the_root_turn() {
        let done = |turn: &str, text: Value| json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":turn,"root_turn_id":"t2","last_agent_message":text}});
        let start = json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"t2"}});
        let rows = [
            start.clone(),
            done("t2", json!("answer")),
            done("child", json!("nested")),
        ];
        assert_eq!(read(&lines(&rows), codex, None).as_deref(), Some("answer"));
        let rows = [
            done("t2", json!("older")),
            start,
            json!({"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t2","root_turn_id":"t2"}}),
        ];
        assert_eq!(read(&lines(&rows), codex, None), None);
    }

    #[test]
    fn kimi_and_mcode_answers_leave_out_the_steps_before_them() {
        let event = |event: Value| json!({"type":"context.append_loop_event","event":event});
        let part = |kind: &str, text: &str| {
            event(json!({"type":"content.part","part":{"type":kind,kind:text}}))
        };
        let mut rows = vec![
            json!({"type":"turn.prompt"}),
            event(json!({"type":"step.begin"})),
            part("text", "looking"),
            event(json!({"type":"tool.call"})),
            event(json!({"type":"step.begin"})),
            part("think", "hm"),
            part("text", "done"),
            event(json!({"type":"step.end","finishReason":"end_turn"})),
            json!({"type":"turn.ended","reason":"completed"}),
        ];
        assert_eq!(read(&lines(&rows), kimi, None).as_deref(), Some("done"));
        *rows.last_mut().unwrap() = json!({"type":"turn.ended","reason":"cancelled"});
        assert_eq!(read(&lines(&rows), kimi, None), None);

        let say = |stop: &str, content: Value| json!({"message":{"role":"assistant","stopReason":stop,"content":content}});
        let rows = [
            json!({"message":{"role":"user","content":"go"}}),
            say(
                "toolUse",
                json!([{"type":"text","text":"looking"},{"type":"toolCall"}]),
            ),
            json!({"message":{"role":"toolResult","content":[{"type":"text","text":"ok"}]}}),
            say(
                "stop",
                json!([{"type":"thinking","thinking":"hm"},{"type":"text","text":"done"}]),
            ),
        ];
        assert_eq!(read(&lines(&rows), mcode, None).as_deref(), Some("done"));
        assert_eq!(read(&lines(&rows[..2]), mcode, None), None);
    }
}
