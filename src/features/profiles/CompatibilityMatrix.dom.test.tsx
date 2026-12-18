import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { CompatibilityMatrix } from "./CompatibilityMatrix";

it("Windows 프로세스 수 상한의 툴팁과 펼친 설명을 선택한 언어로 표시한다", () => {
  const { language, setLanguage } = useI18nStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    setLanguage("en");
    act(() => root.render(<CompatibilityMatrix />));
    const cell = host.querySelector<HTMLElement>("tbody tr:first-child td:nth-of-type(3)")!;
    expect(cell.title).toContain("Job active process limit");
    act(() => setLanguage("ko"));
    expect(cell.title).toContain("Job 객체의 활성 프로세스 수 상한");
    act(() => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(cell.textContent).toContain("Job 객체의 활성 프로세스 수 상한");
    act(() => setLanguage("en"));
    expect(cell.textContent).toContain("Job active process limit");
  } finally {
    act(() => root.unmount());
    host.remove();
    setLanguage(language);
  }
});

it("호환성 표에서 키보드 초점을 유지하며 지원 사유와 출처를 펼치고 접는다", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(<CompatibilityMatrix />));
    const cpu = host.querySelector("tbody tr:nth-child(3) td:nth-of-type(2)")!;
    const reason = t("compat.reason.linux.cpu");
    const source = t("compat.source", { source: t("compat.source.r1") });
    expect(cpu.textContent).not.toContain(reason);
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    expect(toggle!.textContent).toBe(t("managed.compatMatrix.details"));
    expect(toggle!.getAttribute("tabindex")).toBe("0");
    expect(toggle!.getAttribute("aria-controls")).toBe(host.querySelector("table")!.id);
    toggle!.focus();
    act(() => toggle!.click());
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(cpu.textContent).toContain(reason);
    expect(cpu.textContent).toContain(source);
    expect(document.activeElement).toBe(toggle);
    act(() => toggle!.click());
    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(cpu.textContent).not.toContain(reason);
    expect(document.activeElement).toBe(toggle);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
