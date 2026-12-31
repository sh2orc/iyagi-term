/**
 * 대상 터미널 선택(폼의 TerminalPicker)의 줄이 보여 주는 AI CLI와 폴더를 체크칸의 설명으로 잇는다 — happy-dom.
 *
 * 체크칸의 이름은 aria-label("탭 · 제목 #n")이라 줄에 보이는 AI CLI 표시와 폴더는 이름에 들지 않는다. 폴더는 목록이
 * 두 열 이상이면 숨고(display: none) 줄의 title(마우스 툴팁)에만 남는다 — Tab으로 고르는 사람에게는 같은 제목의
 * 터미널이 어느 폴더에서 어느 AI CLI를 돌리는지 전해지지 않았다. 숨은 요소도 aria-describedby로 가리키면 설명에 든다
 * (실제 엔진의 계산은 tests/terminal-ui/automation-target-row-description.spec.ts).
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { makeLeaf } from "../terminal/splitTree";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

function pane(leafId: string, more: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`,
    title: "zsh", terminalTitle: null, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, agent: null, ...more,
  } as PaneMeta;
}

/** 같은 제목의 터미널 셋: a는 Claude Code를 홈 아래 폴더에서, b는 맨 셸을 다른 폴더에서, c는 폴더도 AI CLI도 모른다. */
async function openForm(): Promise<HTMLInputElement[]> {
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("a", "view-a"),
        second: { kind: "split", id: "split-2", axis: "row", ratio: 0.5, first: makeLeaf("b", "view-b"), second: makeLeaf("c", "view-c") },
      },
    }],
    panes: {
      a: pane("a", { cwd: "/Users/me/app", agent: { agent: "claude", pid: 1, detected_at_ms: 1 } as PaneMeta["agent"] }),
      b: pane("b", { cwd: "/srv/api" }),
      c: pane("c"),
    },
    page: "automation", homeDir: "/Users/me", automationLeafId: "a", modal: null, toast: null, focusedLeafId: "a",
  } as never);
  const client = {
    automationList: async () => ({ rules: [], history: [] }),
    scheduleList: async () => [],
    automationAiGet: async () => ({ config: null }),
  } as unknown as AutomationPageClient;
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { container!.querySelector<HTMLButtonElement>(".automation-ai-intro button")!.click(); });
  await act(async () => { await Promise.resolve(); });
  return [...container.querySelectorAll<HTMLInputElement>(".automation-picker-item input")];
}

/** aria-describedby가 가리키는 요소들의 글 — 가리키는 요소가 없으면 빠진다. */
const description = (box: HTMLInputElement): string[] => (box.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
  .map((id) => document.getElementById(id)?.textContent ?? `(missing ${id})`);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useWorkbenchStore.setState({ tabs: [], panes: {}, focusedLeafId: null, automationLeafId: null, homeDir: null });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null, terminalQuery: "" });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.unstubAllGlobals();
});

it("대상 체크칸은 줄에 보이는 AI CLI와 폴더를 설명으로 전한다 — 이름은 그대로다", async () => {
  const boxes = await openForm();
  expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual(["work · zsh #1", "work · zsh #2", "work · zsh #3"]);
  expect(description(boxes[0])).toEqual(["Claude Code", "~/app"]);
  expect(description(boxes[1])).toEqual(["/srv/api"]);
});

it("AI CLI도 폴더도 모르는 터미널의 체크칸은 빈 설명을 가리키지 않는다", async () => {
  const boxes = await openForm();
  expect(boxes[2].hasAttribute("aria-describedby")).toBe(false);
});

it("설명의 id는 줄마다 달라 다른 터미널의 폴더를 읽지 않는다", async () => {
  const boxes = await openForm();
  const ids = boxes.flatMap((box) => (box.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
  for (const id of ids) expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
});
