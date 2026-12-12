//! Finder·launchd·systemd가 띄운 데몬의 PATH에는 시스템 폴더만 있다. 셸을 거치지 않고 띄운
//! npm CLI는 첫 줄이 `#!/usr/bin/env node`라, 바로 옆의 node도 찾지 못하고 127로 끝났다.
#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 물려받은 PATH를 마지막 인수의 파일에 적는다.
const REPORT_PATH: &str = r#"for out; do :; done
printf %s "$PATH" > "$out.tmp" && mv "$out.tmp" "$out""#;

fn script(path: PathBuf, body: &str) -> String {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, body).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path.to_str().unwrap().to_string()
}

#[test]
fn programs_started_without_a_shell_find_the_node_their_installer_left() {
    let data = tempfile::tempdir().unwrap();
    let home = data.path().join("home");
    let node_bin = home.join(".nvm/versions/node/v24.0.0/bin");
    let node = script(
        node_bin.join("node"),
        &format!(
            r#"#!/bin/sh
if [ "$2" = auth ]; then
  echo '{{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro"}}'
  exit
fi
{REPORT_PATH}
"#
        ),
    );
    let launcher = "#!/usr/bin/env node\n";
    let codex = script(node_bin.join("codex"), launcher);
    let npm_claude = script(node_bin.join("claude"), launcher);
    script(node_bin.join("npx"), launcher);
    // 다른 폴더에 설치된 Claude도 MCP 서버를 띄울 npx를 찾아야 한다.
    let claude = script(
        home.join(".local/bin/claude"),
        &format!("#!/bin/sh\ncommand -v npx > /dev/null || exit 127\n{REPORT_PATH}\n"),
    );
    // 배포판이 깔아 둔 낡은 node는 CLI와 함께 설치된 node보다 나중이다.
    let system_bin = data.path().join("system-bin");
    script(system_bin.join("node"), "#!/bin/sh\nexit 1\n");
    let inherited = format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", system_bin.display());

    let daemon = DaemonProc::spawn_with_env(
        data.path().into(),
        "direct-launch-path",
        Some(common::relaxed_admission(json!({}))),
        &[("PATH", &inherited), ("HOME", home.to_str().unwrap())],
    );
    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);

    // 자동 전환은 Claude를 열기 전에 로그인 상태부터 묻는다. 이 조회도 셸을 거치지 않는다.
    let mut switch = common::launch_request("shell", &["switched"], "67108864");
    switch["program"] = json!(npm_claude);
    switch["profile_id"] = json!("iyagi-handoff-claude");
    switch["cwd"] = json!(data.path());
    client
        .request("workload.launch", switch)
        .expect("Claude login check");

    let mut runs = 0;
    let mut path_seen_by = |mode: &str, program: &str, argv: &[&str], env: Value| {
        runs += 1;
        let out = data.path().join(format!("path-{runs}"));
        let mut request = common::launch_request(mode, argv, "67108864");
        request["program"] = json!(program);
        request["env_overrides"] = env;
        request["argv"].as_array_mut().unwrap().push(json!(out));
        client.request("workload.launch", request).expect("launch");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !out.is_file() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        std::fs::read_to_string(&out)
            .unwrap_or_else(|e| panic!("{mode} {program} did not run: {e}"))
    };

    for mode in ["shell", "managed"] {
        for program in [&codex, &claude] {
            let path = path_seen_by(mode, program, &[], json!({}));
            let own = program.rsplit_once('/').unwrap().0;
            assert!(
                path.starts_with(&format!("{own}:{inherited}:")),
                "{mode}: {path}"
            );
            let dirs: Vec<_> = path.split(':').collect();
            let unique: std::collections::HashSet<_> = dirs.iter().collect();
            assert_eq!(unique.len(), dirs.len(), "{mode}: {path}");
        }
        // 요청이 정한 PATH는 그대로 쓴다.
        let chosen = path_seen_by(mode, &node, &[], json!({"PATH": "/usr/bin:/bin"}));
        assert_eq!(chosen, "/usr/bin:/bin", "{mode}");
    }

    // 셸은 자기 설정으로 PATH를 만든다: 앱이 씌우는 env 래퍼까지 포함해 물려받은 값 그대로다.
    let shell = ["-u", "NO_COLOR", "/bin/sh", "-c", REPORT_PATH, "sh"];
    assert_eq!(
        path_seen_by("shell", "/usr/bin/env", &shell, json!({})),
        inherited
    );
}
