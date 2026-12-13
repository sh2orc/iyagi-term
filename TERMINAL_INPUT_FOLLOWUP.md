# 터미널 입력 전달 후속 작업

## 2026-12-12 확인 결과

- `crates/term-pty/src/actor.rs`는 쓰기 결과가 `Unknown`이면 `ActorError::InputOutcomeUnknown`을 반환한다. 750ms 동안 결과가 오지 않은 요청은 `Queued`로 남는다.
- `crates/iyagi-termd/tests/input_ordering.rs`에서 실제 PTY가 막힌 뒤 세션을 취소하면 `session.input`이 `INPUT_OUTCOME_UNKNOWN`을 반환하는 것을 확인했다.
- 입력 큐는 해당 요청을 자동으로 다시 보내지 않고 뒤에 대기하던 입력도 버린다. 터미널에 경고가 뜨면 다시 입력하거나 Enter를 누르기 전에 화면에서 어디까지 전달됐는지 확인한다.
- `tests/controllerIntegration.test.ts`에서 대기 중인 Enter가 폐기되고, 다른 창의 성공과 같은 창의 `Queued` 응답에서는 경고가 유지되며, 같은 창에서 전달이 확인되면 경고가 사라지는 것을 확인했다.

## 최초 조사 당시의 경로와 문제

- 프런트엔드 입력은 `session.input` RPC를 거쳐 데몬의 입력 검증 및 actor 큐를 통과한 뒤 단일 PTY writer에서 기록된다.
- PTY 쓰기가 중간에 실패하거나 세션 종료 중 중단되면 writer는 결과를 `InputOutcome::Unknown`으로 기록한다.
- 현재 actor의 완료 대기 경로는 이 결과를 `Queued`로 반환한다. 데몬이 실패를 감지하지 못해 클라이언트가 후속 입력을 계속 보낼 수 있다.

## 최초 조사 당시의 후속 작업

1. 실제 PTY의 입력을 막고 쓰기 대기 중 PTY를 닫아 알 수 없는 쓰기 결과를 재현하는 회귀 테스트를 추가한다.
2. 실제 쓰기 실패가 확정되면 기존 `INPUT_OUTCOME_UNKNOWN` 오류로 전달되도록 actor와 데몬 경로를 최소 수정한다. 시간 초과로 여전히 진행 중인 쓰기는 기존 `Queued` 동작을 유지한다.
3. 가능하면 실제 `session.input` RPC를 사용하는 테스트에서 오류 전달과 후속 입력 중단을 확인한다.
4. 관련 테스트와 필요한 포맷 검사를 실행하고 종료 결과를 기록한다. 기존 산출물과 미커밋 변경은 보존한다.

최초 조사 시점에는 실제 PTY 경합 테스트와 수정·검증 결과가 확인되지 않았다.
