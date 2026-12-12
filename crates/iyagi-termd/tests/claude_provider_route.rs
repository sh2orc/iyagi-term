//! 제공자마다 자기 키가 자기 엔드포인트로만 가야 한다. 관측 게이트웨이의
//! 업스트림은 Z.ai 하나뿐이므로, 켜져 있어도 MiniMax 실행은 감싸지 않는다.
#![cfg(unix)]

mod common;

use common::{Client, DaemonProc};
use serde_json::json;
use std::os::unix::fs::PermissionsExt;
use std::time::{Duration, Instant};

const ZAI_KEY: &str = "zai-route-test-key-0123456789";
const MINIMAX_KEY: &str = "minimax-route-test-key-0123456789";

#[test]
fn each_provider_key_reaches_only_its_own_endpoint() {
    let daemon = DaemonProc::spawn("provider-route", None);
    let store = term_secrets::LocalSecretStore::new(&daemon.data_dir);
    store.write(ZAI_KEY).expect("zai key");
    let store = term_secrets::LocalSecretStore::minimax(&daemon.data_dir);
    store.write(MINIMAX_KEY).expect("minimax key");

    let claude = daemon.data_dir.join("claude");
    std::fs::write(
        &claude,
        "#!/bin/sh\nprintf '%s\\n' \"$ANTHROPIC_BASE_URL\" \"$ANTHROPIC_AUTH_TOKEN\" > \"$1.tmp\"\nmv \"$1.tmp\" \"$1\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut client, _) = Client::control(&daemon.endpoint, &daemon.token);
    let mut launched = |gateway: bool, mode: &str, kind: &str, model: &str| {
        client
            .request(
                "gateway.set_policy",
                json!({"enabled": gateway, "blocked": null, "pool_strategy": null}),
            )
            .expect("gateway policy");
        let out = daemon.data_dir.join(format!("{gateway}-{mode}-{kind}"));
        let mut request = common::launch_request(mode, &[], "67108864");
        request["program"] = json!(claude);
        request["argv"] = json!([out]);
        request["claude_provider"] = json!({"kind": kind, "main_model": model});
        let launch = client.request("workload.launch", request).expect("launch");
        let deadline = Instant::now() + Duration::from_secs(20);
        while !out.is_file() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let text = std::fs::read_to_string(&out)
            .unwrap_or_else(|e| panic!("{} did not run: {e}; {launch}", out.display()));
        let (url, token) = text.trim_end().split_once('\n').expect("two lines");
        (url.to_string(), token.to_string())
    };

    for mode in ["shell", "managed"] {
        for gateway in [false, true] {
            let minimax = launched(gateway, mode, "minimax_m_plan", "MiniMax-M4[1m]");
            assert_eq!(
                minimax,
                (
                    "https://api.minimax.io/anthropic".into(),
                    MINIMAX_KEY.into()
                ),
                "{mode}, gateway {gateway}"
            );
        }
        assert_eq!(
            launched(false, mode, "zai_coding_plan", "glm-5.3[1m]"),
            ("https://api.z.ai/api/anthropic".into(), ZAI_KEY.into()),
            "{mode}"
        );
        let (url, token) = launched(true, mode, "zai_coding_plan", "glm-5.3[1m]");
        assert!(url.starts_with("http://127.0.0.1:"), "{mode}: {url}");
        assert_ne!(
            token, ZAI_KEY,
            "{mode}: the child only gets a gateway token"
        );
    }
}
