# 10 — 원격·다중 호스트와 안드로이드 (Remote Multi-Host & Android)

> 상태: R1 티켓(R1-1~R1-8)과 R2~R5를 당시 구현했다. R5의 전용 초안 전송은 안전 문제로 차단했다가 2026-12-11 보호된 쓰기로 구현했다(§8). EC2 왕복·다중 실기기·Android 실기기 검증은 별도로 남는다. 코드 근거의 줄 번호는 2026-12-09 작업 트리 기준이다 —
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

- `enabled`일 때만 iroh Endpoint를 연다. `presets::Minimal`로 ring crypto provider를 설정하고 중계와 외부 주소 검색은 끄며, ALPN은 `iyagi/terminal/1`로 둔다. 기존 IP transport를 지운 뒤 `listen` 하나에 bind한다. 주소가 Tailscale 범위나 loopback이 아니면 열지 않고 상태에 이유를 남긴다. 열지 못하면 5초마다 다시 시도한다. 그래서 재부팅 뒤 데몬이 Tailscale보다 먼저 떠도 주소가 생기면 열린다. 상태와 로그는 실패 이유가 바뀔 때만 새로 남긴다(2026-12-12).
- QUIC handshake가 끝나면 `Connection::remote_id()`를 읽고, 각 bidirectional stream을 `handle_connection`에 넘기며 출처 `Origin::Remote { device_id }`를 함께 준다. 로컬은 `Origin::Local`.
- QUIC 연결·스트림 동시성과 수신 창 상한을 둔다. TCP_NODELAY·TCP keepalive는 적용하지 않으며, 첫 구현에서는 0-RTT를 쓰지 않는다.
- **원격 출처의 `hello`:**
  - `role: "control"`: transport가 인증한 `device_id`가 `devices.json`에 있어야 한다. `hello.token`과 로컬 런타임 토큰은 원격 인증에 사용하지 않는다.
  - `role: "data"`: 바뀌지 않는다. control이 발급한 `data_token`을 쓴다.
  - `role: "pair"`: `{pairing_code, device_name}` → 코드가 맞으면 transport의 기기 EndpointId를 허용 목록에 추가하고 `{device_id, host_id, host_name}`를 준 뒤 스트림을 닫는다. 이미 짝지은 기기는 다시 등록하지 않는다.
- **실패 제한:** 기기 EndpointId별로 인증 실패가 1분에 5회를 넘으면 60 s 동안 인증을 거절한다. 차단 중에는 최대 1 KiB의 첫 hello에만 요청 ID와 함께 `temporarily_blocked: true`를 담은 오류를 반환하고 연결을 닫는다. 읽기와 응답을 합쳐 최대 250 ms만 기다리며 코드와 토큰은 검사하지 않는다. 세는 것은 pair hello 거절과 잘못된 data token뿐이다. pair hello 거절에는 코드 불일치·만료·소진, 대기 중인 코드 없음, 이미 짝지은 기기가 모두 들어간다. control hello 거절은 세지 않는다. 이 거절은 짝짓지 않은 기기일 때만 난다. 호스트가 `devices.json`에 마지막 접속 시각을 쓰지 못해도(디스크가 가득 찬 때 등) 짝지은 기기는 받아들이고 경고만 남긴다(2026-12-12). 기기 키는 transport가 이미 증명했으므로 이 거절에는 추측하는 비밀이 없다. 또 앱의 호스트 추가(`authorize_or_pair`)는 코드를 보내기 전에 매번 이것을 묻는다(2026-12-11, 보안 범위는 §9). 실패 기록은 1분 창과 차단이 모두 끝나면 지운다. 정리는 실패를 기록할 때 1분에 한 번만 하므로, 남는 기록은 많아야 2분 동안 실패한 키 수만큼이다. 실패가 멈추면 다음 실패 때 정리된다(2026-12-11).
- **로컬 출처의 `hello`:** 바뀌지 않는다.

### 4.3 짝짓기와 관리 RPC (로컬 출처 전용)

| RPC | 설명 |
|---|---|
| `remote.status` | enabled, listen, 수신 상태, host_id, 연결된 기기, 데몬 빌드, 로컬 인터페이스 조회 결과 `interface_scan_ok`와 수신 주소 후보 `listen_candidates`, 활성 초대의 `pairing_expires_at_ms` 또는 null |
| `remote.enable {listen?}` / `remote.disable` | 파일을 쓰고 수신기를 열거나 닫는다. disable하면 원격 연결을 모두 끊는다 |
| `remote.pair_begin {device_name?}` | 수신기가 열려 있을 때만 발급한다. base32 8자(40 bit), 5분 유효, 한 번 쓰면 끝, 틀린 시도 5회면 폐기. 결과 `{code, expires_at_ms, listen, host_id, host_name, invite}`의 listen은 실제로 열린 주소와 포트다. |
| `remote.pair_cancel {expires_at_ms}` | 발급 시 받은 만료 시각이 현재 초대와 일치하면 폐기한다. 기존 기기는 연결을 유지한다. |
| `remote.devices` | 짝지은 기기 목록 |
| `remote.revoke {device_id}` | 목록에서 지우고 그 기기의 살아 있는 연결을 즉시 끊는다 |
| `remote.input_sources {since_ms?}` | 출처별 입력량: 이 컴퓨터의 연결과 짝지은 기기마다 입력 횟수·바이트 수·첫·마지막 분. `since_ms`가 없으면 최근 30일. 입력한 글은 저장하지도 돌려주지도 않는다 |

원격 출처에서 `remote.*`를 부르면 거절한다. 그래서 폰을 잃어버려도 그 폰으로 새 기기를 짝짓거나 해제를 되돌릴 수 없다.

QR과 복사 버튼은 같은 문자열 `IYAGI1/<host_id>/<listen>/<code>/<expires_at_ms>`을 사용한다. 발급 시 영문자는 대문자로 통일한다. 수신 앱은 주소와 ID를 표시하고 사용자가 확인한 뒤 기존 `hosts_add`를 호출한다. 초대에는 인증 코드가 들어 있으므로 신뢰하는 기기에만 전달한다. 새 초대 발급, 수신 주소 재설정, 원격 접속 끄기로 기존 초대가 무효가 된다. 로컬 앱은 내용이 빈 `remote.state_changed` 이벤트를 받으면 상태와 기기 목록을 다시 읽는다.

화면이 없는 호스트에서도 CLI로 같은 RPC를 호출할 수 있다.

```text
iyagi-termd remote enable [--listen ADDR]
iyagi-termd remote status
iyagi-termd remote pair [--name N] [--invite | --qr]
iyagi-termd remote cancel EXPIRES_AT_MS
iyagi-termd remote devices
iyagi-termd remote revoke ID
iyagi-termd remote disable
```

`pair`는 기본으로 JSON을 출력한다. 한 줄 초대 코드는 `--invite`, 터미널에서 스캔할 QR은 `--qr`을 쓴다. 실행할 때마다 기존 초대가 만료된다. 초대를 취소할 때는 `status`에 표시되는 `pairing_expires_at_ms`를 사용한다.

CLI는 로컬 소켓과 런타임 토큰으로 붙는다. 기존 `hook` CLI와 같은 방식이다(`hook.rs:274-277`).

### 4.4 유휴 종료

`remote.enabled`이면 `lifecycle.rs`의 유휴 종료를 하지 않는다. 원격 기기가 새 터미널을 열 수 있어야 하기 때문이다.
§4.9의 systemd 사용자 서비스는 `--no-idle-exit`으로 시작하므로 원격 수신을 꺼도 유휴 감시를 시작하지 않는다. 옵션 없이 직접 실행하면 기존 유휴 종료 조건을 적용한다.

### 4.5 보기 창 상한

`VIEWS_PER_SESSION`을 2에서 4로 올린다. 예: 맥미니 앱 + 맥북 + 폰 + 여유 하나. 보기 창마다 흐름 제어 상태가 생기므로 시험에서 메모리 증가를 잰다. 2026-12-11 로컬 측정(`tests/four_views_memory.rs`): 16 MiB 출력에 ack하지 않는 보기 창 셋을 더해도 데몬 상주 메모리는 1 MiB 미만 늘었다. 각 창이 자기 흐름 제어 한도(256 KiB)에서 멈추고, 데몬은 보낸 레코드의 순번과 길이만 기억하기 때문이다.

모든 보기 창은 출력 전역 예산(원시 8 MiB)을 나눠 쓴다. 예산이 다 차도 창마다 64 KiB(낮은 수위)까지는 항상 보낸다(2026-12-12). 그래서 ack를 멈춘 창이 아무리 많아도 ack하는 창의 출력은 멈추지 않는다. 대신 예산은 창 하나에 많아야 80 KiB까지 넘칠 수 있다. 이 예산은 계산상의 값이라 데몬 메모리가 그만큼 늘지는 않는다.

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
| `host.upload_begin {name, size}` → `host.upload_chunk {upload_id, seq, data_b64}` → `host.upload_end` → `{path}` | `paste_save_image`(`paste_image.rs:219`) | 청크 ≤ 32 KiB 원문(프레임 64 KiB 안), 합계 32 MiB 상한(앱 붙여넣기 상한과 같은 값. 2026-12-11에 20 MiB에서 올림), `<data>/uploads/` 0600, 24시간 뒤 정리. 조각은 받아들인 길이 위치에 쓰고, 마지막 조각이나 `end`를 다시 보내면 같은 답을 돌려준다(2026-12-11) |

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
  ExecStart=%h/.local/bin/iyagi-termd --no-idle-exit
  Restart=always
  Delegate=yes

  [Install]
  WantedBy=default.target
  ```

  `Delegate=yes`는 cgroup v2 위임용이다(§12에서 확인). `--no-idle-exit`은 원격 설정 전이나 `remote disable` 뒤 5분마다 유휴 종료와 재시작이 반복되는 것을 막는다. `Restart=always`는 `daemon.shutdown`으로 정상 종료해도 서비스를 다시 시작한다. 서비스를 계속 멈춰 두려면 `systemctl --user stop iyagi-termd`를 쓴다.

  기존 설치는 새 바이너리로 `service install`과 `systemctl --user daemon-reload`를 다시 실행한다. 실행 중인 데몬에는 다음 시작부터 옵션이 적용된다. 진행 중인 작업을 마친 뒤 `systemctl --user restart iyagi-termd`로 반영한다.
- **설치·기동·짝짓기 순서:** EC2 아키텍처에 맞는 아티팩트를 내려받은 뒤 다음을 실행한다. tar에는 `iyagi-termd` 하나만 있으므로 압축을 `~/.local/bin`에 바로 푼다.

  ```sh
  mkdir -p ~/.local/bin
  tar -xzf iyagi-termd-linux-x86_64.tar.gz -C ~/.local/bin  # aarch64는 파일명만 교체
  chmod 755 ~/.local/bin/iyagi-termd
  ~/.local/bin/iyagi-termd service install
  loginctl enable-linger "$USER"
  systemctl --user daemon-reload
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

  `remote status`에 수신 상태가 `open`으로 표시되면 `remote pair`를 실행한다. 맥북의 **설정 → 호스트 → 다른 컴퓨터에 연결**에 결과 JSON 전체 또는 `invite` 값만 붙여넣고 주소와 호스트 ID를 확인한 뒤 연결한다. 아래 수동 시험에는 별도 코드를 발급한다.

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
- 새 명령: `hosts_list`, `hosts_add {host_id, direct_addr, pairing_code, name}`, `hosts_remove`, `hosts_rename`. 추가할 때 로컬 입력과 목록 용량을 먼저 검사하고, 같은 앱 키가 이미 허용돼 있으면 인증 후 저장한다. 새 기기에는 일회성 코드가 필요하다. 호스트 제거는 이 앱의 목록만 지우며 원격 기기 권한 해제는 호스트의 기기 관리에서 별도로 한다. 원격 짝짓기 후 로컬 저장이 실패해도 같은 앱 키로 재시도할 수 있다.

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
  - 설정의 “호스트”에서 초대 코드 붙여넣기, QR 이미지 불러오기, 안드로이드 QR 촬영을 지원한다. “직접 입력”을 펼치면 기존 방식으로도 등록할 수 있다. 목록에서 이름 변경, 제거, 상태 및 데몬 버전 확인이 가능하다. ‘연결 진단’은 `host.info` 응답 시간과 제어·데이터 채널을 따로 표시한다. 오류가 있으면 다시 연결하거나 진단 결과를 복사할 수 있다. 복사본에는 초대 코드, 홈 경로, 원본 오류를 넣지 않는다.
  - “이 컴퓨터로 초대”에서 원격 접속 켜기/끄기, QR과 초대 코드 발급·취소, 기기 목록 확인·해제를 지원한다. 수신 주소 후보는 이 컴퓨터의 Tailscale 인터페이스에서만 찾는다. 다른 기기를 스캔하지 않는다. `remote.*` RPC를 쓴다.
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
- **크기:** 안내 띠가 나타나거나 사라질 때, 화면을 돌릴 때, 키보드가 열리고 닫힐 때마다 터미널 줄·칸 수를 남은 자리에 다시 맞춘다. 안드로이드 WebView(M139 이상)는 키보드가 열려도 페이지 높이(`100dvh`)를 그대로 두고 보이는 영역(`visualViewport`)만 줄이므로, 화면 전체를 그 영역에 맞춘다([Chromium 문서](https://chromium.googlesource.com/chromium/src/+/main/android_webview/docs/insets.md)). 2026-12-12 전에는 크기 변화를 감지하지 않아 키보드가 터미널 아래쪽을 가렸다. 실기기에서는 아직 확인하지 않았다.
- **입력창 모드(기본 켬):** 사람이 작성한 글은 네이티브 입력창에서 완성하고 보내기를 누르면 `session.input`으로 보낸다. AI 초안은 §8의 보호된 전송으로만 보낸다. xterm.js와 안드로이드 IME 조합(특히 한글)의 문제를 피하기 위해서다. 끄면 xterm에 직접 입력한다.
- **렌더러:** WebGL addon을 먼저 쓰고, 생성 실패나 context lost가 나면 DOM 렌더러로 내려간다.
- **단축키:** `detectPlatform`(`shortcuts.ts:33,442`)에 `android`를 더한다. 하드웨어 키보드가 없으면 단축키 계층을 끈다.
- **생명주기:** 백그라운드로 가면 연결이 끊겨도 된다. 알림은 앱이 앞에 있을 때만 띄운다(`tauri-plugin-notification`). 다시 붙는 규칙은 2026-12-12에 고쳤다.
  - 10초 안에 돌아오면 연결과 입력 권한을 그대로 둔다. 더 오래 비웠으면 모든 호스트에 새로 연결하고, 연 터미널은 `resume_from_seq`로 이어 본다. 기기 쪽 QUIC 유휴 제한은 12초이며, 마지막 수신 뒤 첫 keep-alive가 타이머를 다시 시작하면 단절 감지가 약 5초 더 늦어질 수 있다. 오래 비운 뒤에는 "살아 있음" 표시만으로 연결을 판단하지 않는다.
  - 앱이 앞에 있는 동안 연 터미널은 2초마다 연결 상태를 본다. 연결이 끊겼거나, 다른 호출이 연결을 새로 만들었거나, 호스트가 이 보기 창을 떼어냈으면 스스로 다시 붙는다. 실패하면 1초에서 15초까지 간격을 늘리며 계속 시도하고 이유를 화면에 보인다.
  - 다시 붙을 때는 먼저 보기 전용으로 붙는다. 끊기기 전에 입력 권한이 있었고 지금 아무도 쥐고 있지 않으면 권한을 되찾는다. 다른 기기가 가져갔으면 보기 전용으로 남는다.

## 7. LLM 진행 요약 (단계 4)

### 7.1 데몬 `summary` 모듈

- **설정:** `<data>/summary.json`(0600) `{"enabled": false, "interval_min": 10, "max_calls_per_hour": 12}`. 터미널별 켜기는 `summary.set {session_id, enabled}`로 하고, 기본은 꺼짐이다.
- **틱:** `interval_min`마다, 켠 터미널 중 마지막 요약 이후 새 출력이 있는 것만 처리한다.
  - **입력:** `handoff`와 같은 함수로 `after_seq = last_summarized_seq` 이후 텍스트(제어문자 제거, 비밀 가림, ≤ 48 KiB) + 에이전트 세션 행(agent, title, cwd, end_reason) + 직전 요약.
  - **호출:** `post_chat`(블로킹 호출). 전송 전에 출력뿐 아니라 세션 제목·경로·이전 요약 등 요청에 포함되는 모든 문자열을 `mask_secrets`로 가린다.
  - 수동·예약 터미널 요약은 요청당 출력 상한을 4,096토큰으로 지정한다. 자동 입력과 같은 모델 판별 규칙으로 `max_completion_tokens`와 `max_tokens` 중 하나만 보낸다. 공급자가 거절해도 상한을 제거해 재전송하지 않는다. 인계와 작업 재작성에는 이 상한을 적용하지 않는다.
  - **응답 JSON:** `{"status": "working|waiting_input|done|error|idle", "summary": "≤ 3줄", "needs_attention": bool, "suggested_input": "선택"}`. 파싱에 실패하면 그 회차는 건너뛰고 상태에 이유를 남긴다.
  - **저장:** `<data>/summaries/<session_id>.json`에 최신 + 최근 20개. `summary.updated` 이벤트를 낸다. 원래 터미널의 출력이 보관 기간이 지나 지워지면 요약 파일도 함께 지운다(2026-12-12).
- **비용:** 새 출력이 없으면 호출하지 않는다. 시간당 상한을 넘으면 그 회차는 건너뛰고 "한도"로 표시한다. 호출 시각은 요청 전에 `summary-budget.json`에 원자적으로 기록해 데몬 재시작 후에도 제한하며, 기록을 읽거나 저장할 수 없으면 호출하지 않는다. 이렇게 건너뛴 회차도 그 터미널의 요약 기록에 오류로 남긴다. 시계가 뒤로 가 기록의 시각이 지금보다 뒤면 지금 시각으로 당긴다. 그래서 그 호출은 한 시간 동안 계속 세고, 요약이 막히는 시간도 많아야 한 시간이다(2026-12-11).
- **AI 연결:** `automation-ai.json`과 그 키를 재사용한다. 화면 없는 Linux에서 OS 키링을 못 쓰면 `LocalSecretStore` slot으로 대체한다(§12에서 확인).
- **RPC:** `summary.list {session_ids?}`, `summary.set`, `summary.run_now {session_id}`, `summary.config_get/set`, `summary.draft_send`(보호된 초안 전송, §8).

### 7.2 화면

- **폰 홈:** 터미널마다 상태 배지와 세 줄 요약. `needs_attention`이면 알림을 띄운다(앱이 앞에 있을 때). 실패하거나 한도에 걸린 회차는 직전 요약을 오류와 함께 다시 보내므로 알리지 않는다(2026-12-12). 데스크톱 알림도 같다.
- **데스크톱:** 창 머리 배지와 툴팁, 그리고 호스트별 요약 목록 패널.

## 8. 초안 → 사람이 보냄 (단계 5)

- `suggested_input`은 요약 아래 초안으로만 보인다. 데몬은 이 글을 어떤 경로로도 PTY에 쓰지 않는다. 자동화 주입 경로(`automation/inject.rs`)도 쓰지 않는다.
- **"입력창에 넣기"를 누르면:**
  - 폰: 입력창 모드의 입력창에 글을 채운다.
  - 데스크톱: 별도의 편집 가능한 입력창에만 담는다. 사람이 전송을 선택하기 전에는 PTY에 쓰거나 입력 권한을 가져오지 않는다.
  - **보호된 전송(2026-12-11):** AI 초안은 사람이 전송을 누를 때 전용 RPC `summary.draft_send {session_id, epoch, input_id, data_b64, expected_output_seq}`로만 보낸다. 데몬의 PTY 쓰기 스레드는 입력 울타리를 잡은 채 커널에 읽지 않은 출력이 없는지(`poll(POLLIN, 0)`), 읽은 출력이 모두 저널에 기록됐고 마지막 출력 순번이 `expected_output_seq` 이하인지, 요청한 view가 같은 epoch의 입력 소유자인지 확인한 뒤 비차단 쓰기를 한 번 한다. 첫 바이트를 쓴 때가 확정점이다. 출력 변화(`INVALID_STATE`, `reason_code: OUTPUT_CHANGED`)·권한 변경·750 ms 안에 쓰지 못한 만료 등 결과 불명(`INPUT_OUTCOME_UNKNOWN`, 연결 단절) 외의 모든 거절은 아무것도 쓰지 않았음을 뜻한다. 같은 `input_id` 재요청은 처음 결과(거절 포함)를 돌려주고 다시 쓰지 않는다. 디스크 부족으로 저널에서 버려진 출력도 출력 변화로 센다. 클라이언트는 초안 출처의 순번과 그 화면이 실제로 보여 준 순번 중 작은 값을 보내고, 자동 재시도와 `session.input` 우회를 하지 않으며 거절되면 초안을 보존한다. Windows·차단 모드 PTY와 구 데몬은 미지원(`CAPABILITY_UNAVAILABLE`)으로 처리한다. 일반적인 사람의 터미널 입력은 그대로 동작한다.
- **미전송 글:** 호스트·세션별로 기기의 웹뷰 IndexedDB에 AES-GCM 암호문과 비추출 키를 저장해 앱 재시작 뒤 복구한다. 화면에 저장 사실을 알리며, 저장을 사용할 수 없으면 메모리에서 편집을 유지하고 종료 시 손실 가능성을 알린다. 2026-12-11부터 터미널마다 따로 기록하고 편집 시각을 붙여, 저장소에 더 늦은 편집이 있으면 덮지 않는다. 보낸 초안은 30일 동안 삭제 표시로 남겨 오래된 창이 되살리지 못하게 하고, 시계가 뒤로 가도 새 편집은 저장된 가장 늦은 시각 뒤로 매긴다. 저장에 실패하면 글을 메모리에 둔 채 1초부터 30초까지 간격을 늘려 다시 시도하고, 앱 종료 직전에는 남은 저장을 최대 1초 기다리며 화면이 숨겨질 때 바로 다시 시도한다. 저장된 초안을 읽지 못하면 그 실행 동안 저장하지 않아 읽지 못한 기록을 덮지 않고, 복호화할 수 없는 기록은 버린 뒤 알린다. 강제 종료나 1초 안에 끝나지 않은 저장은 마지막 편집을 잃을 수 있으며, 다른 기기와 동기화하지 않고 웹뷰 데이터 삭제·기기 분실 시 복구할 수 없다는 점을 화면에 표시한다. 키도 같은 웹뷰 저장소에 있으므로 같은 앱 권한의 공격이나 기기 탈취에 대한 완전한 보호는 아니다. 새 제안으로 작성 중인 다른 글을 덮지 않는다.
- **낡은 초안 경고:** 초안을 만든 시점의 `source_seq` 이후 출력이 더 나왔으면 경고한다. 화면 크기 변경 기록이나 재생된 옛 출력은 새 출력으로 취급하지 않으며, 저널을 읽을 수 없어 확인하지 못한 경우에는 보수적으로 경고한다. 열지 않은 세션도 주기적으로 재조회한다. 이 경고는 안내이며 실제 차단은 위 보호된 전송의 쓰기 직전 확인이 맡는다. 이전 클라이언트가 임의의 `session.input`에 초안을 직접 넣는 경우 데몬은 일반 사람 입력과 출처를 구별할 수 없다.
- 자동화 규칙 종류를 새로 만들지 않는다.

## 9. 보안

| 위협 | 막는 것 |
|---|---|
| 같은 Wi-Fi의 다른 기기 | Tailscale 범위와 loopback에만 bind. QUIC/TLS EndpointId 인증과 허용 목록 |
| 같은 tailnet의 다른 기기·사람 | QUIC이 인증한 기기 EndpointId가 `devices.json`에 있어야 함 |
| 잘못된 호스트로 접속 | 주소가 아니라 host EndpointId로 TLS 상호 인증. 짝짓기 결과의 host_id를 저장해 다음 접속에도 사용 |
| 짝짓기 코드 추측 | 40 bit, 5분, 한 번 쓰면 끝, 5회 틀리면 폐기, EndpointId별 실패 제한 |
| 짝짓지 않은 기기의 반복 접속 | 비밀이 없는 control hello 거절은 실패 제한에 세지 않는다(2026-12-11). 이 제한은 QUIC/TLS 핸드셰이크와 스트림 수락이 끝난 뒤 확인하므로 접속 비용은 원래도 거의 줄이지 못했다. 또 새 키를 만들면 피할 수 있어 코드 추측의 상한도 아니다. 그 상한은 어느 기기가 틀리든 코드당 5회에서 폐기하는 규칙이다(코드 하나당 성공 확률 5/2^40 이하). 남는 위험은 이번 변경 전과 같다. listener에 닿는 기기는 틀린 코드 다섯 번으로 대기 중인 코드를 폐기시킬 수 있다. 실패 기록은 창과 차단이 끝나면 지우므로 새 키로 계속 틀려도 데몬 메모리가 쌓이지 않는다. 이전에는 실패한 키마다 기록이 데몬이 끝날 때까지 남았다(2026-12-11) |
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
| 5 | 데몬이 초안 때문에 PTY에 쓰는 경로가 없음을 시험으로 고정, 낡은 초안 표시 | 폰에서 초안 → 입력창 → 사람이 보냄 | 사람이 Enter 또는 전송 버튼을 누르기 전에는 PTY에 아무것도 들어가지 않음 |

## 12. 구현 중 확인할 것 (미확인)

- `linux-daemon-dist` x86_64/aarch64 실제 GitHub Actions 빌드(로컬 YAML·tar layout 검증 완료, runner 빌드 미확인).
- systemd 사용자 서비스에서 `Delegate=yes`로 cgroup v2 하위 트리가 위임되는지(Ubuntu, Amazon Linux). unit 생성·내용·멱등성 시험은 완료했고 실제 위임은 미확인.
- 화면 없는 Linux에서 `keyring` crate의 동작(Secret Service 없음). 2026-12-11 코드로만 확인했다. Secret Service가 없으면 AI 키는 `LocalSecretStore`로 넘어간다(§7.1). 잠겨 있거나 기본 모음이 없는 Secret Service는 '접근 거부'로 분류되어 넘어가지 않고 저장이 실패한다. 2026-12-16부터 Linux 임무 연결도 OS 저장소가 사용 불가일 때만 연결별 암호화 파일로 대체한다. 잠금·접근 거부 시에는 대체하지 않는다. 실제 Linux 실행은 미확인.
- 기존 Windows 빌드와 `cdylib` 추가의 충돌은 미검증. 2026-12-10 Android aarch64 디버그 APK(`app-universal-debug.apk`) 빌드는 성공했다.
- 안드로이드 WebView에서 xterm.js WebGL, 그리고 IME 조합 동작.
- macOS(`utun*`)·Linux(`tailscale0`)에서 Tailscale 주소 찾기와 Tailscale direct-only iroh 연결. loopback iroh 짝짓기·control/data·take_control·revoke 통합 시험과 smoke는 완료, 실제 Tailscale 인터페이스·EC2 경로는 미확인.
- 2026-12-10 §11 EC2 왕복 시도 차단 근거: 이 실행 환경에서 `tailscale status`는 `Tailscale is stopped`, `tailscale ip -4`는 `state: Stopped`를 반환했다. AWS CLI·`~/.aws`·확인한 AWS/EC2 환경 변수가 없고, EC2 대상의 host_id·주소·일회성 짝짓기 코드도 제공되지 않았다. 외부 승인 없이 Tailscale을 켜거나 EC2를 생성·설정하지 않았으므로 EC2의 systemd 기동·로그 확인과 실제 smoke를 모두 수행하지 못했다.
- 안드로이드 iroh NDK 빌드는 aarch64 APK에서 성공했다. Endpoint 생성 전 JNI context의 실기기 동작과 백그라운드 복귀 후 새 QUIC 연결은 미검증.
- 호스트 `endpoint.key`와 앱 설치별 `SecretKey`의 영속성·백업·분실 시 재짝짓기, 화면 없는 Linux의 키 파일 권한.
- iroh minor 업그레이드 정책과 보안 패치 적용 절차(최신 minor만 패치).
- 원격 QUIC 연결의 버퍼 메모리는 재지 않았다. `VIEWS_PER_SESSION` 4의 허용·거절·소유권 시험과 메모리 실측(§4.5)은 2026-12-11에 마쳤다. 그때 찾은 두 결함은 2026-12-12에 고쳤고, 로컬 통합 시험으로만 확인했다. 하나는 같은 세션을 여러 창이 볼 때 레코드를 건너뛰는 것이다(`sessions.rs`의 `deliver_records`). 다른 하나는 멈춘 창 30개쯤이 출력 전역 예산을 다 잡아 다른 터미널까지 멈추는 것이다(`term-pty`의 `flow.rs`). 자세한 내용은 `11-remaining-work.md`에 있다.
- Linux에서 macOS 전용 `exec_guardian`이 빠질 때 실행 격리 기능의 차이.
- 휴대폰 망 지연(수백 ms)에서 RPC timeout 5 s와 hello timeout 2 s, QUIC handshake 시간이 충분한지. 2026-12-11 로컬 지연 중계로 확인했다(`tests/remote_mobile_latency.rs`, 고정 지연만, 실제 망 아님). 왕복 800 ms에서 짝짓기 2.6 s, 새 QUIC 연결로 다시 연결 2.6 s, RPC 0.8 s였고 모두 통과했다. 짝짓기와 다시 연결의 hello는 1.45 s까지 통과했다. 1.6 s에서는 다시 연결이 네 번 중 세 번 2 s hello 제한을 넘겨 실패했고, 2 s부터는 짝짓기도 실패했다. hello는 1 왕복에 더해 왕복에 비례하는 시간이 더 걸렸다(새 연결의 첫 hello에서 왕복의 8.5~17%). 원인은 확인하지 않았다. 자세한 내용은 `11-remaining-work.md`에 있다.
- R5 보호된 초안 전송의 실기기 동작(Android WebView, 원격·EC2 세션)과 바쁜 대화형 프로그램에서 750 ms 쓰기 창이 충분한지.

### 2026-12-11 코드와 실행 상태 대조

- 당시 `linux-check`·`linux-daemon-dist`·`bundle-linux`의 `rust:1.89`와 잠긴 `iroh 1.6.0`의 최소 Rust 1.91이 불일치했다. 현재 세 컨테이너와 workspace 최소 버전을 1.91로 맞췄다. 실제 Linux runner의 빌드는 아직 확인하지 않았다.
- 당시 `hosts_remove`가 로컬 목록만 지우고 `hosts_add`가 항상 새 짝짓기를 시도해, 이미 허용된 기기의 재추가와 원격 짝짓기 후 로컬 저장 실패의 복구가 막혔다. 현재는 기존 앱 키 인증으로 복구하고, 새 기기에만 코드를 사용한다. 기기 키가 분실되거나 원격에서 해제된 경우에는 새 코드가 필요하며, 이 경로의 실제 기기 확인은 남아 있다.
- 수신 주소 자동 선택은 Tailscale IPv4·IPv6 등 후보가 둘 이상이면 거절한다. 자동 선택된 경우에도 `remote.pair_begin`의 `listen`은 저장된 설정값을 반환하므로 빈 문자열일 수 있다. 연결할 실제 주소는 `remote.status`의 열린 listener 주소를 확인해야 한다.
- 이 맥북의 Tailscale은 중지되어 있고 등록된 앱 호스트 목록은 없었다. 실행 중인 로컬 데몬에 `remote.status`를 질의하자 알 수 없는 메서드라고 응답했다. 작업 트리 구현을 실행 중인 앱의 기능으로 간주할 수 없으며, 기존 터미널을 끊지 않도록 앱이나 데몬은 재시작하지 않았다.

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
- **R2 미완료:** workspace v2→v3, 호스트별 실행·attach 라우팅, 캐시 키 접두어와 Rust `IrohTransport`·브리지 시험은 있다. 이후 추가한 가짜 호스트 2개 혼합·한 호스트 끊김 격리 Playwright는 Chromium에서 통과했다(§13). 맥북·맥미니·EC2의 혼합 사용과 맥미니 앱 간 입력 권한 교환 증거는 없다.
- **R3 미완료:** 모바일 판정·보조 키·입력창·DOM 시험은 통과했고 기존 aarch64 APK 빌드도 성공했다. 실기기의 한글 입력, 보조 키, 백그라운드 복귀·재연결, 입력 가져오기와 세 호스트 사용 증거는 없다.
- **R4 미완료:** 요약 단위 시험과 `crates/iyagi-termd/tests/summary.rs`의 실제 데몬·가짜 OpenAI HTTP 왕복은 통과했다. 새 출력 없음·호출 한도·비밀 가림·파싱 실패를 다뤘다. 2026-12-11에는 받은 요청 수를 세는 가짜 서버로 켠 터미널만 요약되는지, 새 출력·창 크기 변경·요약 끔·시간당 상한에서 호출이 없는지 다시 확인했다(§13). EC2 Claude 세션 요약이 폰에 표시되는 수동 증거는 없다.
- **R5 미완료:** 데스크톱 삽입의 Enter 제거, 모바일에서 사람이 전송하기 전까지 PTY 입력이 없는 시험, 낡은 초안 표시와 데몬의 PTY 미기록 시험은 과거에 통과했다. 현재 AI 초안의 전용 전송은 경쟁 조건을 막기 위해 차단되어 있어 사람의 초안 전송 기능과 실기기 확인은 미완료다(§8).
- **전체 프런트 과거 증거:** 이전 `npm run test:unit`은 310개 파일 통과·1개 파일 실패, 3,556개 통과·1개 실패였고, 이전 타입 검사도 실패해 Android 재빌드가 중단됐다. 이후 전체 프런트 시험은 다시 실행하지 않았다. 이번 위험 수정 후 관련 38개 파일 시험과 타입 검사·프런트엔드 빌드는 통과했다(§13). 기존 APK는 최신 소스의 완료 증거로 쓰지 않는다.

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

진행 상태: **R1-1~R1-8 코드 구현 완료. R1 단계는 실제 EC2 검증이 없어 미완료**. 2026-12-10 사용자가 명시적으로 R1을 승인해 R2-1~R5-1을 당시 구현했고, 대조 중 원격 `workloadMemory`의 호스트 접두어도 보완했다. 이후 안전 문제로 R5의 전용 초안 전송을 차단했고, 2026-12-11 보호된 쓰기로 다시 구현해 로컬 시험으로 확인했다(§8). 실기기 증거는 없다. **어느 단계도 §11의 실제 환경 완료 조건을 모두 충족하지 않았다.** R1 좁은 시험과 실제 예제의 loopback smoke는 통과했지만 EC2 systemd·왕복은 여전히 차단됐다(§12). R2 실제 세 호스트, R3 실기기, R4 EC2→폰 요약, R5 폰 초안 전송 증거가 남는다. 이전 전체 시험·타입 검사 결과는 §12와 아래 기록에 구분한다.

2026-12-10 R1 검증 재시도: §14에 기록된 코드 위치를 다시 확인했다. Tailscale이 중지돼 있고 기존 EC2 접속 정보가 없어 EC2 systemd 확인과 왕복은 수행하지 못했다. `df -h .`의 여유는 5.5 GiB였다. `cargo test --locked -j 1 -p iyagi-termd --lib remote`는 다른 Cargo 프로세스의 빌드 디렉터리 잠금에서 대기해, 동시 작업을 방해하지 않도록 이 대기 프로세스만 종료했다. 이번 시험은 실행 결과가 없으며 R1은 미완료다. EC2 리소스 생성, 유료 작업, `cargo fmt`는 수행하지 않았다.

이후 기존 Cargo PID 6770의 종료와 빌드 잠금 해제를 확인하고, `df -h .`의 여유 2.7 GiB에서 위 원격 단위 시험을 한 번 실행했다. 결과는 15개 통과, 실패 0개다. Tailscale은 여전히 중지 상태였고 EC2 접속 경로가 없어 실제 EC2 systemd 확인과 왕복은 수행하지 못했으므로 R1은 미완료다. 이 실행에서는 추가 통합 시험이나 다른 단계 검증은 하지 않았다.

이후 로컬 가상 검증으로 `cargo test --locked -j 1 -p iyagi-termd --test remote -- --test-threads=1`을 실행해 통합 시험 1개가 통과했고 실패는 없었다(시험 3.11초). 로컬 데몬과 두 클라이언트를 loopback iroh로 연결해 짝짓기, control/data 스트림, 셸 입출력, 입력 권한 전환과 이전 writer의 입력·조건부 재연결 거절, 기기 해제 후 연결 종료·재접속 거절을 확인했다. 이는 실제 EC2·systemd·Tailscale 경로의 증거는 아니므로 R1은 미완료로 유지한다.

이후 다중 호스트 연결 복구·입력 권한·원격 호스트 셸 및 경로 처리와 모바일 입력 권한 처리를 보완하고 회귀 시험을 추가했다. 당시에는 이 변경 후 시험·타입 검사·빌드를 실행하지 않았다. 이후 좁은 시험 결과는 아래에 기록한다. R1의 실제 EC2, R2의 세 호스트 실사용, R3~R5의 실기기 완료 조건은 여전히 남아 있다.

R2-1 좁은 재검증: `iyagi-app --lib remote_host_map_isolates_hosts_and_shares_device_identity` 1개와 `term-client --lib iroh_tests` 1개가 통과했다. 새 호스트 맵 시험은 두 원격 연결의 기기 ID 공유, 로컬·원격 연결 분리 및 한 원격 제거 시 나머지 보존을 확인한다. 최초 시도의 시험 코드 컴파일 오류는 수정 후 재실행해 통과했다. R2 전체의 실제 세 호스트 사용·입력 권한 교환은 미검증이다.

R2-2 좁은 재검증: `realClient`, `hostClients`, `sessionControllerHosts`, `pipeline` vitest 4개 파일의 시험 101개가 통과했다. 원격 호스트 격리·재연결과 읽기 전용 입력 경로를 포함한다. 이는 가짜 호스트 Playwright와 실제 세 호스트 시험의 대체 증거가 아니다.

R2-3 좁은 재검증: `workspaceStorage`, `workloadMemory`, `replaySnapshot` vitest 3개 파일의 시험 53개가 통과했다. 작업공간 마이그레이션과 호스트별 저장 키를 포함한다.

R2-4 좁은 재검증: `ShellPicker`, `TerminalPane` 관련 vitest 3개 파일의 시험 66개가 통과했다. 원격 셸 선택과 pane 표시를 포함한다. `tests/terminal-ui/multi-host.spec.ts` Chromium 1개도 통과해 가짜 호스트 두 개를 로컬 pane과 섞고, A 연결이 끊긴 뒤에도 B로 입력이 전달되는지 확인했다. 처음 추가한 화면 텍스트 단언은 WebGL에 해당 DOM이 없어 실패했고 클라이언트 수신 입력을 단언하도록 고친 뒤 통과했다. WebKit과 실제 호스트는 시험하지 않았다.

R2-5 좁은 재검증: 원격 그림 업로드, 그림 붙여넣기, git 표시와 pane 렌더링 vitest 4개 파일의 시험 17개가 통과했다. 복원한 원격 pane의 홈 디렉터리와 재개 화면 경로 표시는 해당 호스트 정보를 사용하도록 보완했다. 실제 원격 호스트의 파일 업로드·git은 미검증이다.

R3-1 확인: Android 설정·모바일 진입점과 기존 APK 기록을 확인했고 Android 플랫폼 판정 vitest 1개가 통과했다. 이번에 `adb devices -l`은 연결 기기 없이 빈 목록을 반환했다. 새 APK 빌드·설치와 실기기 검증은 수행하지 않았다.

R3-2 좁은 재검증: 폭 600px 이하 화면의 모바일 전환과 좁은 데스크톱의 로컬 호스트 표시를 연결했다. `App`, `MobileApp`, `MobileTerminal`, `mobileInput` 관련 vitest 4개 파일의 시험 9개가 통과했다. Android IME·WebGL 실기기 동작은 확인하지 못했다.

R3-3 좁은 재검증: 모바일 복귀 시 reader 재부착과 다른 기기의 입력 권한 보유 중 입력 차단을 다루는 DOM 시험 1개가 통과했다. 이후 Android에서 존재하지 않는 로컬 데몬의 재연결을 건너뛰는 DOM 시험 1개도 통과했다. 연결된 Android 기기가 없어 실제 백그라운드 복귀·QUIC 재연결·알림은 미검증이다.

R4-1 좁은 재검증: `iyagi-termd --lib summary::tests` 4개와 가짜 OpenAI 서버를 쓰는 `iyagi-termd --test summary` 1개가 통과했다. 시간당 상한·설정·파싱·비밀 가림과 가짜 서버 왕복을 확인했으며 실제 LLM 서비스는 호출하지 않았다. EC2 Claude 세션의 폰 표시 검증은 미완료다.

R4-2 좁은 재검증: 호스트별 요약 스토어와 모바일 홈의 가짜 원격 요약 표시 vitest 2개 파일의 시험 6개가 통과했다. 실제 EC2→Android 요약 표시는 확인하지 못했다.

R5-1 좁은 재검증: 데스크톱 다중 줄 초안의 개행·탭 제거, 모바일에서 사람의 전송 전 PTY 미입력, 낡은 초안 표시 관련 vitest 3개 파일의 시험 6개가 통과했다. R4-1의 가짜 LLM 통합 시험도 데몬이 초안을 PTY에 쓰지 않음을 확인했다. 실제 폰에서 초안 표시·사람 전송은 미검증이다.

2026-12-10 위험 6건 수정 후 검증: 요약 요청의 모든 문자열 마스킹, 별도 초안 입력창과 당시 명시적 전송, 기존 원격 세션의 reader 복원, 재시작을 견디는 호출 예산, 순번 기반·주기적 낡은 초안 확인, 호스트별 미전송 글 보존을 적용했다. 데몬 요약 단위 시험 6개와 가짜 LLM 통합 시험 1개, 관련 Vitest 38개 파일 452개, Chromium·WebKit Playwright 각 3개가 통과했다. `tsc --noEmit`, 임시 디렉터리 대상 프런트엔드 프로덕션 빌드, `cargo build --locked -j 1 -p iyagi-termd`도 통과했다. 전체 workspace 시험과 실제 EC2·Android 검증은 실행하지 않았다. 이후 전용 초안 전송은 차단했다(§8).

같은 날 낡은 초안의 저널 확인을 보완해 실제 PTY 통합 시험에서 크기 변경만으로는 경고하지 않고 새 출력에는 경고함을 확인했다. 최초 실행은 초기 크기 변경 기록을 출력으로 착각한 시험 대기 조건 때문에 실패했으며, 실제 출력이 도착할 때까지 기다리도록 수정한 후 통과했다. 데몬 요약 단위 시험 6개도 재통과했다.

2026-12-11 초안 복구·전용 전송 차단 검증: 브라우저 저장소의 암호문·비추출 키, 브라우저 프로세스 재시작 복구와 레이아웃 전환을 확인했다. 최종 상태에서는 `summary.draft_send`가 항상 거부하고 클라이언트는 이전 데몬·예상 밖 응답에도 일반 PTY 입력으로 우회하지 않는다. 로컬 데몬·PTY 시험에서 조회 후 일반 입력과 출력이 진행된 경우에도 초안 RPC가 거부됨을 확인했다. 관련 Vitest 64개와 브리지 Vitest 61개, Chromium·WebKit Playwright 각 4개, `tsc --noEmit`이 통과했다. 이전 복구 변경 단계의 Vitest 60개도 통과했다. 전체 workspace 시험은 디스크 부족 우려로 한 번 중단했고 재시도는 mission E2E 도중 종료 코드 130으로 중단됐다. 이후 다른 패키지와 데몬 통합 시험을 분리 실행해 데몬 통합 대상 57개를 확인했고, 중단 지점의 mission E2E 사례와 요약 통합 시험 2개도 재실행해 통과했다. 다른 패키지 실행에서 실패한 `term-pty` 제어 큐 포화 시험은 초기 저널을 일시 정지해 포화를 확정하도록 고친 뒤 `pty_actor_tests` 16개가 통과했다. `cargo fmt --check`는 기존 Rust 파일 7개의 서식 차이로 실패했다. 전체 workspace를 단일 실행으로 통과한 것은 아니며 유료·실기기 시험은 실행하지 않았다. 전용 초안 전송은 미구현 상태이며 이전 클라이언트의 일반 입력 경로는 보호할 수 없다.

같은 날 변경된 Rust 파일만 검사한 결과 당시 12개 중 6개에 서식 차이가 있었다. 전체 workspace 재시도는 증분 빌드 디렉터리의 파일 부재로 컴파일이 중단됐고, 다시 실행한 시험에서는 데몬 단위 시험 712개가 통과했으나 `automation` 통합 시험 19개 중 1개가 실패했다. 해당 테스트 코드는 이후 변경됐으므로 당시 실패를 현재 코드의 재현 결과로 단정할 수 없다. 이후 맥 간 연결·전체 검토를 우선하라는 요청에 따라 이 실행을 중단해 전체 workspace 결과는 미완료다.

### 2026-12-11 호스트 복구·자원 표시 검증

- **호스트 복구:** Rust 1.92에서 loopback 원격 통합 시험 2개와 앱 호스트 저장 시험 4개가 통과했다. 코드 없는 미등록 기기·잘못된 코드 거절, 정상 짝짓기, 기존 키 복구, 다른 기기의 코드 보존, 기기 해제와 저장 실패 후 재시도를 다뤘다. 호스트 패널 DOM 시험 3개도 통과했다. 최초 DOM 시험의 불안정한 빈 배열 fixture는 수정 후 통과했다. 로컬 목록 제거는 원격 권한 해제가 아니며 인증 실패도 기존 제한에 집계된다.
- **Rust·CI:** 잠긴 `iroh 1.6.0`의 최소 Rust와 세 Linux 이미지·workspace 선언은 정적으로 1.91로 일치한다. 로컬에는 1.92만 있어 Rust 1.91 빌드·시험과 GitHub Actions runner는 미검증이다. 변경 Rust 파일 5개의 `rustfmt --check --edition 2021 --config skip_children=true`는 최초에 기존 서식 4곳으로 실패했고 의미를 바꾸지 않고 줄 나눔만 수정한 뒤 통과했다. `cargo fmt`는 실행하지 않았다.
- **호스트별 대기 자원:** 원격 `resource.snapshot`을 호스트별로 분리해 대기열과 상태 표시줄에서 사용한다. 10초간 갱신이 없거나 연결 복구가 시작되면 해당 표본을 지우고 `—`로 표시한다. 실행 수는 같은 호스트만 세며, 작업 ID가 모호하거나 다른 호스트의 사용량이면 덮어쓰지 않는다. 가짜 호스트·시계·화면을 쓰는 관련 Vitest 5개 파일 57개가 통과했고, 이후 연결 복구와 화면 단언을 추가해 해당 2개 파일 24개도 통과했다. TypeScript 검사와 `git diff --check`는 통과했다. 앞선 타입 검사의 시험 데이터 오류와 화면 시험 정리 경고는 수정 후 재검증했다.
- **남은 조건:** 위 표시는 호스트 간 자동 자원 배치가 아니다. 호스트 목록 갱신의 직렬화도 같은 앱 프로세스 안에 한정된다. 자동 배치의 연결 세대는 클라이언트에서 확인하지만 서버가 실행 요청과 원자적으로 검증하지 않으므로 마지막 확인과 처리 사이의 재접속 경쟁은 남는다. 실제 Tailscale·다중 Mac·Android·EC2와 §11 수동 조건은 미검증이고 R5 전용 초안 전송은 미완료다. 이번 자원 시험에서는 외부 기기에 접근하지 않았다.

### 2026-12-11 R5 보호된 초안 전송·초안 보존 검증

- **구현:** `term-pty`의 보호된 쓰기(입력 울타리, 커널 출력 확인, 거절 결과의 중복 방지 기록), 데몬 `summary.draft_send`, Tauri 브리지 허용 목록, 클라이언트 입력 대기열의 배타 구간(앞서 보낸 입력 뒤, 그사이 친 키 앞), 데스크톱 요약 패널과 휴대폰 입력창의 전송 경로, 초안 저장소의 터미널별 기록·저장 재시도·종료 전 저장·복구 불가 안내.
- **실제 PTY 시험(모의 아님):** `cargo test -p term-pty`의 모든 시험 대상이 통과했다(lib 79, `guarded_input` 6, `pty_actor_tests` 16, `journal_flow` 16 등). `gate_tests`는 시험 하나가 실행 중 `exec`로 시험 프로세스를 바꾸므로 10개 결과만 출력하고 종료 코드 0으로 끝난다(이전부터의 동작). 데몬 통합 `summary_draft_guard`(전송, 재요청 시 재기록 없음, 출력 변화 거절, 저널보다 앞선 순번 거절, 다른 writer 거절, 이후 일반 입력 정상)와 `input_ordering` 2, `pending_budget` 1, `idempotency` 2, lib `reviewed_draft_owner_check` 1이 통과했다. 브리지 `cargo test -p iyagi-app --lib bridge::`는 58 통과·4 ignored(다른 세션이 실행, 허용 목록 단언 포함)였다.
- **프런트엔드:** 초안 저장소 9, 초안 전송 12, 파이프라인 보호 전송 4, 종료 전 초안 저장 대기를 포함한 관련 Vitest와 `tsc --noEmit`이 통과했다. 설치된 Google Chrome과 Playwright WebKit에서 각각 7개 시험이 통과했다. 시험 내용은 암호화 저장과 브라우저 재시작 후 복구, 이전 스냅숏 이전과 손상 기록 알림, 복구 중 다른 창이 쓴 기록 보존, 동시 쓰기에서 최신 편집 우선과 보낸 초안 미부활, 데스크톱 초안의 보호된 전송·출력 변화 거절·구 데몬에서 일반 입력으로 우회하지 않음, 휴대폰 크기 화면의 초안 넣기·입력 가져오기·전송·거절 후 보존이다. 브라우저 시험은 목업 데몬을 쓴다.
- **고친 결함:** 휴대폰에서 검토한 초안을 보낸 뒤 입력창에 AI 제안이 출처 없이 다시 채워져, 다시 누르면 일반 입력으로 나가던 문제를 고쳤다(미커밋 변경에서 생긴 문제).
- **남은 조건:** Android 실기기와 원격·EC2 세션에서의 사람 전송, 휴대폰 망 지연과 바쁜 대화형 프로그램에서 750 ms 쓰기 창의 적정성, 실제 앱에서 기기 재시작 후 초안 복구는 미검증이다. 전체 workspace 시험과 `cargo fmt`는 실행하지 않았다.

### 2026-12-11 자동 배치 연결 검증·예약 셸 관측

- **연결 검증:** 자동 배치의 예약 셸 실행 4종은 배치를 정한 control 연결의 ID(`HelloResult.connection_id`)를 선택 필드 `expected_connection_id`로 보낸다. 데몬은 요청이 도착한 연결과 같을 때만 실행하고, 다르면 아무것도 만들지 않은 채 `INVALID_STATE`(`reason_code: connection_changed`)로 거부한다. 일반 실행에 이 필드가 있거나 문자열이 아니면 `INVALID_ARGUMENT`다. 브리지는 `bridge_connection_status`에 살아 있는 control 연결의 `connection_id`를 싣고, 클라이언트는 연결 ID가 바뀌면 연결 세대를 올린다. 앞 기록(호스트 복구·자원 표시 검증)의 남은 조건 가운데 마지막 확인과 처리 사이의 재접속 경쟁은 이로써 닫혔다. 이 필드를 모르는 데몬은 실행을 거부하는데, 예약 셸 실행 RPC는 배포된 적이 없다.
- **배치 정보:** `host.info`의 `reservation_placement_v1`에 `active`(장부의 활성 작업 수), `concurrency`(`limits.managed_concurrency`), `cpu_slot_capacity`(데몬의 CPU 칸 상한)를 더했다. 후보 선정은 `active >= concurrency`인 호스트를 동시 작업 한도로 건너뛴다. CPU 칸은 표본의 CPU 개수 대신 `cpu_slot_capacity`로 센다. 데몬은 자신이 쓸 수 있는 CPU(affinity·cgroup 할당량 반영)로 칸을 세므로, 제한이 걸린 Linux에서는 이 값이 표본보다 작다. 이 값들이 없는 이전 데몬에서는 동시 작업 확인을 생략하고 CPU 칸은 표본으로 센다.
- **예약 실행 계약:** 자동 배치 선택지 9개가 보내는 요청과 데몬의 응답을 [`reserved_shell_launch_contract.json`](../../crates/iyagi-termd/tests/fixtures/reserved_shell_launch_contract.json) 한 파일에 고정했다. 앱 시험은 실제 피커·컨트롤러·브리지 클라이언트가 이 요청을 그대로 보내고 응답을 받아들이는지 확인한다. 데몬 시험은 실제 데몬이 같은 요청에 이 응답을 주는지, 요청한 자원만 잡았다가 취소 뒤 모두 돌려주는지 확인한다.
- **예약 셸 관측:** 예약 셸 관측 트리의 상주 메모리를 그 장부 슬롯의 사용량으로 넣고, 루트가 사라져 관측이 끊기면 지운다. 일반 셸은 여전히 장부에 들어가지 않는다.
- **시작 복원:** 로컬 호스트 스냅샷에는 배치용 5초 상한을 두지 않고 원격 호스트에만 둔다. 배치에 없는 살아 있는 세션은 그 호스트 스냅샷에 있던 작업만 입양한다.
- **검증·남은 조건:** 결과와 미실행 항목은 [`11-remaining-work.md`](11-remaining-work.md) 우선순위 1·2·4의 2026-12-11 기록에 있다. 실제 원격 연결과 세 호스트 실기기에서는 확인하지 않았다.

### 2026-12-11 R4 예약 요약 회차 검증

- **확인한 것(로컬, 실제 LLM 없음):** 새 `crates/iyagi-termd/tests/summary_rounds.rs`가 실제 데몬과 받은 요청 수를 세는 가짜 OpenAI 서버로 예약 회차를 돌린다. 켠 터미널만 요약되고 꺼 둔 터미널의 출력은 요청에 들어가지 않았다. 새 출력이 없을 때, 창 크기만 바뀌었을 때, 요약 전체를 껐을 때는 요청이 없었다. 시간당 상한과 호출 기록 저장 실패에서는 요청 전에 멈추고 기록에 이유를 남겼다. 기존 `tests/summary.rs`는 두 번째 호출 때 가짜 서버가 닫혀 있어 "호출하지 않음"을 증명하지 못했다.
- **고친 것:** 저장된 호출 기록이 시계를 되돌린 뒤 요약을 오래 막던 문제(§7.1), 예약 회차가 호출 기록 저장 실패를 기록에 남기지 않던 문제, 한도 등의 이유가 데스크톱에는 영어 원문으로, 휴대폰에는 "오류"로만 보이던 문제를 고쳤다. 예약 회차의 반복문은 시험에서 부를 수 있게 `SummaryService::run_round`로 옮겼고 동작은 같다.
- **결과:** lib `summary::` 7개, `--test summary`·`summary_rounds`·`summary_draft_guard` 각 1개, Vitest 휴대폰·요약·i18n 24개 파일 99개, `tsc --noEmit`, 요약 초안 Playwright(Chrome·WebKit 각 2개)가 통과했다. 데몬 쪽 변이 7종과 화면 쪽 변이 2종은 각각 새 시험이 잡았다.
- **미확인:** 실제 LLM 공급자의 출력 토큰 상한 적용과 EC2 세션 요약의 휴대폰 표시.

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
| 2026-12-10 | §2는 구현 당시의 기준으로 보존하고 이후 코드와의 차이를 여기에 기록한다 | §2의 `OsTransport` 단독 구현과 2뷰 상한은 이전 기준이다. 이전 코드 대조에서는 `transport.rs:82`에 `IrohTransport`, `ipc.rs:365`에 원격 iroh 연결 처리, `ipc.rs:390`에 `handle_connection`이 있었다. 4뷰 상수는 한 차례 `session.rs:343`, 이후 `session.rs:351`에서 확인됐고, `lifecycle.rs:143-151`은 원격 활성화 시 유휴 종료를 막았다. 이 줄 번호는 각각 대조 당시의 위치다. §13은 R1-1~R5-1 코드 구현을 완료로 기록하지만 R1의 실제 EC2 검증은 미완료다. 이 차이만으로 구현의 정상 동작이나 EC2 완료를 뜻하지 않는다. |
| 2026-12-10 | R2-1은 기존 로컬 브리지와 원격 호스트 맵을 유지하며 좁은 시험을 진행한다 | §2의 단일 연결 기준과 달리 현재 `src-tauri/src/bridge/state.rs:66-75`는 로컬 `inner`와 원격 `remotes` 맵·공유 endpoint를 갖고 `:110-130`은 호스트별로 연결을 고른다. `commands.rs:158-185`는 선택적 `host_id`를 받으며 `term-client/src/transport.rs:82-85`에는 `IrohTransport`가 있다. 이는 §5 및 위 브리지 결정에 따른 구현 후 차이이므로 §2를 과거 기준으로 남긴다. |
| 2026-12-10 | R2-2는 로컬 클라이언트를 유지하고 호스트 관리자를 통한 라우팅을 검증한다 | §2의 프론트엔드 단일 클라이언트 기준 이후 `src/app/App.tsx:32-33`은 로컬 클라이언트와 `HostClientManager`를 만들고, `src/features/bridge/hostClients.ts:41-48`은 호스트별 클라이언트를 관리한다. `src/features/terminal/sessionController.ts:628-640`은 pane·session별 대상 호스트를 고른다. 기존 변경을 보존하고 §5.2의 호스트별 라우팅을 기준으로 판단한다. |
| 2026-12-10 | R2-3은 v2를 읽는 v3 저장과 로컬 키 호환을 검증한다 | §2의 host 없는 잎·v2 저장 기준과 달리 `src/features/terminal/splitTree.ts:15`는 선택적 `host_id`를 갖고, `src/store/workspaceStorage.ts:17-18`은 v2·v3를 함께 다룬다. `src/store/workloadMemory.ts:53-95`는 원격 workload에 호스트별 키를 쓴다. §5.2에 따라 과거 로컬 키와 v2 읽기는 유지한다. |
| 2026-12-10 | R2-4는 기존 호스트 선택·배지·입력 권한 UI를 검증한다 | §2의 로컬 전용 앱 기준과 달리 `src/features/terminal/ShellPicker.tsx:102`는 호스트를 고르고 `TerminalPane.tsx:223,321-324`는 호스트와 입력 권한을 표시한다. `src/features/hosts/HostStatusBar.tsx:6`은 호스트별 상태를 렌더링한다. §5.2의 혼합 호스트 UI를 현재 판단 기준으로 삼는다. |
| 2026-12-10 | R2-5는 원격 호스트 RPC를 우선하고 복원된 창의 홈 표시도 해당 호스트 기준으로 맞춘다 | §2의 로컬 전용 git·붙여넣기 기준 이후 `src/features/terminal/pasteImage.ts:19-30`은 원격 업로드 RPC, `sessionController.ts:5268-5293,5597-5605`는 원격 끌어놓기 차단·호스트별 업로드·git을 사용한다. 기존 복원 경로는 `host.info`에서 OS만 보관하고 홈 표시를 채우지 않았으므로 §5.2에 맞춰 보완한다. |
| 2026-12-10 | R3-1은 기존 Android 설정을 유지하고 실기기 상태를 분리한다 | §2의 `rlib` 전용·`cfg(desktop)` 없음 기준과 달리 `src-tauri/Cargo.toml:13`은 `rlib`과 `cdylib`, `src-tauri/src/lib.rs:7,276`은 데스크톱 조건부 코드와 모바일 진입점을 갖는다. `src-tauri/tauri.android.conf.json`은 `externalBin`을 비운다. §12의 기존 Android APK 빌드 기록은 실기기 성공 증거로 취급하지 않는다. |
| 2026-12-10 | R3-2는 Android 외 600px 이하 화면에서도 모바일 화면을 제공한다 | §2의 모바일 미구현 기준 이후 `src/features/mobile/mobileInput.ts:5-7`은 Android 또는 폭 600px 이하를 모바일로 판정하지만, 대조 당시 `src/app/App.tsx:64`는 Android만 모바일 화면으로 연결했다. §6.2에 따라 폭 조건을 연결하고, 좁은 데스크톱에서는 로컬 호스트도 표시한다. |
| 2026-12-10 | R3-3은 복귀 시 호스트별 재연결과 읽기 전용 재부착을 검증한다 | §2에는 모바일 수명주기 구현이 없었으나 `src/features/mobile/MobileApp.tsx:53-66`, `MobileTerminal.tsx:124-158`에 복귀 처리와 reader 재부착이 있고 `src/features/mobile/notifications.ts`는 전경 상태에서만 알린다. §6.2의 안전한 재연결을 유지하며 실제 Android 복귀는 실기기 증거로만 판단한다. |
| 2026-12-10 | R4-1은 기존 요약 모듈과 가짜 서버 시험을 검증한다 | §2의 `handoff`·`automation/writer.rs` 재사용 기준 이후 `crates/iyagi-termd/src/summary.rs:14,79,247-301`은 기존 마스킹·호출·handoff를 사용하고 호출 예산을 적용한다. §7의 읽기 전용 계약을 유지하고 실제 LLM 호출 없이 가짜 서버로 확인한다. |
| 2026-12-10 | R4-2는 호스트별 요약 화면과 스토어를 검증한다 | §2는 원본 handoff·에이전트 기록만 근거로 제시하며 현재 `src/features/summary/SummaryPanel.tsx:14-38`, `src/features/summary/summaryStore.ts`, `src/features/mobile/MobileApp.tsx:194-209`에는 데스크톱·모바일 요약 표시가 추가되어 있다. §7.2를 기준으로 호스트별 기록이 섞이지 않는지 확인한다. |
| 2026-12-10 | R5-1의 데스크톱 초안 삽입은 모든 개행·탭을 공백으로 바꾼다 | §2의 초안 원칙과 §8은 사람이 Enter를 누르기 전 실행되지 않아야 한다. 대조 당시 `src/features/terminal/sessionController.ts:5243-5255`는 끝 개행만 제거하고 `preparePaste`가 중간 개행을 CR로 바꿔 비괄호 붙여넣기에서 명령이 실행될 수 있었다. 모든 줄바꿈과 탭을 공백으로 바꿔 사람이 직접 전송하도록 한다. 데몬 요약은 PTY에 쓰지 않는다. |
| 2026-12-10 | 당시 요약 초안을 별도 입력창에서 명시적으로 전송하고 원격 복원은 reader로 시작했다 | PTY에 붙여넣은 일반 문자도 대화형 프로그램을 즉시 조작할 수 있고 자동 writer 복원이 다른 기기의 권한을 가져올 수 있음을 확인했다. 새 세션 생성은 writer, 기존 원격 세션 복원은 reader로 처리한다. 이후 초안 확인과 쓰기 사이의 경쟁이 발견되어 전용 전송은 §8처럼 차단했다. 요약 요청의 모든 문자열 마스킹과 재시작 후에도 유지되는 호출 예산을 적용한다. |
| 2026-12-11 | 호스트 재추가는 기존 앱 키의 인증 성공으로 복구하고 처음 짝짓기에만 코드를 사용한다 | 로컬 목록 제거와 원격 기기 권한 해제는 별개이며 원격 쪽의 기존 권한을 자동으로 해제하면 안전하지 않다. 먼저 로컬 입력·용량을 확인하고 같은 앱 프로세스의 목록 갱신을 직렬화한다. 새 기기의 인증 확인 실패도 기존 인증 실패 제한에 포함된다. |
| 2026-12-11 | R5 초안 전송은 PTY 쓰기 직전에 출력 순번을 확인하는 보호된 쓰기로만 한다 | 확인과 쓰기 사이 경쟁은 reader의 읽기·저널 기록과 writer의 확인을 같은 입력 울타리로 묶고 커널에 남은 출력을 `poll`로 확인해 닫았다. 쓰기 창(750 ms)을 넘기면 만료로 거절해 정체된 PTY에 늦게 들어가지 않는다. 결과 불명 외의 거절은 아무것도 쓰지 않았음을 보장하므로 클라이언트는 자동 재시도 없이 초안을 보존한다. Windows는 같은 보장이 없어 미지원으로 둔다. |
| 2026-12-11 | 미전송 초안은 터미널별 기록과 최신 편집 우선으로 저장하고, 저장 실패만 다시 시도한다 | 전체 스냅숏 덮어쓰기는 다른 창의 글을 지우거나 보낸 초안을 되살릴 수 있었다. 읽기에 실패한 뒤 나중에 읽으면 그사이의 편집이 보지 못한 저장 초안을 덮을 수 있으므로, 읽기 실패 시에는 그 실행 동안 저장하지 않고 그 사실을 알린다. 앱은 단일 인스턴스라 창 간 실시간 동기화(BroadcastChannel)는 두지 않았다. |
| 2026-12-11 | 자동 배치의 예약 셸 실행은 배치를 정한 연결의 ID를 보내고, 데몬이 요청이 도착한 연결과 대조한다 | 클라이언트의 연결 세대 확인만으로는 마지막 확인과 전송 사이의 재접속 경쟁이 남는다. 연결 ID는 연결이 끝날 때까지 바뀌지 않으므로 같은 요청 처리 안에서 대조하면 경쟁이 없다. 불일치는 확정 실패로 보고 재전송하지 않는다 |
| 2026-12-11 | control hello 거절은 인증 실패 제한에 세지 않는다. 위 '호스트 재추가' 결정의 마지막 문장을 바꾼다 | 앱이 코드를 보내기 전에 매번 인증부터 확인하므로, 이를 세면 코드를 한 번 틀릴 때마다 실패가 2회씩 쌓인다. 그래서 세 번 틀린 뒤에는 올바른 코드도 60초 동안 끊겼다. 이 거절에는 추측하는 비밀이 없다(기기 키는 transport가 증명한다). pair hello 거절과 잘못된 data token은 계속 세고, 여섯 번 틀린 기기는 그대로 차단된다. 코드 추측의 상한(코드당 5회 폐기)은 바뀌지 않는다(§9). 호스트가 `devices.json`을 쓰지 못할 때 거절되는 짝지은 기기도 더는 차단되지 않는다. 다만 그동안 거절되는 것 자체는 이전과 같다 |
| 2026-12-11 | 원격 인증 실패 기록은 창과 차단이 끝나면 지우고, 정리는 실패를 기록할 때 1분에 한 번만 한다 | 기록은 기기 키별인데 키는 공짜로 새로 만들 수 있다. 그래서 지우지 않으면 listener에 닿는 기기가 데몬 메모리를 끝없이 늘릴 수 있었다. 실패마다 전체를 훑으면 공격 접속 하나의 비용이 기록 수만큼 커지므로 1분에 한 번만 훑는다. 그래서 기록은 많아야 2분 동안 실패한 키 수로 묶이고, 차단 중인 기록은 지우지 않는다 |
| 2026-12-11 | 원격 업로드는 조각을 받아들인 길이 위치에 쓰고, 마지막 조각과 `end`를 다시 보내면 같은 답을 돌려준다 | 앱은 재시도할 수 있는 오류가 나면 같은 호출을 한 번 다시 보낸다. 저장 실패도 그런 오류(`DAEMON_UNAVAILABLE`)다. 그래서 도중에 실패한 쓰기 뒤의 재전송이 그림 파일을 깨뜨린 채 성공했고, 응답만 잃은 재전송은 다 올라간 그림의 붙여넣기를 실패시켰다. 다른 바이트로 다시 보낸 조각은 충돌로 거절한다(임무 산출물 업로드와 같은 규칙) |
| 2026-12-11 | 원격 업로드 상한을 앱 붙여넣기 상한과 같은 32 MiB로 둔다 | 앱은 붙여넣기 전에 32 MiB로만 크기를 확인하고, 넘으면 "너무 큼"을 알린다. 이 값은 로컬 저장과 같다. 원격 상한이 20 MiB라 20~32 MiB 그림은 원격 창에서만 일반 실패 알림으로 끝났다. 앱 확인을 호스트마다 다르게 하면 로컬 창에서 되는 그림을 원격 창에서 "너무 큼"이라고 하게 된다. 데몬은 조각을 바로 디스크에 쓰므로 상한을 올려도 메모리는 늘지 않는다. 데몬 시험이 앱 소스의 값과 같은지 확인한다 |
| 2026-12-11 | 요약 호출 기록의 시각이 지금보다 뒤면 지금 시각으로 당긴다 | 기록은 데몬 재시작 뒤에도 상한을 지키려고 저장한다. 그래서 시계가 뒤로 가면 그 시각이 다시 올 때까지 기록이 만료되지 않아 요약이 며칠씩 막힐 수 있었다. 지금 시각으로 당기면 그 호출은 한 시간 동안 계속 세므로 상한은 지켜지고, 막히는 시간은 많아야 한 시간이다. |
| 2026-12-12 | 휴대폰 터미널은 앱이 앞에 있는 동안 스스로 다시 붙고, 아무도 쥐고 있지 않은 입력 권한만 되찾는다 | 전에는 앱이 앞으로 돌아올 때 한 번만 다시 붙었다. 그래서 켜 둔 채 Wi-Fi와 LTE가 바뀌면 터미널이 멈춘 채 남았고, 잠깐 다른 앱에 다녀와도 매번 새로 연결하며 권한을 내려놓았다. 되찾기는 `session.take_control`에 `expected_owner: null`을 보내 데몬이 원자적으로 판정하므로 다른 기기의 권한을 빼앗지 않는다 |
| 2026-12-12 | 마지막 접속 시각을 저장하지 못해도 짝지은 기기를 받아들인다. 위 'control hello 거절' 결정의 마지막 문장을 바꾼다 | 그 시각은 화면 표시용이다. 디스크가 가득 찼다고 모든 기기의 접속을 막으면, 원격에서 그 상황을 풀 길까지 막힌다. 짝짓기·해제의 저장 실패는 그대로 오류로 답한다 |
| 2026-12-12 | 요약 파일은 원래 터미널 출력이 지워질 때 함께 지운다 | 요약은 출력에서 나온 글인데 지우는 코드가 없어, 출력의 보관 기간이 지난 뒤에도 그 내용이 남았다. 삭제에 실패하면 다음 정리 때 다시 지운다 |
| 2026-12-12 | 출력 전역 예산이 다 차도 보기 창마다 64 KiB까지는 항상 보낸다 | ack를 멈춘 창은 각자 256 KiB를 쥐고 놓지 않는다. 그런 창이 30개쯤이면 예산 8 MiB가 바닥나, ack를 바로 하는 다른 터미널의 출력까지 모두 멈췄다. 멈춘 창을 떼고 다시 붙이는 방법도 있지만, 다시 붙은 창이 계속 ack하지 않으면 예산이 또 찬다. 창마다 최소 몫을 두면 시간 제한 없이 풀린다. 리눅스 TCP도 메모리가 부족할 때 소켓마다 최솟값(`tcp_wmem`의 첫 값)까지는 항상 허용한다([tcp(7)](https://man7.org/linux/man-pages/man7/tcp.7.html)). 64 KiB는 앱이 ack를 바로 보내는 묶음 크기와 같다 |
