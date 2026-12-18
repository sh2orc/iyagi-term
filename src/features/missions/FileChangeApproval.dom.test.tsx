import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { FileChangeApproval, type FileChangeRequest } from "./FileChangeApproval";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const update = "--- a/notes.md\n+++ b/notes.md\n@@ -1,3 +1,3 @@\n title\n-- old item\n+- new item\n\nMoved to: docs/notes.md";
const added = "- first bullet\n+ plus sign";

function render(request: FileChangeRequest): HTMLPreElement[] {
  act(() => root.render(<FileChangeApproval request={request} />));
  return [...host.querySelectorAll("pre")];
}

// 두 번째 구간부터 맨 앞의 개행은 이전 줄과의 구분자다.
const tones = (pre: HTMLPreElement) => [...pre.children].flatMap((span, index) =>
  (span.textContent ?? "").split("\n").slice(index === 0 ? 0 : 1).map(() => span.className),
);

it("수정 diff는 @@ 뒤의 +/- 줄만 칠하고, 추가·삭제 파일은 본문 전체를 그 색으로 칠한다 — 글자는 그대로다", () => {
  const [changed, created, removed] = render({
    reason: null, grant_root: null, details_available: true,
    changes: [
      { path: "notes.md", diff: update, kind: { type: "update", move_path: "docs/notes.md" } },
      { path: "new.md", diff: added, kind: { type: "add" } },
      { path: "gone.md", diff: added, kind: { type: "delete" } },
    ],
  });

  expect(changed.textContent).toBe(update);
  // 머리글(---/+++)과 문맥·이동 안내 줄은 칠하지 않는다. "-- old item"은 삭제 줄이다.
  expect(tones(changed)).toEqual(["", "", "diff-hunk", "", "diff-del", "diff-add", "", ""]);
  expect(created.textContent).toBe(added);
  expect(tones(created)).toEqual(["diff-add", "diff-add"]);
  expect(tones(removed)).toEqual(["diff-del", "diff-del"]);
});

it("승인 요청이 새 객체여도 같은 파일 본문은 한 번만 분석하고 유형과 본문 변경은 반영한다", () => {
  const diff = "unchanged line\n".repeat(5000);
  const show = (type: "add" | "delete", text = diff) => render({
    reason: null, grant_root: null, details_available: true,
    changes: [{ path: "data.csv", diff: text, kind: { type } }],
  })[0];
  const split = vi.spyOn(String.prototype, "split");
  try {
    for (let i = 0; i < 5; i++) show("add");
    const passes = split.mock.contexts.filter((value, i) => value === diff && Object.is(split.mock.calls[i][0], "\n"));
    expect(passes.length).toBe(1);
  } finally {
    split.mockRestore();
  }
  expect(show("delete").firstElementChild?.className).toBe("diff-del");
  expect(show("delete", "changed").textContent).toBe("changed");
});

it("긴 diff에서 색이 바뀌는 구간만 나누고 공백과 마지막 개행까지 보존한다", () => {
  const header = "--- a/data.csv\r\n+++ b/data.csv";
  const hunk = "@@ -1,2500 +1,2500 @@";
  const before = Array.from({ length: 2500 }, (_, i) => "-" + i + ", 0").join("\n");
  const after = Array.from({ length: 2500 }, (_, i) => "+" + i + ", 1").join("\n");
  const diff = [header, hunk, before, after, "", ""].join("\n");
  const [pre] = render({
    reason: null, grant_root: null, details_available: true,
    changes: [{ path: "data.csv", diff, kind: { type: "update" } }],
  });

  expect(pre.textContent).toBe(diff);
  expect(pre.childElementCount).toBe(5);
  expect([...pre.children].map((span) => [span.className, span.textContent])).toEqual([
    ["", header],
    ["diff-hunk", "\n" + hunk],
    ["diff-del", "\n" + before],
    ["diff-add", "\n" + after],
    ["", "\n\n"],
  ]);
});

it("키보드로 초점을 받은 변경 내역은 파일 변경 승인 영역으로 식별된다", () => {
  render({ reason: null, grant_root: null, details_available: true, changes: [{ path: "new.md", diff: added, kind: { type: "add" } }] });
  const box = host.querySelector<HTMLElement>('[data-testid="file-change-approval"]')!;
  box.focus();
  expect(document.activeElement).toBe(box);
  expect(box.getAttribute("role")).toBe("region");
  expect(box.getAttribute("aria-label")).toBe("파일 변경 상세 내용");
});

it("긴 diff 상자는 Tab을 받아 키보드로 끝까지 넘길 수 있다 — 안에 초점 받을 것이 없어 WebKit에서는 닿지 못했다", () => {
  render({ reason: null, grant_root: null, details_available: true, changes: [{ path: "new.md", diff: added, kind: { type: "add" } }] });
  const box = host.querySelector<HTMLElement>('[data-testid="file-change-approval"]')!;
  expect(box.tabIndex).toBe(0);
  box.focus();
  expect(document.activeElement).toBe(box);
});
