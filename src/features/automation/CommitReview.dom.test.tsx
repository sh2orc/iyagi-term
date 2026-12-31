import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { RpcClientError } from "../daemon/client";
import type { AutomationCommitRequest } from "../../generated/AutomationCommitRequest";
import type { AutomationCommitResult } from "../../generated/AutomationCommitResult";
import type { AutomationPageClient } from "./AutomationPage";
import { CommitReview } from "./CommitReview";

registerCatalog("automationPage", automationPageCatalog);

async function openPreview(files: [string, string][]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { language } = useI18nStore.getState();
  useI18nStore.setState({ language: "ko" });
  const preview: AutomationCommitResult = {
    kind: "preview", ticket: "ticket-1", repo: "/repo", branch: "main", head: "a".repeat(40),
    files, excluded: 0,
  };
  let approvals = 0;
  const automationCommit = vi.fn(async (request: AutomationCommitRequest): Promise<AutomationCommitResult> => {
    if (request.action.kind === "preview") return preview;
    if (request.action.kind === "approve" && approvals++ === 0) {
      throw new RpcClientError("INVALID_ARGUMENT", "invalid message", false, { reason_code: "commit_message" });
    }
    return { kind: "committed", oid: "abc1234567890" };
  });
  const client = {
    automationCommit,
    automationList: async () => ({ rules: [], history: [] }),
  } as unknown as AutomationPageClient;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    useI18nStore.setState({ language });
    vi.unstubAllGlobals();
  });
  act(() => root.render(<CommitReview client={client} context="shell" ruleId="rule-1" sessionId="session-1"
    proposal={{ id: "proposal-1", message: "secret", count: files.length }} disabled={false} />));
  const button = (key: string, params?: Record<string, string | number>) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === t(key, params))!;
  const click = async (element: HTMLButtonElement) => act(async () => {
    element.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  await click(button("automation.commit.show"));
  return { host, click, button, automationCommit };
}

it("커밋 제목을 입력할 때 변경 파일 목록을 다시 만들지 않는다", async () => {
  const files = Array.from({ length: 24 }, (_, i): [string, string] => [`src/${i}.ts`, "-old\n+new"]);
  const rows = vi.spyOn(files, "map");
  const { host, button } = await openPreview(files);
  expect(host.querySelectorAll(".automation-commit-diff")).toHaveLength(files.length);
  expect(rows).toHaveBeenCalled();
  rows.mockClear();
  const editor = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  let title = "";
  for (const char of "fix: update file list") {
    title += char;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(editor, title);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  expect(editor.value).toBe(title);
  expect(rows).not.toHaveBeenCalled();
  act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(button("automation.commit.approve", { n: 1 }).disabled).toBe(false);
});

it("AI 커밋 승인 중 저장소가 사용 중이면 변경 보기로 초점을 돌리고 다시 검토할 때 수정한 제목을 유지한다", async () => {
  const { host, click, button, automationCommit } = await openPreview([["src/app.ts", "-old\n+new"]]);
  const editor = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(editor, "fix: title");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  let reject!: (error: Error) => void;
  automationCommit.mockImplementationOnce(() => new Promise<AutomationCommitResult>((_, fail) => { reject = fail; }));
  const approve = button("automation.commit.approve", { n: 1 });
  approve.focus();
  await click(approve);
  const section = host.querySelector("[data-commit-review]")!;
  expect(section.getAttribute("aria-busy")).toBe("true");
  expect(approve.disabled).toBe(true);
  await act(async () => reject(new RpcClientError("BUSY", "busy", true, { reason_code: "commit_busy" })));
  expect(section.getAttribute("aria-busy")).toBe("false");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.commit.busy"));
  const review = button("automation.commit.show");
  expect(document.activeElement === review).toBe(true);
  await click(review);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe("fix: title");
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
  expect(automationCommit.mock.calls.map(([request]) => request.action.kind)).toEqual(["preview", "approve", "preview"]);
});

it("커밋 제목 거절 뒤에도 파일 선택과 미리보기를 유지해 수정한 제목으로 재시도한다", async () => {
  const { host, click, button, automationCommit } = await openPreview([["src/app.ts", "@@ -1 +1 @@\n-old\n+new"]]);
  const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  act(() => checkbox.click());
  await click(button("automation.commit.approve", { n: 1 }));

  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.commit.invalid"));
  expect(checkbox.isConnected).toBe(true);
  expect(checkbox.checked).toBe(true);
  const editor = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  expect(editor.value).toBe("secret");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(editor, "fix: safe subject");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("automation.commit.approve", { n: 1 }));

  expect(automationCommit.mock.calls.map(([request]) => request.action.kind)).toEqual(["preview", "approve", "approve"]);
  expect(automationCommit.mock.calls[2][0].action).toMatchObject({
    kind: "approve", ticket: "ticket-1", paths: ["src/app.ts"], message: "fix: safe subject",
  });
  expect(host.textContent).toContain("abc1234567");
});

it("미리보기가 만료돼도 메시지 입력란과 초점을 남겨 이어 쓴 글자를 다시 불러온 뒤까지 유지한다", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => { vi.useRealTimers(); });
  const { host, click, button } = await openPreview([["src/app.ts", "-old\n+new"]]);
  const input = () => host.querySelector<HTMLInputElement>('input[type="text"]')!;
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  const expire = () => {
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.commit.expired"));
  };
  const editor = input();
  editor.focus();
  type("fix: ti");
  expire();
  // 만료된 미리보기로는 커밋할 수 없지만, 쓰던 입력란은 그대로라 끊기지 않고 이어 쓴다.
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(input() === editor && document.activeElement === editor).toBe(true);
  type("fix: title");
  await click(button("automation.commit.show"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(input().value).toBe("fix: title");

  // 만료로 사라지는 파일 선택에 있던 초점은 커밋 제안 영역으로 옮기고, 제안 밖(문서)에 있던 초점은 끌어오지 않는다.
  host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.focus();
  expire();
  expect(document.activeElement === host.querySelector("[data-commit-review]")).toBe(true);
  expect(input().value).toBe("fix: title");
  await click(button("automation.commit.show"));
  act(() => (document.activeElement as HTMLElement).blur());
  expire();
  expect(document.activeElement === document.body).toBe(true);
});

it("승인에 종류 없는 빈 응답이 오면 검토를 닫지 않고 결과 확인 안내를 띄우며, 다시 열면 쓰던 제목이 남아 있다", async () => {
  const { host, click, button, automationCommit } = await openPreview([["src/app.ts", "-old\n+new"]]);
  const editor = host.querySelector<HTMLInputElement>('input[type="text"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(editor, "fix: title");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  automationCommit.mockResolvedValueOnce({} as AutomationCommitResult);
  await click(button("automation.commit.approve", { n: 1 }));

  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("automation.commit.unknown"));
  await click(button("automation.commit.show"));
  expect(host.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe("fix: title");
  expect(automationCommit.mock.calls.map(([request]) => request.action.kind)).toEqual(["preview", "approve", "preview"]);
});
