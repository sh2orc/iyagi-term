# 10 — 원격·다중 호스트와 안드로이드 (Remote Multi-Host & Android)

> 상태: R1 티켓(R1-1~R1-8) 구현 완료. 2026-12-10 명시적 R1 승인 후 R2~R5를 구현했다. EC2 왕복·다중 실기기·Android 실기기 검증은 별도로 남는다. 코드 근거의 줄 번호는 2026-12-09 작업 트리 기준이다 —
> 구현 전에 다시 확인한다. 이 문서는 단계별 구현 계약이며, 코드와 다르면 임의로 고르지 않고
> §14 결정 기록에 근거를 남긴다.

## 목표

1. 맥북·맥미니·EC2 각 호스트의 `iyagi-termd`가 iroh EndpointId로 인증된 짝지은 기기의 접속을 받아, 어느 기기에서든 세 호스트의 터미널을 열고·보고·입력할 수 있다.
2. 맥북 앱과 안드로이드 앱은 여러 호스트에 동시에 접속해 한 화면에서 호스트별 터미널을 다루고, 같은 터미널을 기기 사이에 입력 권한을 넘겨 가며 이어 쓴다.
3. 각 호스트는 사용자가 켠 터미널만 주기적으로 LLM에 요약해 진행 상황을 보여 주고, LLM이 제안한 입력은 초안으로만 보여 주어 사람이 보내야 터미널에 들어간다.

## 0. 로드맵

| 단계 | 내용 | 끝나면 되는 것 |
|---|---|---|
| **1** | 데몬 원격 접속 + 기기 짝짓기 + 화면 없는 Linux(EC2) 실행 | 맥북의 시험 도구로 EC2 터미널을 열고 입출력 |
| **2** | 데스크톱 앱 다중 호스트 | 맥북 앱 한 화면에서 맥북·맥미니·EC2 터미널을 섞어 씀 |
| **3** | 안드로이드 앱 | 폰에서 세 호스트 터미널을 보고, 입력 권한을 넘겨받아 입력 |
| **4** | LLM 진행 요약(읽기 전용) | 켠 터미널마다 상태·세 줄 요약이 폰과 맥북에 보임 |
| **5** | LLM 초안 → 사람이 보냄 | 요약의 제안 입력을 입력창에 넣고, 사람이 Enter |
| 나중 | 전용 iroh 중계·주소 검색, 앱이 닫혔을 때 푸시, 여러 호스트에 걸친 미션 | 필요가 확인될 때 |

각 단계는 앞 단계가 끝나야 시작한다. 단계 안의 티켓(§13)도 순서대로 한다.

## 1. 확정된 결정

- **연결은 iroh/QUIC.** 초기에는 Tailscale 주소(100.64.0.0/10, fd7a:115c:a1e0::/48)의 직접 연결과 시험용 loopback만 허용한다. 공개 중계와 외부 주소 검색은 끄고, 전용 중계는 나중에 선택 기능으로 연다. iroh가 QUIC/TLS와 상대 EndpointId 인증을 담당하며 CA·인증서 운영은 없다.
- **호스트와 기기는 각각 영구 Ed25519 `SecretKey`를 갖고 공개키인 EndpointId를 신원으로 쓴다.** 짝짓기 코드는 기기 EndpointId를 허용 목록에 등록하는 데 한 번만 쓰고, 별도 기기 bearer 토큰은 발급하지 않는다. 데몬 시작마다 바뀌는 로컬 토큰은 로컬 UDS/named pipe에만 쓴다.
- **QUIC 연결 마이그레이션과 0-RTT에 기대지 않는다.** 앱이 다시 붙을 때는 저장한 EndpointId로 새 스트림을 열고 `resume_from_seq`로 이어 본다. 짝짓기·입력·관리 요청에는 0-RTT를 쓰지 않는다.
- **터미널은 그것을 띄운 호스트의 데몬에 있다.** 앱(맥북·안드로이드)은 보기 창일 뿐이다.
- **분할 창에 여러 호스트의 터미널을 섞을 수 있다.** 창마다 호스트 표시를 단다.
- **LLM은 터미널에 직접 입력하지 않는다.** 2026-12-09 자동화 결정(자동화 규칙은 치지 않고 초안만 알린다, `cli-draft`)을 그대로 따른다. LLM이 개발을 스스로 진행하는 일은 터미널 입력이 아니라 미션 기능(`ORCHESTRATION_SPEC.md`)의 몫이다.
- **프로토콜 버전은 1을 유지한다.** 선택 필드만 더한다(§4.7).

## 2. 현재 구조와 재사용할 것 (코드 근거)

| 사실 | 위치 | 이 설계에서 |
|---|---|---|
| 연결 처리기가 스트림 타입에 제네릭 | `crates/iyagi-termd/src/ipc.rs:250` `handle_connection<S: AsyncRead+AsyncWrite+Unpin>` | iroh bidirectional stream의 수신·송신 half를 합쳐 넘긴다 |
| 로컬 수신은 UDS/named pipe만 | `ipc.rs:173-244` | iroh Endpoint 수신 루프를 옆에 추가 |
| 클라이언트 연결 방식이 주입형 | `crates/term-client/src/transport.rs:18` `Transport`, 구현은 `OsTransport` 하나 | `IrohTransport` 추가 |
| 첫 프레임은 `hello`(2 s 안), 로컬 control은 런타임 토큰, data는 일회용 `data_token` | `ipc.rs:257-363`, `auth.rs`, 토큰은 시작마다 재생성 `lib.rs:96`, `paths.rs:307-323` | 원격 control은 QUIC이 인증한 EndpointId, data 흐름은 그대로 |
| 프레임: u32 LE 길이 + JSON, 64 KiB 상한, `PROTOCOL_VERSION = 1`, 협상 없음 | `term-contracts/src/rpc.rs:12-14`, `ipc.rs:279-290` | 그대로. 불일치는 호스트별로 알림 |
| 세션당 보기 창 2개 상한 | `term-contracts/src/session.rs:341` `VIEWS_PER_SESSION = 2`, `dispatch.rs:1656` | 4로 올림(§4.5) |
| 입력 권한은 한 명, 새 writer가 이기고 옛 writer는 reader, `session.owner_changed` 발행, 입력·크기 변경은 writer만 | `dispatch.rs:1669-1793`, `session.take_control` `:2628-2713`, `:1970-1983`, `:2196-2209` | 기기 간 넘겨받기에 그대로 사용 |
| 유휴 종료: 연결·작업 없으면 300 s 뒤 종료 | `lifecycle.rs:143-185`, `docs/implementation/defaults.json:46` | 원격이 켜져 있으면 끄지 않음 |
| 사용자 설정 파일 없음, 기능별 JSON을 데이터 폴더에 0600으로 | `config.rs:104`, 예: `automation/writer.rs:36` `automation-ai.json` | `remote/` 폴더에 같은 방식 |
| Linux 경로: cgroup v2 위임 하위 트리, proc 스캔 Linux 구현 있음 | `term-platform/src/group/mod.rs:309-312`, `linux_cgroup.rs` | EC2에서 그대로 |
| macOS 전용: `--exec-guardian`(다른 OS는 7로 종료), 시작 디렉터리 잠금 | `main.rs:220-239`, `exec/gated.rs:165`, `paths.rs:435` | Linux에서 빠지는 기능 확인(§12) |
| CI가 Linux에서 데몬 빌드·시험, 배포물은 앱 `.deb`뿐 | `.github/workflows/ci.yml:70-116`, `:226-254` | 데몬 단독 tar.gz 추가 |
| 출력 읽기: `session.handoff {after_seq}` → 제어문자 제거·비밀 가림, 최대 128레코드·약 48 KiB | `iyagi-termd/src/handoff.rs:98-162` | 요약 입력 |
| 에이전트 세션 기록(agent, title, cwd, end_reason…, 프롬프트 본문은 저장 안 함) | `docs/implementation/schema-0002-agent-sessions.sql:1-31` | 요약 입력 |
| 셸만 입력을 읽는지 확인 / 쓰기 직전 재확인 | `automation/mod.rs:1811` `only_the_shell_reads`, `:1782` `shell_still_in_front` | 단계 5에서는 쓰지 않음(사람이 보냄) |
| OpenAI 호환 `/chat/completions` 호출, 재시도, 비밀 가림 | `automation/writer.rs:1445` `post_chat`, `:815` `screen_digest`, `:919` `mask_secrets`, 키는 OS 키링 계정 `automation-ai` `:40` | 요약에 재사용 |
| 초안 알림 `cli-draft`: 치지 않고 알리고 사람이 그 터미널에서 보낸다 | `automation/mod.rs:899`, `term-contracts/src/automation.rs:149-171` | 단계 5의 원칙 |
| 앱 브리지는 데몬 연결 하나 | `src-tauri/src/bridge/state.rs:65-171`, 연결은 로컬 런타임 파일 읽기 + 데몬 실행 `:241-397` | 호스트별 연결 맵 |
| 프론트엔드 클라이언트는 모듈 전역 하나 | `src/app/App.tsx:29`, `src/features/bridge/realClient.ts:876` | 호스트별 클라이언트 |
| 레이아웃 잎은 `{id, session_id, view_id}` | `splitTree.ts:15` | `host_id` 추가 |
| 저장: `iyagi.workspace.v2` 등 세션 ID 기반 | `workspaceStorage.ts:18-58`, `workloadMemory.ts:132`, `replaySnapshot.ts:40` | 로컬은 키 그대로, 원격만 접두어 |
| 자기 컴퓨터에서 직접 하는 명령(B군) | `src-tauri/src/bridge/commands.rs`: CLI·셸 탐지 `:324-375`, git 브랜치 `:367`, 키 `:421-523`, hooks `:806-837`, 셸 프로필 `:943-1016`, `paste_image.rs:219`, `ime.rs`, `login_agent.rs` | 원격 호스트용은 데몬 RPC로(§4.8) |
| hooks JSON 조작은 공용 crate | `crates/term-integrations/src/hooks_json.rs` (`inject_managed`, `remove_managed`…) | EC2용 CLI에서 재사용 |
| 모바일 진입점 있음, crate-type은 `rlib`뿐, `cfg(desktop)` 없음, 안드로이드 프로젝트 없음 | `src-tauri/src/lib.rs:143`, `src-tauri/Cargo.toml:11-14` | §6.1 |

## 3. 구조

```
   [맥북 앱]            [안드로이드 앱]          ← 같은 React 화면, 호스트별 클라이언트
     │ local(UDS)  ╲          │
     │              ╲          │ iroh/QUIC — EndpointId 상호 인증
     ▼               ▼        ▼   초기 경로: Tailscale 직접 주소(중계·외부 검색 끔)
 iyagi-termd     iyagi-termd      iyagi-termd
   맥북            맥미니          EC2 (systemd user, 화면 없음)
 터미널·저널       터미널·저널       터미널·저널 · 요약(단계 4)
```

- **호스트 ID:** 앱 안에서 자기 컴퓨터의 데몬은 문자열 `"local"`이다. 원격 호스트는 데몬의 영구 `SecretKey`에서 유도한 `host_id = EndpointId`다. 로컬 키를 바꾸지 않으므로 기존 저장 상태를 옮기지 않아도 된다. 주소는 신원이 아니라 연결 힌트다.
- **연결 단위:** 앱 설치마다 영구 EndpointId 하나를 갖고, 호스트마다 QUIC 연결 안에 control stream 1 + data stream 1을 연다.
- **끊김:** 호스트 하나가 끊겨도 다른 호스트의 창은 영향받지 않는다. 다시 붙을 때는 EndpointId로 새 연결·스트림을 열고 기존 `resume_from_seq` 재생을 쓴다.

## 4. 데몬 변경 (단계 1)

### 4.1 파일

`<data>/remote/`(0700):

- `remote.json` (0600): `{"enabled": false, "listen": "100.101.102.103:47391", "host_name": "mac-mini"}`. `host_id`는 파일에 중복 저장하지 않고 키에서 유도한다.
- `endpoint.key` (0600): 32바이트 iroh `SecretKey`. 처음 원격 상태를 열 때 만들고 재시작에도 유지한다. 공개키가 `host_id = EndpointId`다.
- `devices.json` (0600): `[{"device_id": "<EndpointId>", "name", "paired_at_ms", "last_seen_ms"}]`. 기기 개인키는 앱에만 있고 호스트는 공개키만 저장한다.

기본 UDP 포트는 47391이다. `listen`이 비어 있으면 Tailscale 범위에 드는 로컬 인터페이스 주소를 `getifaddrs`로 찾는다(`libc`는 이미 의존성). 하나가 아니면 사용자가 고르게 한다.

### 4.2 수신기

- `enabled`일 때만 iroh Endpoint를 연다. `presets::Minimal`로 ring crypto provider를 설정하고 중계와 외부 주소 검색은 끄며, ALPN은 `iyagi/terminal/1`로 둔다. 기존 IP transport를 지운 뒤 `listen` 하나에 bind한다. 주소가 Tailscale 범위나 loopback이 아니면 열지 않고 상태에 이유를 남긴다.
- QUIC handshake가 끝나면 `Connection::remote_id()`를 읽고, 각 bidirectional stream을 `handle_connection`에 넘기며 출처 `Origin::Remote { device_id }`를 함께 준다. 로컬은 `Origin::Local`.
- QUIC 연결·스트림 동시성과 수신 창 상한을 둔다. TCP_NODELAY·TCP keepalive는 적용하지 않으며, 첫 구현에서는 0-RTT를 쓰지 않는다.
- **원격 출처의 `hello`:**
  - `role: "control"`: transport가 인증한 `device_id`가 `devices.json`에 있어야 한다. `hello.token`과 로컬 런타임 토큰은 원격 인증에 사용하지 않는다.
  - `role: "data"`: 바뀌지 않는다. control이 발급한 `data_token`을 쓴다.
  - `role: "pair"`: `{pairing_code, device_name}` → 코드가 맞으면 transport의 기기 EndpointId를 허용 목록에 추가하고 `{device_id, host_id, host_name}`를 준 뒤 스트림을 닫는다. 이미 짝지은 기기는 다시 등록하지 않는다.
- **실패 제한:** 기기 EndpointId별로 인증 실패가 1분에 5회를 넘으면 60 s 동안 바로 끊는다.
- **로컬 출처의 `hello`:** 바뀌지 않는다.

### 4.3 짝짓기와 관리 RPC (로컬 출처 전용)

| RPC | 설명 |
|---|---|
| `remote.status` | enabled, listen, 수신 상태(열림/주소 거부/바인드 실패), host_id, 연결된 기기 |
| `remote.enable {listen?}` / `remote.disable` | 파일을 쓰고 수신기를 열거나 닫는다. disable하면 원격 연결을 모두 끊는다 |
| `remote.pair_begin {device_name?}` | 짝짓기 코드 발급: base32 8자(40 bit), 5분 유효, 한 번 쓰면 끝, 틀린 시도 5회면 폐기. 결과 `{code, expires_at_ms, listen, host_id, host_name}` |
| `remote.devices` | 짝지은 기기 목록 |
| `remote.revoke {device_id}` | 목록에서 지우고 그 기기의 살아 있는 연결을 즉시 끊는다 |

원격 출처에서 `remote.*`를 부르면 거절한다. 그래서 폰을 잃어버려도 그 폰으로 새 기기를 짝짓거나 해제를 되돌릴 수 없다.

화면 없는 호스트를 위해 같은 RPC를 부르는 CLI를 둔다:
`iyagi-termd remote enable [--listen ADDR] | disable | status | pair [--name N] | devices | revoke ID`.
CLI는 로컬 소켓과 런타임 토큰으로 붙는다. 기존 `hook` CLI와 같은 방식이다(`hook.rs:274-277`).

### 4.4 유휴 종료

`remote.enabled`이면 `lifecycle.rs`의 유휴 종료를 하지 않는다. 원격 기기가 새 터미널을 열 수 있어야 하기 때문이다.

### 4.5 보기 창 상한

`VIEWS_PER_SESSION`을 2에서 4로 올린다. 예: 맥미니 앱 + 맥북 + 폰 + 여유 하나. 보기 창마다 흐름 제어 상태가 생기므로 시험에서 메모리 증가를 잰다.

### 4.6 누가 입력 중인지

- `AttachParams`에 선택 필드 `client_label`(기기 이름, 64자 상한)을 더하고 `ViewEntry`에 저장한다.
- `session.owner_changed` 페이로드에 선택 필드 `new_owner_label`을 더한다.
- 그러면 reader 창이 "맥북에서 입력 중"을 보여 줄 수 있다.

### 4.7 호환성

- `PROTOCOL_VERSION`은 1을 유지하고 모든 변경은 선택 필드다. 옛 앱이 새 데몬에 붙어도 동작한다.
- 새 앱이 옛 데몬에 붙어 `ProtocolMismatch`나 모르는 메서드 오류를 받으면 그 호스트만 "데몬 업데이트 필요"로 표시한다.

### 4.8 앱이 자기 컴퓨터에서 하던 일 → 데몬 RPC

원격 창에서도 같은 기능이 그 호스트 기준으로 동작해야 한다. 구현은 `term-integrations`를 재사용한다.

| RPC | 대체하는 앱 명령 | 비고 |
|---|---|---|
| `host.info` | `homeDir()`(`App.tsx:61`) | `{host_name, os, arch, home_dir, daemon_build}` |
| `host.list_clis` / `host.locate_program` / `host.list_shells` / `host.query_version` | `system_*`(`commands.rs:324-375`) | `term-integrations::system` |
| `host.git_branch {cwd}` | `system_git_branch`(`:367`) | |
| `host.upload_begin {name, size}` → `host.upload_chunk {upload_id, seq, data_b64}` → `host.upload_end` → `{path}` | `paste_save_image`(`paste_image.rs:219`) | 청크 ≤ 32 KiB 원문(프레임 64 KiB 안), 합계 20 MiB 상한, `<data>/uploads/` 0600, 24시간 뒤 정리 |

로컬 창은 지금처럼 앱 명령을 쓴다. 바꾸지 않는다.

Hooks 설치(Claude/Codex)는 화면 없는 호스트용 CLI로만 제공한다: `iyagi-termd integrations install|remove|status claude-hooks|codex-hooks`. 앱의 `claude_hooks.rs`/`codex_hooks.rs`가 쓰는 이벤트 목록과 판정자를 `term-integrations`로 옮겨 앱과 CLI가 같이 쓴다(중복 금지). 사용자 동의 원칙은 그대로다 — CLI 실행 자체가 동의다.

### 4.9 EC2 설치

- **배포물:** `iyagi-termd-linux-{x86_64,aarch64}.tar.gz`. `linux-daemon-dist` 매트릭스 잡이 release 바이너리 하나를 루트에 담은 tar.gz를 아티팩트로 올린다.
- **systemd 사용자 서비스:** 문서와 CLI `iyagi-termd service install`이 아래 파일을 쓴다.

  ```ini
  [Unit]
  Description=IYAGI terminal daemon
  After=network-online.target

  [Service]
  ExecStart=%h/.local/bin/iyagi-termd
  Restart=on-failure
  Delegate=yes

  [Install]
  WantedBy=default.target
  ```

  그다음 `loginctl enable-linger $USER`, `systemctl --user enable --now iyagi-termd`. `Delegate=yes`는 cgroup v2 위임용이다(§12에서 확인).
- **설치·기동·짝짓기 순서:** EC2 아키텍처에 맞는 아티팩트를 내려받은 뒤 다음을 실행한다. tar에는 `iyagi-termd` 하나만 있으므로 압축을 `~/.local/bin`에 바로 푼다.

  ```sh
  mkdir -p ~/.local/bin
  tar -xzf iyagi-termd-linux-x86_64.tar.gz -C ~/.local/bin  # aarch64는 파일명만 교체
  chmod 755 ~/.local/bin/iyagi-termd
  ~/.local/bin/iyagi-termd service install
  loginctl enable-linger "$USER"
  systemctl --user enable --now iyagi-termd
  systemctl --user status iyagi-termd
  ```

  Tailscale을 켠 뒤 원격 수신을 활성화한다. Tailscale 주소가 하나면 자동 선택을 쓸 수 있고, 여러 개면 명시한다.

  ```sh
  tailscale up
  ~/.local/bin/iyagi-termd remote enable
  # 주소가 여러 개라면: remote enable --listen "$(tailscale ip -4):47391"
  ~/.local/bin/iyagi-termd remote status
  ~/.local/bin/iyagi-termd remote pair --name macbook
  ```

  `remote status`의 `host_id`·열린 주소와 `remote pair`의 8자 코드를 맥북에서 사용한다. 코드는 5분·일회성이다.

  ```sh
  cargo run -p term-client --example remote_smoke -- <host_id> <addr> <code>
  # 성공: remote smoke ok: iyagi-remote-ok
  ```

  문제가 있으면 `journalctl --user -u iyagi-termd -n 100`과 `remote status`의 `address_rejected`·`bind_failed`를 본다. `endpoint.key`를 지우거나 바꾸면 host EndpointId가 바뀌므로 기기를 다시 짝짓는다. `systemctl --user show iyagi-termd -p Delegate`는 unit 설정만 보여 줄 뿐 실제 cgroup 위임 증명은 아니며, Ubuntu·Amazon Linux 실제 위임과 EC2 왕복은 §11·§12에서 별도로 확인한다.
- **망:** EC2에서 `tailscale up`. iroh는 초기 Tailscale 직접 UDP 경로만 쓰고 공개 중계·외부 주소 검색은 끈다. 보안 그룹에 인바운드 포트를 열 필요가 없다.

## 5. 데스크톱 앱 다중 호스트 (단계 2)

### 5.1 Rust

- `term-client`: `IrohTransport`. 앱 전역 영구 `SecretKey` 하나와 Endpoint를 공유하고, `EndpointAddr { id: host_id, addrs: [직접 주소] }`로 접속한다. 공개 중계·외부 주소 검색은 끄고 0-RTT는 쓰지 않는다.
- 브리지:
  - `BridgeState.inner`를 `hosts: HashMap<HostId, AsyncMutex<BridgeInner>>`로 바꾼다.
  - `BridgeInner`에 `target: Local | Remote { host_id, direct_addr }`을 둔다. Remote는 로컬 런타임 파일과 데몬 실행을 생략하고 EndpointId로 인증된 QUIC 연결에서 control/data 스트림을 연다.
- 모든 `bridge_*` 명령에 선택 인자 `host_id`를 더한다. 없으면 `"local"`이라 기존 호출이 그대로 동작한다. control 이벤트와 세션 출력 채널 메시지에도 `host_id`를 붙인다.
- 호스트 목록:
  - `<app data>/hosts.json`에 `{host_id, name, direct_addr, color}`를 둔다. 비밀은 넣지 않는다.
  - 앱 설치별 `SecretKey`는 `term-secrets`의 `LocalSecretStore`에 둔다(새 context `iyagi:iroh-endpoint-key:v1`). 키를 바꾸면 기기 EndpointId가 바뀌므로 모든 호스트와 다시 짝짓는다.
- 새 명령: `hosts_list`, `hosts_add {host_id, direct_addr, pairing_code, name}`(pair 스트림 → 저장), `hosts_remove`, `hosts_rename`.

### 5.2 프론트엔드

- 클라이언트: `createDaemonClient(hostId)`. `SessionController`는 `Map<HostId, DaemonClient>`를 들고, 창 잎의 `host_id`로 고른다.
- 레이아웃: `SplitNode` 잎에 `host_id`를 더한다. 없으면 `"local"`.
- 저장:
  - `iyagi.workspace.v3`: 창마다 `host_id`. v2를 읽으면 모두 `"local"`.
  - 재생 스냅샷, clear mark, workload memory 키: 로컬은 지금 키 그대로, 원격은 `${hostId}:${sessionId}`. 그래서 옮길 데이터가 없다.
- 화면:
  - 새 터미널 대화상자에 호스트 선택. 기본값은 지금 초점 창의 호스트다.
  - 창 머리에 호스트 배지(이름 + 색).
  - 상태 표시줄에 호스트별 연결 상태.
  - 설정에 "호스트" 패널: 추가(host EndpointId + 직접 주소 + 짝짓기 코드), 이름 바꾸기, 제거, 상태, 데몬 버전.
  - 그 호스트 자신이면 "원격 접속" 패널: 켜기/끄기, 짝짓기 코드 발급, 기기 목록/해제. `remote.*` RPC를 쓴다.
- 입력 권한: reader 창에 "〈기기〉에서 입력 중 · 입력 가져오기"를 띄우고, 누르면 `session.take_control`.
- 동시 입력(broadcast): 지금처럼 같은 탭의 다른 창 pipeline으로 보낸다. pipeline마다 자기 호스트의 클라이언트를 쓰므로 호스트를 넘나든다.
- 원격 창에서 로컬 전용 기능:
  - 그림 붙여넣기 → `host.upload_*` 경로.
  - git 브랜치, 홈 경로 표시 → `host.*`.
  - 파일 끌어다 놓기는 원격 창에서 막고 이유를 알린다(비목표 §10).
  - IME 전환(Shift+Space)은 앱 쪽 기능이라 그대로 쓴다.

## 6. 안드로이드 앱 (단계 3)

### 6.1 빌드

- **crate-type:** 안드로이드는 `cdylib`이 필요하다. `Cargo.toml` 주석은 `cdylib/staticlib`이 이 호스트에서 GNU ld export-ordinal 한도에 걸린다고 한다. 첫 티켓에서 둘 중 하나를 실제 빌드로 정한다.
  - (a) `crate-type`에 추가해도 기존 데스크톱·Windows 빌드가 통과하면 그대로 쓴다.
  - (b) 안 되면 모바일 전용 얇은 crate(`src-tauri-mobile/`, `cdylib`)가 `iyagi_app_lib`을 감싼다.
- **`cfg(desktop)`으로 감쌀 것:** 트레이(`lib.rs:46,216`), 창 닫기·다시 열기(`:229-260`), `single_instance`, `daemon_manager`, `login_agent`, `display_recovery`, `ime`, press-and-hold, shell 플러그인.
- **설정 분리:** `tauri.android.conf.json`에서 `externalBin`을 비운다.
- **호스트:** 안드로이드에는 `"local"` 호스트가 없다. 첫 화면은 "호스트 추가"다.
- **기기 신원:** 앱 전용 데이터 폴더의 `LocalSecretStore`에는 앱 설치별 iroh `SecretKey`를 두고 EndpointId를 기기 ID로 쓴다. Endpoint 생성 전에 안드로이드 JNI context를 설치한다(§12 확인).
- **배포:** APK 직접 설치부터 한다. Play 스토어는 나중이다.
- **생성·검증 명령:** `npx tauri android init`으로 `src-tauri/gen/android`(저장소 무시 대상)를 만든다. aarch64 APK는 `npx tauri android build --debug --target aarch64 --apk --ci`로 만든다. `tauri.android.conf.json`은 `externalBin`을 비워 로컬 데몬을 싣지 않는다.

### 6.2 화면 (폭 600px 이하 또는 플랫폼 android)

- **홈:** 호스트별 카드 → 터미널 목록(이름, 에이전트, 상태). 단계 4 이후에는 요약 세 줄도 보인다.
- **터미널:** 한 번에 하나를 전체 화면으로 띄우고, 좌우로 넘긴다. 분할 편집은 하지 않는다. 데스크톱 레이아웃은 읽기만 하고 잎 하나를 보여 준다.
- **보조 키 줄:** Esc, Tab, Ctrl(고정), Alt, ↑↓←→, `|`, `~`, `/`.
- **입력창 모드(기본 켬):** 네이티브 입력창에서 글을 완성하고 보내기를 누르면 `session.input`으로 보낸다. xterm.js와 안드로이드 IME 조합(특히 한글)의 문제를 피하기 위해서다. 끄면 xterm에 직접 입력한다.
- **렌더러:** WebGL addon을 먼저 쓰고, 생성 실패나 context lost가 나면 DOM 렌더러로 내려간다.
- **단축키:** `detectPlatform`(`shortcuts.ts:33,442`)에 `android`를 더한다. 하드웨어 키보드가 없으면 단축키 계층을 끈다.
- **생명주기:** 백그라운드로 가면 연결이 끊겨도 된다. 앞으로 돌아오면 모든 호스트에 다시 붙고 `resume_from_seq`로 이어 본다. 알림은 앱이 앞에 있을 때만 띄운다(`tauri-plugin-notification`).

## 7. LLM 진행 요약 (단계 4)

### 7.1 데몬 `summary` 모듈

- **설정:** `<data>/summary.json`(0600) `{"enabled": false, "interval_min": 10, "max_calls_per_hour": 12}`. 터미널별 켜기는 `summary.set {session_id, enabled}`로 하고, 기본은 꺼짐이다.
- **틱:** `interval_min`마다, 켠 터미널 중 마지막 요약 이후 새 출력이 있는 것만 처리한다.
  - **입력:** `handoff`와 같은 함수로 `after_seq = last_summarized_seq` 이후 텍스트(제어문자 제거, 비밀 가림, ≤ 48 KiB) + 에이전트 세션 행(agent, title, cwd, end_reason) + 직전 요약.
  - **호출:** `post_chat`(블로킹이라 `spawn_blocking`). 보내기 전에 `mask_secrets`를 한 번 더 거친다.
  - **응답 JSON:** `{"status": "working|waiting_input|done|error|idle", "summary": "≤ 3줄", "needs_attention": bool, "suggested_input": "선택"}`. 파싱에 실패하면 그 회차는 건너뛰고 상태에 이유를 남긴다.
  - **저장:** `<data>/summaries/<session_id>.json`에 최신 + 최근 20개. `summary.updated` 이벤트를 낸다.
- **비용:** 새 출력이 없으면 호출하지 않는다. 시간당 상한을 넘으면 그 회차는 건너뛰고 "한도"로 표시한다.
- **AI 연결:** `automation-ai.json`과 그 키를 재사용한다. 화면 없는 Linux에서 OS 키링을 못 쓰면 `LocalSecretStore` slot으로 대체한다(§12에서 확인).
- **RPC:** `summary.list {session_ids?}`, `summary.set`, `summary.run_now {session_id}`, `summary.config_get/set`.

### 7.2 화면

- **폰 홈:** 터미널마다 상태 배지와 세 줄 요약. `needs_attention`이면 알림을 띄운다(앱이 앞에 있을 때).
- **데스크톱:** 창 머리 배지와 툴팁, 그리고 호스트별 요약 목록 패널.

## 8. 초안 → 사람이 보냄 (단계 5)

- `suggested_input`은 요약 아래 초안으로만 보인다. 데몬은 이 글을 어떤 경로로도 PTY에 쓰지 않는다. 자동화 주입 경로(`automation/inject.rs`)도 쓰지 않는다.
- **"입력창에 넣기"를 누르면:**
  - 폰: 입력창 모드의 입력창에 글을 채운다.
  - 데스크톱: 그 창에 Enter 없이 붙여넣는다. 이때 필요하면 `session.take_control`로 입력 권한을 먼저 가져온다.
  - 보내기(Enter)는 사람이 누른다. 그래서 이것은 사람의 입력이다.
- **낡은 초안 경고:** 초안을 만든 시점의 `last_seq` 이후 출력이 더 나왔으면 초안에 "그 뒤로 화면이 바뀜"을 표시한다.
- 자동화 규칙 종류를 새로 만들지 않는다.

## 9. 보안

| 위협 | 막는 것 |
|---|---|
| 같은 Wi-Fi의 다른 기기 | Tailscale 범위와 loopback에만 bind. QUIC/TLS EndpointId 인증과 허용 목록 |
| 같은 tailnet의 다른 기기·사람 | QUIC이 인증한 기기 EndpointId가 `devices.json`에 있어야 함 |
| 잘못된 호스트로 접속 | 주소가 아니라 host EndpointId로 TLS 상호 인증. 짝짓기 결과의 host_id를 저장해 다음 접속에도 사용 |
| 짝짓기 코드 추측 | 40 bit, 5분, 한 번 쓰면 끝, 5회 틀리면 폐기, EndpointId별 실패 제한 |
| 폰 분실·개인키 유출 | 호스트에서 해당 기기 EndpointId를 `remote.revoke` → 즉시 끊김. 관리 RPC는 로컬 출처 전용 |
| 호스트 개인키 유출 | `endpoint.key`는 0600, 앱 키는 OS 비밀 저장소. 새 키로 바꾸면 새 EndpointId이므로 다시 짝짓는다 |
| 원격이 로컬 토큰을 쓰는 것 | 원격 control은 `hello.token`을 인증에 읽지 않고 transport의 EndpointId만 신뢰 |
| 중계 운영자 | 초기에는 중계를 끈다. 나중에 켜도 종단 간 암호화를 유지하지만 메타데이터 노출은 별도 검토 |
| 재전송 공격 | 짝짓기·입력·관리 RPC에 0-RTT를 쓰지 않음 |
| 터미널 내용이 LLM으로 | 터미널별 켜기(기본 끔) + `mask_secrets` 두 번 |
| LLM이 잘못된 프로그램에 입력 | LLM은 입력하지 않음(§8) |

`shortcut: iroh가 QUIC/TLS 1.3과 EndpointId 상호 인증을 담당한다. 내부적으로 자체 서명 인증서를 쓰지만 CA·인증서 발급·갱신을 운영하지는 않는다. 초기 Tailscale 직접 경로에서는 WireGuard와 QUIC의 이중 암호화를 허용한다.`

## 10. 비목표 (이번 범위 밖)

- 공개·자체 iroh 중계 서버와 외부 주소 검색, raw UDP 자체 프로토콜, 앱이 닫혔을 때의 푸시 알림(FCM)
- 여러 호스트에 걸친 미션
- 원격 호스트의 AI 키·hooks·셸 프로필을 앱에서 설정하는 화면(EC2는 CLI)
- 기기 간 레이아웃 동기화
- 원격 창으로 파일 끌어다 놓기(그림 붙여넣기만 지원)
- iOS, Windows 호스트의 원격 수신 검증(코드는 OS 무관이지만 시험하지 않음)
- LLM의 자동 입력

## 11. 시험과 완료 조건

디스크가 빠듯하다. 전체 `cargo test --workspace`(약 4.4 GB, 10분) 대신 좁은 대상만 돌리고, 빌드 전에 `df`를 확인한다.

| 단계 | 자동 시험 | 수동 확인 | 완료 조건 |
|---|---|---|---|
| 1 | 단위: 코드 TTL·일회성·5회 폐기, EndpointId 키 영속성·허용 목록 인증, 주소 필터, 원격 출처의 `remote.*` 거절·런타임 토큰 미사용, revoke 즉시 끊김, 원격 켜짐 시 유휴 종료 없음. 통합 `crates/iyagi-termd/tests/remote.rs`: loopback iroh로 짝짓기 → control+data QUIC stream → 셸 실행 → 입출력 왕복 → 두 클라이언트 `take_control` → revoke | EC2에서 systemd로 띄우고, 맥북에서 `cargo run -p term-client --example remote_smoke -- <host_id> <addr> <code>`로 `echo` 왕복 | 위 시험 통과, EC2 왕복 성공 |
| 2 | vitest: workspace v2→v3, 호스트별 라우팅, 키 접두어. Rust: `IrohTransport`, 브리지 호스트 맵. Playwright terminal-ui: 가짜 호스트 2개로 섞인 분할 창, 한 호스트 끊김 격리 | 맥북 앱에서 맥미니·EC2 터미널을 섞어 쓰고, 맥미니 앱과 입력 권한 주고받기 | 한 화면에서 세 호스트 사용, 끊김이 다른 호스트에 번지지 않음 |
| 3 | vitest: 모바일 레이아웃, 보조 키 바이트, 입력창 모드 | 실기기: 한글 입력(입력창 모드), 보조 키, 백그라운드 복귀 후 이어 보기, 입력 가져오기 | 폰에서 세 호스트 터미널 사용 |
| 4 | 단위: 새 출력 없으면 호출 0, 시간당 상한, 비밀 가림, 응답 파싱 실패 처리. 가짜 LLM 서버 통합 | EC2 Claude 세션 요약이 폰에 표시 | 켠 터미널만 요약됨, 비용 상한 지켜짐 |
| 5 | 데몬이 초안 때문에 PTY에 쓰는 경로가 없음을 시험으로 고정, 낡은 초안 표시 | 폰에서 초안 → 입력창 → 사람이 보냄 | 사람의 Enter 없이 아무것도 안 들어감 |

## 12. 구현 중 확인할 것 (미확인)

- `linux-daemon-dist` x86_64/aarch64 실제 GitHub Actions 빌드(로컬 YAML·tar layout 검증 완료, runner 빌드 미확인).
- systemd 사용자 서비스에서 `Delegate=yes`로 cgroup v2 하위 트리가 위임되는지(Ubuntu, Amazon Linux). unit 생성·내용·멱등성 시험은 완료했고 실제 위임은 미확인.
- 화면 없는 Linux에서 `keyring` crate의 동작(Secret Service 없음).
- 기존 Windows 빌드와 `cdylib` 추가의 충돌은 미검증. 2026-12-10 Android aarch64 디버그 APK(`app-universal-debug.apk`) 빌드는 성공했다.
- 안드로이드 WebView에서 xterm.js WebGL, 그리고 IME 조합 동작.
- macOS(`utun*`)·Linux(`tailscale0`)에서 Tailscale 주소 찾기와 Tailscale direct-only iroh 연결. loopback iroh 짝짓기·control/data·take_control·revoke 통합 시험과 smoke는 완료, 실제 Tailscale 인터페이스·EC2 경로는 미확인.
- 2026-12-10 §11 EC2 왕복 시도 차단 근거: 이 실행 환경에서 `tailscale status`는 `Tailscale is stopped`, `tailscale ip -4`는 `state: Stopped`를 반환했다. AWS CLI·`~/.aws`·확인한 AWS/EC2 환경 변수가 없고, EC2 대상의 host_id·주소·일회성 짝짓기 코드도 제공되지 않았다. 외부 승인 없이 Tailscale을 켜거나 EC2를 생성·설정하지 않았으므로 EC2의 systemd 기동·로그 확인과 실제 smoke를 모두 수행하지 못했다.
- 안드로이드 iroh NDK 빌드는 aarch64 APK에서 성공했다. Endpoint 생성 전 JNI context의 실기기 동작과 백그라운드 복귀 후 새 QUIC 연결은 미검증.
- 호스트 `endpoint.key`와 앱 설치별 `SecretKey`의 영속성·백업·분실 시 재짝짓기, 화면 없는 Linux의 키 파일 권한.
- iroh minor 업그레이드 정책과 보안 패치 적용 절차(최신 minor만 패치).
- `VIEWS_PER_SESSION` 4의 메모리·흐름 제어 영향(4뷰 허용·5뷰 거절과 소유권 시험 완료, 메모리 실측 남음).
- Linux에서 macOS 전용 `exec_guardian`이 빠질 때 실행 격리 기능의 차이.
- 휴대폰 망 지연(수백 ms)에서 RPC timeout 5 s와 hello timeout 2 s, QUIC handshake 시간이 충분한지.

### 2026-12-10 R1 좁은 재검증

- 빌드 전 디스크 여유는 7.3 GiB였고 전체 workspace 시험은 실행하지 않았다. `iyagi-termd --lib remote` 15개, `service::` 1개, `host::tests` 4개, 원격·integration/service CLI 각 1개, `term-client iroh_tests` 1개, `tests/remote.rs` 1개, `tests/epochs.rs` 1개, `term-integrations` hooks 32개·system 23개, `term-contracts session::` 41개, client-label·owner-label 각 1개가 통과했다. `auth::tests` 필터 실행은 12개 통과·1개의 무관한 수동 Claude 시험 ignored였다. 이 근거에는 pairing TTL·일회성·5회 폐기, EndpointId 영속성·허용 목록, 주소 필터, 원격 `remote.*` 거절, 원격 control의 빈 로컬 런타임 토큰, revoke 끊김, 원격 켜짐 시 유휴 종료 없음, 4뷰 허용·5뷰 거절이 포함된다.
- 격리된 임시 데이터 디렉터리에서 실제 `iyagi-termd`와 `remote` CLI를 기동해 loopback 수신을 열고, `cargo run -p term-client --example remote_smoke -- <host_id> <addr> <code>`가 `remote smoke ok: iyagi-remote-ok`를 출력하는 것을 확인했다. 시험 데몬을 종료하고 생성한 임시 파일을 삭제했다. 이는 실제 EC2·Tailscale·systemd 경로의 대체 증거로만 쓰며 EC2 완료 증거는 아니다.
- EC2 차단 재확인: `tailscale status`는 `Tailscale is stopped`이며 `tailscale ip -4`는 로컬 주소를 출력했지만 실제 Tailscale 경로가 열렸다는 증거는 아니다. AWS CLI와 `~/.aws`가 없고 EC2 대상의 host_id·주소·일회성 짝짓기 코드가 없으므로 EC2의 systemd 기동·로그와 실제 EC2 smoke는 실행하지 못했다. Tailscale을 켜거나 EC2를 생성·설정하지 않았다.
- `cargo check -p iyagi-termd --locked --target x86_64-unknown-linux-gnu`는 `x86_64-linux-gnu-gcc` 부재로 `ring 0.17.14` 빌드 스크립트에서 중단됐다. Docker 정보 조회도 응답이 없어 중단했고 이미지를 내려받거나 컨테이너를 실행하지 않았다. `gh run list`의 기존 실행은 현재 작업 트리의 증거가 아니므로 `linux-daemon-dist` x86_64/aarch64 실제 runner 성공은 여전히 미확인이다. 이 결과는 Linux 소스 결함이 아니라 로컬 검증 환경 차단이다.

### 2026-12-10 R1 접근 경로 재확인

- 저장소에서 EC2·AWS·Tailscale 관련 파일은 이 문서와 `scripts/macos_remote_probes.sh`뿐이며, 후자는 Windows에서 맥미니로 macOS probe를 복사·실행하는 기존 스크립트이므로 EC2 접속 경로가 아니다. `.github`의 workflow에는 관련 항목이 없고, 저장소 수준 Actions secret·variable 이름에도 EC2·AWS·Tailscale 일치가 없다. 로컬 Git 설정은 값을 출력하지 않고 키 이름만 확인했으며 EC2용 항목은 없다. `~/.ssh/config`는 없고 AWS CLI·aws-vault·awsume·`~/.aws`도 없다. `AWS_`·`EC2_`·`TAILSCALE_` 환경 변수는 설정되어 있지 않다. 개인키·자격증명 파일을 읽지 않았고 비밀값을 출력하지 않았다.
- Tailscale은 여전히 `Stopped`이므로 안전하게 이용 가능한 기존 EC2 경로는 없다. 실제 EC2 systemd·`remote_smoke`를 실행하지 않았고 EC2 생성, 클라우드·Tailscale·SSH 상태 변경도 하지 않았다. R1 재개에 필요한 최소 제공물은 기존 EC2의 `systemctl --user status iyagi-termd` 및 최근 journal 결과, `remote status`의 host_id·listen 주소, 새 일회성 pair code, 맥북·EC2 사이의 활성 Tailscale 경로다. 이 정보를 직접 수집하려면 명령 실행이 허용된 기존 EC2 SSH 접속 경로도 필요하다. 사용자가 위 결과와 smoke 입력을 제공하는 방식이면 새 EC2나 AWS 자격증명은 필요하지 않다.

### 2026-12-10 완료 조건 대조

- **R1 미완료:** 위 좁은 단위·통합 시험과 실제 `remote_smoke` 예제의 loopback 왕복은 현재 소스에서 다시 통과했다. 그러나 §11이 요구하는 EC2의 systemd 기동·로그와 맥북→실제 EC2의 `remote_smoke` 왕복 증거는 없다. 기존 차단은 Tailscale 중지와 EC2 대상·인증·짝짓기 정보 부재이며, 로컬 loopback 성공을 이 조건의 완료로 간주하지 않는다.
- **R2 미완료:** workspace v2→v3, 호스트별 실행·attach 라우팅, 캐시 키 접두어와 Rust `IrohTransport`·브리지 시험은 있다. `tests/terminal-ui`에는 가짜 호스트 2개를 섞은 전용 Playwright 시험이 없다. 맥북·맥미니·EC2의 혼합 사용과 맥미니 앱 간 입력 권한 교환 증거도 없다.
- **R3 미완료:** 모바일 판정·보조 키·입력창·DOM 시험은 통과했고 기존 aarch64 APK 빌드도 성공했다. 실기기의 한글 입력, 보조 키, 백그라운드 복귀·재연결, 입력 가져오기와 세 호스트 사용 증거는 없다.
- **R4 미완료:** 요약 단위 시험과 `crates/iyagi-termd/tests/summary.rs`의 실제 데몬·가짜 OpenAI HTTP 왕복은 통과했다. 새 출력 없음·호출 한도·비밀 가림·파싱 실패를 다뤘다. EC2 Claude 세션 요약이 폰에 표시되는 수동 증거는 없다.
- **R5 미완료:** 데스크톱 삽입의 Enter 제거, 모바일에서 사람이 전송하기 전까지 PTY 입력이 없는 시험, 낡은 초안 표시와 데몬의 PTY 미기록 시험은 통과했다. 폰에서 초안 → 입력창 → 사람 전송의 실기기 증거는 없다.
- **최신 전체 프런트 증거:** `npm run test:unit`은 310개 파일 통과·1개 파일 실패, 3,556개 통과·1개 실패다. 실패는 `src/features/notifications/NotificationBell.dom.test.tsx:396`의 초안 작업 `aria-label` 불일치다. `npm run typecheck`는 `src/features/automation/AutomationPage.dom.test.tsx:1087`의 `string | undefined` → `string | number` 오류로 실패한다. 이 오류가 최종 Android 재빌드의 `beforeBuildCommand`를 중단시켰다. 기존 APK 파일은 남아 있지만 최신 소스의 완료 증거로는 쓰지 않는다.

이 대조에서는 새 전체 시험·빌드를 실행하지 않았고, 위 결과는 기존 실행 증거와 현재 파일을 맞춘 것이다.

## 13. 티켓

| ID | 내용 | 주요 파일 |
|---|---|---|
| R1-1 | `remote/` 파일, 설정 로드·저장, 영구 iroh `SecretKey`·EndpointId, 주소 필터, 인터페이스 탐지 | `iyagi-termd/src/remote.rs`(새), `paths.rs` |
| R1-2 | iroh Endpoint·QUIC stream 수신, `Origin`, 원격 `hello`(control/pair), EndpointId 실패 제한 | `ipc.rs`, `auth.rs`, `term-contracts/src/rpc.rs` |
| R1-3 | `remote.*` RPC + CLI `remote …` | `dispatch.rs`, `main.rs` |
| R1-4 | 원격 켜짐 시 유휴 종료 끄기, `VIEWS_PER_SESSION` 4, `client_label`·`new_owner_label` | `lifecycle.rs`, `term-contracts/src/session.rs`, `dispatch.rs`, `sessions.rs` |
| R1-5 | `host.*` RPC(정보·CLI 탐지·git·업로드) | `dispatch.rs`, `term-integrations` |
| R1-6 | hooks 판정자 이동 + CLI `integrations …`, CLI `service install` | `term-integrations`, `src-tauri/src/bridge/{claude,codex}_hooks.rs`, `main.rs` |
| R1-7 | `IrohTransport` + `remote_smoke` 예제 + 통합 시험 | `term-client/src/transport.rs`, `term-client/examples/remote_smoke.rs`, `iyagi-termd/tests/remote.rs` |
| R1-8 | Linux 데몬 tar.gz CI 잡, EC2 설치 문서 | `.github/workflows/ci.yml`, 이 문서 §4.9 |
| R2-1 | 브리지 호스트 맵, `host_id` 인자, 채널 태그, `hosts_*` 명령, 앱 EndpointId 키 slot | `src-tauri/src/bridge/{state,commands}.rs`, `lib.rs`, `term-secrets` |
| R2-2 | 호스트별 클라이언트, `SessionController` 라우팅 | `realClient.ts`, `App.tsx`, `sessionController.ts`, `Workbench.tsx` |
| R2-3 | 레이아웃 `host_id`, workspace v3, 키 접두어 | `splitTree.ts`, `workspaceStorage.ts`, `workloadMemory.ts`, `replaySnapshot.ts`, `workbenchStore.ts` |
| R2-4 | 호스트 배지·선택, 입력 가져오기, 호스트/원격 접속 설정 패널 | 창 머리, 새 터미널 대화상자, 설정 |
| R2-5 | 원격 창의 붙여넣기·git·홈을 `host.*`로, 끌어다 놓기 막기 | `pasteImage.ts`, `gitBranch.ts`, `fileDrop.ts`, `TerminalPane.tsx` |
| R3-1 | crate-type 결정, `cfg(desktop)`, `tauri.android.conf.json`, 안드로이드 프로젝트 생성 | `src-tauri/` |
| R3-2 | 모바일 레이아웃, 보조 키 줄, 입력창 모드, 렌더러 대체, 플랫폼 감지 | `src/features/terminal/*`, `shortcuts.ts`, `xtermSetup.ts` |
| R3-3 | 생명주기 재연결, 앞에 있을 때 알림 | `realClient.ts`, 알림 플러그인 |
| R4-1 | `summary` 모듈·설정·저장·RPC·이벤트, 키 대체 저장 | `iyagi-termd/src/summary.rs`(새), `automation/writer.rs` 재사용 |
| R4-2 | 요약 화면(폰 홈, 데스크톱 패널), 터미널별 켜기 | `src/features/…` |
| R5-1 | 초안 표시, 입력창에 넣기, 낡은 초안 표시, "데몬이 쓰지 않음" 시험 | 요약 화면, 입력창, `iyagi-termd/tests` |

진행 상태: **R1-1~R1-8 코드 구현 완료. R1 단계는 실제 EC2 검증이 없어 미완료**. 2026-12-10 사용자가 명시적으로 R1을 승인해 **R2-1~R5-1 코드를 구현**했고, 대조 중 원격 `workloadMemory`의 호스트 접두어도 보완했다. **어느 단계도 §11의 실제 환경 완료 조건을 모두 충족하지 않았다.** 2026-12-10 R1 좁은 시험과 실제 예제의 loopback smoke는 다시 통과했지만 EC2 systemd·왕복은 여전히 차단됐다(§12). R2 세 호스트·전용 Playwright, R3 실기기, R4 EC2→폰 요약, R5 폰 초안 전송 증거도 남는다. 이번 R1 재검증에서는 R2~R5로 진행하지 않았으며, 기존 전체 시험·타입 검사의 차단은 §12 대조에 유지한다.

## 14. 결정 기록

| 날짜 | 결정 | 근거 |
|---|---|---|
| 2026-12-09 | 원격 연결망은 Tailscale 먼저, iroh는 나중에 `Transport` 하나로 | 코드가 가장 적고, 회사망 차단은 실제로 문제가 될 때 대응 |
| 2026-12-09 | SSH 통로 대신 데몬 직접 접속 + 기기 짝짓기 | 설정이 쉽고 Windows 호스트도 가능(SSH로 named pipe 연결은 어려움) |
| 2026-12-09 | LLM은 요약과 초안까지, 입력은 사람 | 같은 날 자동화 입력 제거 결정, 확인→쓰기 경쟁에 원자적 해법 없음 |
| 2026-12-09 | 분할 창 호스트 혼합 허용 | 데몬 입장에서 보기 창 추가일 뿐 |
| 2026-12-10 | 원격 전송은 iroh/QUIC, 호스트·기기는 영구 EndpointId로 인증. 초기에는 Tailscale 직접 주소만 쓰고 공개 중계·주소 검색은 끔 | 사용자 결정. CA·인증서 운영 없이 P2P 다중 제어와 모바일·중계 확장을 지원. 짝짓기는 기기 EndpointId 허용 등록으로 바꾸고 별도 기기 bearer 토큰은 두지 않음 |
| 2026-12-10 | R1을 명시적으로 승인하고 R2~R5 구현을 허가 | 실제 EC2 증거는 여전히 별도 완료 조건으로 유지 |
| 2026-12-10 | 브리지는 기존 로컬 `inner`를 유지하고 원격 `BridgeInner` 맵을 추가하며 모든 원격 transport가 앱의 같은 iroh Endpoint를 공유 | 기존 로컬 연결·테스트를 보존하면서 호스트별 채널과 수명을 격리 |
| 2026-12-10 | 요약은 데몬의 감독 대상 전용 블로킹 스레드에서 호출하고 `run_now`는 blocking RPC 작업으로 분리 | 공용 supervisor가 동기 루프이므로 tokio 작업을 점유하지 않으면서 shutdown을 감독 |
| 2026-12-10 | 원격 `workloadMemory`는 제목·에이전트·복구·정리 모두 `hostId:workloadId`를 쓰고 로컬 키는 바꾸지 않는다 | §2의 원격 키 격리. `workloadMemory.test.ts`의 로컬·원격 공존·복구·pruning 시험 19개 통과 |
| 2026-12-10 | 코드 구현·자동 시험·실제 환경 완료를 분리해 기록한다 | §11의 수동 조건과 최신 실패를 숨기지 않고 §12에 남긴다. 이번 대조에서는 새 전체 시험·빌드를 실행하지 않음 |
| 2026-12-10 | R1 자동 시험과 실제 예제의 loopback smoke를 재검증했어도 R1을 완료로 승격하지 않고 R2로 넘어가지 않는다 | §11의 실제 EC2·systemd·Tailscale 조건이 남았다. EC2 정보 부재와 Linux cross-check의 컴파일러·Docker 차단 및 통과한 좁은 시험을 §12에 기록 |
| 2026-12-10 | §2의 과거 코드 근거가 현재 작업 트리와 달라 추가 티켓 작업을 중단한다 | §13은 R1-1~R5-1 코드 구현을 완료로 기록하며 첫 미완료 개별 티켓은 식별되지 않는다. R1 단계는 EC2 검증이 없어 미완료다. §2의 `transport.rs:18`에 명시된 `OsTransport` 단독 구현과 달리 현재 `transport.rs:82`에 `IrohTransport`가 있고, `session.rs:341`의 2뷰 대신 현재 `session.rs:343`은 4뷰다. `ipc.rs:250`의 연결 처리기는 현재 `ipc.rs:390`에 있으며 원격 iroh 수신도 `ipc.rs:265-292`, `:365-379`에 존재한다. 유휴 종료 역시 현재 `lifecycle.rs:143-151`에서 원격 활성화 여부를 확인한다. 이는 구현 전 시점의 근거와 현재 코드의 차이이며, 구현의 정상 여부나 EC2 완료를 뜻하지 않는다. |
