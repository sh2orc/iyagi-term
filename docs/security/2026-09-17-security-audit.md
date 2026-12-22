# iyagi 보안 취약점 점검 — 2026-09-17~18

다중 에이전트 보안 감사 2라운드, 수정 2라운드, 통합 검증, 회귀 수정(3차) 결과 기록.

- 1차 감사: 핵심 코드베이스의 공격 표면 8개.
- 2차 감사: 1차 크리틱이 지적한 미커버 영역(릴리스·서플라이체인, CI, SSH 원격 실행 설계, 프로세스 그룹 감시 백엔드, PTY 저널·저장소 무결성).
- 통합 검증: 클러스터별 리뷰로는 보이지 않는 연결부를 확인했다. 그 결과 보안 수정이 만든 기능 회귀를 찾아 3차에서 고쳤다.

## 방법론

- **감사**: 공격 표면별 리뷰어를 병렬로 돌렸다. 위협 모델은 네 가지다: (A1) 악성 리포지토리 콘텐츠·에이전트 출력, (A2) 변조된 에이전트 CLI 바이너리, (A3) 같은 머신의 다른 로컬 사용자·프로세스, (A4) 악성 터미널 이스케이프 시퀀스. 2차에는 (A5) 서플라이체인·CI와 (A6) 원격 호스트를 추가했다.
- **반박 검증**: 발견 건마다 독립 검증자 1~3명이 실제 코드를 대조했다(exploitability / code-accuracy / mitigation-hunt). 공격 경로에 실제로 도달할 수 있는 것만 남겼고, critical/high는 3표 다수결로 판정했다.
- **수정**: 파일 소유권이 겹치지 않는 클러스터로 나눠 병렬 수정했다. 이어 스냅샷 diff 기반 읽기 전용 리뷰를 거치고, 문제가 나오면 보수했다.
- **통합 검증**(1·2차 수정 후): 클러스터 간 연결부, 두 라운드에서 모두 고친 파일, 1차 수정이 다른 세션 편집에 덮이지 않았는지, 문서·CI 정확성을 점검했다. 중대 이슈 12건이 나왔고 그중 10건이 보안 수정이 만든 기능 회귀였다.
- **3차 회귀 수정**: 클러스터 7개로 고친 뒤, 이번에는 여러 클러스터를 묶은 공동 리뷰로 연결부와 CI 게이트(rustfmt 너비, clippy `-D warnings`, `src/generated` 변화)를 읽어서 확인했다. 차단·중대 이슈는 보수하고 재확인했다.

## 1차 감사 — 확정 13건 / 이견 1건 / 기각 7건

| # | 심각도* | 위치 | 요약 | 처리 |
|---|---|---|---|---|
| 1 | high | `workspace/git.rs:191` | `git worktree add` 때 리포지토리가 심어 둔 `post-checkout` 훅·`core.fsmonitor`가 사용자 권한으로 실행됨(임의 코드 실행). 방어는 verification 경로에만 있었음 | ✅ 수정+회귀 테스트 (3차에서 Windows 보완) |
| 2 | medium | `mission/verification_isolation.rs:17` | 검증 샌드박스가 `(allow file-read*)`로 읽기 무제한 — 에이전트가 작성한 코드가 `~/.ssh` 등 임의 사용자 파일을 읽을 수 있음 | ✅ 수정 (3차에서 회귀 수정) |
| 3 | medium | `ipc.rs:107` | Windows 네임드파이프 이름이 결정적 → 다른 로컬 사용자가 먼저 잡으면 데몬이 싱글턴 락을 쥔 좀비로 남음 | ✅ 수정(재시도 후 셧다운) |
| 4/5 | medium | `bridge/paste_image.rs:113-114` | 공유 /tmp 아래 붙여넣기 이미지 디렉터리 — 소유권 미점검, chmod 실패 무시, 파일이 0644로 생성됨 | ✅ 수정(사용자별 디렉터리, 0600 원자적 생성) |
| 6 | low | `ipc.rs:215` | 연결별 송신 큐 무제한 — 스펙 상한 128 미적용, 읽지 않는 피어가 있으면 메모리가 무한 증가 | ✅ 수정 (3차에서 데이터 연결 회귀 수정) |
| 7 | low | `agent_runtime/codex/mod.rs:1281` | 악성 app-server 출력으로 승인 요청이 무한 적립됨 | ✅ 수정 (3차에서 상한 회귀 수정) |
| 8 | low | `mission/execution.rs:823` | 파일 변경 승인이 내용에 묶이지 않음. 수락 UI에 diff가 없음 | ⏸ 보류(UX 설계 필요) |
| 9 | low | `orchestrator.rs:272` | 셸 실행이 세션 액터 기동 실패를 무시 — FAILED 워크로드에 RUNNING 회신, 고아 프로세스 | ✅ 수정 (3차에서 `mark_running` 실패 경로 추가) |
| 10 | low | `state.rs:51` | 브로드캐스트 증폭을 포함한 연결별 무제한 큐 | ✅ 수정(#6과 같은 근원) |
| 11 | low | `paths.rs:115` | 예측 가능한 /tmp 폴백 소켓 디렉터리 — 소유권 검사 전에 chmod가 실패해 기동이 영구 차단됨 | ✅ 수정 (3차에서 하드링크 미지원 파일시스템 대응) |
| 12 | low | `bridge/hooks_json.rs:415` | `~/.claude/settings.json`(토큰이 들어갈 수 있음) 재작성 임시 파일이 0644, 첫 생성도 0644로 굳음 | ✅ 수정(create_new + 0600) |
| 13 | info | `paths.rs:216` | 제어 토큰 파일 권한이 원자적으로 적용되지 않음(잠깐 0644) | ✅ 수정 |

\* 반박 검증 뒤 보정한 심각도. 기각 7건에는 Windows 드롭 인용 인젝션, OSC 52 클립보드 등이 있다(근거나 도달 가능성이 부족함). 스케줄러 `.expect` 건은 이견으로 남았다.

## 2차 감사 — 확정 20건 / 기각 2건

탐지 23건 → 중복 제거 22건 → 확정 20건(high 2 / medium 7 / low 10 / info 1). 기각 2건은 원격 스냅샷 경로 검증 부재, 사이드카 무결성이다.

### 코드·문서 수정

| # | 심각도 | 위치 | 요약 |
|---|---|---|---|
| 1 | medium | 어댑터 3종 이벤트 채널(`codex/mod.rs:688` 등) | 무제한 채널 — 출력이 많은 CLI가 데몬 힙을 고갈시킴(자식 cgroup 정책 밖) |
| 2 | medium | `mission/activity.rs:48` | 델타마다 ~1 MiB 테일 전체 재작성 + fsync, 엔티티 그래프 전체 로드 |
| 3 | medium | `mission/activity.rs:127` | 읽기 폴링마다 새 불변 아티팩트 발행, GC 없음 |
| 4 | medium | `group/macos_tree.rs:169` | 읽을 수 없는 프로세스 정체성 하나가 그룹 스캔 전체를 중단시킴 |
| 5 | low | `term-pty/journal.rs:783` | 세그먼트 삭제에 실패해도 예산을 해제해 2 GiB 상한이 무너짐 |
| 6 | low | `lib.rs:177` | 재시작 시 디스크에 있는 저널 바이트를 예산에 반영하지 않음 |
| 7 | low | `group/linux_cgroup.rs:1382` | 일괄 검증 뒤 raw PID로 시그널 — PID 재사용 시 다른 프로세스를 죽일 수 있음 |
| 8 | low | `telemetry_loop.rs:279` | 셸 PID를 정체성 없이 감시 — 재활용된 PID의 무관한 프로세스를 우선순위 강등 |
| 9 | low | `group/macos_guardian.rs:501` | Stop/Retire/Members/Sample이 같은 UID의 누구에게나 응답 — 워크로드 간 DoS |
| 10 | low | `exec/mod.rs:589` | 정지 drain 무한 루프 — blocking 스레드와 예약을 영구 점유 |
| 11 | low | `orchestrator.rs:60` | executor 필드를 무시하고 로컬에서 실행(fail-open) |
| 12 | low | `search_scan.rs:30` | CRC 전체 스캔이 바이트 예산을 우회하고 IPC 루프를 동기로 막음 |
| 13 | low/info | `scripts/docker/ubuntu-24.04/Dockerfile:12` | rustup `curl \| sh` 버전 미고정 → 1.28.2 고정 + SHA-256 검증(해시는 공식 `rustup-init.sha256`과 대조해 일치 확인) |
| 14 | low | `docs/implementation/05-remote.md` | SSH 전송 설계 — 전송 하드닝 요건 추가, host key 방침은 OPEN으로 명시 |
| 15 | docs | `README.md` / `README_KR.md` | `xattr -d com.apple.quarantine` 안내 제거(우클릭 → 열기 / 그래도 열기로 대체), 신뢰 수준을 정직하게 기술 |

### CI 정책(사용자 결정: 셸 러너는 보호 ref 전용)

- **HIGH — 셸 러너의 무신뢰 코드 실행**, **MEDIUM — cargo 캐시 오염**: `.gitlab-ci.yml`에서 셸 러너·호스트 접근 잡(windows-check, windows-pty-integration, macos-check, bundle-windows, bundle-macos, linux-cgroup)을 보호 ref 전용으로 게이팅했다. MR 파이프라인에서는 실행하지 않는다. 캐시 키는 `$CI_JOB_NAME-$CI_COMMIT_REF_SLUG-protected-$CI_COMMIT_REF_PROTECTED`다. frontend 잡에는 `tags: [linux]`를 붙였다.
- **주의: YAML 게이트는 보안 경계가 아니다.** GitLab은 브랜치 커밋의 `.gitlab-ci.yml`로 파이프라인을 만든다. 그래서 브랜치를 push할 수 있는 사람은 규칙을 지우거나 셸 러너 태그로 잡을 추가할 수 있다. YAML 게이트는 잡이 대기열에 쌓이지 않게 할 뿐이다. **실제 통제는 GitLab 서버 설정이며 다음이 필수다:**
  1. `windows`·`macos`·`cgroup-delegated` 러너를 "Protected"로 설정하고, 프로젝트 러너면 "Lock to current projects"를 켜고, "Run untagged jobs"를 끈다. MR 파이프라인이 보호 변수·러너를 쓰게 하는 프로젝트 옵션도 끈다.
  2. Settings > CI/CD > General pipelines에서 "Use separate caches for protected branches"를 켠다.
  3. `main`과 릴리스 태그를 보호 ref로 지정한다(아니면 게이팅된 잡이 실행되지 않는다).
  4. `linux` 태그 러너와 태그 없는 잡을 받는 러너는 모두 docker executor여야 한다.
- **커버리지 트레이드오프**: macOS·Windows·cgroup 플랫폼 회귀 테스트는 이제 병합 후 보호 ref에서만 돈다. 플랫폼별 보안 변경은 병합 전에 로컬에서 돌리거나, 유지관리자가 보호 ref 파이프라인을 실행해야 한다. 릴리스는 녹색 보호 파이프라인에서만 태그한다.

### 인프라 결정 필요(로드맵만 기록)

- **HIGH — 릴리스 무결성**: DMG와 SHA-256이 같은 저장소 채널에 있고, ad-hoc 서명만 있으며 공증(notarization)이 없다. Developer ID와 공증 파이프라인, 보호 ref CI 빌드, 독립 채널을 통한 해시·서명 게시가 필요하다. `releases/README.md`에 미구현 로드맵으로 기록했다.
- **MEDIUM — vendored webgl 애드온**: 재빌드 후 diff로 검증하는 CI 잡이 없다.

## 통합 검증과 3차 회귀 수정

통합 검증 결과는 차단 1건, 중대 12건, 경미 25건, 사소 16건이었다. 차단 1건(`claude_provider_routing` 필드가 추가됐는데 TS 리터럴에는 빠짐)과 중대 1건(라우팅 기능을 구현보다 먼저 광고)은 병행 세션의 Z.ai 라우팅 작업에서 나왔다. 해당 세션이 둘 다 해결했다고 확인했다. Dockerfile 해시 건은 공식 값과 일치해 문제가 아니었다. 나머지 중대 10건은 이번 보안 수정이 만든 회귀였고 3차에서 고쳤다.

| 회귀(원 수정) | 증상 | 3차 수정 |
|---|---|---|
| IPC 128개 큐 상한(1차 #6) | 데이터 연결에도 적용됨. 작은 출력 레코드가 몰리면 연결이 끊기고 재연결·재생이 반복됨 | 넘치면 끊는 동작은 제어 연결에만 적용. 데이터 연결은 `reserve_frame`(try_reserve)으로 백오프하고, 흐름 제어는 바이트 예산이 맡음. 소켓 쓰기를 close 알림과 경쟁시켜 멈춘 피어도 정리됨. `mission.changed`는 미션별로 최신 것만 전달 |
| 샌드박스 읽기 차단(1차 #2) | `<data>` 상위 디렉터리의 메타데이터 조회까지 막혀 Node·git의 realpath가 EPERM으로 실패 | 조상 디렉터리마다 `(allow file-read-metadata (literal …))`만 허용(형제 미션·토큰은 계속 차단). 자격증명 deny 목록은 prepare 때 기록한 것을 재사용해, HOME이 바뀌거나 업그레이드해도 무결성 비교가 깨지지 않음 |
| codex 승인 질문 4 KiB 상한(1차 #7) | 실제 파일 변경 승인 대부분이 자동 거절됨 | 질문 상한 128 KiB, 누적 바이트에 질문 크기 포함. wire id 4 KiB와 256건 상한은 유지 |
| 어댑터 채널 bound(2차 #1) | 소비 속도를 가정한 메모리 한도, 기존 통합 테스트 실패 | 창별 256 KiB 바이트 할당량 추가. 액터는 자기 run의 Activity만 소모(run_id·토큰 둘 다 확인), 예산 밖으로 비움. 실패 경로에서 대기 이벤트가 사라지던 문제 복원. flush 실패 시 종료 이벤트를 최대 8회 미룸. 테스트는 연속 Activity를 이어 붙여 검증 |
| 저널 예산 시드(2차 #6) | 기존 설치가 이미 상한을 넘었으면 새 세션이 전부 JOURNAL_LIMIT로 실패 | 90% 초과 시 고정·활성이 아닌 가장 오래된 저널부터 80%까지 비우는 공간 압력 경로 추가(고아 파일 우선). 해제량은 실제로 지운 디스크 바이트. 해소 불가 상태에서는 5분마다 재확인. rotate는 예약 먼저, 검색 예산은 실제 읽은 바이트로 계산 |
| gated 실행 정리 drain 기한(2차 #10) | 기한 초과 시 구성원이 살아 있는데 Exited 기록과 예약 해제 | Stopping 기록 후 소유 레코드와 함께 그룹을 고정하고 `StopStranded` 반환. 비었음이 확인되면 reconcile이 Exited 커밋, retire, 예약 해제를 수행. 정지 경로에 finalized 확인 추가. 고정 정리 중 네이티브 락을 잡은 채 플랫폼 호출하지 않음 |
| macOS 정체성 실패 무시(2차 #4) | 살아 있는데 읽을 수 없는 구성원이 있어도 그룹이 비었다고 판정 | 읽을 수 없는 구성원을 unverifiable로 세어 비어 있지 않은 것으로 판단(시그널은 보내지 않음) |

그 밖에 고친 경미 이슈는 다음과 같다.

- `launch_shell`에서 `mark_running` 실패 시 워크로드 실패 처리, 셸 kill·reap, 정체성 정리.
- 싱글턴 락이 하드링크를 지원하지 않는 파일시스템에서 create_new 방식으로 폴백.
- 비공개 임시 파일을 create_new로 생성.
- 원격 host id 규칙을 contracts 전반에 통일(UUID 강제 대신 안전 문자 1~128자).
- Windows에서 `core.hooksPath`를 데몬 실행 파일로 지정(`\dev\null\<hook>`을 누가 만들어도 무력). `workspace/verification.rs`의 중복 `-c core.hooksPath=/dev/null` 인자를 지워 이 설정이 실제로 적용되게 함.
- IPC 바인드 실패 시 셧다운이 유실되지 않도록 구독 순서 조정.
- rustfmt·clippy 차단 9건.
- 05-remote.md의 identity 경로 `%` 규칙 모순 정리(identity 경로는 `%` 거절).

## 남은 과제

2026-12-14에 1~12번을 현재 코드와 대조하고, 남아 있던 부분을 구현했다(항목별 "2026-12-14" 참고).
시험은 로컬 macOS의 픽스처·목업 provider 기준이다. 실제 Codex가 승인 대기 중에 변경 내용을 바꾸는 상황과 Windows 실행은 확인하지 않았다.

| 항목 | 상태 | 남은 것 |
|---|---|---|
| 1, 4~9 | 구현됨 | 1번의 64 KiB 초과 diff, 9번의 에이전트 배지 pid |
| 2 | 절차·점검 스크립트 작성됨, **서버에는 미적용** | 소유자가 룰셋과 `release` 환경을 만든다 |
| 3 | 서명·공증과 webgl 비교는 됨. CI 릴리스는 **작성만 됨** | 첫 실행. 그 전에 `main`의 CI가 성공해야 한다 |
| 10 | 구현됨 | Windows 실행 확인 |
| 11 | 해결 | 없음 |
| 12 | 검토 완료, 찾은 문제 수정됨 | 아래 "그대로 둔 것" |

1. **승인과 내용의 바인딩**(1차 #8): 수락 UI에 파일별 실제 diff를 보여 주고, 승인 시점 diff와 캡처 시점 blob을 대조해야 한다. UX 설계 결정이 필요하다.
   - 2026-12-14: 파일별 diff 표시는 이미 있었다(`FileChangeApproval.tsx`). 승인 질문이 보여 준 변경을 항목별로 기억해, 답하기 전에 내용이 바뀌면 "허용"을 거절로 보낸다. 적용이 끝난 항목의 변경이 보여 준 것과 다르면 작업 기록과 데몬 로그에 남긴다(`codex/approvals.rs`). 캡처 시점 blob과는 대조하지 않는다. 작업 공간 안에서는 승인 없이도 같은 파일을 더 고칠 수 있어서, 다르다고 잘못이 아니다. 최종 내용은 결과 검토와 인수에서 본다. diff가 64 KiB를 넘어 보여 주지 못한 질문은 대조할 수 없다.
2. **GitLab 서버 설정 적용**(운영 작업): 위 필수 설정 1~4. 적용 전까지 CI 셸 러너 위험은 해소되지 않는다.
   - 2026-12-14: 저장소가 GitHub로 옮겨져 GitHub 설정으로 바꿔 적었다([절차](ci-release-controls.md)). `scripts/repo-guard.mjs settings`가 읽기 전용으로 점검한다. 셀프호스티드 러너 0개, 워크플로 토큰 읽기 전용, 워크플로 파일 점검은 통과했다. **`main`과 `v*` 태그 보호, `release` 환경은 없어서 실패한다.** 룰셋 파일(`.github/rulesets/`)은 준비했고 적용은 소유자가 한다.
3. **릴리스 무결성 인프라**: Developer ID와 공증, 보호 ref 빌드, 독립 채널 해시, webgl 애드온 재빌드 diff 잡.
   - 2026-12-14: Developer ID·공증(0.1.0부터)과 webgl 재빌드 비교(`ci.yml`의 `frontend` 잡)는 이미 있었다. 보호 태그 빌드와 출처 증명은 `release.yml`로 작성했다([절차](ci-release-controls.md)). **GitHub에서 한 번도 실행하지 않았다.** 서명 스크립트는 임시 서명으로만 돌려 봤고, 실제 인증서·공증 경로와 만들어진 DMG의 마운트는 확인하지 않았다. 최근 `main` CI가 실패 상태라 릴리스 점검(`repo-guard.mjs release`)은 의도대로 거절한다.
4. 데이터 연결에 슬로우 리더 판정이 없다. 제어 연결은 살아 있는데 데이터 피어가 읽지 않으면, 제어가 끊기거나 소켓 오류가 날 때까지 데이터 연결이 남는다(메모리는 bounded).
   - 2026-12-14 해결: 피어가 120초 동안 한 바이트도 받지 않으면 그 연결을 닫는다(`ipc.rs` `PEER_STALL`). 느리더라도 계속 읽는 피어는 끊지 않는다.
5. 어댑터 이벤트 메모리는 초당 바이트 입장 제한만 있고, 대기 바이트의 절대 상한은 없다(`agent_runtime/mod.rs`의 EventStream 공유 카운터 필요). run마다 20 Hz flusher 스레드가 하나씩 뜬다. 액터는 `live.starting` 동안 이벤트를 비우지 않는다.
   - 2026-12-14 해결: 구독자가 아직 읽지 않은 양이 4 MiB를 넘으면 표시용 글자를 더 보내지 않는다(`FANOUT_QUEUED_BYTES`). 밀린 글자는 유실 표시로 바뀌고, 승인·결과 같은 이벤트는 그대로 간다. 시작 중에도 이 상한이 지켜진다. flusher 스레드는 그대로다.
6. 표시용 아티팩트에 durable GC가 없다(term-storage API 필요). 같은 창의 재발행은 dedup된다.
   - 2026-12-14 해결: 정기 정리가 하루 지난 표시용 사본의 파일을 지우고 행은 `expired`로 남긴다(`sweep_display_bodies`). 미션 증거 아티팩트는 건드리지 않는다. 같은 화면을 다시 보면 원본 기록에서 새로 만든다.
7. `session.search`가 세션마다 저널 디렉터리를 read_dir한다(한 번 나열로 묶고 대상 세션 수 상한 필요).
   - 2026-12-14 해결: 검색마다 디렉터리를 한 번만 열거한다(`segments::list_runs`). 대상 수는 파일마다 더하는 고정 비용(4 KiB)과 전체 예산(32 MiB)이 이미 묶고 있다.
8. 고정·활성 저널만으로 90%를 넘으면 새 저널을 열 수 없다. 실행 실패 대신 저하(replay 저널 없이 시작 등) 방안 검토.
   - 2026-12-14 해결: 비울 것이 없으면 세션마다 최대 1 MiB까지 예산을 넘겨 기록한다(`OVERDRAFT_BYTES`). 그것도 다 쓰면 자기 기록의 오래된 부분을 버리며 계속한다. 터미널은 열리고 멈추지 않지만, 그동안 되돌려 볼 수 있는 기록은 짧다.
9. `workload.processes`, 훅 귀속, `agent_watch`가 여전히 bare PID로 셸·에이전트를 매칭한다(OS 동작은 없음).
   - 2026-12-14 해결: 셸 pid는 셋 다 스폰 시점 신원과 대조한다. 에이전트 배지의 pid는 시작 토큰이 없어 여전히 pid만 본다(감시가 2초마다 내린다).
10. 스케줄러 `.expect` 스레드 생성 실패(이견 건), Windows 파이프 이름 난수화, `mark_running`을 액터 기동 뒤로 옮기는 순서 조정, 관리 경로 헬퍼 reap 일관화.
   - 2026-12-14 확인: 스레드 생성 실패는 이미 대기열로 되돌린다(`restore_after_spawn_failure`).
   - 2026-12-14 구현: Windows 파이프 이름에 기동마다 64비트 난수를 붙이고, 다른 프로세스는 `runtime/endpoint`에 적힌 이름을 읽는다(`paths.rs`, `hook.rs`). 셸도 세션 액터가 뜬 뒤에만 RUNNING으로 기록한다(`commit_running`). 관리 실행의 실패 경로는 모두 `kill_and_reap_child`로 헬퍼를 끝내며, 종료가 빠져 있던 "gate target send failed" 경로에도 넣었다.
   - 근거: `main_pipe_name_is_drawn_per_paths_and_not_from_the_data_dir_alone`, `send_rpc_dials_the_published_endpoint_not_a_recomputed_name`, `a_launch_whose_session_actor_never_starts_never_reaches_running` 통과. 헬퍼 reap에는 이 변경만 잡아내는 시험이 없다. 변경을 되돌려도 pty의 종료 코드가 보통 헬퍼를 거두기 때문에 시험이 통과했고, 그래서 그 시험은 넣지 않았다.
11. 사소: `StopStranded.force_errors`는 플랫폼 백엔드가 전달 실패를 로그만 남겨 0일 수 있음(문서 보정 필요). `dispatch.rs`의 executor 거절이 ordered validate보다 먼저 실행됨.
   - 2026-12-14 해결: `StopStranded`와 `terminate_owned` 문서에 오류 0건이 모든 신호의 전달을 뜻하지 않는다고 적었다. executor 거절은 요청 검증 뒤, 중복 조회와 기록 전으로 옮겼다(`orchestrator.rs` `launch_inner`). 근거: `a_remote_executor_is_refused_in_order_and_leaves_no_record` 통과.
12. 3차 감사 후보(2차 크리틱): Tauri 셸의 데몬 바이너리 해석·실행 체인, 릴리스 데몬의 테스트 탈출구, gate_listener 헬퍼 프로토콜, Z.ai 자격증명 저장·아웃바운드 흐름, 워크스페이스 내 바이너리·공유 /tmp 하네스.
   - 2026-12-14 검토하고 고친 것("되돌림 확인"은 수정을 빼면 시험이 실패하는 것까지 봤다는 뜻이다):
     - **Z.ai 게이트웨이 경로 탈출**: URL 파서가 `\`를 `/`로 읽어, 세션 토큰을 가진 프로세스가 실제 키가 실린 요청을 정해진 기본 경로 밖으로 보낼 수 있었다. 경로에 `\`가 있으면 거절한다(`gateway.rs`, `dot_segment_paths_are_refused`, 되돌림 확인).
     - **데몬 바이너리 해석**: 앱이 현재 폴더 기준 `target/debug/iyagi-termd`를, 클라이언트가 PATH의 상대 경로를 후보로 봤다. 둘 다 뺐다(`daemon_candidates_never_depend_on_the_working_directory`, `relative_path_entries_never_supply_the_daemon`. 뒤의 것만 되돌림 확인).
     - **게이트 헬퍼 프로토콜**: 읽지 않는 피어가 대상 명세 쓰기를 무한정 막을 수 있었다. 쓰기에도 시한을 걸었다(`a_peer_that_never_reads_cannot_block_the_target_write`, 되돌림 확인). Windows 게이트 파이프는 원격 클라이언트를 거절한다(실행 확인 안 함).
     - **공유 /tmp**: 미션 UI 시험의 고정 `/tmp` 스크린샷과 릴리스 절차의 고정 `/tmp` DMG 복사를 전용 폴더로 바꿨다. 저장소에 커밋된 실행 파일은 없다.
     - **테스트 탈출구**: `IYAGI_TEST_CONFIG`가 적용되면 데몬 로그에 경고를 남긴다.
   - 그대로 둔 것: `IYAGI_TEST_CONFIG`와 `IYAGI_TERMD_PATH`는 릴리스 빌드에서도 동작한다(Windows CI·벤치마크·개발 실행이 쓴다). 같은 사용자의 환경 변수는 신뢰 경계가 아니다. Z.ai 키는 암호문 옆에 복호화 키가 있어 다른 사용자와 파일 하나만의 유출만 막는다. Windows 게이트 파이프는 기본 ACL이라 다른 로컬 사용자가 먼저 읽기로 열면 그 실행이 실패할 수 있다(내용은 새지 않는다).

## 검증 상태와 병행 작업

- 2026-09 감사 당시에는 사용자 규칙(`no-auto-verification`)에 따라 빌드와 시험을 실행하지 않았다. 아래는 2026-12-14에 로컬 macOS(Rust 1.92)에서 실행한 결과다.
  - 1, 4~9번 구현 시점(14:16 소스): `cargo test --workspace` 2,965개 통과·실패 0·무시 26, clippy `-D warnings` 통과. 프런트엔드 시험 5,309개 통과(13:30 소스).
  - 2, 3, 10~12번 구현 뒤: 각 항목에 적은 시험과 `launch_resilience` 전체, `tests/repoGuard.test.ts` 5개, `tsc --noEmit`이 통과했다. 전체 시험은 (14:56 소스) 2,974개 통과, 3개 실패, 26개 무시다. 실패한 것은 `gpu_inventory`의 가짜 `nvidia-smi` 시험 2개(2초 시한 초과)와 `native_proc::tests::live_snapshot_and_usage_read_this_process`다. 같은 시험 파일을 단독으로 실행하면 각각 3번, 5번 모두 통과해 부하 때문으로 보이지만, 원인을 확정하지는 않았다. `term-pty`의 `gate_tests`는 12개 중 2개의 결과가 찍히지 않은 채 정상 종료로 끝나 위 통과 수에 빠져 있다. 원인은 시험에 있었다: `full_sequence_target_created_only_after_release`가 시험 프로세스의 스레드에서 Unix `run_target`(`exec`)을 불러, `term-fixture`가 있으면 시험 프로세스 전체가 픽스처로 바뀌었다. 함께 돌던 `second_release_is_a_protocol_error`도 그때 사라졌다. 픽스처가 없으면 앞의 시험은 건너뛴 채 통과로 표시됐다. 제품의 헬퍼는 별도 프로세스라 해당하지 않는다. 0.1.35 뒤에 이 둘과 `attach_hook_failure…`, `timeout_expiry…`의 헬퍼를 별도 프로세스로 옮기고, 픽스처가 없으면 실패하게 고쳤다. 그 뒤 더한 `config.rs`의 경고 로그 한 줄은 이 시험에 들어 있지 않고, clippy는 이 소스로 다시 실행하지 않았다. 0.1.34 릴리스 판(위 `config.rs` 포함, `gpu_inventory.rs`는 기존 구현)으로는 데몬 lib 1,015개와 `term-platform` lib 102개가 모두 통과했고, workspace clippy는 로컬 Rust 1.92에서 경고 0이었다.
  - 확인하지 않은 것: Windows·Linux 실행과 clippy, 바꾼 미션 UI 시험의 실행, GitHub에서의 `release.yml` 실행.
- 작업 중 같은 작업 트리에서 다른 Claude 세션들(Z.ai 라우팅, 미션 UX 등)이 `state.rs`, `sessions.rs`, `orchestrator.rs`, `lib.rs`, `codex/mod.rs`, term-contracts 등을 동시에 편집했다. 수정 에이전트는 부분 치환만 사용했고, 편집 범위는 세션 간 메시지로 조율했다. 병합 전 diff 검토 때 두 작업이 섞여 있음을 감안해야 한다.
- 규모: 감사 85기, 수정·리뷰 36기, 통합 검증 7기, 3차 20기. 약 150기, 1,000만 토큰 이상.

## 2026-12-21 — 자율 에이전트 쪽 구멍

위 감사는 터미널·IPC·릴리스 표면을 다뤘다. 그 뒤 들어온 자율 기능(자동 입력, 원격 페어링, 권한 검사를 끈 에이전트 실행)은 위협 모델 A1(악성 리포지토리 콘텐츠·에이전트 출력)에서 가장 큰 표면인데 감사 밖이었다. 이날 검토하고 고친 것은 다음과 같다. 모두 0.1.49에 들어갔다.

**실제 실행으로 확인한 것** (이 Mac, Claude Code 2.1.352, codex-cli 0.179.0, 임시 폴더):

- Codex `-s workspace-write`: 작업 폴더 안 쓰기는 되고 `~/.cache` 쓰기·루프백 접속·인터넷 접속은 거절된다. 파일 읽기(`~/.ssh` 목록)는 막지 않는다. `/private/tmp` 아래는 쓸 수 있다.
- Claude Code `--settings '{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}'`(bypass 플래그 없음): Bash가 승인 없이 돌고, 홈 폴더 쓰기·`~/.ssh` 목록·인터넷 접속은 거절된다. `"network":{"allowLocalBinding":true}}`를 더하면 로컬 포트는 열리고 인터넷은 계속 막힌다. 앱이 넣는 `--permission-mode acceptEdits`는 이 실행에 포함하지 않았다.
- 확인하지 않은 것: 대화형(TUI) 세션, Windows·Linux, 샌드박스 우회 시도.

| 항목 | 상태 | 위치 |
|---|---|---|
| 자율 권한으로 띄운 Claude Code·Codex를 CLI 자체 샌드박스 안에서 | 구현. macOS에서만 기본 켬, 설정에서 끄면 옛 플래그 | `src/features/workloads/autonomy.ts`, `preferences.ts`(`claudeSandbox`·`codexSandbox`·`codexSandboxNetwork`) |
| `ccd`·`ccg`·`ccm` | 구현. macOS는 같은 샌드박스 플래그, `IYAGI_NO_SANDBOX=1`이면 옛 동작. PowerShell은 그대로 | `term-integrations/src/shell_profiles.rs` |
| "모든 터미널"을 겨눈 AI 작성 규칙 | 구현. 보호 모드로만 저장된다 | `automationForm.ts`, `AutomationPage.tsx` |
| Claude `PreToolUse` 거절 규칙 | 구현. 자격 증명 저장소 접근, Keychain 읽기, `sudo`·`doas`, 디스크 초기화·종료, 다운로드를 셸에 바로 넘기는 명령, `rm -rf /` | `term-integrations/src/tool_policy.rs`, `iyagi-termd/src/hook.rs`, `claude_hooks.rs` |
| 입력 출처 기록 | 구현. `session.input`을 분 단위로 출처(이 컴퓨터의 사람·페어링된 기기)와 횟수·바이트만 저장하고 30일 뒤 지운다. 본문은 저장하지 않는다. 읽는 수단은 0.1.49에는 없었고 바로 뒤에 붙였다(아래) | `iyagi-termd/src/ipc/input_ledger.rs`, `term-storage/migrations/0016_input_sources.sql` |
| 페어링된 기기가 자동 입력 규칙을 만들거나 고치는 것 | 막음 | `ipc.rs` `method_allowed_for_origin` |
| 평문 `http://` AI 주소 | 루프백만 허용 | `term-contracts/src/automation.rs`, `automationSpec.ts` |
| 파일 권한 | `data/journals`·`data/missions*`·`logs` 0700, 저널 세그먼트·DB와 `-wal`·`-shm` 0600 | `paths.rs`, `journal.rs`, `storage.rs`, `main.rs` |
| Kimi·Z.ai HTTP 클라이언트의 리다이렉트 | 따라가지 않음 | `kimi.rs`, `subscriptions.rs` |
| 훅 알림 제목·본문의 제어·양방향 문자 | 거절 | `term-contracts/src/intervention.rs` |
| `unsafe` 금지, 거절 명령 표 6개 규칙, RPC 프레임·링크·초대장 속성 시험 | 추가 | 각 크레이트 |

**데몬 쪽 자동 입력 차단은 넣지 않았다.** AI가 쓴 글이 맨 셸에 닿으면 검토로 보내는 판정을 `automation/mod.rs`에 넣었다가 되돌렸다. `tests/automation.rs`의 통합 시험 12개가 맨 셸에 AI 글을 바로 쓰는 동작에 의존하고, "모든 터미널"을 고른 AI 규칙은 사용자의 명시적 선택이기도 하다. 대신 폼에서 그 조합을 보호 모드로만 저장하게 했다. API로 직접 만든 규칙과 예전에 저장된 규칙은 예전 동작을 유지한다.

**0.1.49 뒤, 아직 커밋 전:** 외부 전송 전 가리기(`automation/writer.rs`)를 넓혔다. 알려진 접두사가 없어 새어 나가던 것 — `pass`로 끝나는 이름의 값, `key`로 끝나는 이름의 토큰 꼴 값(`AWS_SECRET_ACCESS_KEY=`·`AccountKey=`·`?key=`; `=`이거나 따옴표가 붙은 `:`일 때만이라 `primary_key=id`·`HTTP://Name:pass@host`은 그대로다), 슬랙·디스코드 웹훅 주소. 시험 `generic_key_names_and_webhook_addresses_are_masked`. `.netrc` 형식의 줄(`machine … password 값`)도 가린다.

**0.1.49 뒤, 아직 커밋 전(이어서):**

- **입력 출처 기록을 읽는 수단.** `remote.input_sources {since_ms?}`는 출처별 횟수·바이트·첫 분·마지막 분을 돌려준다(`since_ms`가 없으면 최근 30일). `remote.*`는 로컬 연결 전용이라 페어링된 기기는 부를 수 없다. 보고를 내기 직전에 세고 있던 분까지 써서, 방금 입력한 것도 보인다. 설정 → 호스트 패널의 "입력 기록"이 이를 보여 준다(`hosts/InputHistory.tsx`).
- **`IYAGI_DAEMON_BIN`이 상대 경로면 쓰지 않는다.** `ccd`·`ccg`·`ccm`이 지금 폴더에 놓인 프로그램을 실행할 수 있었다.

Rust 1.98으로 데몬 lib 1,273개, 통합 `input_sources`·`automation` 69개·`summary`가 통과하고 clippy `-D warnings`를 통과했다. 프런트엔드는 관련 vitest 43개 파일과 `tsc --noEmit`을 통과했다. 실제 앱에서 입력 기록이 어떻게 보이는지는 확인하지 않았다.

**남은 것:** FULL ACCESS 규칙이 보안 질문에 자동으로 답하는 것, 로컬 게이트웨이를 정책 지점으로 쓰는 것, GitHub의 룰셋·`release` 환경·Dependabot 보안 알림 켜기(소유자만 가능).
