import type { SectionMessages } from "../core";

/** 팀 관제의 동시 처리 판 문구. 작업 보드와 함께만 읽는다. */
const ko = {
  "missions.parallel.title": "동시 처리",
  "missions.parallel.now": "지금 {live}개 실행 중 · 구현은 동시에 최대 {max}개",
  "missions.parallel.free": "빈 자리",
  "missions.parallel.off": "연결 꺼짐 · 새 할 일을 받지 않음",
  "missions.parallel.elsewhere": "다른 작업에서 {count}개 실행 중",
  "missions.parallel.builtin": "앱이 직접 처리",
  "missions.parallel.waiting": "구현 할 일 {count}개가 차례를 기다립니다.",
  "missions.parallel.dependent": "구현 할 일 {count}개는 앞선 할 일이 끝나야 시작합니다.",
  "missions.parallel.planning": "계획이 나오면 구현 할 일을 CLI들이 나눠 맡습니다.",
  "missions.parallel.ordered": "통합과 검토는 차례대로 진행합니다. 구현 할 일이 다시 생기면 CLI들이 나눠 맡습니다.",
  "missions.parallel.decision": "열린 결정에 답해야 추가한 CLI가 대기 중인 할 일을 나눠 맡습니다.",
  "missions.parallel.add": "CLI를 추가해 동시에 처리",
  "missions.parallel.addHint": "고른 CLI의 설치를 확인한 뒤 이 작업의 구현을 나눠 맡깁니다. CLI 하나가 동시에 {max}개까지 맡고, 그 CLI의 사용량이 듭니다.",
  "missions.parallel.adding": "{name} 설치 확인 중…",
  "missions.parallel.added": "{name} 추가됨 · 구현을 동시에 최대 {max}개까지 실행합니다.",
  "missions.parallel.none": "추가할 수 있는 CLI 연결이 없습니다. 설정에서 연결을 만드세요.",
};

const en: Record<keyof typeof ko, string> = {
  "missions.parallel.title": "Working at the same time",
  "missions.parallel.now": "{live} running now · up to {max} building at a time",
  "missions.parallel.free": "Free",
  "missions.parallel.off": "Connection off · takes no new tasks",
  "missions.parallel.elsewhere": "{count} running in other tasks",
  "missions.parallel.builtin": "Handled by the app",
  "missions.parallel.waiting": "Build tasks waiting their turn: {count}.",
  "missions.parallel.dependent": "Build tasks waiting for earlier tasks to finish: {count}.",
  "missions.parallel.planning": "The CLIs share the build tasks once the plan is ready.",
  "missions.parallel.ordered": "Merging and review run one after another. The CLIs share any new build tasks.",
  "missions.parallel.decision": "Answer the open decision so an added CLI can take waiting tasks.",
  "missions.parallel.add": "Add a CLI to work at the same time",
  "missions.parallel.addHint": "The app checks the CLI's installation, then gives it a share of the building work. One CLI takes up to {max} tasks at a time and uses its own quota.",
  "missions.parallel.adding": "Checking the {name} installation…",
  "missions.parallel.added": "{name} added · up to {max} building at a time.",
  "missions.parallel.none": "No other CLI connection can build. Create one in settings.",
};

export const missionParallelSection: SectionMessages = { ko, en };
