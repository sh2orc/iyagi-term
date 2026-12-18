/**
 * plain Tab이 단추·체크 상자에 닿게 하는 `keepTabStops` — happy-dom(*.dom.test.tsx).
 * WebKit(기본 설정)은 `tabindex`가 없는 단추·체크 상자·라디오·링크를 Tab에서 빼고 입력 칸·목록·`tabindex`가
 * 적힌 요소에만 멈춘다. 여기서는 속성만 본다 — 어디에 멈추는지는 브라우저 시험(automation-plain-tab.spec.ts)이 본다.
 */

import { afterEach, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { keepTabStops } from "./plainTabStops";

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

function render(html: string): HTMLElement {
  host = document.body.appendChild(document.createElement("div"));
  host.innerHTML = html;
  return host;
}

it("단추·체크 상자·라디오·전송 단추·링크에만 tabindex=\"0\"을 적는다 — 입력 칸·선택란·summary는 그대로", () => {
  const page = render(`
    <button id="button">단추</button>
    <label><input id="checkbox" type="checkbox"> 체크</label>
    <label><input id="radio" type="radio" name="kind"> 라디오</label>
    <input id="submit" type="submit" value="보내기">
    <a id="link" href="#x">링크</a>
    <input id="text" type="text">
    <select id="select"><option>하나</option></select>
    <textarea id="area"></textarea>
    <details><summary id="summary">펼치기</summary><button id="inside">안</button></details>
    <input id="hidden" type="hidden">
  `);
  const stop = keepTabStops(page);
  expect(Object.fromEntries([...page.querySelectorAll<HTMLElement>("[id]")].map(node => [node.id, node.getAttribute("tabindex")])))
    .toEqual({ button: "0", checkbox: "0", radio: "0", submit: "0", link: "0", inside: "0",
      text: null, select: null, area: null, summary: null, hidden: null });
  stop();
});

it("이미 적힌 tabindex는 건드리지 않는다 — -1(프로그램으로만 초점)과 1(앞순서)", () => {
  const page = render(`<button id="programmatic" tabindex="-1">검토</button><button id="first" tabindex="1">먼저</button><button id="plain">보통</button>`);
  const stop = keepTabStops(page);
  expect(Object.fromEntries([...page.querySelectorAll<HTMLElement>("button")].map(node => [node.id, node.getAttribute("tabindex")])))
    .toEqual({ programmatic: "-1", first: "1", plain: "0" });
  stop();
});

it("나중에 그려진 단추와 빠진 tabindex도 다시 맞춘다", async () => {
  const page = render(`<button id="one">하나</button>`);
  keepTabStops(page);
  const added = document.createElement("button");
  page.appendChild(added);
  await Promise.resolve();
  expect(added.getAttribute("tabindex")).toBe("0");
  // React가 `tabIndex={-1}`을 undefined로 바꿀 때: -1로 두었다가 속성을 지운다.
  page.querySelector("button")!.setAttribute("tabindex", "-1");
  await Promise.resolve();
  expect(page.querySelector("button")!.getAttribute("tabindex")).toBe("-1");
  page.querySelector("button")!.removeAttribute("tabindex");
  await Promise.resolve();
  expect(page.querySelector("button")!.getAttribute("tabindex")).toBe("0");
});

it("새 하위 영역과 조작 대상이 된 요소만 맞추고 이미 빠진 단추는 건드리지 않는다", async () => {
  const page = render('<input type="text"><a>도움말</a>');
  const stop = keepTabStops(page);
  const group = document.createElement("div");
  group.innerHTML = '<label><input type="checkbox"></label><button tabindex="-1">검토</button>';
  const removed = document.createElement("button");
  page.append(group, removed);
  removed.remove();
  page.querySelector("input")!.type = "radio";
  page.querySelector("a")!.href = "#help";
  await Promise.resolve();
  expect([...page.querySelectorAll("input, a, button")].map(node => node.getAttribute("tabindex")))
    .toEqual(["0", "0", "0", "-1"]);
  expect(removed.hasAttribute("tabindex")).toBe(false);
  stop();
});

it("링크가 비활성화되면 자동으로 추가한 탭 정지만 제거하고 다시 활성화하면 복원한다", async () => {
  const page = render('<a href="#help">도움말</a><a href="#next" tabindex="0">다음</a><a href="#back">이전</a>');
  const stop = keepTabStops(page);
  const [help, next, back] = page.querySelectorAll("a");
  try {
    expect(help.getAttribute("tabindex")).toBe("0");
    back.setAttribute("tabindex", "-1");
    for (const link of [help, next, back]) link.removeAttribute("href");
    await Promise.resolve();
    expect(help.hasAttribute("tabindex")).toBe(false);
    expect(next.getAttribute("tabindex")).toBe("0");
    expect(back.getAttribute("tabindex")).toBe("-1");
    help.href = "#help";
    await Promise.resolve();
    expect(help.getAttribute("tabindex")).toBe("0");
  } finally {
    stop();
  }
});

it("돌려받은 함수를 부르면 더 맞추지 않는다", async () => {
  const page = render(`<button id="one">하나</button>`);
  const stop = keepTabStops(page);
  stop();
  const added = document.createElement("button");
  page.appendChild(added);
  await Promise.resolve();
  expect(added.hasAttribute("tabindex")).toBe(false);
});

it("root가 없으면 아무 일도 하지 않는다", () => {
  expect(() => keepTabStops(null)()).not.toThrow();
});

it("React와 함께: 다시 그려도 적힌 값이 남고, -1에서 돌아온 단추와 새로 생긴 단추는 0이 된다", async () => {
  function Panel() {
    const [hidden, setHidden] = useState(true);
    const [extra, setExtra] = useState(false);
    return (
      <div>
        <button id="toggle" tabIndex={hidden ? -1 : undefined} onClick={() => setHidden(false)}>토글</button>
        <button id="add" onClick={() => setExtra(true)}>추가</button>
        {extra && <button id="late">나중</button>}
      </div>
    );
  }
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root!.render(<Panel />); });
  const stop = keepTabStops(host);
  expect(host.querySelector<HTMLElement>("#toggle")!.getAttribute("tabindex")).toBe("-1");
  expect(host.querySelector<HTMLElement>("#add")!.getAttribute("tabindex")).toBe("0");
  // 다시 그리기(상태 바뀜) 뒤에도 적힌 값이 지워지지 않는다.
  await act(async () => { host!.querySelector<HTMLElement>("#toggle")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelector<HTMLElement>("#toggle")!.getAttribute("tabindex")).toBe("0");
  expect(host.querySelector<HTMLElement>("#add")!.getAttribute("tabindex")).toBe("0");
  await act(async () => { host!.querySelector<HTMLElement>("#add")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelector<HTMLElement>("#late")!.getAttribute("tabindex")).toBe("0");
  stop();
});
