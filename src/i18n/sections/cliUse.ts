import type { SectionMessages } from "../core";

/** 통합 관제와 실행 상세에서 AI CLI를 시작하고 바꾸는 문구. */
const ko = {
  "missions.cliStart.title": "AI CLI 시작",
  "missions.cliStart.folder": "시작할 폴더",
  "missions.cliStart.otherFolder": "다른 폴더 입력…",
  "missions.cliStart.folderPath": "폴더의 절대 경로",
  "missions.cliStart.blank": "비워 두면 {path}에서 시작합니다.",
  "missions.cliSwitch.action": "CLI·모델 바꾸기",
  "missions.cliSwitch.next": "실행이 끝나면 CLI와 모델을 고르는 창이 바로 열립니다.",
  "missions.cliSwitch.target": "이어서 쓸 CLI·모델",
  "missions.cliSwitch.later": "중단한 뒤 고르기",
  "missions.cliSwitch.restart": "실행이 끝나면 {model}(으)로 바로 다시 시작합니다.",
  "missions.cliSwitch.fresh": "새 실행은 처음부터 시작하며, 지금까지 바꾼 파일은 이어받지 않습니다.",
  "missions.cliSwitch.none": "이 작업에 허용된 다른 모델이 없습니다. 중단한 뒤 다른 연결을 허용해 고르거나, 먼저 설정에서 추가하세요.",
  "missions.cliSwitch.keepStopped": "다시 시작하지 않기",
  "missions.cliSwitch.failed": "‘{task}’: {model}(으)로 다시 시작하지 못했습니다. 할 일을 열어 이유를 확인하세요.",
  "missions.cliSwitch.lost": "연결이 끊겨 ‘{task}’이(가) {model}(으)로 다시 시작했는지 확인하지 못했습니다. 할 일을 열어 확인하세요.",
};

const en: typeof ko = {
  "missions.cliStart.title": "Start an AI CLI",
  "missions.cliStart.folder": "Start in",
  "missions.cliStart.otherFolder": "Another folder…",
  "missions.cliStart.folderPath": "Absolute folder path",
  "missions.cliStart.blank": "Leave blank to start in {path}.",
  "missions.cliSwitch.action": "Change CLI or model",
  "missions.cliSwitch.next": "The CLI and model picker opens as soon as the run ends.",
  "missions.cliSwitch.target": "Continue with",
  "missions.cliSwitch.later": "Choose after it stops",
  "missions.cliSwitch.restart": "As soon as the run ends, this task starts again with {model}.",
  "missions.cliSwitch.fresh": "The new run starts from the beginning and does not keep the files changed so far.",
  "missions.cliSwitch.none": "No other model is allowed for this task. Stop it and allow another connection, or add one in Settings first.",
  "missions.cliSwitch.keepStopped": "Do not restart",
  "missions.cliSwitch.failed": "“{task}” could not restart with {model}. Open the task to see why.",
  "missions.cliSwitch.lost": "The connection dropped, so it is unclear whether “{task}” restarted with {model}. Open the task to check.",
};

export const cliUseSection: SectionMessages = { ko, en };
