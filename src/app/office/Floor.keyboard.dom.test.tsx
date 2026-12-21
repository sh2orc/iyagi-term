// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Floor } from "./Floor";
import type { Seat } from "./Desk";

it("같은 좌석의 메모가 늘면 초점을 유지하고 실행이 바뀌면 좌석으로 복귀한다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const opened: string[] = [];
  const render = (runId: string, count: number) => act(async () => root.render(
    <Floor mission current="api" select={() => {}} openNotes={(id, run) => opened.push(id + "/" + run)}
      seats={[{ id: "api", title: "API", subtitle: "", status: "", tone: "running",
        notes: { runId, count, pending: count, label: String(count) } }]} />,
  ));
  const shortcut = () => host.querySelector<HTMLButtonElement>(".office-note-seats")!;
  try {
    await render("first", 1);
    const first = shortcut();
    first.focus();
    await render("first", 2);
    expect(document.activeElement).toBe(first);
    await render("second", 1);
    expect(first.isConnected).toBe(false);
    expect(document.activeElement).toBe(host.querySelector('.office-desk[aria-pressed="true"]'));
    expect(opened).toEqual([]);
    await act(async () => shortcut().click());
    expect(opened).toEqual(["api/second"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("실행 바로가기의 대상이 끝나면 선택 좌석으로 복귀하고 다음 실행 탐색은 계속할 수 있다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (current: string, finished = false) => act(async () => root.render(
    <Floor mission current={current} select={() => {}} seats={[
      { id: "plan", title: "Plan", subtitle: "", status: "", tone: "waiting" },
      { id: "api", title: "API", subtitle: "", status: "", tone: finished ? "finished" : "running" },
      { id: "ui", title: "UI", subtitle: "", status: "", tone: "running" },
    ]} />,
  ));
  try {
    await render("plan");
    const shortcut = host.querySelector<HTMLButtonElement>(".office-running-seat")!;
    expect(shortcut.textContent).toContain("API");
    shortcut.focus();
    await render("plan");
    expect(document.activeElement).toBe(shortcut);
    await render("plan", true);
    expect(host.querySelector(".office-running-seat")?.textContent).toContain("UI");
    expect(document.activeElement).toBe(host.querySelector('.office-desk[aria-pressed="true"]'));
    await render("api");
    const next = host.querySelector<HTMLButtonElement>(".office-running button[aria-label]")!;
    next.focus();
    await render("ui");
    expect(document.activeElement).toBe(next);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("자동 추적 대상이 바뀌면 모델 선택 버튼의 초점은 새 좌석으로 돌아간다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const seats: Seat[] = ["API", "UI"].map(id => ({
    id, title: id, subtitle: "", status: "모델 선택", tone: "attention",
  }));
  const render = (current: string) => act(async () => root.render(
    <Floor mission following current={current} seats={seats} select={() => {}} chooseModel={() => {}} />,
  ));
  try {
    await render("API");
    const button = host.querySelector<HTMLButtonElement>(".office-seat-model")!;
    button.focus();
    await render("API");
    expect(document.activeElement).toBe(button);
    await render("UI");
    expect(button.isConnected).toBe(false);
    expect(host.querySelector(".office-seat-model")?.getAttribute("aria-label")).toContain("UI");
    const selected = host.querySelector('.office-desk[aria-pressed="true"]');
    expect(selected?.textContent).toContain("UI");
    expect(document.activeElement).toBe(selected);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("마지막 좌석이 상태를 벗어나도 초점 있는 상태 바로가기 단추를 disabled로 만들지 않는다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const seat = (tone: Seat["tone"]): Seat => ({ id: "a", title: "A", subtitle: "", status: "", tone });
  const render = (tone: Seat["tone"]) => act(async () => root.render(<Floor mission seats={[seat(tone)]} current="a" select={() => {}} />));
  await render("running");
  const button = host.querySelector<HTMLButtonElement>('.office-summary button[data-tone="running"]')!;
  button.focus();
  await render("finished");
  // happy-dom은 disabled가 된 단추의 초점을 버리지 않으므로 속성으로 확인한다. Chromium·WebKit은 body로 옮긴다.
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(button);
  await act(async () => root.unmount());
  host.remove();
});

it.each([
  ["검색 결과 이동", ".office-finder button"],
  ["검색 결과 좌석", ".office-search-results button"],
  ["선행 작업 링크", ".office-links button"],
])("실시간 갱신이 초점 있는 %s 단추를 없애거나 막아도 초점을 잃지 않는다", async (_, selector) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (status: string, parents: string[]) => act(async () => root.render(<Floor mission current="a" select={() => {}} seats={[
    { id: "a", title: "A", subtitle: "", status: "", tone: "waiting", parents },
    { id: "b", title: "B", subtitle: "", status, tone: "running" },
  ]} />));
  await render("needle", ["b"]);
  const input = host.querySelector<HTMLInputElement>(".office-finder input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = host.querySelector<HTMLButtonElement>(selector)!;
  await act(async () => button.focus());
  await render("", []);
  const fallback = selector === ".office-search-results button" ? input : host.querySelector('[aria-pressed="true"].office-desk');
  expect(document.activeElement).toBe(button.isConnected ? button : fallback);
  expect((document.activeElement as HTMLButtonElement).disabled).toBeFalsy();
  expect(input.value).toBe("needle");
  await act(async () => root.unmount());
  host.remove();
});
