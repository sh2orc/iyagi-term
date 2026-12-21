# 자원 거버넌스 개선 계획 (실행 지시서)

작성일: 2026-10-10. 이 문서는 실행 담당 모델이 **순서대로** 따라 하는 지시서다.
각 작업은 "바꿀 파일 → 바꿀 내용 → 시험 → 완료 기준" 순서로 적는다. 판단이 필요한
곳은 문서가 이미 정해 두었다. 문서에 없는 판단이 필요하면 멈추고 사람에게 묻는다.

## 0. 작업 규칙 (모든 작업 공통)

- 한 번에 한 작업만 한다. 작업 하나가 끝나면(완료 기준 통과) 그 작업만 커밋하고 다음으로 간다.
- 문서에 적힌 파일 외에는 고치지 않는다. 시험이 깨져서 다른 파일을 고쳐야 하면 멈추고 묻는다.
- 줄 번호는 2026-10-10 기준이다. 어긋나면 `grep -n`으로 그 식별자를 찾아 간다.
- Rust 검증(해당 작업마다 실행):
  ```sh
  cargo fmt --all
  cargo clippy -p <crate> --all-targets --locked -- -D warnings
  cargo test -p <crate> --locked
  ```
- TypeScript 검증:
  ```sh
  npm run typecheck
  npx vitest run <바꾼 시험 파일>
  npm run test:unit          # 작업 끝에 한 번
  ```
- 커밋 메시지는 영어 한 줄 제목 + 빈 줄 + 2~5줄 본문. 작성자는 `sh2orc <sh2orc@gmail.com>`.
  `Co-Authored-By` 같은 attribution 줄은 넣지 않는다.
- 주석은 주변 코드처럼 한국어로 쓴다. 기존 주석의 톤·밀도를 따른다.
- 새 상수는 파일 상단 기존 상수 옆에 `pub const`/`const`로 두고 한 줄 주석을 단다.

## 1. 배경 (왜 바꾸는가)

현재 동작과 문제는 다음과 같다. 작업마다 "무엇이 왜 잘못인지"는 여기서 찾는다.

| 기능 | 현재 | 문제 |
|---|---|---|
| 자원 가드 (`crates/iyagi-termd/src/guard.rs`) | 포커스 없는 워크로드가 **6코어 또는 4GiB를 20초** 넘기면 프로세스 트리 전체를 SIGSTOP. `auto_resume` 기본 꺼짐 | CPU를 많이 쓰는 건 빌드·테스트의 정상 동작이다. 얼리면 에이전트의 API 호출까지 끊긴다. CPU 경합은 "양보(우선순위 낮춤)"로 다뤄야 한다 |
| 호스트 메모리 CRITICAL 정지 (같은 파일) | 가용 <10% 또는 <1GiB면 3초마다 RSS 최대 하나씩 SIGSTOP | 메모리가 회복돼도 **아무도 자동 재개되지 않는다**(포커스·수동·10분 규칙뿐). 위기가 지나면 백그라운드 전부가 얼어 있다 |
| 압력 완화 (`crates/iyagi-termd/src/relief.rs`) | CPU 압력 WARNING(85%)에서 포커스 없는 워크로드 **전부**를 한꺼번에 background 등급으로 | 이미 유휴인 에이전트까지 내린다. 개별 워크로드의 CPU 독점에는 반응하지 않는다 |
| 보호 표시(`protected`) | relief만 본다 | guard는 무시하고 얼린다 |
| 재시작 자동 일괄 재개 (`src/features/terminal/sessionController.ts`) | 이어서 열 pane 전부를 동시에 실행 | 에이전트 6개면 Node 프로세스 6개가 동시에 뜬다. admission을 거치지 않는다 |
| 기본값 파일 (`crates/term-contracts/src/defaults.rs`) | `docs/implementation/defaults.json`을 **빌드 시점의 저장소 절대 경로**에서 런타임에 읽는다 | 설치한 PC에는 그 파일이 없어 `config.rs`의 fallback(문서와 다른 임계값: CRITICAL 5%/512MiB, WARNING 12%, 회복 18%)으로 돈다 |

원칙:
- **CPU 경합 → 우선순위로 나눠 쓴다.** 얼리지 않는다.
- **RAM 경합 → 단계적으로 얼리고, 회복되면 자동으로 되살린다.** 보고 있는 pane은 끝까지 제외.
- 사용자가 `protect`로 표시한 워크로드는 자동 양보·자동 정지 모두에서 제외한다.

## 2. 1단계 작업 (이 문서의 본문)

순서대로 한다. T1 → T2 → T3 → T4 → T5 → T6.

---

### T1. 기본값 JSON을 바이너리에 내장한다

**바꿀 파일**
- `crates/term-contracts/src/defaults.rs`
- `crates/iyagi-termd/src/config.rs`

**바꿀 내용**

1. `crates/term-contracts/src/defaults.rs`의 `spec_defaults_path`(162줄 근처)와
   `load_spec_defaults`(169줄 근처)를 다음으로 바꾼다. `spec_defaults_path`를 쓰는 곳이
   있으면(`grep -rn spec_defaults_path crates`) 남겨 두되, `load_spec_defaults`는 파일을
   읽지 않는다.

   ```rust
   /// `docs/implementation/defaults.json` 원문. 빌드에 내장해 설치한 PC에서도
   /// 저장소와 같은 값으로 돈다(예전에는 빌드 시점 경로를 런타임에 읽어
   /// 저장소 밖에서는 fallback 값이 쓰였다).
   pub const SPEC_DEFAULTS_JSON: &str = include_str!("../../../docs/implementation/defaults.json");

   pub fn load_spec_defaults() -> Option<Defaults> {
       serde_json::from_str(SPEC_DEFAULTS_JSON).ok()
   }
   ```

   `include_str!` 경로는 `crates/term-contracts/src/` 기준이다. 경로가 틀리면 컴파일
   오류가 난다 — 그러면 `ls docs/implementation/defaults.json`으로 위치를 확인해 고친다.

2. `crates/iyagi-termd/src/config.rs` 98~99줄의
   `defaults::load_spec_defaults().or_else(spec_defaults_fallback)`에서
   `.or_else(spec_defaults_fallback)`를 지운다. 그 결과 `spec_defaults_fallback`(347줄 근처)을
   아무도 쓰지 않으면 함수와 그 안의 JSON 문자열, 그리고 둘을 비교하던 시험
   (404~427줄 근처, `spec_defaults_fallback`을 부르는 `#[test]`)을 모두 지운다.
   `load_spec_defaults()`가 `None`이면 지금처럼 그 다음 처리(에러 또는 expect)를 유지한다.

**시험**
```sh
cargo test -p term-contracts --locked
cargo test -p iyagi-termd --locked config
cargo clippy -p term-contracts -p iyagi-termd --all-targets --locked -- -D warnings
```
dead code 경고가 나오면 그 함수를 지운다(`#[allow]`로 덮지 않는다).

**완료 기준**
- `grep -rn "spec_defaults_fallback" crates`가 아무것도 찾지 않는다.
- 저장소 밖(예: `/tmp`)에서 데몬 바이너리를 실행해도 같은 임계값을 쓴다. 확인 방법:
  `cargo build -p iyagi-termd` 후 `cd /tmp && <target/debug/iyagi-termd 경로> --help`가 뜨면 된다
  (값 자체는 단위 시험이 보증한다).

**커밋 제목**: `Embed defaults.json in the binary; drop the config fallback`

---

### T2. CPU 초과는 얼리지 않고 양보시킨다

가드의 "CPU 한도 초과 → SIGSTOP"을 없애고, 그 한도를 넘긴 워크로드를 압력 완화가
"양보(background 등급)"시키게 바꾼다. 호스트 CPU 압력이 NORMAL이어도 적용한다.

**바꿀 파일**
- `crates/iyagi-termd/src/guard.rs`
- `crates/iyagi-termd/src/relief.rs`
- `crates/iyagi-termd/src/telemetry_loop.rs`

#### T2-a. guard.rs: CPU 사유 자동 정지 제거

`GuardController::plan`(137줄 근처)에서:

```rust
// 바꾸기 전
let over_cpu = workload.cpu_cores.is_some_and(|c| c > cpu_limit);
let over_rss = workload.resident_bytes.is_some_and(|r| r > rss_limit);
let over = over_cpu || over_rss;
let reason = if over_rss { GuardReason::MemoryLimit } else { GuardReason::CpuLimit };
```
```rust
// 바꾼 뒤 — CPU 초과는 정지 사유가 아니다(완화가 양보로 다룬다, T2-b).
// 메모리 초과도 호스트가 NORMAL이면 얼리지 않는다: 호스트에 여유가 있는데
// 큰 워크로드 하나를 얼려 봐야 얻는 게 없고, SIGSTOP은 RSS를 줄이지도 않는다.
let over = mem_level != PressureLevel::Normal
    && workload.resident_bytes.is_some_and(|r| r > rss_limit);
let reason = GuardReason::MemoryLimit;
```

- `cpu_limit` 변수가 쓰이지 않게 되면 지운다. `LiveUsage.cpu_cores` 필드는 **남긴다**
  (telemetry_loop가 T2-c에서 같은 값으로 양보 판정을 만든다).
- `GuardReason::CpuLimit` variant는 계약(`term-contracts`)에 있으므로 지우지 않는다.
  자동 경로에서 더는 만들지 않을 뿐이다.
- 같은 파일 시험 모듈(400줄 이후)에서 `GuardReason::CpuLimit`을 기대하는 시험(775줄 근처)을
  찾아 "CPU만 초과하면 정지하지 않는다"로 바꾼다:
  ```rust
  #[test]
  fn cpu_over_limit_alone_never_suspends() {
      // cpu_cores 8.0, resident 100MiB, sustain 20s를 훨씬 넘긴 뒤에도 ops가 비어야 한다.
      // mem_level은 Normal·Warning 둘 다 돌려 본다.
  }
  ```
- 시험 하나를 더 추가한다: `rss_over_limit_suspends_only_when_host_not_normal`
  — 같은 입력(RSS 5GiB 지속)으로 `mem_level = Normal`이면 ops 없음,
  `mem_level = Warning`이면 20초 뒤 `Suspend { reason: MemoryLimit }`.
- `plan`을 부르는 시험 22곳의 인자는 바뀌지 않는다(시그니처 유지).

#### T2-b. relief.rs: "CPU 독점" 워크로드 양보

`ReliefController::plan`(150줄 근처)의 시그니처에 인자 두 개를 추가한다:

```rust
pub fn plan(
    &mut self,
    now_ms: u64,
    cpu_level: PressureLevel,
    focused: &[SessionId],
    live: &[LiveWorkload],
    capability_supported: bool,
    /// 이 틱에 가드 정책의 `cpu_cores_limit`을 넘긴 워크로드(telemetry_loop가 계산).
    cpu_over: &[WorkloadId],
    /// 그 초과가 이만큼 이어져야 "독점"으로 본다(가드 정책의 `sustain_ms`).
    cpu_sustain_ms: u64,
) -> Vec<ReliefOp>
```

`Record`(68줄 근처)에 필드를 추가한다:
```rust
/// `cpu_cores_limit` 초과가 시작된 시각. 초과가 끊기면 None.
cpu_over_since_ms: Option<u64>,
```

`plan` 본문에서, 기존 1) 포커스 복원 단계 **앞에** 다음을 한다:

```rust
// 0) CPU 독점 추적: 이 틱에 한도를 넘긴 워크로드는 시작 시각을 기억하고,
//    넘기지 않은 워크로드는 지운다. 포커스된 세션은 세지 않는다(보고 있는
//    pane은 느리게 두지 않는다).
let over_now: HashSet<&str> = cpu_over.iter().map(WorkloadId::as_str).collect();
for workload in &ordered {
    let record = self.records.entry(workload.workload_id.clone()).or_default();
    if over_now.contains(workload.workload_id.as_str())
        && !focused.contains(workload.session_id.as_str())
    {
        record.cpu_over_since_ms.get_or_insert(now_ms);
    } else {
        record.cpu_over_since_ms = None;
    }
}
let hot = |record: &Record| {
    record.cpu_over_since_ms.is_some_and(|since| now_ms.saturating_sub(since) >= cpu_sustain_ms.max(1))
};
```

주의: `ordered`는 지금 `focused` 집합을 만든 **뒤에** 만들어진다. 위 코드는 `focused`와
`ordered`가 모두 있는 위치(기존 "1)" 루프 바로 앞)에 넣는다. `or_default()`를 쓰려면
`Record: Default`여야 한다 — 이미 `#[derive(Default)]`다.

그다음 규칙을 넣는다:

- **독점 양보(모든 압력 단계에서):** 기존 2) NORMAL 분기 **앞에**, 다음 루프를 추가한다.
  ```rust
  // 0-1) CPU 독점 워크로드는 호스트 압력과 무관하게 양보시킨다. 수동·보호·
  //      미지원·이미 양보된 것은 건너뛴다(부분 양보는 다시 시도).
  if capability_supported && self.policy.auto_yield {
      for workload in &ordered {
          if workload.state != WorkloadState::Running
              || planned.contains(workload.workload_id.as_str())
              || focused.contains(workload.session_id.as_str())
          {
              continue;
          }
          let Some(record) = self.records.get(&workload.workload_id) else { continue };
          if !hot(record) || record.protected() || record.unsupported || record.manual_yield {
              continue;
          }
          let apply = match &record.relief {
              ReliefState::None => true,
              ReliefState::Yielded { partial, .. } => *partial,
          };
          if apply {
              ops.push(ReliefOp::Yield { workload_id: workload.workload_id.clone() });
          }
      }
  }
  ```
  이 루프 뒤에 `planned`를 다시 계산한다(새로 넣은 Yield가 뒤 단계에서 중복되지 않게).
  `planned`가 `HashSet<String>`이므로 `ops`에서 다시 만든다.

- **NORMAL 복원 단계(기존 2))에서 독점 중인 워크로드는 복원 후보에서 뺀다:**
  `filter_map` 안에서 `record`를 얻은 뒤 `if hot(record) { return None; }`를 넣는다.
  초과가 끝나면 `cpu_over_since_ms`가 None이 되어 다음 릴리스 간격(3초)에 보통 자동
  양보처럼 복원된다 — 별도 복원 코드는 필요 없다.

- 기존 3) WARNING/CRITICAL 전체 양보는 그대로 둔다.

시험(`relief.rs` 421줄 이후 모듈): `plan`을 부르는 36곳에 `&[]`, `20_000`을 덧붙인다.
반복을 줄이려면 시험 모듈에 helper를 둔다:
```rust
fn plan_no_hog(c: &mut ReliefController, now: u64, level: PressureLevel,
               focused: &[SessionId], live: &[LiveWorkload], supported: bool) -> Vec<ReliefOp> {
    c.plan(now, level, focused, live, supported, &[], 20_000)
}
```
그리고 새 시험 5개를 추가한다(이름 그대로 만든다):
1. `cpu_hog_is_yielded_at_normal_after_sustain` — NORMAL, 워크로드 하나를 `cpu_over`에 넣고
   t=0, t=19_999에는 ops 없음, t=20_000에 `Yield`.
2. `cpu_hog_focused_is_never_yielded` — 같은 조건에 세션이 focused면 영원히 ops 없음.
3. `cpu_hog_protected_or_manual_is_skipped` — `manual(.., Protect)` 후에는 ops 없음.
4. `cpu_hog_restores_after_over_ends` — 양보된 뒤 `cpu_over`를 비우고 NORMAL로 3초 지나면
   `Restore`가 나온다. 비우기 전에는 3초가 지나도 `Restore`가 나오지 않는다.
5. `cpu_hog_gap_resets_sustain` — t=0 over, t=10_000 over 아님, t=10_001부터 다시 over →
   t=30_000에야 `Yield`.

#### T2-c. telemetry_loop.rs: 초과 집합 계산해 넘기기

`run_relief`(100줄 근처)를 다음처럼 바꾼다. `run_guard`(136줄 근처)에서 `usage_cache`를
복제하는 코드를 그대로 가져온다.

```rust
fn run_relief(state: &Arc<DaemonState>, now: u64, cpu_level: PressureLevel) {
    let live = state.live_workloads_for_relief();
    let focused = state.focused_session_ids();
    let supported = state.scheduling_yield_supported;
    // 가드 정책의 CPU 한도를 넘긴 워크로드 — 정지 대신 양보 대상이다(T2).
    let (cpu_limit, sustain_ms) = {
        let guard = state.guard.lock().unwrap_or_else(|p| p.into_inner());
        let policy = guard.policy();
        (f64::from(policy.cpu_cores_limit.max(1)), policy.sustain_ms.get())
    };
    let usage = state.usage_cache.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let cpu_over: Vec<WorkloadId> = live
        .iter()
        .filter(|w| {
            usage.get(&w.workload_id).is_some_and(|u| {
                matches!(u.cpu_cores.quality, MetricQuality::Measured | MetricQuality::Estimated)
                    && u.cpu_cores.value.is_some_and(|c| c > cpu_limit)
            })
        })
        .map(|w| w.workload_id.clone())
        .collect();
    let ops = {
        let mut relief = state.relief.lock().unwrap_or_else(|p| p.into_inner());
        relief.plan(now, cpu_level, &focused, &live, supported, &cpu_over, sustain_ms)
    };
    // ... 이하 기존과 같음
}
```

- `GuardController`에 `pub fn policy(&self) -> &GuardPolicy`가 없으면 추가한다
  (`guard.rs` `impl GuardController` 안, `new` 아래).
- 락 순서: `guard` 락을 잡고 **풀고 나서** `relief` 락을 잡는다(위 코드가 그렇게 돼 있다).
  두 락을 동시에 쥐지 않는다 — 기존 주석의 교착 규칙이다.
- `MetricQuality` 경로는 `run_guard`가 쓰는 것과 같다(`term_contracts::metrics::MetricQuality`).

**시험**
```sh
cargo test -p iyagi-termd --locked guard
cargo test -p iyagi-termd --locked relief
cargo test -p iyagi-termd --locked            # tests/guard.rs, tests/relief.rs 통합 시험 포함
cargo clippy -p iyagi-termd --all-targets --locked -- -D warnings
```

**완료 기준**
- 위 시험 전부 통과. `guard.rs`에서 `GuardReason::CpuLimit`을 만드는 코드가 시험 밖에 없다
  (`grep -n "GuardReason::CpuLimit" crates/iyagi-termd/src/guard.rs` 결과가 시험 모듈 안뿐).
- 새 시험 7개(가드 2 + 완화 5)가 있다.

**커밋 제목**: `Resource guard: yield CPU hogs instead of freezing them`

---

### T3. 메모리가 회복되면 얼린 워크로드를 자동으로 되살린다

**바꿀 파일**: `crates/iyagi-termd/src/guard.rs`

**바꿀 내용**

1. `GuardController`(95줄 근처)에 필드를 추가한다:
   ```rust
   /// 마지막 메모리 회복 재개 시각(3초에 하나 — 한꺼번에 풀면 RSS가 한 번에
   /// 돌아와 다시 CRITICAL로 떨어진다).
   last_pressure_resume_ms: Option<u64>,
   ```
   `new`에서 `None`으로 초기화한다.

2. `plan`의 끝, 기존 "호스트 메모리 CRITICAL" 블록 **뒤에** 추가한다:
   ```rust
   // 호스트 메모리 NORMAL: 메모리 사유(호스트 압력·개별 한도)로 자동 정지된
   // 워크로드를 3초에 하나씩, 가장 나중에 얼린 것부터 되살린다. 가장 먼저
   // 얼린 것이 RSS가 가장 크므로 역순이 재악화 위험이 작다. 수동 정지는 손대지
   // 않는다. 포커스 재개는 위 루프가 이미 처리했다(planned에 있으면 건너뛴다).
   if mem_level == PressureLevel::Normal && self.policy.auto_suspend {
       let due = self
           .last_pressure_resume_ms
           .is_none_or(|last| now_ms.saturating_sub(last) >= 3_000);
       if due {
           let planned: HashSet<&str> = ops.iter().map(|op| op.workload_id().as_str()).collect();
           let target = ordered
               .iter()
               .filter(|w| !planned.contains(w.workload_id.as_str()))
               .filter_map(|w| {
                   let record = self.records.get(&w.workload_id)?;
                   if record.unsupported || now_ms < record.resume_retry_after_ms.unwrap_or(0) {
                       return None;
                   }
                   match &record.state {
                       GuardState::Suspended { since_ms, manual: false, reason, .. }
                           if matches!(reason, GuardReason::HostMemoryPressure | GuardReason::MemoryLimit) =>
                       {
                           Some((since_ms.get(), w.workload_id.clone()))
                       }
                       _ => None,
                   }
               })
               .max_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.as_str().cmp(b.1.as_str())));
           if let Some((_, id)) = target {
               self.last_pressure_resume_ms = Some(now_ms);
               if let Some(record) = self.records.get_mut(&id) {
                   record.resume_retry_after_ms = Some(now_ms + RESUME_RETRY_BACKOFF_MS);
               }
               ops.push(GuardOp::Resume { workload_id: id });
           }
       }
   }
   ```
   `since_ms`의 타입이 `U64String`이 아니라 `u64`면 `.get()`을 뺀다(기존 코드
   `since_ms.get()` 사용 여부를 230줄 근처에서 확인한다).

3. 이 블록이 `MemoryLimit` 정지를 되살려도 진동하지 않는 이유: T2-a에서 NORMAL일 때는
   `over_rss`가 거짓이라 다시 얼리지 않는다. T2가 먼저 끝나 있어야 한다.

**시험**(같은 파일 시험 모듈)
1. `memory_recovery_resumes_one_every_3s_newest_first` — 워크로드 3개를 CRITICAL에서
   t=0, 3_000, 6_000에 얼린 뒤(`HostMemoryPressure`, 기존 경로로 만든다), NORMAL로
   t=10_000: `Resume`가 **하나**, 대상은 t=6_000에 얼린 것. t=12_000: 없음. t=13_000: 다음 하나.
2. `memory_recovery_skips_manual_suspensions` — `manual(.., Suspend)`로 얼린 것은 NORMAL에서도
   `Resume`가 나오지 않는다.
3. `memory_recovery_does_nothing_at_warning` — WARNING에서는 `Resume`가 나오지 않는다.
4. `memory_recovery_respects_resume_backoff` — 재개가 실패로 기록된(`record`에 실패 outcome)
   워크로드는 10초 안에 다시 `Resume`가 나오지 않는다. 기존 시험 중 백오프를 다루는 것을
   그대로 본떠 만든다.

```sh
cargo test -p iyagi-termd --locked guard
cargo clippy -p iyagi-termd --all-targets --locked -- -D warnings
```

**완료 기준**: 시험 4개 추가·통과. 기존 "포커스하면 재개" 시험이 그대로 통과.

**커밋 제목**: `Resource guard: resume memory-suspended workloads once the host recovers`

---

### T4. guard가 `protected` 표시를 존중한다

**바꿀 파일**
- `crates/iyagi-termd/src/relief.rs` — 조회 API 추가
- `crates/iyagi-termd/src/guard.rs` — `LiveUsage`에 필드, 두 정지 규칙에서 제외
- `crates/iyagi-termd/src/telemetry_loop.rs` — 값 채우기

**바꿀 내용**

1. `relief.rs` `impl ReliefController`에 추가(142줄 `is_unsupported` 옆):
   ```rust
   /// 사용자가 보호한 워크로드인가(sticky 또는 압력 중 수동 복원). 가드가
   /// 자동 정지 대상에서 빼는 데 쓴다.
   pub fn is_protected(&self, workload_id: &WorkloadId) -> bool {
       self.records.get(workload_id).is_some_and(|record| record.protected())
   }
   ```
2. `guard.rs` `LiveUsage`에 `pub protected: bool,`을 추가하고 주석
   `/// 완화 쪽 보호 표시 — 자동 정지(개별 한도·호스트 압력) 대상에서 뺀다.`를 단다.
   `plan`에서:
   - 개별 한도 분기: `if over {` → `if over && !workload.protected {`. (`else` 분기는 그대로
     — 보호된 워크로드는 `over_since_ms`가 쌓이지 않게 `else`에서 None이 된다.)
   - CRITICAL 희생 선택: `.filter(|w| !focused.contains(..))` 뒤에 `.filter(|w| !w.protected)`.
   - T3의 회복 재개는 보호 여부와 무관(재개는 이로운 조작).
   - 시험 모듈의 `LiveUsage { .. }` 생성 22곳에 `protected: false`를 넣는다. 생성 helper가
     있으면 helper만 고친다.
3. `telemetry_loop.rs` `run_guard`에서 `LiveUsage`를 만들 때:
   ```rust
   let protected_ids: HashSet<WorkloadId> = {
       let relief = state.relief.lock().unwrap_or_else(|p| p.into_inner());
       live_ids.iter().filter(|id| relief.is_protected(id)).cloned().collect()
   };
   ```
   식으로 `relief` 락을 **먼저 잡고 풀고 나서** `guard` 락을 잡는다. `LiveUsage`에
   `protected: protected_ids.contains(&w.workload_id)`를 채운다. (`live_ids`는
   `live_workloads_for_relief()` 결과에서 id만 모은 것.)

**시험**(guard.rs 시험 모듈)
1. `protected_workload_is_never_auto_suspended` — RSS 5GiB, WARNING, 60초 지나도 ops 없음.
2. `protected_workload_is_skipped_as_pressure_victim` — CRITICAL, 보호된 것이 RSS 최대여도
   두 번째로 큰 것이 희생된다.

**완료 기준**: 시험 2개 추가·통과, `cargo test -p iyagi-termd --locked` 전체 통과.

**커밋 제목**: `Resource guard: honor the protect flag`

---

### T5. 재시작 자동 일괄 재개에 시차를 둔다

**바꿀 파일**
- `src/features/terminal/sessionController.ts` — `resumeRestoredAgents`(2302줄 근처)
- `src/features/terminal/sessionControllerAgentResume.test.ts`

**바꿀 내용**

`resumeRestoredAgents`를 "동시에 최대 3개"로 바꾼다. 하나가 끝나면(성공·실패 무관) 다음을
시작한다. 시작 전 호스트 메모리 압력이 `CRITICAL`이면 풀릴 때까지(최대 30초) 기다렸다가
시작한다. 복원 나머지 작업은 이 함수를 기다리지 않는다(지금과 같이 `void`로 부른다).

```ts
/** 한 번에 띄우는 자동 재개 수. 에이전트는 기동 때 Node 로딩·대화 기록 읽기로 잠깐
 *  CPU·RAM을 많이 쓰므로 전부 동시에 띄우지 않는다. 3개면 10코어 PC에서 체감되지 않는다. */
const RESTORED_RESUME_CONCURRENCY = 3;
/** CRITICAL 메모리 압력이 풀리길 기다리는 상한. 넘기면 그냥 띄운다(영원히 안 띄우지 않는다). */
const RESTORED_RESUME_PRESSURE_WAIT_MS = 30_000;

private async resumeRestoredAgents(targets: readonly RestoredResume[]): Promise<void> {
  const seen = new Set<string>();
  const queue = targets.filter((target) => {
    const key = `${target.resume.agent}:${target.resume.agentSessionId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const worker = async (): Promise<void> => {
    for (;;) {
      const next = queue.shift();
      if (!next || this.disposed) return;
      await this.waitForMemoryHeadroom(RESTORED_RESUME_PRESSURE_WAIT_MS);
      if (this.disposed) return;
      try { await this.resumeRestoredAgent(next); } catch { /* 개별 실패는 pane에 남는다 */ }
    }
  };
  await Promise.all(Array.from({ length: RESTORED_RESUME_CONCURRENCY }, worker));
}

/** 호스트 메모리가 CRITICAL이 아닐 때까지 500ms 간격으로 기다린다(상한 있음). 샘플이
 *  아직 없으면(host null) 기다리지 않는다. */
private async waitForMemoryHeadroom(maxMs: number): Promise<void> {
  const start = Date.now();
  while (useWorkbenchStore.getState().host?.pressure === "CRITICAL") {
    if (this.disposed || Date.now() - start >= maxMs) return;
    await new Promise<void>((done) => setTimeout(done, 500));
  }
}
```

- 기존 함수의 `Promise.allSettled` 구현을 위 코드로 대체한다. `resumeRestoredAgent`는 그대로.
- `host` 필드 이름은 `useWorkbenchStore` 상태의 `host: HostSample | null`이다
  (`src/features/monitor/ResourceStrip.tsx`가 `s.host`로 읽는다). `pressure` 값은
  `"NORMAL" | "WARNING" | "CRITICAL"`.

**시험**(`sessionControllerAgentResume.test.ts`, "복원:" describe 안)

기존 시험 `이어서 열 pane이 여럿이면 서로를 기다리지 않고 한꺼번에 띄운다`는 pane 2개라
3개 한도 안이므로 그대로 통과해야 한다. 추가:
1. `자동 재개는 한 번에 3개까지만 띄우고, 하나가 끝나면 다음을 띄운다` — pane 5개(서로 다른
   `agent_session_id`), `workloadLaunch`를 "끝나지 않는 Promise"로 잡아 두고 `vi.waitFor`로
   launches가 3개가 될 때까지 기다린 뒤 `setTimeout 0` 한 번 더 지나도 **3개**인지 확인.
   그다음 잡아 둔 Promise 중 하나를 resolve(또는 reject)하면 4개가 되는지 확인. 잡아 두기는
   `holdLaunches`를 본떠 resolver 배열을 반환하는 helper를 만든다.
2. `메모리 압력이 CRITICAL이면 자동 재개를 미루고 풀리면 띄운다` — `vi.useFakeTimers()`,
   `useWorkbenchStore.setState({ host: {...sample, pressure: "CRITICAL"} })`(`host` 객체는
   `src/features/monitor/ResourceStrip.test.tsx`의 `sample()`을 복사해 만든다), 복원 후
   `advanceTimersByTimeAsync(2000)`에도 launches 0개 → `pressure: "NORMAL"`로 바꾸고
   `advanceTimersByTimeAsync(600)` → launches ≥ 1. 끝에 `vi.useRealTimers()`.

```sh
npm run typecheck
npx vitest run src/features/terminal/sessionControllerAgentResume.test.ts
```

**완료 기준**: 시험 2개 추가·통과, 파일 전체(70개 이상) 통과.

**커밋 제목**: `Stagger auto-resumed agent sessions after a restart`

---

### T6. 메모리 초과 판정을 더 빨리 한다 (CPU·메모리 sustain 분리)

메모리 급등은 20초를 기다리면 늦다(테스트 워커가 10초 안에 수 GB를 먹는다).
가드 정책에 메모리 전용 지속 시간을 두고 기본 5초로 한다. CPU 쪽 `sustain_ms`(20초)는
T2의 양보 판정이 계속 쓴다.

**바꿀 파일**
- `crates/term-contracts/src/snapshot.rs` — `GuardPolicy`(181줄 근처)
- `docs/implementation/defaults.json` — `resource_guard`
- `crates/iyagi-termd/src/config.rs` — 정책 로딩(`resource_guard` 읽는 곳, `grep -n resource_guard`)
- `crates/iyagi-termd/src/guard.rs` — `plan`의 sustain
- `src/generated/GuardPolicy.ts` — **직접 고치지 않는다.** ts-rs가 생성한다(아래 명령).
- `src/features/daemon/mockClient.ts` — 기본 정책 객체에 필드 추가

**바꿀 내용**
1. `GuardPolicy`(`snapshot.rs` 181줄 근처)에 필드를 추가한다(기존 `sustain_ms` 바로 아래).
   예전 데몬·설정 JSON에 이 키가 없어도 읽히도록 serde 기본값 함수를 둔다:
   ```rust
   /// 메모리 한도 초과를 "지속"으로 인정하는 시간(밀리초). CPU보다 짧다 —
   /// 메모리 급등은 20초를 기다리면 스왑이 먼저 온다.
   #[serde(default = "default_rss_sustain_ms")]
   pub rss_sustain_ms: U64String,
   ```
   ```rust
   fn default_rss_sustain_ms() -> U64String {
       U64String::new(5_000).expect("5 s in range")
   }
   ```
   `impl Default for GuardPolicy`에 `rss_sustain_ms: default_rss_sustain_ms(),`를 추가한다.
2. `defaults.json`의 `resource_guard`에 `"rss_sustain_ms": "5000"`을 추가한다(문자열 — 같은
   블록의 `sustain_ms` 표기를 따른다). `config.rs`에서 그 블록을 `GuardPolicy`로 옮기는
   코드가 있으면 새 필드를 같이 옮긴다.
3. `guard.rs` `plan`에서 메모리 초과 판정에 `rss_sustain_ms`를 쓴다:
   `let sustain = self.policy.rss_sustain_ms.get().max(1);` (T2 뒤에는 이 `sustain`이
   메모리에만 쓰인다.)
4. 생성 타입 갱신: `cargo test -p term-contracts --locked`가 ts-rs로 `src/generated/*.ts`를
   다시 쓴다. 실행 뒤 `git diff --stat src/generated`에 `GuardPolicy.ts`만 나와야 한다. 다른
   파일이 바뀌면 멈추고 묻는다. 커밋 전에 `npm run verify:contracts`가 통과해야 한다
   (생성 결과와 커밋이 같은지 검사한다).
5. `mockClient.ts`에서 `GuardPolicy` 객체를 만드는 곳에 `rss_sustain_ms: "5000"`을 넣는다.

**시험**
- guard.rs: 기존 메모리 초과 시험들이 20초를 가정하면 5초로 바꾸거나, 시험용 정책의
  `rss_sustain_ms`를 20_000으로 맞춰 둔다(둘 중 시험 변경이 적은 쪽).
- 새 시험 `rss_sustain_is_independent_from_cpu_sustain` — `rss_sustain_ms = 5000`,
  `sustain_ms = 20000`, WARNING, RSS 초과가 t=5000에 `Suspend`.
```sh
cargo test -p term-contracts -p iyagi-termd --locked
npm run typecheck && npm run test:unit
```

**완료 기준**: 위 통과, `src/generated/GuardPolicy.ts`에 `rss_sustain_ms` 존재.

**커밋 제목**: `Resource guard: separate memory sustain window (5 s) from CPU`

---

## 3. 2단계 작업 (설계만 확정 — 1단계 뒤에 사람이 순서를 정한다)

각 항목은 "무엇을, 어디에" 수준으로 적는다. 착수 전에 1단계처럼 세부 지시서를 쓴다.

### P2-1. 우선순위·에이전트 활동 상태를 희생 순서에 쓴다 — **완료(3.6절)**
- `crates/iyagi-termd/src/state.rs` 워크로드 entry에는 `priority: Priority`(258줄)와
  `agent: Option<AgentStatus>`(287줄, `session_status`: "busy"/"shell"/"waiting"/"idle")가 이미 있다.
- `relief::LiveWorkload`·`guard::LiveUsage`에 `priority: u8`, `agent_activity: Option<String>`을 추가하고
  `live_workloads_for_relief`(state.rs 538줄)에서 채운다.
- guard CRITICAL 희생 순서를 `(활동: idle/waiting 먼저 → 낮은 우선순위(2) 먼저 → RSS 큰 것)`으로 바꾼다.
- relief WARNING에서는 `priority == 2`와 CPU 독점만 양보하고, CRITICAL에서 전부 양보한다.
- 큐 에이징(`crates/term-core/src/queue.rs` 48줄)은 한 단계(2→1)까지만, 창은 5분으로.

### P2-2. 가드·완화 정책을 설정 화면에서 바꾸고 저장한다 — **완료(3.6절)**
- RPC `guard.set_policy`/`relief.set_policy`는 이미 있다(`src/features/daemon/client.ts` 371·379줄).
  UI가 없을 뿐이다.
- `src/features/settings/GeneralPanel.tsx` 옆에 `ResourcePanel.tsx`를 만들고 `cpu_cores_limit`,
  `rss_limit_bytes`(GiB 입력), `rss_sustain_ms`, `auto_suspend`, `auto_yield`를 둔다.
- 값은 `src/store/preferences.ts`에 저장하고, 데몬 연결 직후(`sessionController` 시작 경로)에
  다시 보낸다 — 데몬은 정책을 메모리에만 둔다.

### P2-3. macOS 프로세스 스캔을 틱당 한 번만 한다 — **완료(3.6절)**
- `crates/term-platform/src/group/macos_tree.rs` 48~60줄: `member_identities`가 호출마다 전체
  프로세스를 새로 긁고, `telemetry_loop.rs` 251·254줄이 워크로드마다 두 번 부른다.
- 틱 시작에 한 번 스냅샷을 만들어 모든 워크로드가 공유하게 바꾼다.

### P2-4. 커널 메모리 압력 신호를 쓴다 — **완료(3.5절 T7으로 앞당겨 시행)**
- `crates/term-core/src/pressure.rs` 190줄 `force_critical`은 호출처가 없다.
- macOS: `sysctl kern.memorystatus_vm_pressure_level`(1 normal, 2 warn, 4 critical)을 틱마다 읽어
  4면 `force_critical`. Linux: `/proc/pressure/memory`의 `some avg10 > 20` 또는 `full avg10 > 5`.
  Windows: `CreateMemoryResourceNotification(LowMemoryResourceNotification)`.

### P2-5. 셸 경로 에이전트 실행에 가벼운 admission을 건다 — **완료(3.6절, 시작 줄로 시행)**
- 퀵스타트·이어서 열기·수동 재개(`sessionController.resumeAgentSession`)도 T5의
  `waitForMemoryHeadroom`을 거치게 한다. 거부는 하지 않는다(대기 상한 30초).

## 3.5 1단계 완료 후 시행: 커널 압력 신호와 임계 완화 (P2-4 앞당김)

T1~T6 완료 뒤 사용자 승인으로 시행했다. 동기: 큰 RAM 호스트에서 `<10%` 비율
규칙이 압축·스왑이 잘 감당하는 상황에도 거짓 CRITICAL을 냈다 — "1GB 남았는데
새 세션이 막힌다"는 보고의 원인. 실제 위기의 1차 신호는 비율이 아니라 커널
판정이다(커널이 warn을 반환하는 동안에도 페이지 비율은 여유로울 수 있고, 그
반대도 있다).

**T7. 커널 메모리 압력 신호를 잇는다 (P2-4)**
- `crates/term-platform/src/telemetry/kernel_pressure.rs` 신설.
  `kernel_memory_critical()`: macOS는 `sysctl kern.memorystatus_vm_pressure_level`
  (1=normal, 2=warn, 4=critical; **4 이상일 때만** 위기 — warn은 흔해서 반영하면
  거짓이 늘어난다), Linux는 `/proc/pressure/memory` PSI(`some avg10 > 20` 또는
  `full avg10 > 5`), Windows는 미지원(항상 false).
- `telemetry_loop.rs`의 매 틱: tracker 갱신 뒤 커널이 위기면
  `force_critical()`로 즉시 CRITICAL. 이미 CRITICAL이면 건너뛴다 — 회복
  게이트가 쌓은 10초 창을 매 틱 리셋하면 커널이 회복돼도 풀리지 않는다.
- 읽기 실패·파싱 실패는 "모름"(행동 없음). 관측 불가는 0이 아니다.

**T8. 메모리 임계를 완화한다**
- `defaults.json`: `critical_available_percent` 10 → **0**(비율 규칙 끔),
  `warning_available_percent` 20 → **12**, `recovery_available_percent` 25 → **10**.
  `critical_available_bytes`(1 GiB)는 그대로 — CRITICAL의 절대선.
- 효과(24 GiB 호스트 기준): CRITICAL은 가용 < 1 GiB 또는 커널 위기일 때뿐.
  회복은 가용 ≥ max(10%, S=15%floor 2 GiB) 10초 지속(예전 25% = 6 GiB보다
  훨씬 덜 끈적이다). WARNING은 가용 < 12%(2.88 GiB).
- `term-platform`의 순간 분류기 `classify_pressure`와 `term-core`의
  `PressureConfig`가 어긋나지 않게 같이 맞췄다. mock 데몬(`mockClient.ts`)도
  같은 규칙(1 GiB floor + 12%)로 미러링.

## 3.6 2차 시행: 리소스 관리 전면 보강 (P2-1·2·3·5 포함)

1단계·3.5절 뒤 리소스 관리 전반을 다시 검토해 나온 개선을 모두 시행했다. 묶음은
셋이다 — 버그·안전, 비용·측정, 정책·UX. 3.5절 T7의 "이미 CRITICAL이면 커널 신호를
건너뛴다"와 "warn은 반영하지 않는다"는 아래 G1이 대체한다.

### 버그·안전

**G1. 압력 판정이 커널 신호를 1차로 쓴다** (`term-core/src/pressure.rs`
`update_with_kernel`, `term-platform/src/telemetry/kernel_pressure.rs`)
- 신호는 `KernelMemorySignal{Unknown, Normal, Warn, Critical}`. macOS는
  `kern.memorystatus_vm_pressure_level`(2·3 warn, 4 이상 critical), Linux는 PSI
  (`some avg10 > 10` warn, `some avg10 > 20` 또는 `full avg10 > 5` critical).
- critical은 즉시 CRITICAL이고 신호가 남아 있는 동안 회복하지 않는다. 예전에는
  이미 CRITICAL이면 신호를 건너뛰어, macOS의 넉넉한 "가용" 수치만 보고 10초 만에
  NORMAL로 내려갔다가 다음 틱에 다시 CRITICAL이 되며 가드가 얼렸다 풀기를 반복했다.
- warn이 10샘플 이어지면 WARNING 표본으로 친다. warn인 동안은 NORMAL로 회복하지 않는다.
- 원시 분류가 CRITICAL을 벗어난 지 10초면 CRITICAL → WARNING으로 내린다.

**G2·G4·G5·G6. 가드** (`iyagi-termd/src/guard.rs`)
- CRITICAL 희생은 "지금 늘고 있는 것"이 먼저다. 15초 창에서 최저점보다 64 MiB 이상
  늘어난 워크로드를 고른다. 그 주범이 면제 대상(보이는 세션·보호·수동 재개)이면
  `guard_warning`만 올리고 아무것도 얼리지 않는다 — 엉뚱한 워크로드를 얼려도 압력은
  풀리지 않는다.
- 정지 간격은 10초, 에피소드당 3개까지다. 늘지 않는 정적 희생은 에피소드가 10초
  이어진 뒤에만, 1개까지, 512 MiB 이상에서 고른다. 순서는 낮은 우선순위 → 쉬는
  에이전트 → 큰 RSS다(P2-1).
- 사용자가 직접 재개한 워크로드는 메모리가 NORMAL이 될 때까지 자동 정지에서 면제된다.
  예전에는 재개 직후 다음 틱에 다시 얼었다.
- 메모리 회복 재개(T3)는 `auto_suspend` 설정과 무관하게 돈다. 3초에 하나씩, 정지
  시점 RSS만큼 호스트 여유가 있을 때만 푼다. `auto_resume`의 메모리 사유 정지는
  메모리 NORMAL을 요구한다.
- `manual()`은 상태를 미리 바꾸지 않고 OS 조작이 성공했을 때(`record`)만 바꾼다.
  종료 중(`closing`)에는 새 조치를 걸지 않는다.

**G8. 크래시 안전 장부** (`iyagi-termd/src/governance_ledger.rs`)
- 정지·양보한 신원과 cgroup 경로를 `<data>/governance-ledger.json`에 원자적으로 쓴다.
- 데몬이 기동하면(싱글턴 락 뒤, 텔레메트리 전) `recover`가 같은 프로세스로 남은 것만
  SIGCONT·normal tier로 되돌리고 `cgroup.freeze=0`·`cpu.weight=100`을 쓴다. 예전에는
  얼린 채 데몬이 죽으면 그 프로세스들이 영원히 멈춰 있었다.
- 정상 종료 경로는 `governance_closing`을 먼저 세우고, 모두 재개한 뒤 장부를 지운다.
- 재시작 재조정의 생존자(`reconciliation_survivors`)는 틱마다 다시 본다. 모두
  사라지거나 120초 유예가 지나면 재조정 플래그를 끈다.

**정지·재개 순서와 fork 경합** (`term-platform/src/group/scheduling.rs`)
- `set_process_suspend`가 순서를 정한다. 지금 트리의 깊이로 정렬해, 정지는 부모를
  먼저, 재개는 자식을 먼저 처리한다. 부모가 먼저 깨면 잡 제어 셸이 아직 멈춘
  포그라운드 잡을 "Stopped"로 거둬 터미널을 가져간다.
- `suspend_walked`는 정지 뒤 멤버십을 4번까지 다시 훑는다. 훑기와 신호 사이에
  fork된 자식(빌드의 `rustc` 등)까지 멈추기 위해서다. 직접 셸, macOS 관측 트리,
  Linux 비위임 트리가 같이 쓴다.
- 다른 uid 프로세스의 거부(`EPERM`, Windows access denied)는 `skipped_denied`로
  센다. 재시도해도 성공하지 않으므로 결과를 partial로 만들지 않는다.
- Linux 위임 cgroup의 `cgroup.freeze`는 요청일 뿐이다. 실제 완료는 `cgroup.events`의
  `frozen`으로 확인한다(200 ms 안에 맞지 않으면 partial). freeze 파일이 없는 5.2
  미만 커널은 per-pid SIGSTOP으로 대신한다.
- Windows 양보는 원래 priority class를 기억했다가 그대로 돌려놓는다. 예전에는 HIGH나
  IDLE이던 프로세스도 NORMAL로 돌아왔다. 양보가 쓰는 값은 BELOW_NORMAL뿐이므로,
  복원도 BELOW_NORMAL만 되돌린다.

**G9. UI 전파**
- 완화·가드가 바꾼 워크로드마다 `workload_state_changed`를 보낸다(경고 변화 포함).
- `resource.snapshot` 이벤트 본문은 `ResourceSnapshotEvent{revision, host,
  pressure, cpu_pressure, usage}`다. UI는 `revision`이 앞서면 스냅샷을 다시 받고,
  `usage`로 배지를 갱신한다.

**G10. 포커스**: `session.focus`가 보이는 세션 전체(`visible_session_ids`)를
보고한다. 분할 화면에서 보이는 pane은 모두 면제된다. 살아 있는 세션만 받는다.

### 정책·UX

**G3·G7. 완화** (`iyagi-termd/src/relief.rs`)
- CPU 독점 판정:
  - 진입: 창 안 표본의 80% 이상이 한도를 넘는다.
  - 해제: 한도의 0.5배 미만이 30초 이어지고, 최소 60초는 유지한다.
  - 2분 안에 다시 독점이면 유지 시간을 2배로 늘린다(최대 10분).
- 양보 범위: WARNING에서는 우선순위 2와 독점만, CRITICAL에서는 면제가 아닌 전부를
  양보시킨다(P2-1).
- 복원 간격: 압력이 재발하면 2배씩 늘린다(최대 30초). NORMAL이 5분 이어지면 기본
  3초로 돌아간다.
- 사용자가 수동으로 복원하면 `hog_override`로 그 독점은 다시 양보시키지 않는다.
- 재시도: 실패하면 10초 백오프, partial이면 30초 뒤 다시 건다.

**G11. 호스트 기반 기본값** (`iyagi-termd/src/config.rs`)
- `guard_policy_for_host`: CPU 한도는 논리 코어의 절반(최소 2), 메모리 한도는
  RAM의 1/4(2~8 GiB)이다.
- 스냅샷은 이 값을 `guard_policy_default`로 함께 싣는다.
- `guard.set_policy`는 범위를 검사한다(cpu 1~1024, rss 256 MiB~1 TiB, 지속
  1~600초). 예를 들어 메모리 한도 "0"은 WARNING에서 비포커스 워크로드를 전부 얼린다.

**G13. 대기열** (`term-core/src/queue.rs`, `iyagi-termd/src/state.rs`·`orchestrator.rs`)
- 에이징은 5분 간격(`defaults.json` `priority_aging` 300000)으로 NORMAL(1)까지만
  올린다.
- 크기 때문에 막힌 머리(메모리 여유·CPU 슬롯·예약 예산)가 10분을 넘게 기다리면 뒤의
  작은 실행이 추월하지 못한다(굶주림 방지).
- 세션 상한은 원자적인 `reserve_launch_slot`으로 검사한다.
- 대기열이 비어 있지 않으면 새 관리 실행은 직접 승인하지 않고 줄 뒤에 선다.
- 오케스트레이터 예약 하한(`fit_policy_to_host`)은 예산의 절반이다.
- 스레드 생성에 실패하면 다시 넣는다.

**P2-2. 설정 화면**: `ResourcePanel`이 가드·완화 정책을 바꾸고 `preferences`에
저장한다. 데몬에 접속할 때마다 다시 보낸다(데몬은 정책을 메모리에만 둔다).

**P2-5. 에이전트 시작 줄** (`src/features/terminal/agentStartPool.ts`)
- 앱 복원·이어서 열기·모두 재개를 한 줄로 세운다. 동시 3개(메모리나 CPU가 WARNING
  이상이면 1개), 시작 사이 간격은 1.5초다.
- 메모리 CRITICAL이면 줄 머리가 최대 30초 기다린다.
- "지금 시작"은 줄과 압력 검사를 건너뛴다.
- 빌드·시험이 도는 동안(`WorkloadSummary.heavy_task`) 앱이 스스로 여는 시작(앱 복원)만 최대 2분
  기다린다. 사용자가 누른 이어서 열기·모두 이어서 열기는 기다리지 않고, 기다리는 시작을 앞질러 간다.

**무거운 작업 감지** (`iyagi-termd/src/heavy_task.rs`)
- 에이전트 감시가 1초마다 훑는 셸 트리에서 실행 파일(`cargo`·`rustc`·`xcodebuild`)과 node의 시작
  파일(`vitest`·`jest`·`tsc`)만 본다. 인수에 든 이름은 세지 않는다.
- 셸 트리가 CPU를 0.5코어 이상 2틱 이어서 써야 알리고, 15틱 조용하거나 프로세스가 끝나면 내린다 —
  파일 변경을 기다리는 `vitest --watch`는 작업으로 세지 않는다.
- 보기 전용이다. 신호·우선순위·예약·동시 실행 수를 바꾸지 않는다. 같은 호스트의 셸 세션만 보며
  관리 실행·미션·데몬 밖의 터미널은 보지 않는다.

**UI 기타**: 자동 정지 알림, 탭 표식, 경고 칩. 스냅샷 재요청 백오프. 압력에서 WebGL
렌더러 회수. 구독 사용량 자동 폴링은 5분 주기, 최소 간격 1분이고, 숨김·압력
상태에서는 건너뛴다. 명시적 새로고침은 브리지 캐시를 건너뛴다(`force`).

### 비용·측정

**P2-3. 프로세스 열거·계량을 네이티브로** (`term-platform/src/native_proc.rs`, `proc_scan.rs`)
- sysinfo의 macOS 갱신은 프로세스마다 `KERN_PROCARGS2`(argv+env 전체)를 두 번씩 읽었다.
  셸 pane마다 2초에 한 번 돌아 데몬 CPU의 절반 이상이 커널 시간이었다.
- 이제 목록은 pid·ppid·시작 시각·uid·이름만 읽는다(macOS libproc, Linux `/proc`).
  공유 스냅샷(최대 나이 900 ms)을 같은 틱의 셸 관측·에이전트 감시·멤버 열거가 나눠
  쓴다. argv·env는 필요한 pid에만, 프로세스마다 한 번 읽는다.
- 셸 관측은 2초마다 모든 셸을 스캔 한 번으로 계산한다(`ShellObserver`). 멤버는 셋을
  합친 것이다: 루트 트리, 부모가 바뀐 기존 멤버, `IYAGI_WORKLOAD_ID` 태그가 붙은 고아.
- 계량은 `pid_usage`로 한다(macOS `proc_pid_rusage` v4 footprint, Linux
  `stat`/`status`/`io`). 회수된 자식의 CPU를 더하고, 새 pid는 통째로 센다. 메모리는
  Activity Monitor와 같은 footprint 기준이다(RSS 합은 공유 페이지를 이중으로 세서
  ±2배까지 어긋났다).
- cgroup·Job 그룹은 커널 그룹 계정(`sample_group`)을 합친다. CPU·IO·프로세스 수·
  accounted는 그룹 값(끝난 자손 포함), 상주 메모리는 per-pid footprint를 쓴다.
  레지스트리가 쥔 핸들로 샘플한다 — 복제 핸들은 차분 기준도 복제된다.
- Linux 비위임 트리의 env 태그 판정은 (pid, 시작 시각)마다 한 번만 한다. 핸들보다
  먼저 뜬 프로세스는 아예 읽지 않는다. 예전에는 걸음마다 모든 `/proc/*/environ`을
  읽었다.

**PTY·데몬 경로**
- 진행값 fsync와 flusher 스레드를 없앴다. actor는 기한 기반으로 park한다.
- pump는 뷰가 있을 때만 이벤트로 돈다. NotifySink는 Weak를 쥐고 뷰가 있을 때만
  깨운다. reap 스레드를 없앴고, reader는 self-pipe로 무기한 poll한다.
- 전역 저널 예산 초과는 일시 오류로 바꾸고 공정 몫만큼 양보한다.
- 로그는 14개까지만 남긴다. 여유 공간 경고는 전이 때만 낸다.
- claude_usage의 fsync를 없앴고, gate 소켓은 unlink한다. 게이트웨이 업스트림에
  keepalive를 둔다(`08-local-gateway.md`).
- `workload.processes`는 `run_blocking`으로 돈다. 구독 사용량은 결과를 캐시한다.

### 시행하지 않은 것 (이유)
- **재생 프레임 병합**: replay의 프레임 경계·순서 계약을 깬다.
- **Linux per-pid nice 양보**: 비특권 데몬은 nice를 되돌릴 수 없다(RLIMIT_NICE, 08 §0-4).
- **macOS 플랫폼 바이너리의 env 태그**: `/bin/*` 같은 플랫폼 바이너리는 커널이
  argv·env를 숨긴다. 기록된 멤버십과 ppid 추적으로만 따라간다.
- **Windows 정지**: Job·per-pid suspend는 여전히 미지원이다(capability가 unsupported).
- **크래시 뒤 Windows priority class**: 원래 class는 메모리에만 있다. 데몬이 죽은 뒤
  장부 복구는 BELOW_NORMAL을 NORMAL로 돌린다.

## 3.7 3차 시행: 코드 수준 자원 검토 (2026-12-20)

소유자 요청으로 코드만 읽고 자원 비용(CPU·메모리·디스크 I/O·깨우기·빌드)을
검토했고, 빌드·프로파일링은 하지 않았다. 아래 "시행" 항목은 소유자 허락(같은 날,
이 세션 동안 격리 타깃에서 관련 크레이트의 테스트만)을 받아 **격리 타깃에서
검증했다**(작업 트리 복사 + 공유 `target/`의 APFS 클론, 로컬 기본 툴체인 rustc
1.92.0, `--locked --offline`): `term-contracts` 473+6+9, `term-core` lib 125,
`term-storage` 25 + 통합 69, `term-platform` lib 99, `term-client` 46,
`term-pty` lib 91, `iyagi-termd --lib` 1207 통과(3 무시), 통합
`scheduled_commands` 12·`auto_continue` 5·`hello_snapshot` 2, `iyagi-app
bridge::state` 19 통과, 생성되는 TypeScript 바인딩 변화 없음, 변경한 크레이트의
clippy `-D warnings` 통과. 검증이 잡아서 고친 것 두 가지: 테스트의 `mut`
누락, `fetch_update` 반환 값을 버려 생긴 `must_use` 경고. CI가 쓰는 1.98.0과
Windows·Linux에서는 돌리지 않았다. 같은 검증에서 보인 빨간 테스트 둘은 이
작업과 무관하다: `term-core` 통합 `e10_late_result_cannot_resurrect_a_
cancelled_task`(HEAD의 소스로도 같은 자리에서 실패)와 `telemetry_stale`
(다시 링크한 데몬의 첫 실행이 이 Mac에서 약 2초 걸려 시작 1.5초 미만 전제를
깨는 것 — 두 번째 실행부터는 0.19초).

소유자가 같은 날 오후에 둘째 묶음을 허락했다: 다른 세션 편집 중인 파일에는
기존 변경을 보존하는 최소 hunk, 웹 UI는 관련 vitest·`tsc`로 검증. 둘째 묶음
(아래 "미션 엔진", "웹 UI")은 커밋한 `packed` 프로필 그대로 격리 타깃에서
검증했다: `iyagi-termd --lib` 1207, 통합 `mission_actor` 224·`mission_workflow`
13·`mission_dispatch` 48·`mission_rpc` 12·`mission_e2e` 27(1 무시),
`term-storage`, clippy `-D warnings` 통과. 웹 UI는 관련 vitest 20 파일 175개
중 174 통과 — 나머지 하나는 이 변경을 빼도 같은 자리에서 실패한다(미션
세션 편집 중인 만들기 대화상자) — 그리고 `tsc --noEmit`의 오류 2개는 모두
미션 세션 파일에 있다. 첫 묶음은 주제별 9커밋으로, 둘째 묶음은 제 hunk만
주제별 4커밋으로 남겼고, 둘 다 0.1.45 릴리스와 함께 push했다.

셋째 묶음(아래 "에이전트 감시", "배달 pump의 저널 읽기")은 읽지 않고 측정으로
찾은 것이다. 0.1.45 커밋 위에서 격리 타깃으로 검증했다: `iyagi-termd
--lib` 1212 통과(3 무시), clippy `-D warnings` 통과, 바꾼 세 파일
`rustfmt --check` 통과. 배달 경로 변경은 변이 검사도 했다 — 해당 줄만
빼면 새 테스트 두 개가 정확히 실패한다. 아직 커밋하지 않았고 실제 앱에서는
돌리지 않았다. 수치는 모두 디버그 빌드 기준이라 릴리스에서는 양쪽 열이
다 더 빠르다(비율은 유지된다).

0.1.45 push로 이 문서의 CI 변경이 처음 돌았다. `linux-daemon-dist`(두
아키텍처), `windows-pty-integration`, `frontend`는 통과했다 — 의존성
feature 변경이 Linux에서 컴파일된다는 뜻. `linux-check`·`macos-check`·
`windows-check`는 `cargo fmt --all --check`에서 멈췄다(0.1.45 커밋에 들어간
미션 파일 세 개의 포맷 차이: `mission/rate_limits.rs`,
`tests/support/mission_rate_limits.rs`, `term-core/src/mission/retry.rs`).
그 뒤의 clippy·테스트 단계는 여전히 한 번도 돌지 않았다. `browser-ui`는
미션 대시보드 스펙에서 실패했다(둘 다 이 검토 밖의 변경). 번들 작업 셋
(`bundle-linux`·`bundle-macos`·`bundle-windows`)은 통과했다 — 캐시 저장
단계와 좁힌 아티팩트(macos 27 MB)가 처음으로 실제로 돌았다.

넷째 묶음("PTY 레코드 병합")은 3.8절 실측 뒤 소유자가 창의 크기를 골랐고,
같은 격리 타깃에서 검증했다: `term-pty` lib 93(새 테스트 둘 포함)과 통합
스윗 전부, `iyagi-termd --lib` 1212, 통합 `attach_resume`·`epochs`·
`flow_control`·`replay_probe`·`replay_shed`·`hello_snapshot`·`journal_cap`·
`shell_end_to_end`·`four_views_memory`·`remote_shared_flood`·
`input_ordering`·`resize_latency` 통과, 두 크레이트의 clippy `-D warnings`
통과. 병합을 끄면 새 테스트가 정확히 실패한다 — 30 ms 간격의 네 조각이 네
레코드로 남는다. `flow_control`의 B17 하나는 전제를 바꿨다: acknowledgements를
건드리기 전에 기록 30개를 모았는데, 뷰의 미확인 크레딧 256 KiB가 병합 뒤에는
16 KiB 레코드 16개라 채워지지 않는다. 스트림이 멈출 때까지 모리고 12개
이상을 요구하게 했고, 병합이 없는 코드에서도 통과한다. 실제 앱에서 레코드가
얼마나 줄어드는지는 아직 재지 않았다 — 다음 빌드 뒤 3.8절의 히스토그램을 다시
뽑을 것.

### 3.8 설치본 실측 (2026-12-20 14:55–15:10, 소유자 허락 — 읽기 전용)

0.1.45 설치본(22.1시간 연속 구동, 터미널 12개)을 `ps`·`sample`·`footprint`·
`vmmap`으로 읽기 전용으로 쟀다. 빌드와 설정 변경은 없다.

**22시간 누적 CPU**(`ps -M`):

| 프로세스 | CPU 분 | 코어 점유율 | 어느 스레드 |
|---|---:|---:|---|
| 웹 뷰(WebContent) | 156 | 11.8 % | 메인 스레드가 97 % (JS·그리기·IPC) |
| 데몬 | 138 | 10.4 % | 세션 하나의 pump 스레드가 101분(73 %); 미션 액터 6분, 나머지는 각 4분 이하 |
| 셸(iyagi-app) | 74 | 5.6 % | 메인 스레드 55분(사용자 모드 43분), tokio 워커 합계 19분 |
| GPU | 37 | 2.8 % | 컴포지팅 스레드 32분 |

합계 약 409분, 22시간 평균 코어의 31 %다. **정정(3.9절)**: `ps -M` 합계는
그 순간 살아 있는 스레드만 더한다. GPU 프로세스 CPU의 68 %는 목록에 없는
이미 끝난 스레드에 있었다(샘플에 `CA::CG::Queue` 등 GCD 워커로 보인다).
`ps -o time` 기준 누적은 GPU가 131분(코어의 9.3 %, 앱 전체의 25 %)이다.
이 표의 GPU 행은 3.5배 작게 잡혔다.

**비용은 레코드 수에서 온다.** 최근 22시간 저널의 레코드 2백만 개는
페이로드 평균 171바이트다: 44 %가 64바이트 이하, 72 %가 128바이트 이하,
1 KiB를 넘는 것은 0.1 % 미만. PTY reader는 `read()` 한 번에 레코드 하나를
만든다(`term-pty/src/actor.rs`의 pty-reader). TUI가 한 번 다시 그릴 때 내는
수십 개의 작은 쓰기가 각각 저널 레코드 → 프레임(base64와 JSON 봉투로 171 B가
약 380 B로 커진다) → 셸의 메시지 → 웹 뷰의 이벤트가 된다. 레코드당 고정
비용(스레드 깨우기, 시스템 호출, JSON 노드, IPC 메시지)이 세 프로세스에
걸쳐 레코드 수만큼 나간다. `sample`이 보인 자리도 같은 곳이다. 활성 구간의
pump 스레드는 저널 열기·읽기·되짚기(`__open`·`read`·`memmove`), 셸의 tokio
워커는 바이너리 안의 JSON 처리, 셸 메인 스레드는 `evaluateJavaScript` 쪽 IPC,
웹 뷰 메인은 JS와 WebGL `prepareForDisplay` 동기 IPC였다. 쉬는 구간
(15:07–15:08)에는 넷 다 온-CPU 비중이 0.3–2.3 % 미만이다.

**메모리.** 웹 뷰 footprint 1,063 MB(최대 1,569 MB), 이 중 802 MB가 압축
영역이다. `WebKit Malloc`의 더티 740 MB는 8시간 시점의 215 MB에서 불어난
것이다. 스크롤백 한도 안의 정상 증가인지 새는 것인지는 여기서 구분하지
못했다(힙 스냅숏이 필요하다) — 3.9절에서 답했다: 새는 것이 아니다. GPU
160 MB, 셸 52 MB.

**우선순위(측정 뒤)**
1. **PTY 레코드 병합** — 시행했다(3.7절 "출력 경로"). 소유자가 "첫 조각은
   바로, 이어지는 조각은 4 ms 창에서 합치기"를 골랐다. 실제 앱에서 줄어든
   레코드 수는 아직 재지 않았다 — 다음 빌드에서 3.8절의 히스토그램을 다시
   뽑아 비교할 것.
2. **셸의 메시지 수**: 지금은 큐에 이미 쌓인 프레임만 묶는다. 출력 페이로드를
   파싱 없이 그대로 이어 붙이면 tokio 워커의 JSON 왕복(19분)도 빠진다.
3. **pump의 레코드당 인코딩**: `serde_json::to_value(&output)`가 레코드마다
   JSON 트리를 만들고 `encode_frame`이 다시 직렬화한다. 구조체를 바로
   직렬화하면 트리가 빠진다(3.7절 프레임 인코딩과 같은 수법).
4. **웹 뷰 힙 740 MB의 출처**(스크롤백 한도인지 누수인지): 힙 스냅숏으로
   본다.

3.9절에서 2·3·4를 닫았다(2와 3은 병합 뒤 비용이 코어의 0.5 % 미만으로
줄어 hunk 가치가 없고, 4는 누수가 아니다). 1의 효과는 다음 빌드 뒤에 잰다.

### 3.9 다섯째 검토 (2026-12-20 15:56–18:05, 소유자 허락)

소유자의 "지속 개선" 요청으로, 같은 날 오후 넷째 묶음 바로 뒤. 허락받은
범위는 이 세션 동안 격리 타깃 검증, 검증을 통과한 변경의 주제별 커밋(push
없음), CI fmt 게이트에 걸린 파일의 포맷(두 번), 설치본 1분 샘플링이다.
격리 타깃은 만들지 않았다 — 다른 세션의 `cargo test --workspace`가 공유
`target/`을 쓰는 동안 여유 디스크가 29 → 15 GiB로 떨어져 있었고, 바꿀
코드가 없었다. 코드 논리 변경은 없다.

**시행: CI의 fmt 게이트, 두 번.** 먼저 3.7절 위의 세 파일을 포맷했다
(커밋 `2aef3d5`). 그런데 같은 push에 미션 세션의 0.1.46 커밋(`3b5ca42`)이
포맷되지 않은 파일 넷을 더 담아 16:40 실행에서 게이트가 다시 붉어졌다:
`agent_runtime/codex/activity.rs` 3곳, `agent_runtime/opencode/mod.rs`
2곳, `tests/automation_ai_long_plan.rs`·`tests/mission_codex.rs` 각 1곳.
소유자 확인 뒤 그 넷도 포맷했다(커밋 `6642bbe`). 두 번 다 공백과 줄바꿈만
바뀌었고 rustfmt 1.92.0과 CI가 쓰는 1.98.0의 결과가 같다. `6642bbe`에서
추적된 Rust 파일 507개를 1.98.0 `rustfmt --check`로 돌리면 차이가 0개다 —
다음 push에서 `linux-check`·`macos-check`·`windows-check`가 처음으로
clippy·테스트 단계까지 간다. 주의: 그 단계들은 12-07 이후 한 번도 돌지
않아서 새 실패가 나올 수 있다(그때의 원인은 이 두 커밋이 아니다). 게이트는
세션이 `cargo fmt` 없이 커밋할 때마다 다시 붉어진다 — 커밋 전 포맷은 아직
관례로 자리 잡지 않았다.

**3.8절 정정: GPU 프로세스.** `ps -o time`으로 본 23.3시간 누적은 웹 뷰
190분(코어의 13.6 %), 데몬 150분(10.8 %), GPU 131분(9.3 %), 셸 90분
(6.5 %), Networking 3분이다 — 합계 코어의 약 40 %. 3.8절 표는 `ps -M`
합계라 GPU를 37분으로 적었다. 16:11–17:28의 78분 시계열(10초 간격 `ps`)
에서는 데몬 3.9 %, 셸 3.9 %, GPU 4.1 %, 웹 뷰 6.9 %였고, 17:22–17:26에는
GPU 8.6 %, 웹 뷰 10 %, 셸 4.5 %, 데몬 5 %였다.

**10초 샘플 셋(17:22, 셸·GPU·웹 뷰)이 가리킨 비용의 모양.** 셋 다
"화면 프레임 수 × 바뀐 캔버스 픽셀 수"를 따른다.
- GPU 프로세스: GCD 워커의 `CA::CG::Queue`가 벽시계의 20 %를 굴린다 —
  `CA::CG::detach_provider_callback → AccelDataProvider::detach →
  IOSurfaceDataProvider::copy_data`. 캔버스 프레임이 나올 때마다 그
  레이어의 IOSurface가 바뀌고 GPU 프로세스는 빠지는 표면을 복사한다
  (창 4×3 격자의 창 하나는 1280×828 px = 프레임당 4.2 MB). 살아 있는
  WebGL 큐와 DOM 그리기 큐는 각 1–2 %다.
- 셸 메인 스레드(이 창에서 2.9 %, 누적 58분): 웹 뷰가 프레임을 커밋할
  때마다 `RemoteLayerTreeHost::updateLayerTree → applyBackingStore →
  CAIOSurfaceCreate`, 이어서 `CA::Transaction::commit`; 그리고 Tauri
  `invoke`의 `WebPageProxy::startURLSchemeTask` 복호화. 출력 IPC는 아니다:
  WKWebView를 직접 호스트한 조사 프로그램에서 `evaluateJavaScript` 한 번은
  호스트 CPU 50 µs다(22 KB 스크립트는 85 µs) — 22시간의 레코드 2백만
  개를 한 번씩 평가해도 58분 중 약 2분이다.
- 웹 뷰 메인 스레드(10.6 %): JS 10.1 %, 렌더링 갱신·레이어 커밋 7.4 %.
  커밋 큐(`RemoteLayerTreeDrawingArea.CommitQueue`)가 창의 32 %를
  굴렸다 — 보이는 창이 출력을 내는 동안 레이어 트리 커밋이 쉬지 않는다
  (프레임 수는 세지 않았다).

**웹 뷰 힙은 새는 것이 아니다.** `vmmap --summary`로 본 `WebKit Malloc`
존의 할당 바이트: 584 MB(16:21) → 555(16:25) → 151(16:27) → 167(16:37) →
53(16:39) → 46.7(17:27, 에이전트가 일하는 가운데 48분간 평평). 3.8절의
"740 MB"는 두 번의 전체 회수로 풀리는 모아둔 데이터였다. 조사 프로그램
(WKWebView 하나에 Tauri 채널 메시지 모양의 스크립트 10만–20만 번 평가,
페이로드 228자와 21,848자)에서 남는 것은 호출당 −3 ~ −10 B다. 페이로드
없는 짧은 스크립트만 호출당 450–880 B의 구세대 가비지를 남기고, 그것도
다음 전체 회수에서 풀린다(49 MB → 5 MB). 스크롤백(기본 2,000줄)은 원인이
아니다 — ArrayBuffer 케이지(Gigacage)는 20–46 MB다. 존이 줄어도 한 번
닿은 페이지는 resident·압축 영역에 남는다(17:27: resident 619 MB, 더티
262 MB).

**닫은 가정.**
- 상태줄 도우미의 `refreshInterval: 60`: Claude 세션 셋이 살아 있는 동안
  20초(초당 77회 `pgrep`) 동안 `iyagi-termd claude-usage` 실행이 0회다 —
  Claude Code 2.1.352는 그 간격으로 다시 돌리지 않는다.
- pump의 레코드당 인코딩(3.8절 3)과 "빈 읽기 뒤 flush": 레코드 병합
  뒤에는 스트림 세션 하나가 초당 250 레코드 이하다. 읽기 한 번을 아끼는
  10–15 µs(3.7절의 읽기 비용 18–36 µs에서 추정)와 트리 만들기 2–3 µs
  (추정, 재지 않았다)면 스트림 세션 하나당 코어의 0.4 % 이하이고 평소
  부하에서는 그보다 작다 — hunk 가치가 없다.
- 여섯째 읽기의 웹 항목: 요약 초안 저장소는 이미 쓰기를 하나씩 직렬화하고
  겹친 편집을 합친다; 게이트웨이 상태 폴링은 설정 화면이 다른 그룹을
  보여 주는 동안만 돈다(창이 숨으면 멈춘다); 프로젝트 파일 초안은
  키입력마다 버퍼 전체를 IndexedDB에 쓰는데 디바운스는 충돌 안전성과
  맞바꾸는 일이고 파일이 작다.
- 테이블 보존(3.7절): `iyagi.db`는 몇 달 쓴 뒤에도 4.5 MB(WAL 4.3 MB)라
  급하지 않다. 세션별 캐시(`claude-limits` 244 KB, `claude-model` 460 KB)도
  그렇다.

**남은 것 — 소유자 결정.** 세 프로세스의 프레임 비용은 보이는 창이
내는 캔버스 프레임 수에 비례한다. 출력 묶음 창을 16 ms에서 33 ms로
올리면 스트림 창의 캔버스 프레임이 절반이다(키 에코·resize의 빠른 길은
그대로). 체감 결정이라 시행하지 않았다. 프레임 하나당 비용은 재지
못했다 — 조사 창이 화면에 보이지 않아 `requestAnimationFrame`이 주사율과
묶이지 않았다(초당 약 8,800회). 넷째 묶음의 효과는 다음 빌드 뒤 3.8절의
히스토그램으로 잰다.

### 3.10 여섯째 검토 (2026-12-22, 소유자 허락)

다섯째 검토 뒤 0.1.47–0.1.49와 자기개발 커밋 4개가 들어왔고, 미커밋
110경로는 거의 전부 다른 세션 편집 중(미션 UI 전반, `dispatch.rs`,
`ipc.rs`, `swarm.rs`, term-storage, term-integrations)이라 이번 실시는
깨끗한 파일에서만 했다. 새로 들어온 코드를 읽어 본 결과 스웜(사건 기반,
상한 있음), 입력 원장(분당 1행, 30일 보존, 본문 미보관), hook(호출당
가벼움), 웹 폴링(공유 `createVisibleTicker` + 화면 보임 게이트)에는
자원 문제가 없었다.

**가장 큰 항목은 저널 디스크였다.** `data` 디렉터리 2.0 GB 중 저널이
1.7 GB(12-21 하루만 746 MB)이고, 저널은 무압축 원시 포맷
(`body_len, seq, kind, payload, crc32`, 세그먼트당 16 MiB)이다. 실측:
전체 저널 파일을 gzip -6으로 2진 압축하면 1,709 MiB → 259 MiB(**6.6배**,
단일 코어 136초), zstd -3은 7.7배지만 C 의존성이 늘어 제외했다. 닫힌
세그먼트가 1,392 MiB(81%), 그중 쉬고 있는(1시간 무쓰기) 런이 1,376 MiB라
첫 스윕이 약 1.17 GiB를 돌려준다. 미션 작업공간 348 MB(사용자 요청
정리만 있음), 웹 저장소 27 MB, iyagi.db 5 MB는 그 다음 순위.

### 시행(검증함)

**출력 경로**
- 프레임 인코딩: `encode_frame`이 길이 접두어 뒤에 바로 직렬화한다(몸통을
  따로 만들어 복사하지 않는다). `encode_event`는 봉투를 `Value` 트리로 다시
  만들지 않고 구조체를 넘긴다. 봉투 키 순서가 정렬순에서 구조체 순(`v`,
  `event`, `payload`)으로 바뀌었는데 내용은 같다.
- 셸 reader는 이벤트·요청 프레임을 값으로 파싱한다(응답 꼴만 복제한다 —
  관대한 경로가 원본을 필요로 한다). 브리지는 마지막 채널이 페이로드를
  가져간다.
- 자동 계속 검사(`auto_continue`): 테일은 창(512 B)의 두 배를 넘을 때만
  앞을 자르고, 문구 검색은 첫 바이트가 같은 자리만 전체 비교한다. 비밀
  검색(`SecretRedactor::contains_secret`)에 같은 첫 바이트 가드.
- 게이트웨이 SSE 스캐너가 줄 버퍼를 재사용한다(한 줄마다 0에서 다시
  키우지 않는다).
- 배달 pump의 저널 읽기(`read_journal_range`): 64레코드마다 심는 배수
  체크포인트로 돌아가 최대 63개를 되짚는 대신, 읽기가 멈춘 레코드의 끝을
  체크포인트로 남겨 다음 배달이 바로 그 다음 레코드에서 읽는다. 닫힌
  세그먼트의 끝을 가리키던 창 끝은 그 세그먼트가 잘릴 때 함께 지운다 —
  남으면 키는 살아 있어 그 뒤 읽기가 `HeadTrimmed`으로 막힌다(그 줄만
  빼면 테스트가 정확히 그 오류로 실패하는지 확인했다). 측정(디버그 빌드):
  되짚기가 레코드 하나에 1.4–23 µs(512 B–16 KiB)라 평균 32개를 되짚는 한
  번의 읽기가 60–760 µs였고, 창 끝에서 바로 읽으면 18–36 µs다.
- PTY 레코드 병합(`term-pty/src/actor.rs`의 reader 스레드; 3.8절 실측 뒤
  소유자 선택): 쉬어 있던 뒤의 첫 조각은 그대로 바로 보내고, 이어지는
  조각은 4 ms 창마다 하나의 레코드로 묶는다 — 스트림이 멈출 때까지 창을
  잇고, 레코드는 16 KiB까지다. 키 입력 반향의 지연은 변하지 않고 TUI 다시
  그리기의 뒤쪽 조각이 최대 4 ms 늦어진다. Windows의 ConPTY 파이프에는
  시간 제한 읽기가 없어 묶지 않는다. 창은 `SessionActorConfig::coalesce_window`
  이고 0이면 끈다. Unix reader에 시간 제한 읽기(`PtyRead::read_within`)를
  더했는데, 읽기 자체는 지금까지와 같은 차단 울타리 안에서 한다.

**주기 작업·시작**
- 예약 명령 루프: 만료된 것이 없으면 `Storage::scheduled_due_ms`까지
  저장소를 묻지 않는다. 새 예약·재시도는 바로 앞당기고, 60초
  (`SCHEDULED_RECHECK_MS`)마다 다시 묻는 것이 안전망이다.
- Codex 제목 색인(`session_index.jsonl`)은 스탬프(mtime ns + 길이)가 바뀔
  때만 다시 읽는다.
- 에이전트 감시(1초 틱)의 로그 꼬리(Claude transcript·Codex rollout): 스탬프가
  바뀔 때 꼬리 256 KiB를 통째로 다시 읽지 않고 지난번에 읽은 끝 뒤의 완전한
  줄만 읽는다(`agent_model::TailFollower`). 읽은 자리 앞 64바이트의 지문이
  다르거나 파일이 줄었으면 창 전체를 다시 읽는다. transcript 사건은 줄 시작
  오프셋과 함께 두어 창 밖으로 밀려난 줄의 것은 버린다 — 매번 창을 다시
  읽은 것과 같은 결과다. 측정(이 장치의 실제 로그, 격리 타깃의 임시
  테스트, 디버그 빌드): 한 번 다시 읽기에 Claude 1.9–3.8 ms(응답 줄
  30–44개를 JSON 트리로 파싱), Codex 0.4–3.7 ms. 증분 한 단계(줄 하나가
  붙음)는 34–81 µs다. Codex의 설정·차례·사용량 기록은 창 밖으로 밀려나도
  다음 기록이 올 때까지 둔다(전에는 잊어 창을 다시 읽을 때마다 기본값으로
  돌아갔다).
- 깨끗한 시작(정리할 워크로드 없음)에서는 `sessions` 표 전체를 읽지 않는다.
- `claude_usage`의 한도 캐시가 fsync하지 않는다(형제 캐시들과 같은 임시
  파일 + rename).
- 아무도 읽지 않는 300표본 호스트 링(`telemetry/ring.rs`)을 지웠다.

**빌드**
- 공유 의존성의 feature를 워크스페이스 하나로 통일했다(`tokio` `signal`,
  `rusqlite` `functions`, `reqwest`, `iroh`). 데몬 단독 빌드와 앱 빌드가 다른
  feature 집합을 쓰면 공유 그래프가 프로필마다 두 번 컴파일됐다. 2026-12-20
  기준 `target`의 라이브러리 아티팩트 중 릴리스 3.01 GB의 1.64 GB, 디버그
  4.81 GB의 3.17 GB가 같은 크레이트의 복제본이었다(설치된 툴체인 두 개가
  섞인 탓도 있다).
- `iroh`는 기본 feature를 끄고 `tls-ring`·`fast-apple-datapath`만 켠다. 두
  바이너리가 만드는 것은 `presets::Minimal` 엔드포인트뿐이라 기본 `metrics`·
  `portmapper`는 쓰이지 않고, `portmapper`가 `igd-next`와 XML 파서 두 개를
  끌어들였다. `sysinfo`도 `system`·`network`·`disk`만 켠다(`component`·`user`
  는 쓰는 코드가 없다). `Cargo.lock`에서 `portmapper`·`igd-next`·`xml-rs`·
  `xmltree` 네 패키지가 빠졌다. macOS에서만 컴파일 확인했다.
- 쓰이지 않는 직접 의존성 선언 9개를 지웠다: 앱의 `reqwest`·`time`·
  `thiserror`, `term-contracts`와 `term-pty`의 `base64`, `term-integrations`의
  `tracing`, `term-core`의 `uuid`와 dev `tempfile`, `term-platform`의
  `thiserror`. 모두 다른 의존성이 이미 끌어들이는 크레이트라 컴파일되는
  것은 줄지 않고 선언만 사실과 같아졌다(`Cargo.lock` 9줄 감소).
- `dev`·`test` 프로필에 `split-debuginfo = "packed"`(소유자 선택). macOS
  기본값(unpacked)에서는 증분 컴파일이 코드젠 유닛 오브젝트(`*.rcgu.o`)를
  `target/debug/deps`에 남긴다 — 2026-12-20 기준 49,216개·8.47 GiB. 격리
  타깃에서 같은 빌드로 확인했다: `deps/`의 `.o` 209개 → 0개(증분 캐시의
  `.o`는 그대로), 백트레이스의 줄 번호 유지, rustc 1.92.0·1.98.0 빌드 통과.
  Linux·Windows 타깃은 이 값을 경고 없이 받는다(빌드는 하지 않았다).
  이미 남아 있는 `.o`는 다음 번 `target/debug` 정리까지 그대로다.
- CI(`ci.yml`): macOS·Windows 작업 다섯 개에 Linux와 같은 per-ref 캐시를
  넣었고, 번들 아티팩트를 `target/release/` 전체에서 실행 파일 두 개로
  좁혔다.
- CI(`webview-resource-e2e.yml`, 2026-12-22): 쓰이지 않는 rustfmt·clippy
  설치를 지우고 데몬 그래프에 per-ref 캐시를 넣었다 — 이 작업은 PR마다
  컨테이너에서 전체 그래프를 다시 컴파일했다(Dependabot PR 포함).
  `release.yml`의 이중 빌드는 12-21 재구성에서 이미 사라졌고 캐시 없음은
  서명 작업 분리 설계라 그대로 둔다.

**미션 엔진**(다른 세션 편집 중인 파일 — 소유자 허락, 최소 hunk)
- 시간 기록 커밋(`persist_time`): 엔터티 전체를 먼저 읽지 않고 저장된
  리비전 한 줄만 읽는다(`commit_timing`). 저장 경계가 종전처럼 미션 투영을
  스스로 만들므로 커밋 내용은 같고, 활성 미션마다 1초마다 전체 재구성 한
  번이 빠진다.
- 변경 알림 루프: 패스가 돌았거나 다른 스레드의 깨우기(`idle.epoch`)가
  움직였을 때만 보관하지 않은 미션을 나열한다. 쉬는 액터는 250 ms마다가
  아니라 2초에 한 번 나열한다.

**웹 UI**
- 탭 바 효과(`Workbench.tsx`): 활성 탭 드러내기와 탭 전환 방향 효과가
  `tabs` 대신 탭 id 목록(`useShallow`)에 의존한다. 분할 막대 드래그는 매
  프레임 `tabs`를 새로 만들므로 종전에는 드래그 프레임마다 ResizeObserver를
  뜯고 다시 만들었다.

**디스크**
- 종료 미션의 오래된 작업공간 자동 정리(소유자 결정 2026-12-22, 7일).
  감시·삭제 조건은 수동 정리 버튼과 완전히 같고(`blocked_reason` + git
  검사), retention의 시간당 스윕이 부른다. 첫 대상은 그날 기준 348 MB.
- 닫힌 저널 세그먼트 gzip 압축(3.10절). retention의 시간당 스윕이
  writer도 뷰도 없는 세션의 닫힌 세그먼트(마지막 쓰기 1시간 경과)를
  `<id>.mtj.<k>.gz`로 바꾸고 줄어든 만큼 전역 예산을 방출한다(한 번에
  원시 256 MiB 상한, 실패해도 원본은 그대로). reader(`JournalReader`·
  `scan_window`·`stream_bounded`)는 `.gz`를 열 때 메모리에서 풀어 읽으며
  오프셋은 그대로 유효하다(세그먼트 상한 16 MiB로 해제 비용은 유계,
  종료 세션 재생 시 세그먼트당 수십 ms). 활성 파일과 살아 있는 세션은
  건드리지 않는다 — 배달 pump는 seek로 읽으므로. 압축률 6.6배(3.10절
  실측), `flate2` 순수 러스트 백엔드라 lock에는 의존성 간선 한 줄만
  늘었다. 격리 타깃에서 term-pty 101(+통합), 데몬 lib 1,267, 통합 8종,
  clippy 2종 통과.
- 무장한 인계 규칙의 체크포인트 fsync를 10초 창으로(소유자 결정
  2026-12-22). 창 안의 재관찰은 마지막 체크포인트를 그대로 돌려준다 —
  저널 fsync와 규칙 파일 재기록이 출력 중 2초마다에서 창마다 한 번으로
  줄고, 크래시 복구 지점은 최대 10초 늦어진다. 첫 관찰(무장)은 언제나
  곧바로 동기화한다. 같은 날 33 ms 출력 묶음 창도 결정됐다(16→33) —
  `sessionController.ts`가 다른 세션 편집을 벗어나는 대로 상수 한 줄로
  시행한다.

**측정해 보니 고칠 것이 없었던 것**(검토의 추정이 틀린 것들 — Node·V8, 실제
xterm 버퍼)
- `fit()`의 빈 화면 검사: 내용이 있는 첫 줄에서 바로 끝나 **0.25 µs**.
  프레임당 12 pane이라도 0.003 ms라 미리보기가 있을 때 건너뛰게 바꾼
  뒤 측정해 보고 되돌렸다(검토 추정은 프레임당 0.1–0.3 ms였다).
- URL 링크 탐색: 줄바꿈 130줄 블록(글자 2만 개)에서 한 번에 **0.26 ms**.
  "`http`가 없으면 글자를 걷지 않기"를 넣어도 0.26 ms로 같았다 — 줄
  글자를 모으는 `translateToString`이 글자 단위 순회만큼 비싸다. 되돌렸다.

### 찾았지만 시행하지 않은 것 (이유)

- **저널 활성 파일 압축**(318 MiB, 전체의 19%): 닫힌 세그먼트만 압축하는
  이번 설계에서 활성 파일을 넣으려면 `resolve` 규칙과 회계가 모든 곳에서
  `.gz` 활성을 다뤄야 한다. 이득은 적고 불변식은 넓어져 뒤로 미뤘다.
- **오래된 세션 검색의 재압축**: `.gz` 세그먼트를 창 단위로 읽는
  검색(`session.search`)은 배치마다 세그먼트 전체(≤16 MiB)를 다시 푼다.
  찬 경로이고 정확성엔 문제없어 받아들였다.
- **공간 압력 경로에서의 압축**: 압축은 시간당 스윕에만 들어 있다.
  압력 축출 전에 먼저 압축하는 정책도 가능하지만 스윕 간격(1시간) 안에서는
  이득이 겹치지 않아 그대로 두었다.
- **미션 작업공간 자동 정리**(348 MB): 종료 미션의 깨끗한 worktree를
  보존 기간 뒤 지우는 정책은 사용자 데이터를 지우는 결정이라 소유자
  승인이 필요하다(`workspace.cleanup`은 이미 수동으로 있다).
- **미션 액터의 나머지**: 한 패스마다 보관하지 않은 미션 전체를 여러 번
  재구성하고, 활성 미션마다 1초마다 fsync 커밋과 활동 꼬리 파일 전체
  다시쓰기를 한다. 재구성 루프를 "리비전이 같으면 건너뛰기"로 줄이면 안
  된다 — 판정이 디스크의 증명 파일(사용자 증명·실행 매니페스트) 도착에도
  의존해서, 늦게 오는 증명이 영영 처리되지 않을 수 있다.
- **디스크에 안 쓴 레코드의 메모리 전달**: 지금은 활성 출력이 flush → 파일
  열기 → 읽기 → CRC로 한 번 더 돌아온다. 비용의 대부분이었던 되짚기는
  3.7절의 창 끝 체크포인트로 뺐고(4절의 실측), 남은 고정 비용 18–36 µs가
  이 설계 변경으로 사라질 몫이다. 핫 경로의 설계 변경이라 컴파일·테스트와
  함께 한다.
- **청크 경로의 전역 락**: `WATCHES`(VT 파싱이 락 안에서)와 감지 락이 모든
  세션의 actor 스레드를 한 줄로 세운다. 고치려면 `automation/mod.rs`의 잠금
  33곳을 세션별 잠금으로 바꿔야 해서 최소 hunk의 범위가 아니다.
- **무장한 인계 규칙**: 소스 터미널이 출력을 내는 동안 2초마다 저널과 규칙
  파일을 fsync한다(출력 경로가 그동안 멈춘다). 고치면 크래시 뒤 복구 지점이
  그만큼 늦어져서 저장 주기를 먼저 정해야 한다.
- **사용량 프로브**: 상태줄이 같은 수치를 60초 안에 이미 썼는데도 5분마다
  (인계 대기 중에는 60초마다) `claude --print`·`codex app-server`를 띄운다.
  캐시를 먼저 읽으면 회복 감지가 그만큼 늦어진다.
- **상태줄 도우미의 호출 간격**: `iyagi-termd claude-usage`는 Claude Code의
  `statusLine`에 `refreshInterval: 60`(ms)으로 설치된다(`term-integrations`의
  `inject`). Claude Code가 이 간격까지 도우미를 다시 띄운다면 스트리밍 중인
  Claude 세션 하나가 초당 최대 16번 프로세스를 만든다. 실제 호출 빈도는
  잰 적이 없다 — 설치된 Claude Code 2.1.352는 컴파일된 번들이라 그 로직을
  읽을 수 없었다. 간격을 100–300 ms로 올리면 모델·effort 배지 반영이
  그만큼 늦어지는 대신 호출이 줄어든다. 체감 결정이라 소유자 몫.
- **드래그 중 리사이즈 RPC**(`pipeline.ts`): pane마다 초당 60회 나가 에이전트
  TUI가 매번 SIGWINCH로 다시 그린다(데몬은 16 ms 창에서 하나씩 적용). 보내는
  쪽에서 간격을 두거나 데몬의 창을 늘리면 되지만, 여섯 테스트 파일이 그 주기를
  고정해 둔 손맛 영역이라 바꾸지 않았다.
- **큰 붙여넣기**(`sessionController.ts`): 첫 청크가 나가기 전에 검사와
  인코딩을 두 번씩 한다(1 MiB당 15–30 ms, 한 번뿐).
- **키 입력 경로**: 한 번의 키 입력이 스레드·프로세스를 열 번 건너고 OS IPC
  두 번을 쓰지만 타이머로 기다리는 곳은 없다 — 낭비 없음으로 확인만 했다.
- **`three`**(`FleetSpaces.tsx` 한 곳, 점 8개 투영): 설치 36.8 MB, 지연
  청크 수백 kB. 직교 투영 10줄로 대체 가능하지만 미션 세션 편집 중이다.
  → **12-20 저녁에 적용했다.** `roomLayout.ts`의 직교 투영이 좌석 수(0~4)와
  방향(좌·우) 열 가지 배치를 미리 계산해 두고, 3D 공간의 지연 import와
  '불러오는 중' 대체 화면을 걷어냈다. three 0.180과 좌표 120개가 8.6e-14
  안에서 같다. 12-19 빌드에서 three가 들어 있던 `Desk-*.js`는 57.7 kB
  (gzip 17.1 kB)였다. 같은 저녁에 팀 관제판(`MissionCrew.tsx`)의 `Desk` 지연
  import도 걷어냈다. 19:03에 `MissionList.dom.test.tsx`의 빈
  `Vector3.prototype.project` 스파이 다섯 줄을 지우고
  `npm uninstall three @types/three`로 `three`·`@types/three`와 둘만 쓰는
  7개 패키지(디스크 45 MB)를 뺐다.
- **의존성 추가 후보**: `clap`의 기본 feature(`color`·`suggestions`)가 8개
  크레이트를 끌어들이고, `rand` 0.8·`sha2` 0.10은 iroh가 이미 가져오는
  새 버전과 나란히 컴파일된다. 사용자에게 보이는 부분이라 바꾸지 않았다.
- **여섯 번째 검토(데몬의 나머지 크레이트, 읽기만)** — 구조상 낭비는 분명하나
  아래 이유로 적용하지 않았다:
  - exec 감시 스레드가 20 Hz로 그룹 멤버를 열거하고 4 Hz만 쓴다
    (`exec/mod.rs:1043`). 열거를 250 ms 안으로 옮기면 관측 트리 백엔드에서
    떨어져 나간 자손의 소유권 기록 창이 50 ms에서 250 ms로 늘어난다.
  - macOS의 per-pid sysinfo 도우미(`proc_scan.rs`의 `process_exists`·
    `process_start_time_secs`·`process_cwd`·`ancestor_pids`)가 호출마다
    `proc_listallpids` 세 번(크기 조사 두 번 + 목록 한 번)과 그 pid의 argv·env
    블록 복사를 한다(sysinfo 0.38.4). 호출처는 훅 이벤트·인계 판정처럼 드문
    경로라 절대 비용이 작고, 네이티브 재구현은 "살았지만 읽을 수 없는 pid"
    판정을 바꿀 수 있다.
  - 8 MiB가 넘는 단일 저널은 attach마다 `bounded_replay_start`가 머리부터
    다시 순회하고(`sessions.rs:831`), `read_page`는 페이지마다 세그먼트 머리에서
    시작한다(`handoff.rs:38`). 앱 재시작 한 번에 큰 저널 두 개의 재순회,
    인계 복구 시도마다 활성 세그먼트 하나의 재순회라 횟수가 적다.
  - exec 출력 스풀은 바이트 단위로 줄을 자르고 링에서 뺀다
    (`exec/output.rs:160`, `:216`). "`pop_front` 대신 `drain`"은 답이 아니다 —
    `pop_front`는 O(1)인데 `drain(..n)`은 줄마다 남은 1 MiB를 옮긴다.
  - Linux 관측 트리 백엔드의 sysinfo 전체 갱신(`linux_cgroup.rs:101`)은
    여기서 빌드·실행할 수 없어 판단하지 않았다.
- **여섯 번째 검토(웹 UI의 나머지 기능, 읽기만)** — 미측정이라 적용하지
  않았다. 측정할 것: 키 입력마다 IndexedDB에 쓰는 두 곳(프로젝트 파일 편집기는
  파일 전체를, 요약 초안 저장소는 트랜잭션 두 번 + 암호화를), 연동 패널이
  가려져도 설정 창이 열려 있는 동안 도는 게이트웨이 상태 폴링(2 s),
  스크롤백 슬라이더가 단계마다 설정 전체를 저장하고 모든 터미널에 다시
  적용하는 것.
- **정책 결정**: 툴체인 고정, `windows` feature 통일, 릴리스 프로필
  (`codegen-units = 1` + fat LTO; `panic = "abort"`는 `catch_unwind`를 쓰는
  운영 경로 때문에 불가), 테이블 8개의 보존 규칙.

## 4. 3단계 (구조 변경 — 설계 메모)

- **셸 에이전트 1급 워크로드화.** `agent_watch`가 찾은 에이전트 pid를 루트로 하는 가상
  워크로드를 만들어 측정·양보·정지를 셸 트리가 아니라 에이전트 트리 단위로 한다. 지금은
  PTY 루트에서 부모-자식 추적을 2초 캐시로 해서 재부모화된 자손이 빠져나간다.
- **무거운 자식 실행 게이트.** 프로세스 이름(`cargo`, `rustc`, `tsc`, `vitest`, `jest`, `docker`,
  `xcodebuild`, `gradle`)으로 빌드·테스트 트리를 인식하고, 압력 WARNING 이상에서 호스트 전체
  동시 k개(기본 2, RAM WARNING이면 1)만 허용. 초과분은 생성 직후 SIGSTOP, 하나가 끝나면 해제.
  같은 cwd의 트리는 한 묶음(빌드 락 때문). 인식·표시·자동 시작 지연만 3.6절에 시행했다 —
  사용자가 시작한 빌드를 멈추거나 늦추는 게이트는 시행하지 않았다.
- **Linux/Windows 보강.** Linux 비위임 환경은 `systemd-run --user --scope -p CPUWeight=`로
  사용자 슬라이스 cgroup 검토. Windows는 pid별 `NtSuspendProcess`로 정지 경로 추가.
- **디스크에 안 쓴 레코드의 메모리 전달.** 뷰가 붙은 세션의 활성 출력은 pump에서
  파일 읽기 → 비어 있으면 `flush_now` → 다시 읽기로 돌아온다(레코드당 파일 열기
  두 번, 64 KiB 버퍼 할당, CRC 두 번, 그리고 64 KiB·250 ms 버퍼링을 우회하는
  청크별 `write`). 세션에 최근 레코드(약 256 KiB)를 두어 그 안에 든 뷰는
  메모리에서 바로 배달하고, 파일은 재생과 뒤처진 뷰만 읽게 한다. 검색 지점
  (`journal_offsets`, 64레코드마다)은 writer가 세그먼트 커서를 함께 발행해야
  유지된다 — 없으면 긴 출력 뒤 꼬리쪽 재첨부가 저널 머리부터 전체 훑기로
  퇴화한다. 대가: 활성 레코드를 배달 시점에 디스크 내용과 더는 대조하지
  않는다(무결성은 재생 때만 확인). 규모는 2026-12-20에 격리 타깃에서 잴다
  (`term-pty`의 임시 테스트, 디버그 빌드). 쓰기는 싸다: `append_output`
  1–22 µs, `flush_now`까지 4–27 µs(512 B–16 KiB). 읽기가 비쌌고 대부분은
  되짚기였다 — 64레코드마다 배수 자리로 돌아가 평균 32개를 다시 검증하는
  비용이 레코드 하나에 1.4–23 µs. 3.7절의 창 끝 체크포인트로 그분은
  사라졌고, 남은 것은 읽기 한 번의 고정 비용 18–36 µs(파일 열기·64 KiB
  버퍼·`read`·CRC·복사)다. 초당 100번 읽어도 코어의 0.2–0.4%라 여전히 다른
  설계 변경보다 뒤다. 릴리스 빌드에서는 재지 않았다.

## 5. 참고: 현재 수치 한눈에

| 항목 | 값 | 위치 |
|---|---|---|
| 저널 닫힌 세그먼트 압축 | 시간당 스윕, 마지막 쓰기 1시간 뒤 gzip -6(실측 6.6배), 회당 원시 256 MiB 상한, writer·뷰 없는 세션만 | `crates/iyagi-termd/src/retention.rs` `COMPRESS_IDLE` |
| 미션 작업공간 보존 | 종료 미션의 깨끗한 worktree를 7일 뒤 자동 정리(수동 버튼과 같은 감시조건) | `retention.rs` `WORKSPACE_IDLE` |
| 무장 인계 체크포인트 | 저널·규칙 파일 fsync 10초 창(첫 관찰은 즉시) | `handoff_rules.rs` `CHECKPOINT_SYNC_EVERY` |
| 메모리 CRITICAL / WARNING / 회복 | 가용 <1GiB 또는 커널 critical / <12% 또는 커널 warn 10샘플 / ≥max(10%, S) 10초(커널 신호가 남아 있으면 회복 없음) | `crates/term-core/src/pressure.rs`, `term-platform/src/telemetry/kernel_pressure.rs` |
| CRITICAL → WARNING 하향 | 원시 분류가 CRITICAL을 벗어난 지 10초 | 같은 파일 |
| CPU WARNING / CRITICAL / 회복 | ≥85% / ≥95% / ≤70% 10초 | 같은 파일 |
| 악화 판정 | 2샘플 연속 | 같은 파일 |
| 가드 한도 | 호스트 기반: CPU 논리 코어/2(최소 2), 메모리 RAM/4(2~8GiB). 지속 CPU 20초·메모리 5초, auto_resume off | `crates/iyagi-termd/src/config.rs` `guard_policy_for_host` |
| CRITICAL 희생 | 15초 창에서 +64MiB 늘어난 것 먼저, 10초에 하나, 에피소드당 3. 정적 희생은 10초 뒤 1개(≥512MiB) | `guard.rs` 상수 |
| 메모리 회복 재개 | 3초에 하나, 정지 시점 RSS만큼 여유 필요 | `guard.rs` |
| CPU 독점 | 진입: 표본 80% 초과 / 해제: 0.5배 미만 30초 + 최소 60초(재독점이면 2배, 최대 10분) | `relief.rs` 상수 |
| 완화 복원 간격 | 3초(압력 재발 시 2배씩 최대 30초, NORMAL 5분이면 복귀) | `defaults.json` `relief_release_interval`, `relief.rs` |
| 관리 실행 동시 수 / 큐 | 2 / 64 | `defaults.json` `limits` |
| 우선순위 | 0(높음)~2(낮음), 5분마다 한 단계, NORMAL(1)까지. 크기 대기 10분이면 추월 금지 | `crates/term-core/src/queue.rs` |
| 에이전트 시작 줄 | 동시 3(압력 시 1), 간격 1.5초, CRITICAL 대기 최대 30초, 빌드·시험 대기 최대 2분(앱 복원만) | `src/features/terminal/agentStartPool.ts` |
| 정지 재훑기 | 정지 뒤 최대 4번 | `term-platform/src/group/scheduling.rs` |
| 텔레메트리 주기 / 셸 인벤토리 / 공유 스캔 나이 | 1초 / 2초 / 900ms | `crates/term-platform/src/telemetry.rs`, `defaults.json`, `proc_scan.rs` |
