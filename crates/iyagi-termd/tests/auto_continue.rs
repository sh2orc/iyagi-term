//! `auto_continue` — 네트워크 끊김 continue 안내(auto_continue.rs).
//!
//! 계약:
//! * 세션 출력에 API 연결 오류 문구가 나오면(에코 픽스처로 재현) 그 세션은
//!   무장하고 `auto_continue.changed {state:"armed"}`를 방송한다,
//! * 인터넷이 살아 있으면 회복 루프가 `{state:"fired"}`를 방송한다 — 사람이
//!   `continue`를 입력하라는 알림이다. 데몬은 터미널에 아무것도 치지 않는다(친 글을
//!   되비추는 터미널의 저널에서 확인한다),
//! * 알림은 오류를 낸 AI CLI가 그 터미널에서 입력을 받고 있을 때만 — CLI가 없거나
//!   끝났거나 입력을 받지 않으면 해제한다.
//!
//! 인터넷 확인은 테스트의 로컬 HTTP 서버가 대신한다(`auto_continue_probe_url`) —
//! 온라인 여부와 무관하게, 회복 시점도 테스트가 정한다. 가짜 AI CLI는 픽스처
//! 실행 파일을 `claude`(Windows는 `claude.exe`)로 복사한 것이다.

mod common;

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{b64, uuid_v4, Client, DaemonProc};

const SETTLE: Duration = Duration::from_secs(30);

/// 인터넷 확인을 대신하는 로컬 HTTP 서버. `online`이 꺼져 있는 동안 들어온 확인은 답을 미룬다
/// (데몬의 확인 상한 5초 안에서) — 켜는 순간이 곧 회복 시점이다.
struct Probe {
    url: String,
    online: Arc<AtomicBool>,
}

impl Probe {
    fn start(online: bool) -> Probe {
        let listener = TcpListener::bind("127.0.0.1:0").expect("probe listener");
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let online = Arc::new(AtomicBool::new(online));
        let flag = Arc::clone(&online);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let flag = Arc::clone(&flag);
                std::thread::spawn(move || {
                    let mut request = [0u8; 1024];
                    let _ = stream.read(&mut request);
                    while !flag.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    let _ = stream.write_all(
                        b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                });
            }
        });
        Probe { url, online }
    }

    fn go_online(&self) {
        self.online.store(true, Ordering::SeqCst);
    }
}

fn spawn_daemon(tag: &str, probe: &Probe) -> DaemonProc {
    DaemonProc::spawn(
        tag,
        Some(common::relaxed_admission(
            json!({ "auto_continue_probe_url": probe.url }),
        )),
    )
}

/// 살아 있는 echo 픽스처 셸 — 입력을 그대로 출력으로 되돌린다.
fn live_echo_shell(control: &mut Client) -> (Value, String) {
    let launch = control
        .request(
            "workload.launch",
            common::launch_request("shell", &["echo"], "1048576"),
        )
        .expect("shell launch");
    assert_eq!(launch["state"], "RUNNING", "shell launches never queue");
    let session = launch["session_id"]
        .as_str()
        .expect("session id")
        .to_string();
    (launch["workload_id"].clone(), session)
}

fn attach_writer(control: &mut Client, session: &str) -> (String, String) {
    let view = uuid_v4();
    let attach = control
        .request(
            "session.attach",
            json!({ "session_id": session, "view_id": view, "access": "writer" }),
        )
        .expect("attach");
    let epoch = attach["epoch"].as_str().expect("epoch").to_string();
    (view, epoch)
}

fn send_input(control: &mut Client, session: &str, epoch: &str, view: &str, text: &str) {
    control
        .request(
            "session.input",
            json!({
                "session_id": session,
                "epoch": epoch,
                "view_id": view,
                "input_id": uuid_v4(),
                "data_b64": b64(text.as_bytes()),
            }),
        )
        .expect("session.input");
}

/// 오류 문구를 입력한다 — 에코하는 쪽(픽스처·가짜 CLI)이 출력으로 돌려주면 감지기가 무장한다.
fn type_the_error(control: &mut Client, session: &str) {
    let (view, epoch) = attach_writer(control, session);
    send_input(
        control,
        session,
        &epoch,
        &view,
        "API Error: Can't reach the API server (ENOTFOUND)\r",
    );
}

fn next_change(control: &mut Client, state: &str) -> Value {
    let change = control
        .wait_event("auto_continue.changed", SETTLE)
        .unwrap_or_else(|| panic!("no {state} event"));
    assert_eq!(change["state"], state, "payload: {change}");
    change
}

/// 회복을 알리되(`fired`) 아무것도 치지 않는다. 터미널은 친 글을 되비춘다(tty 에코나 에코 픽스처) —
/// 쳤다면 저널에 남는다.
fn notified_without_typing(control: &mut Client, session: &str) {
    let fired = next_change(control, "fired");
    assert_eq!(fired["session_id"], json!(session));
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(continue_count(control, session), 0, "`continue` was typed");
}

/// 무장 뒤 회복에서 알리지 않고 `reason`으로 해제한다 — 아무것도 치지 않는다.
fn disarmed_without_typing(control: &mut Client, session: &str, reason: &str) {
    let disarmed = next_change(control, "disarmed");
    assert_eq!(disarmed["reason"], reason, "payload: {disarmed}");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(continue_count(control, session), 0, "`continue` was typed");
}

/// `claude`라는 이름의 가짜 AI CLI(픽스처 복사본). 끝나면 그 프로세스와 복사본을 치운다(실패해도).
struct FakeCli {
    dir: PathBuf,
    pid: u32,
}

impl FakeCli {
    /// `program argv…`를 띄우고(`claude` 복사본 경로는 `{claude}`로 쓴다) 감시가 그 CLI를 알아볼 때까지
    /// 기다린다.
    fn launch(control: &mut Client, program: &str, argv: &[&str]) -> (FakeCli, String) {
        let dir = std::env::temp_dir().join(format!("iyagi-fake-claude-{}", uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let claude = dir.join(format!("claude{}", std::env::consts::EXE_SUFFIX));
        std::fs::copy(common::fixture_bin(), &claude).unwrap();
        let claude = claude.display().to_string();
        let fill = |s: &str| s.replace("{claude}", &claude);
        let mut launch = common::launch_request("shell", &[], "1048576");
        launch["program"] = json!(fill(program));
        launch["argv"] = json!(argv.iter().map(|a| fill(a)).collect::<Vec<_>>());
        let launched = control.request("workload.launch", launch).unwrap();
        let session = launched["session_id"].as_str().unwrap().to_string();
        let workload = launched["workload_id"].clone();
        let deadline = Instant::now() + SETTLE;
        loop {
            if let Some(pid) = common::snapshot_workload(control, &workload)
                .and_then(|w| w["agent"]["pid"].as_u64())
            {
                let pid = u32::try_from(pid).unwrap();
                return (FakeCli { dir, pid }, session);
            }
            assert!(
                Instant::now() < deadline,
                "the fake claude was never detected"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn kill(&self) {
        let pid = self.pid.to_string();
        let mut kill = if cfg!(windows) {
            let mut c = std::process::Command::new("taskkill");
            c.args(["/F", "/PID", &pid]);
            c
        } else {
            // 멈춘 프로세스도 끝낸다(SIGTERM은 멈춘 동안 기다린다).
            let mut c = std::process::Command::new("kill");
            c.args(["-KILL", &pid]);
            c
        };
        let _ = kill
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }

    fn kill_and_wait(&self) {
        self.kill();
        let deadline = Instant::now() + SETTLE;
        while term_platform::proc_scan::process_exists(self.pid) {
            assert!(Instant::now() < deadline, "the fake claude never exited");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for FakeCli {
    fn drop(&mut self) {
        self.kill();
        // Windows는 실행 중인 파일을 지우지 못한다 — 끝날 때까지 잠깐 기다린다.
        let deadline = Instant::now() + Duration::from_secs(5);
        while std::fs::remove_dir_all(&self.dir).is_err() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// 읽는 AI CLI에도 `continue`를 치지 않는다 — 검사와 쓰기 사이에 CLI가 끝나면 남은 셸이 받는다. 회복만
/// 알린다. 같은 세션의 다음 끊김도 다시 알린다.
#[test]
fn api_error_phrase_arms_and_recovery_notifies_without_typing() {
    let probe = Probe::start(true);
    let daemon = spawn_daemon("auto-continue", &probe);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);

    // AI CLI처럼 키 단위로 입력을 읽어 출력으로 되돌리는 가짜 `claude`.
    let (_cli, session) = FakeCli::launch(&mut control, "{claude}", &["echo", "--raw", "--ready"]);
    // 프로세스 발견은 raw 모드 진입보다 빠를 수 있다. 그 사이에 입력하면 커널이 오류 문구를
    // 먼저 에코해 CLI가 아직 입력을 읽지 못하는 시점에 회복 판정이 실행된다.
    let deadline = Instant::now() + SETTLE;
    while journal_count(&mut control, &session, "fixture-echo-ready") == 0 {
        assert!(Instant::now() < deadline, "fake CLI did not become ready");
        std::thread::sleep(Duration::from_millis(50));
    }
    let (view, epoch) = attach_writer(&mut control, &session);
    send_input(
        &mut control,
        &session,
        &epoch,
        &view,
        "API Error: Can't reach the API server (ENOTFOUND)\r",
    );
    let armed = next_change(&mut control, "armed");
    assert_eq!(armed["session_id"], json!(session));
    // 회복 루프는 무장을 알아차린 뒤 즉시 확인한다 — 곧 fired.
    notified_without_typing(&mut control, &session);

    // 회복 루프(1초 틱)가 빈 무장을 한 번 봐야 다음 무장 때 곧바로 확인한다 — 그 전이면 확인 주기(30초)를
    // 기다린다.
    std::thread::sleep(Duration::from_millis(2500));
    send_input(
        &mut control,
        &session,
        &epoch,
        &view,
        "API Error: Can't reach the API server (ECONNREFUSED)\r",
    );
    next_change(&mut control, "armed");
    notified_without_typing(&mut control, &session);
}

/// AI CLI가 없는 셸에 오류 문구가 보여도(로그를 `cat`한 경우 등) `continue`를 알리지 않는다 — 셸에서는
/// 명령이 된다.
#[test]
fn a_plain_shell_never_gets_continue() {
    let probe = Probe::start(true);
    let daemon = spawn_daemon("auto-continue-plain-shell", &probe);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (_workload, session) = live_echo_shell(&mut control);
    type_the_error(&mut control, &session);
    next_change(&mut control, "armed");
    disarmed_without_typing(&mut control, &session, "agent-missing");
}

/// 오류를 낸 CLI가 살아 있을 때 무장했고, 회복 전에 그 CLI가 끝나 셸만 남았다 — 알리지 않는다. 회복(확인
/// 서버의 응답)은 CLI가 끝난 것을 본 뒤에 일어난다.
#[test]
fn a_cli_that_exits_before_recovery_leaves_the_shell_untouched() {
    let probe = Probe::start(false);
    let daemon = spawn_daemon("auto-continue-cli-exited", &probe);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let fixture = common::fixture_bin();
    let (cli, session) = FakeCli::launch(
        &mut control,
        &fixture,
        &["then", "{claude}", "echo", "--raw"],
    );
    type_the_error(&mut control, &session);
    next_change(&mut control, "armed");
    cli.kill_and_wait();
    probe.go_online();
    disarmed_without_typing(&mut control, &session, "agent-missing");
}

/// 입력을 읽지 않는 가짜 CLI(`{claude} exit` — 기다렸다 끝날 뿐이다)를 셸 스크립트로 띄운다. `{print}`
/// 자리의 백그라운드 프린터는 [`print_the_error`]가 신호 파일(`claude.go`)을 만들면 오류 문구를 찍는다 —
/// 감시가 그 CLI를 알아본 뒤에.
#[cfg(unix)]
fn launch_script(control: &mut Client, script: &str) -> (FakeCli, String) {
    let print = "(while [ ! -e '{claude}.go' ]; do sleep 0.05; done; \
                 printf 'API Error: Can\\047t reach the API server (ENOTFOUND)\\n') &";
    let script = script
        .replace("{claude}", "'{claude}'")
        .replace("{print}", print);
    FakeCli::launch(control, "/bin/sh", &["-c", &script])
}

#[cfg(unix)]
fn print_the_error(cli: &FakeCli) {
    std::fs::write(cli.dir.join("claude.go"), b"").unwrap();
}

/// 오류를 낸 CLI가 살아 있어도 입력을 받지 않는다(뒤로 보냄 — 앞은 키 단위 모드의 셸) — 알리지 않는다.
#[cfg(unix)]
#[test]
fn a_cli_not_taking_input_gets_no_continue() {
    let probe = Probe::start(true);
    let daemon = spawn_daemon("auto-continue-cli-background", &probe);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (cli, session) = launch_script(
        &mut control,
        "set -m; {print} {claude} exit --delay-ms 600000 & stty -icanon; wait",
    );
    print_the_error(&cli);
    next_change(&mut control, "armed");
    disarmed_without_typing(&mut control, &session, "cli-not-reading");
}

/// 멈춘 CLI(SIGSTOP — 메모리 가드나 `kill -STOP`): 잡 제어 없는 셸은 터미널을 되찾지 않아 앞 그룹·키 단위
/// 모드·쌓인 입력 없음이 그대로다 — 프로세스 상태로 가려 알리지 않는다.
#[cfg(unix)]
#[test]
fn a_stopped_cli_gets_nothing_typed() {
    let probe = Probe::start(true);
    let daemon = spawn_daemon("auto-continue-cli-stopped", &probe);
    let (mut control, _) = Client::control(&daemon.endpoint, &daemon.token);
    let (cli, session) = launch_script(
        &mut control,
        "stty -icanon; {print} {claude} exit --delay-ms 600000",
    );
    let stopped = std::process::Command::new("kill")
        .args(["-STOP", &cli.pid.to_string()])
        .status();
    assert!(stopped.unwrap().success());
    print_the_error(&cli);
    next_change(&mut control, "armed");
    disarmed_without_typing(&mut control, &session, "agent-missing");
}

/// 저널에서 `continue`가 보이는 줄 수.
fn continue_count(control: &mut Client, session: &str) -> usize {
    journal_count(control, session, "continue")
}

fn journal_count(control: &mut Client, session: &str, query: &str) -> usize {
    control
        .request(
            "session.search",
            json!({ "query": query, "session_id": session }),
        )
        .expect("session.search")["matches"]
        .as_array()
        .map_or(0, Vec::len)
}
