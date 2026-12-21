// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useI18nStore } from "../../i18n";
import { Floor } from "./Floor";

// 결과 묶음 이름이 입력란 안내문("좌석 검색 · 예시 #7 …")을 되풀이하면 화면낭독기가 결과에 들어갈 때마다 없는 좌석 번호를 읽는다.
it.each([
  ["ko", "1건", "0건"],
  ["en", "1 found", "0 found"],
] as const)("좌석 검색 결과 묶음은 입력란 안내문 대신 결과 수로 이름 붙인다 (%s)", async (language, one, none) => {
  const previous = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Floor mission current="a" select={() => {}} seats={[
      { id: "a", title: "A", subtitle: "", status: "", tone: "waiting" },
      { id: "b", title: "B", subtitle: "", status: "needle", tone: "running" },
    ]} />));
    const input = host.querySelector<HTMLInputElement>(".office-finder input")!;
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("needle");
    const group = () => host.querySelector(".office-search-results")!;
    expect(group().getAttribute("role")).toBe("group");
    expect(group().getAttribute("aria-label")).toBe(one);
    expect(group().getAttribute("aria-label")).not.toBe(input.getAttribute("aria-label"));
    expect(group().querySelectorAll("button")).toHaveLength(1);
    await type("nothing-matches");
    expect(group().getAttribute("aria-label")).toBe(none);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useI18nStore.setState({ language: previous });
  }
});
