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

const tones = (pre: HTMLPreElement) => [...pre.children].map((line) => line.className);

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

it("긴 diff 상자는 Tab을 받아 키보드로 끝까지 넘길 수 있다 — 안에 초점 받을 것이 없어 WebKit에서는 닿지 못했다", () => {
  render({ reason: null, grant_root: null, details_available: true, changes: [{ path: "new.md", diff: added, kind: { type: "add" } }] });
  const box = host.querySelector<HTMLElement>('[data-testid="file-change-approval"]')!;
  expect(box.tabIndex).toBe(0);
  box.focus();
  expect(document.activeElement).toBe(box);
});
