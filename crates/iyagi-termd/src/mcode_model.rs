//! mcode(MiniMax Code)의 모델·effort 관찰.
//!
//! mcode는 모델·effort를 화면 상태줄에만 그리고, Claude 레지스트리 같은 세션
//! 목록을 밖에 남기지 않는다. 대신 세션 디렉터리
//! (`<home>/v2/sessions/<Y>/<M>/<D>/<HH-MM-SS-mmm>-session_<base64url(id)>/`)에
//! **마지막 LLM 호출의 실제 인자**(`llm-call.json`)를 남긴다 — pane이 좁아
//! 상태줄이 minimal로 줄었을 때의 폴백으로 쓴다(화면에 보이는 값이 정본이다).
//!
//! 세션 id는 프로세스가 열어 둔 세션 로그
//! (`<home>/v2/observability/logs/sessions/<id>/runtime-MM-DD.log`)에서 읽는다:
//! 경로가 홈과 세션 id를 함께 알려 주므로 기본 경로 가정도 환경 변수 조회도
//! 필요 없다(`--profile`로 홈이 `~/.minimax-<name>`이 되어도 그대로 따라간다).
//!
//! 읽기 전용 관찰이며 실패는 언제나 "값 없음"이다. 파일에서 모델 id·표시
//! 이름·effort만 남기고 나머지(systemPrompt·tools·apiKey 등)는 읽어도 버린다.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::Value;
use term_contracts::agent_session::valid_session_id;

use crate::agent_model::{clean_label, effort_word};
use crate::model_watch::dirs_desc;

/// 세션 디렉터리를 찾을 때 훑는 날짜 디렉터리 상한(최근부터).
const DAY_SCAN_MAX: usize = 60;
/// 설정에서 모델 이름으로 읽을 키의 길이 상한.
const MODEL_KEY_MAX: usize = 128;
/// `llm-call.json` 읽기 상한 — systemPrompt·tools가 실려 있어 커질 수 있다.
const LLM_CALL_READ_MAX: u64 = 8 * 1024 * 1024;
/// `manifest.json`·`config.yaml` 읽기 상한.
const SMALL_READ_MAX: u64 = 1024 * 1024;
/// 모델 묶음 안에서 `name`·`defaultEffort`를 인정할 깊이(모델 키 기준 들여쓰기 차).
const MODEL_FIELD_DEPTH: usize = 4;
/// 따옴표 바이트(`unquote`).
const QUOTE_DOUBLE: u8 = 0x22;
const QUOTE_SINGLE: u8 = 0x27;

/// 로그 경로에서 알아낸 mcode 세션 한 개.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McodeSession {
    /// mcode 데이터 홈(`~/.minimax`, `--profile`이면 `~/.minimax-<name>`).
    pub home: PathBuf,
    /// 세션 id(`mvs_…`).
    pub session_id: String,
    /// 세션 디렉터리.
    pub dir: PathBuf,
}

/// 마지막 LLM 호출의 실제 인자에서 모델·effort만 남긴 것.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McodeCall {
    /// 모델 id(제공자 접두사를 뗀 값 — 예: "MiniMax-M4").
    pub model: Option<String>,
    /// `thinkingLevel` 원문(예: "max", "default").
    pub effort: Option<String>,
}

impl McodeCall {
    pub fn is_empty(&self) -> bool {
        self.model.is_none() && self.effort.is_none()
    }
}

/// `pid`의 열린 파일에서 mcode 세션을 찾는다. 못 찾으면 `None` — 다음 틱에
/// 다시 시도할 수 있게 "없음"과 "실패"를 구분하지 않는다.
pub fn locate(pid: u32) -> Option<McodeSession> {
    let paths = term_platform::proc_fds::open_file_paths(pid)?;
    locate_from_paths(&paths)
}

fn locate_from_paths(paths: &[PathBuf]) -> Option<McodeSession> {
    // 날짜가 바뀌면 같은 세션의 로그가 여럿일 수 있다. 세션 전환 중에
    // 서로 다른 로그가 열려 있다면 첫 fd를 임의로 고르지 않는다.
    let mut logs = paths.iter().filter_map(|path| parse_session_log_path(path));
    let (home, session_id) = logs.next()?;
    if logs.any(|(other_home, other_id)| other_home != home || other_id != session_id) {
        return None;
    }
    let dir = session_dir(&home, &session_id)?;
    Some(McodeSession {
        home,
        session_id,
        dir,
    })
}

/// 세션 로그 경로(`…/observability/logs/sessions/<id>/…`) → (홈, 세션 id).
fn parse_session_log_path(path: &Path) -> Option<(PathBuf, String)> {
    let file = path.file_name()?.to_str()?;
    if !file.starts_with("runtime-") || !file.ends_with(".log") {
        return None;
    }
    let session = path.parent()?;
    let id = session.file_name()?.to_str()?;
    let logs = session.parent()?;
    if !logs.ends_with("v2/observability/logs/sessions") || !valid_session_id(id) {
        return None;
    }
    Some((logs.ancestors().nth(4)?.to_path_buf(), id.to_string()))
}

/// 세션 id → 세션 디렉터리. 디렉터리 이름은
/// `<HH-MM-SS-mmm>-session_<base64url(id)>`이고, 이름이 맞아도 `manifest.json`의
/// `sessionId`가 다르면 다른 세션으로 본다(파일이 없으면 이름만 믿는다).
fn session_dir(home: &Path, session_id: &str) -> Option<PathBuf> {
    let suffix = format!("-session_{}", URL_SAFE_NO_PAD.encode(session_id.as_bytes()));
    let root = home.join("v2").join("sessions");
    let mut scanned = 0usize;
    for year in dirs_desc(&root) {
        for month in dirs_desc(&year) {
            for day in dirs_desc(&month) {
                scanned += 1;
                if scanned > DAY_SCAN_MAX {
                    return None;
                }
                let Ok(entries) = std::fs::read_dir(&day) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_dir() {
                        continue;
                    }
                    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                        continue;
                    };
                    if name.ends_with(&suffix) && manifest_matches(&path, session_id) {
                        return Some(path);
                    }
                }
            }
        }
    }
    None
}

fn manifest_matches(dir: &Path, session_id: &str) -> bool {
    let path = dir.join("manifest.json");
    let Ok(meta) = std::fs::metadata(&path) else {
        // 이름이 세션 id를 그대로 담고 있다 — 기록이 아직 없으면 이름만 믿는다.
        return true;
    };
    if !meta.is_file() || meta.len() > SMALL_READ_MAX {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(&path) else {
        return false;
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("sessionId")
                .and_then(Value::as_str)
                .map(|id| id == session_id)
        })
        .unwrap_or(false)
}

/// `llm-call.json`에서 모델·effort만 읽는다. 형식이 어긋나거나 너무 크면 `None`.
pub fn read_llm_call(path: &Path) -> Option<McodeCall> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > LLM_CALL_READ_MAX {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let value: Value =
        serde_json::from_reader(std::io::BufReader::new(file).take(LLM_CALL_READ_MAX)).ok()?;
    let call = McodeCall {
        model: value
            .get("model")
            .and_then(Value::as_str)
            .and_then(clean_label)
            .map(|id| model_id(&id)),
        effort: value
            .get("thinkingLevel")
            .and_then(Value::as_str)
            .and_then(effort_word),
    };
    (!call.is_empty()).then_some(call)
}

/// `config.yaml`에서 모델 표시 이름과 기본값만 읽은 것.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct McodeConfig {
    /// `defaultModel` (제공자 접두사를 뗀 모델 id).
    default_model: Option<String>,
    /// `defaultModelThinking.effort`.
    default_effort: Option<String>,
    /// 모델 id → 표시 이름·기본 effort.
    models: HashMap<String, McodeModelEntry>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct McodeModelEntry {
    /// `name` — 상태줄에 그려지는 표시 이름("M4").
    name: Option<String>,
    /// `thinking.defaultEffort`.
    default_effort: Option<String>,
    /// `thinking:` 묶음이 있는가 — 없으면 이 모델에 effort를 붙이지 않는다.
    thinking: bool,
}

impl McodeConfig {
    /// 읽기 상한 안에서만 읽는다. 없거나 너무 크면 `None`.
    pub fn read(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() > SMALL_READ_MAX {
            return None;
        }
        std::fs::read_to_string(path)
            .ok()
            .map(|text| Self::parse(&text))
    }

    /// YAML 전체를 해석하지 않고 필요한 키만 줄 단위로 읽는다(의존성 없이,
    /// 모양이 바뀌어도 나머지 값에 영향이 없다). 값은 모델 id·이름·effort만 남긴다.
    pub fn parse(text: &str) -> Self {
        let mut config = McodeConfig::default();
        // 값 없는 키 줄(묶음)만 쌓는다 — (들여쓰기, 키).
        let mut stack: Vec<(usize, String)> = Vec::new();
        // 지금 읽는 모델 묶음 — (들여쓰기, 모델 id).
        let mut model: Option<(usize, String)> = None;
        for raw in text.lines() {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let indent = raw.len() - raw.trim_start().len();
            let Some((raw_key, raw_value)) = trimmed.split_once(':') else {
                continue;
            };
            let key = unquote(raw_key);
            let value = unquote(without_yaml_comment(raw_value));
            // 같은 깊이 이하의 묶음은 여기서 끝났다.
            while stack.last().is_some_and(|(depth, _)| *depth >= indent) {
                stack.pop();
            }
            if model.as_ref().is_some_and(|(depth, _)| indent <= *depth) {
                model = None;
            }
            let parent = stack.last().map(|(_, key)| key.as_str());
            let is_block = value.is_empty();
            if let Some((depth, id)) = model.as_ref() {
                if indent > *depth && indent <= *depth + MODEL_FIELD_DEPTH {
                    let entry = config.models.entry(id.clone()).or_default();
                    match key.as_str() {
                        "name" if !is_block && entry.name.is_none() => {
                            entry.name = clean_label(&value)
                        }
                        "defaultEffort" if !is_block && entry.default_effort.is_none() => {
                            entry.default_effort = effort_word(&value)
                        }
                        "thinking" if is_block => entry.thinking = true,
                        _ => {}
                    }
                }
            } else if parent == Some("models") && is_block && is_model_key(&key) {
                model = Some((indent, model_id(&key)));
            } else if stack.is_empty() {
                if key == "defaultModel" && !is_block {
                    config.default_model = clean_label(&value).map(|id| model_id(&id));
                }
            } else if parent == Some("defaultModelThinking") && key == "effort" && !is_block {
                config.default_effort = effort_word(&value);
            }
            if is_block {
                stack.push((indent, key));
            }
        }
        config
    }

    pub fn default_model(&self) -> Option<&str> {
        self.default_model.as_deref()
    }

    /// 모델 id의 표시 이름. 설정에 없으면 `None` — 호출자가 id를 그대로 쓴다.
    pub fn display_name(&self, raw_id: &str) -> Option<String> {
        self.models.get(&model_id(raw_id))?.name.clone()
    }

    /// 이 모델의 effort 기본값. 모델에 `thinking` 묶음이 없으면 `None` —
    /// effort를 지원하지 않는 모델에 전역 기본값을 붙이지 않는다.
    pub fn model_default_effort(&self, raw_id: &str) -> Option<String> {
        let entry = self.models.get(&model_id(raw_id))?;
        if !entry.thinking {
            return None;
        }
        entry
            .default_effort
            .clone()
            .or_else(|| self.default_effort.clone())
    }
}

/// 제공자 접두사를 뗀 모델 id(`minimax/MiniMax-M4` → `MiniMax-M4`).
pub fn model_id(raw: &str) -> String {
    let trimmed = unquote(raw);
    match trimmed.rsplit_once('/') {
        Some((_, id)) if !id.is_empty() => id.to_string(),
        _ => trimmed,
    }
}

fn without_yaml_comment(raw: &str) -> &str {
    let value = raw.trim_start();
    let mut chars = value.char_indices().peekable();
    if let Some((_, quote @ ('"' | '\''))) = chars.peek().copied() {
        chars.next();
        while let Some((_, ch)) = chars.next() {
            if quote == '"' && ch == '\\' {
                chars.next();
            } else if ch == quote {
                if quote == '\'' && chars.next_if(|&(_, c)| c == quote).is_some() {
                    continue;
                }
                break;
            }
        }
    }
    for (i, ch) in chars {
        if ch == '#' && (i == 0 || value[..i].ends_with([' ', '\t'])) {
            return &value[..i];
        }
    }
    value
}

fn unquote(raw: &str) -> String {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let quoted = bytes.len() >= 2
        && (bytes[0] == QUOTE_DOUBLE || bytes[0] == QUOTE_SINGLE)
        && bytes[bytes.len() - 1] == bytes[0];
    if quoted {
        return trimmed[1..trimmed.len() - 1].trim().to_string();
    }
    trimmed.to_string()
}

fn is_model_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MODEL_KEY_MAX
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: &str = "mvs_d89ff90dd5554eeb8f58e4d7622b2816";

    fn session_dir_for(root: &Path, session_id: &str, manifest: Option<&str>) -> PathBuf {
        let encoded = URL_SAFE_NO_PAD.encode(session_id.as_bytes());
        let dir = root
            .join("v2/sessions/2026/12/13")
            .join(format!("10-00-00-000-session_{encoded}"));
        std::fs::create_dir_all(&dir).unwrap();
        if let Some(manifest) = manifest {
            std::fs::write(dir.join("manifest.json"), manifest).unwrap();
        }
        dir
    }

    #[test]
    fn session_log_path_yields_home_and_session_id() {
        let path = Path::new(
            "/Users/me/.minimax/v2/observability/logs/sessions/mvs_abc/runtime-12-13.log",
        );
        let (home, id) = parse_session_log_path(path).expect("세션 로그 경로");
        assert_eq!(home, PathBuf::from("/Users/me/.minimax"));
        assert_eq!(id, "mvs_abc");
    }

    #[test]
    fn session_log_path_rejects_other_shapes() {
        for path in [
            "/Users/me/.minimax/v2/observability/logs/runtime-12-13.log",
            "/Users/me/.minimax/v2/observability/logs/sessions/",
            "/Users/me/.minimax/v2/observability/logs/sessions/bad id/runtime.log",
            "/Users/me/.minimax/v2/observability/logs/sessions/../runtime.log",
            "/Users/me/.minimax/v2/observability/logs/sessions/--continue/runtime-12-13.log",
            "/Users/me/.minimax/v2/observability/logs/sessions/mvs_abc/other.log",
        ] {
            assert!(
                parse_session_log_path(Path::new(path)).is_none(),
                "{path} 는 세션 로그가 아니다"
            );
        }
    }

    #[test]
    fn recovery_requires_one_session_and_a_saved_message_file() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let log = |id: &str, day: &str| {
            home.join("v2/observability/logs/sessions")
                .join(id)
                .join(format!("runtime-{day}.log"))
        };
        let dir = session_dir_for(
            home,
            SESSION,
            Some(&format!(r#"{{"sessionId":"{SESSION}"}}"#)),
        );
        let logs = [log(SESSION, "12-13"), log(SESSION, "12-14")];
        let session = locate_from_paths(&logs).unwrap();
        let resolve = || crate::agent_session::resolve_mcode(&session, std::process::id());
        assert!(resolve().is_none());
        std::fs::write(dir.join("messages.jsonl"), b"").unwrap();
        assert!(resolve().is_none());
        std::fs::write(dir.join("messages.jsonl"), b"{}\n").unwrap();
        assert_eq!(resolve().unwrap().session_id, SESSION);
        assert!(locate_from_paths(&[log(SESSION, "12-14"), log("mvs_other", "12-14")]).is_none());
    }

    #[test]
    fn session_dir_is_found_by_encoded_name_and_confirmed_by_manifest() {
        let temp = tempfile::TempDir::new().unwrap();
        let dir = session_dir_for(
            temp.path(),
            SESSION,
            Some(&format!(r#"{{"sessionId":"{SESSION}","layout":"v2"}}"#)),
        );
        assert_eq!(
            session_dir(temp.path(), SESSION).as_deref(),
            Some(dir.as_path())
        );
        // 다른 세션 id는 같은 디렉터리로 풀리지 않는다.
        assert!(session_dir(temp.path(), "mvs_other").is_none());
    }

    #[test]
    fn session_dir_rejects_a_manifest_of_another_session() {
        let temp = tempfile::TempDir::new().unwrap();
        session_dir_for(
            temp.path(),
            SESSION,
            Some(r#"{"sessionId":"mvs_somebody_else"}"#),
        );
        assert!(session_dir(temp.path(), SESSION).is_none());
    }

    #[test]
    fn session_dir_accepts_the_name_when_the_manifest_is_missing() {
        let temp = tempfile::TempDir::new().unwrap();
        let dir = session_dir_for(temp.path(), SESSION, None);
        assert_eq!(
            session_dir(temp.path(), SESSION).as_deref(),
            Some(dir.as_path())
        );
    }

    #[test]
    fn llm_call_record_yields_model_and_thinking_level() {
        let temp = tempfile::TempDir::new().unwrap();
        let path = temp.path().join("llm-call.json");
        std::fs::write(
            &path,
            r#"{"api":"anthropic-messages","model":"MiniMax-M4","thinkingLevel":"max","systemPrompt":"…","tools":[]}"#,
        )
        .unwrap();
        assert_eq!(
            read_llm_call(&path),
            Some(McodeCall {
                model: Some("MiniMax-M4".into()),
                effort: Some("max".into()),
            })
        );
    }

    #[test]
    fn llm_call_record_rejects_broken_or_empty_files() {
        let temp = tempfile::TempDir::new().unwrap();
        let path = temp.path().join("llm-call.json");
        std::fs::write(&path, r#"{"model":"MiniMax-M4","thinkingLevel":"#).unwrap();
        assert!(read_llm_call(&path).is_none(), "잘린 JSON");
        std::fs::write(&path, r#"{"systemPrompt":"…"}"#).unwrap();
        assert!(
            read_llm_call(&path).is_none(),
            "모델도 effort도 없으면 값이 없다"
        );
        assert!(read_llm_call(&temp.path().join("missing.json")).is_none());
    }

    #[test]
    fn config_yields_display_names_and_default_efforts() {
        let config = McodeConfig::parse(
            r#"
defaultModel: minimax/MiniMax-M4
provider:
  minimax:
    name: MiniMax
    models:
      MiniMax-M3:
        name: M3
        limit:
          context: 200000
      MiniMax-M4:
        name: M4
        thinking:
          effortOptions:
            - low
            - max
          defaultEffort: max
      "MiniMax-M3.1-Flash":
        name: M3.1-Flash
        thinking:
          defaultEffort: default
    options:
      apiKey: secret-value
defaultModelThinking:
  effort: high
"#,
        );
        assert_eq!(config.default_model(), Some("MiniMax-M4"));
        assert_eq!(config.display_name("MiniMax-M4").as_deref(), Some("M4"));
        assert_eq!(
            config.display_name("minimax/MiniMax-M3.1-Flash").as_deref(),
            Some("M3.1-Flash")
        );
        assert_eq!(
            config.model_default_effort("MiniMax-M4").as_deref(),
            Some("max")
        );
        // 모델별 기본값이 없으면 전역 기본값, thinking 묶음이 없으면 아예 없다.
        assert_eq!(
            config.model_default_effort("MiniMax-M3.1-Flash").as_deref(),
            Some("default")
        );
        assert_eq!(config.model_default_effort("MiniMax-M3"), None);
        assert_eq!(config.model_default_effort("unknown-model"), None);
        // apiKey 같은 값은 남기지 않는다.
        assert!(!format!("{config:?}").contains("secret-value"));
    }

    #[test]
    fn config_ignores_inline_comments_but_keeps_hashes_in_names() {
        let config = McodeConfig::parse(
            r#"
defaultModel: minimax/MiniMax-M4 # preferred
provider:
  minimax:
    models: # available models
      MiniMax-M4:
        name: "M4 #1" # display label
        thinking:
          defaultEffort: max # model default
"#,
        );
        assert_eq!(config.default_model(), Some("MiniMax-M4"));
        assert_eq!(config.display_name("MiniMax-M4").as_deref(), Some("M4 #1"));
        assert_eq!(
            config.model_default_effort("MiniMax-M4").as_deref(),
            Some("max")
        );
    }

    #[test]
    fn config_ignores_comments_and_unrelated_blocks() {
        let config = McodeConfig::parse(
            r#"
# defaultModel: minimax/Nope
memory:
  enabled: true
defaultModel: "minimax/MiniMax-M4"
"#,
        );
        assert_eq!(config.default_model(), Some("MiniMax-M4"));
        assert_eq!(config.display_name("MiniMax-M4"), None);
    }

    /// fd 표를 볼 수 있는 플랫폼에서만 — 열린 세션 로그가 실제로 세션을 가리키는지.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn locate_follows_the_open_session_log_to_the_session_directory() {
        let temp = tempfile::TempDir::new().unwrap();
        let home = temp.path().join("minimax-home");
        let log_dir = home.join("v2/observability/logs/sessions").join(SESSION);
        std::fs::create_dir_all(&log_dir).unwrap();
        let log = std::fs::File::create(log_dir.join("runtime-12-13.log")).unwrap();
        let dir = session_dir_for(
            &home,
            SESSION,
            Some(&format!(r#"{{"sessionId":"{SESSION}"}}"#)),
        );
        std::fs::write(
            dir.join("llm-call.json"),
            r#"{"model":"MiniMax-M4","thinkingLevel":"max"}"#,
        )
        .unwrap();

        let located = locate(std::process::id()).expect("자기 fd 표에서 세션 로그가 보인다");
        // fd 표는 심링크를 풀린 경로를 준다(macOS /var → /private/var).
        assert_eq!(located.home, std::fs::canonicalize(&home).unwrap());
        assert_eq!(located.session_id, SESSION);
        assert_eq!(located.dir, std::fs::canonicalize(&dir).unwrap());
        assert_eq!(
            read_llm_call(&located.dir.join("llm-call.json")),
            Some(McodeCall {
                model: Some("MiniMax-M4".into()),
                effort: Some("max".into()),
            })
        );
        drop(log);
    }
}
