//! Claude Code status-line bridge. Persists only subscription rate-limit fields
//! and, per session id, the current model display name + effort level (the
//! daemon's agent watch reflects `/model`·`/effort` from it within a tick —
//! the status line re-runs ~70 ms after either command). Transcript paths, cwd
//! and prompt data are deliberately dropped.

use std::io::{Read, Write};
use std::path::Path;

use serde_json::{json, Value};

const STDIN_LIMIT: usize = 256 * 1024;

pub fn run(data_dir: &Path) -> i32 {
    let mut input = String::new();
    if let Err(error) = std::io::stdin()
        .take(STDIN_LIMIT as u64)
        .read_to_string(&mut input)
    {
        eprintln!("iyagi-termd claude-usage: stdin read: {error}");
        return 0;
    }

    if let Ok(payload) = serde_json::from_str::<Value>(&input) {
        if let Some(sanitized) = sanitize(&payload) {
            if let Err(error) = write_cache(data_dir, &sanitized) {
                eprintln!("iyagi-termd claude-usage: cache write: {error}");
            }
        }
        if let Err(error) = write_model_cache(data_dir, &payload) {
            eprintln!("iyagi-termd claude-usage: model cache write: {error}");
        }
        if let Err(error) = write_limits_cache(data_dir, &payload) {
            eprintln!("iyagi-termd claude-usage: limits cache write: {error}");
        }
    }
    run_original_statusline(data_dir, input.as_bytes());
    0
}

fn sanitize(payload: &Value) -> Option<Value> {
    let limits = payload.get("rate_limits")?;
    let mut out = serde_json::Map::new();
    for name in ["five_hour", "seven_day"] {
        let Some(window) = limits.get(name) else {
            continue;
        };
        let Some(used) = window.get("used_percentage").and_then(Value::as_f64) else {
            continue;
        };
        if !used.is_finite() {
            continue;
        }
        out.insert(
            name.to_string(),
            json!({
                "usedPercentage": used.clamp(0.0, 100.0),
                "resetsAt": sanitized_reset(window.get("resets_at")),
            }),
        );
    }
    if out.is_empty() {
        return None;
    }
    Some(json!({
        "observedAt": unix_now(),
        "rateLimits": out,
    }))
}

fn sanitized_reset(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(text)) => Value::String(text.clone()),
        Some(Value::Number(number)) if number.as_u64().is_some() => Value::Number(number.clone()),
        _ => Value::Null,
    }
}

/// 같은 사용량을 이 시간 안에 다시 관측했으면 캐시를 다시 쓰지 않는다.
/// 상태 줄은 메시지마다 돌지만 사용량은 드물게 바뀐다 — 실행마다 하던
/// 임시 파일 쓰기 + rename을 분당 한 번 수준으로 줄인다(`observedAt`은 이
/// 만큼까지만 늦는다).
const CACHE_REFRESH_SECS: u64 = 60;

/// 저장된 캐시가 같은 사용량을 [`CACHE_REFRESH_SECS`] 안에 관측한 것인가.
fn cache_is_fresh(path: &Path, value: &Value) -> bool {
    let Some(stored) = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return false;
    };
    let observed = |value: &Value| value.get("observedAt").and_then(Value::as_u64);
    match (observed(&stored), observed(value)) {
        (Some(then), Some(now)) if then <= now => {
            stored.get("rateLimits") == value.get("rateLimits") && now - then < CACHE_REFRESH_SECS
        }
        _ => false,
    }
}

// fsync 없이 임시 파일 + rename만 한다: rename이 원자적이라 읽는 쪽은 옛
// 내용이나 새 내용만 본다. 전원이 나간 직후 남을 수 있는 빈 파일은 캐시
// 무효로 읽히고 다음 상태 줄 실행이 다시 쓴다. macOS의 `sync_all`은
// F_FULLFSYNC(드라이브 캐시까지 비움)라 상태 줄 실행마다 수십 ms와 SSD
// 쓰기를 치렀다.
fn write_cache(data_dir: &Path, value: &Value) -> std::io::Result<()> {
    let dir = data_dir.join("data");
    let path = dir.join("subscription-claude.json");
    if cache_is_fresh(&path, value) {
        return Ok(());
    }
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let tmp = dir.join("subscription-claude.tmp");
    {
        let mut file = std::fs::File::create(&tmp)?;
        serde_json::to_writer(&mut file, value)?;
        file.write_all(b"\n")?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(tmp, path)
}

/// 세션별 캐시(claude-model·claude-limits)가 이만큼 쌓이면 오래된 것부터 정리한다.
const SESSION_CACHE_PRUNE_AT: usize = 256;
/// 정리 대상: 이 기간 동안 갱신되지 않은 세션 캐시.
const SESSION_CACHE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 3600);

/// 세션별 모델·effort 스냅숏(`data/claude-model/<session>.json`) — 표시 이름과
/// effort 수준만 담는다. 내용이 같으면 다시 쓰지 않는다: 데몬은 수정 시각을
/// 변경 신호로 쓴다.
fn write_model_cache(data_dir: &Path, payload: &Value) -> std::io::Result<()> {
    let Some((session_id, observation)) = crate::agent_model::claude_statusline_model(payload)
    else {
        return Ok(());
    };
    if !term_contracts::agent_session::valid_session_id(&session_id) {
        return Ok(());
    }
    let path = crate::agent_model::statusline_cache_path(data_dir, &session_id);
    if let Some((_, previous)) = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| crate::agent_model::parse_statusline_cache(&text))
    {
        if previous == observation {
            return Ok(());
        }
    }
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    prune_session_cache(dir);
    let value = crate::agent_model::statusline_cache_value(&observation, unix_now_ms());
    let tmp = dir.join(format!("{session_id}.tmp"));
    // `write_cache`와 같은 이유로 fsync하지 않는다(임시 파일 + rename).
    {
        let mut file = std::fs::File::create(&tmp)?;
        serde_json::to_writer(&mut file, &value)?;
        file.write_all(b"\n")?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(tmp, path)
}

/// 세션별 사용량 한도 스냅숏(`data/claude-limits/<session>.json`) — 이미
/// 정규화된 `AgentUsageLimits`를 계약 직렬화로 담는다. 모델 캐시와 같은
/// 규칙: **창 내용**(퍼센트·리셋 시각)이 같으면 다시 쓰지 않는다 — 수정
/// 시각이 와처의 변경 신호이고, 상태줄은 수시로 도니 `observed_at`까지
/// 같으면 영영 재기록되지 않는다. `observed_at`은 창 내용이 바뀐 마지막
/// 순간을 가리킨다. `rate_limits`가 통째로 없으면 파일을 지우지도 쓰지도
/// 않는다 — 상태줄이 한도를 알려주지 않는 순간들일 뿐이다(리셋이 지나면
/// 해당 창이 payload에서 빠진다).
fn write_limits_cache(data_dir: &Path, payload: &Value) -> std::io::Result<()> {
    let Some(session_id) = crate::agent_usage::session_id_of(payload) else {
        return Ok(());
    };
    if !term_contracts::agent_session::valid_session_id(session_id) {
        return Ok(());
    }
    let Some(limits) = crate::agent_usage::statusline_usage_limits(payload, unix_now_ms()) else {
        return Ok(());
    };
    let path = crate::agent_usage::limits_cache_path(data_dir, session_id);
    if let Some(previous) = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| crate::agent_usage::parse_limits_cache(&text))
    {
        if previous.five_hour == limits.five_hour && previous.seven_day == limits.seven_day {
            return Ok(());
        }
    }
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    prune_session_cache(dir);
    let tmp = dir.join(format!("{session_id}.tmp"));
    // `write_cache`와 같은 이유로 fsync하지 않는다(임시 파일 + rename).
    {
        let mut file = std::fs::File::create(&tmp)?;
        serde_json::to_writer(&mut file, &limits)?;
        file.write_all(b"\n")?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(tmp, path)
}

fn prune_session_cache(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let entries: Vec<_> = entries.flatten().collect();
    if entries.len() < SESSION_CACHE_PRUNE_AT {
        return;
    }
    let now = std::time::SystemTime::now();
    for entry in entries {
        let stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > SESSION_CACHE_MAX_AGE);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn run_original_statusline(data_dir: &Path, input: &[u8]) {
    let backup = data_dir.join("config/claude-statusline-original.json");
    let Ok(text) = std::fs::read_to_string(backup) else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let Some(command) = value.get("command").and_then(Value::as_str) else {
        return;
    };
    if term_integrations::claude_usage::is_our_command(command) {
        return;
    }

    #[cfg(unix)]
    let mut child = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(command)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .spawn();
    #[cfg(windows)]
    let mut child = std::process::Command::new("cmd")
        .args(["/D", "/S", "/C", command])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .spawn();

    if let Ok(ref mut child) = child {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input);
        }
        let _ = child.wait();
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 원래 상태줄이 이름에 `claude-usage`가 든 사용자 스크립트여도 이어서 실행한다 —
    /// 건너뛰는 것은 우리 명령(자기 호출)뿐이다.
    #[cfg(unix)]
    #[test]
    fn runs_a_user_statusline_whose_name_mentions_claude_usage() {
        let dir = tempfile::tempdir().unwrap();
        let ran = dir.path().join("ran");
        let script = dir.path().join("claude-usage.sh");
        std::fs::write(&script, format!("touch '{}'\n", ran.display())).unwrap();
        let backup = dir.path().join("config/claude-statusline-original.json");
        std::fs::create_dir_all(backup.parent().unwrap()).unwrap();
        let original = json!({"type": "command", "command": format!("sh '{}'", script.display())});
        std::fs::write(&backup, original.to_string()).unwrap();

        run_original_statusline(dir.path(), b"{}");
        assert!(ran.exists());
    }

    #[test]
    fn keeps_only_subscription_windows() {
        let value = json!({
            "session_id": "secret-session",
            "cwd": "/private/repo",
            "rate_limits": {
                "five_hour": { "used_percentage": 27.5, "resets_at": "2026-09-09T12:00:00Z" },
                "seven_day": { "used_percentage": 101, "resets_at": null }
            }
        });
        let clean = sanitize(&value).unwrap();
        assert_eq!(clean["rateLimits"]["five_hour"]["usedPercentage"], 27.5);
        assert_eq!(clean["rateLimits"]["seven_day"]["usedPercentage"], 100.0);
        assert!(clean.get("session_id").is_none());
        assert!(!clean.to_string().contains("private"));
    }

    #[test]
    fn ignores_payload_without_rate_limits() {
        assert!(sanitize(&json!({"cwd": "/repo"})).is_none());
    }

    /// 같은 사용량을 1분 안에 다시 관측하면 캐시를 다시 쓰지 않는다. 사용량이
    /// 바뀌었거나 저장된 관측이 1분을 넘었으면 다시 쓴다(원자적 rename).
    #[test]
    fn fresh_observation_repairs_invalid_future_timestamp_with_unchanged_usage() {
        let dir = tempfile::tempdir().unwrap();
        let mut usage = json!({
            "observedAt": u64::MAX,
            "rateLimits": { "five_hour": { "usedPercentage": 10.0, "resetsAt": null } },
        });
        write_cache(dir.path(), &usage).unwrap();
        usage["observedAt"] = json!(1_700_000_000);
        write_cache(dir.path(), &usage).unwrap();

        let stored = std::fs::read(dir.path().join("data/subscription-claude.json")).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&stored).unwrap(), usage);
    }

    #[test]
    fn unchanged_usage_is_not_rewritten_within_a_minute() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cache = |used: f64, at: u64| {
            json!({
                "observedAt": at,
                "rateLimits": { "five_hour": { "usedPercentage": used, "resetsAt": null } },
            })
        };
        let path = dir.path().join("data/subscription-claude.json");
        let stored_at = || {
            let text = std::fs::read_to_string(&path).expect("cache");
            serde_json::from_str::<Value>(&text).expect("json")["observedAt"]
                .as_u64()
                .expect("observedAt")
        };

        write_cache(dir.path(), &cache(10.0, 1_000)).unwrap();
        assert_eq!(stored_at(), 1_000);
        write_cache(dir.path(), &cache(10.0, 1_030)).unwrap();
        assert_eq!(stored_at(), 1_000, "same usage within a minute: no write");
        write_cache(dir.path(), &cache(11.0, 1_031)).unwrap();
        assert_eq!(stored_at(), 1_031, "changed usage is written at once");
        write_cache(dir.path(), &cache(11.0, 1_031 + CACHE_REFRESH_SECS)).unwrap();
        assert_eq!(
            stored_at(),
            1_031 + CACHE_REFRESH_SECS,
            "a stale observation is refreshed"
        );
        assert!(!dir.path().join("data/subscription-claude.tmp").exists());
    }
}

#[cfg(test)]
mod model_cache_tests {
    use super::*;

    const SESSION: &str = "6d0d2c32-3575-4e13-a11d-c9dad4cb85e1";

    #[test]
    fn statusline_model_is_cached_per_session_without_rewriting_unchanged_snapshots() {
        let dir = std::env::temp_dir().join(format!("claude-usage-model-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let payload = json!({
            "session_id": SESSION,
            "model": { "id": "claude-opus-5[1m]", "display_name": "Opus 5 (1M context)" },
            "effort": { "level": "xhigh" },
            "transcript_path": "/private/transcript.jsonl",
            "cwd": "/private/cwd",
        });
        write_model_cache(&dir, &payload).unwrap();
        let path = crate::agent_model::statusline_cache_path(&dir, SESSION);
        let first = std::fs::read_to_string(&path).unwrap();
        assert!(first.contains("Opus 5 (1M context)") && first.contains("xhigh"));
        assert!(
            !first.contains("/private"),
            "경로·프롬프트는 저장하지 않는다"
        );

        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_model_cache(&dir, &payload).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            modified,
            "같은 스냅숏은 다시 쓰지 않는다 — 수정 시각이 곧 변경 신호다"
        );

        let switched = json!({
            "session_id": SESSION,
            "model": { "id": "claude-sonnet-5", "display_name": "Sonnet 5" },
            "effort": { "level": "high" },
        });
        write_model_cache(&dir, &switched).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("Sonnet 5"));

        // 세션 id가 경로를 벗어나려 하면 아무것도 쓰지 않는다.
        let hostile = json!({ "session_id": "../../escape", "model": { "id": "x" } });
        write_model_cache(&dir, &hostile).unwrap();
        assert!(!dir.join("escape.json").exists());
        assert!(!dir.join("data").join("escape.json").exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod limits_cache_tests {
    use super::*;

    const SESSION: &str = "6d0d2c32-3575-4e13-a11d-c9dad4cb85e1";

    fn blocked_payload(resets_at: serde_json::Value) -> serde_json::Value {
        json!({
            "session_id": SESSION,
            "cwd": "/private/cwd",
            "rate_limits": {
                "five_hour": { "used_percentage": 100, "resets_at": resets_at },
                "seven_day": { "used_percentage": 42 }
            }
        })
    }

    #[test]
    fn usage_limits_are_cached_normalized_and_not_rewritten_unchanged() {
        let dir = std::env::temp_dir().join(format!("claude-usage-limits-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        // 초 단위 숫자는 ms로 정규화해 저장한다.
        write_limits_cache(&dir, &blocked_payload(json!(1_790_000_000))).unwrap();
        let path = crate::agent_usage::limits_cache_path(&dir, SESSION);
        let parsed =
            crate::agent_usage::parse_limits_cache(&std::fs::read_to_string(&path).unwrap())
                .unwrap();
        assert_eq!(
            parsed
                .five_hour
                .map(|w| (w.used_percent, w.resets_at_unix_ms)),
            Some((100, Some(1_790_000_000_000)))
        );
        assert_eq!(parsed.seven_day.map(|w| w.used_percent), Some(42));
        assert!(
            !std::fs::read_to_string(&path).unwrap().contains("/private"),
            "경로는 저장하지 않는다"
        );

        // 같은 창 내용은 다시 쓰지 않는다 — observed_at이 매번 달라져도
        // 창 비교가 재기록을 막는다(수정 시각이 와처의 변경 신호다).
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_limits_cache(&dir, &blocked_payload(json!(1_790_000_000))).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            before,
            "같은 스냅숏은 다시 쓰지 않는다"
        );

        // 해제(100% 미만)는 새 스냅숏으로 재기록된다.
        write_limits_cache(
            &dir,
            &json!({
                "session_id": SESSION,
                "rate_limits": { "five_hour": { "used_percentage": 40, "resets_at": 1_790_003_600 } }
            }),
        )
        .unwrap();
        let after =
            crate::agent_usage::parse_limits_cache(&std::fs::read_to_string(&path).unwrap())
                .unwrap();
        assert_eq!(after.five_hour.map(|w| w.used_percent), Some(40));
        assert!(after.seven_day.is_none());

        // rate_limits가 없는 페이로드는 캐시를 건드리지 않는다.
        let untouched = std::fs::read_to_string(&path).unwrap();
        write_limits_cache(&dir, &json!({ "session_id": SESSION, "cwd": "/x" })).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), untouched);

        // 세션 id가 경로를 벗어나려 하면 아무것도 쓰지 않는다.
        let hostile = blocked_payload(json!(1));
        let hostile = {
            let mut value = hostile;
            value["session_id"] = json!("../../escape");
            value
        };
        write_limits_cache(&dir, &hostile).unwrap();
        assert!(!dir.join("escape.json").exists());
        assert!(!dir.join("data").join("escape.json").exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}
