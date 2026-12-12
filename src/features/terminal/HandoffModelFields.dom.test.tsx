import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { setManagedRunDeps } from "../workloads/managedRunDeps";
import { HandoffModelFields } from "./HandoffModelFields";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setManagedRunDeps(null);
  vi.unstubAllGlobals();
});

it("목록 다시 불러오기를 누르면 끝난 뒤 초점을 돌려준다 — 조회 동안 단추가 사라져 초점이 문서 맨 앞으로 빠졌다", async () => {
  const answers: Array<(catalog: string[]) => void> = [];
  const handoffRoutes = vi.fn(() => new Promise((resolve) => {
    answers.push((catalog) => resolve({ opencode_openai: false, kimi_models: [], kimi_catalog: catalog }));
  }));
  setManagedRunDeps({ client: { handoffRoutes } as unknown as DaemonClient, probe: null });
  await act(async () => {
    root.render(<HandoffModelFields provider="kimi" value={{ model: "", effort: "" }} onChange={() => {}} />);
  });
  // 조회는 효과 뒤 마이크로태스크에서 시작한다 — 한 번 흘려보낸 뒤 답한다.
  const answer = async (catalog: string[]) => {
    await act(async () => {});
    await act(async () => answers.shift()!(catalog));
  };
  await answer([]);
  const retry = () => [...host.querySelectorAll("button")].find((b) => b.textContent === t("handoff.catalog"));

  // 다시 실패하면 다시 불러오기 단추로.
  retry()!.focus();
  act(() => retry()!.click());
  expect(retry()).toBeUndefined();
  await answer([]);
  expect(document.activeElement).toBe(retry());

  // 성공하면 채워진 모델 칸으로.
  act(() => retry()!.click());
  await answer(["kimi-k3"]);
  expect(retry()).toBeUndefined();
  expect(document.activeElement).toBe(host.querySelector("select"));
});
