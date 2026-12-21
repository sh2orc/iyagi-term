//! # term-integrations
//!
//! GUI(Tauri bridge)와 TUI가 공유하는 로컬 연동 서비스(IMPLEMENTATION_PLAN
//! §3.3, T13). 원본 `src-tauri/src/bridge`의 순수 서비스 모듈을 그대로
//! 옮겼다 — 이 파일들은 `tauri::`를 전혀 쓰지 않는 순수 Rust였다:
//!
//! * `system` — CLI 탐색/검증, 셸 탐지, 콘솔 숨김.
//! * `claude_hooks`/`codex_hooks` — CLI별 이벤트·판정자·동의 기반 적용.
//! * `hook_command` — 앱과 headless CLI가 공유하는 hook 명령 인용.
//! * `subscriptions` — Z.ai 키 저장/상태, 키 풀, 구독 사용량 조회.
//! * `kimi` — Kimi Code 멤버십 할당량(CLI 로그인 또는 멤버십 키).
//! * `claude_usage` — Claude Code 상태줄 사용량 캡처 스크립트 관리.
//! * `shell_profiles` — zsh `ccd`/`ccg` 프로필 설치(동의 기반).
//! * `powershell_profiles` — PowerShell 7·Windows PowerShell `ccd`/`ccg` 설치.
//! * `hooks_json` — CLI hooks settings.json 편집(claude/codex 공용).
//! * `tool_policy` — Claude `PreToolUse` hook의 거절 규칙(자격 증명 저장소·기기 장악).
//!
//! 이 crate에 tauri/React/Ratatui 타입이 들어가지 않는다. bridge는 얇은
//! re-export로 기존 경로를 유지한다.

pub mod claude_hooks;
pub mod claude_usage;
pub mod codex_hooks;
pub mod daemon_name;
pub mod hook_command;
pub mod hooks_json;
pub mod kimi;
pub mod powershell_profiles;
pub mod shell_profiles;
pub mod subscriptions;
pub mod system;
pub mod tool_policy;
