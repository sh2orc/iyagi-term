/** 저장된 팀이 없을 때 빈 탭과 설정의 시작 안내는 같은 CLI를 '있음'으로 보고 같은 다음 단계를 권한다. */
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../generated/DetectedRuntime";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { runtimeNames } from "../features/missions/labels";
import { flushAsync, renderUi, resetAllMissionState } from "../features/missions/testSupport";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t, translate } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

// 데몬이 AI 작업에 쓰는 CLI 전부(agent_runtime/detection.rs의 RUNTIMES). mcode는 터미널에서만 실행한다.
const runtimes = ["codex", "claude", "opencode", "gemini", "kimi"] as const;

it.each([
  ...runtimes.map(kind => [kind, "missions.start.create"] as const),
  ["mcode", "missions.start.install"], [null, "missions.start.install"],
] as const)("%s만 설치되어 있으면 빈 탭과 설정이 같은 다음 단계를 안내한다", async (installed, step) => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const previousDeps = getManagedRunDeps();
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "runtimeDetect").mockResolvedValue({ runtimes: runtimes.map((runtime): DetectedRuntime => {
    const found = runtime === installed;
    return {
      runtime, program: found ? "/tools/" + runtime : "", version: found ? "1.0.0" : null,
      installation: found ? "verified" : "not_found", grade: found ? "unverified" : "not_installed", login: "unknown",
      configured_model_id: null, suggested_provider_id: runtime, proven_model_id: null, models: [],
      verified_roles: [], experimental_roles: [],
    };
  }) });
  setManagedRunDeps({ client, probe: {
    listClis: async () => installed
      ? [{ kind: installed, program: "/tools/" + installed, resolvedTarget: null, installForm: "native" }] : [],
    queryVersion: async () => null,
  } });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  const next = (guide: string) => ui.container.querySelector(guide + ' [aria-current="step"]')?.textContent;
  const settle = async () => {
    await act(async () => { await vi.dynamicImportSettled(); });
    await flushAsync();
  };
  try {
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    await settle();
    const empty = next(".empty-mission-card");
    act(() => useWorkbenchStore.getState().openSettings("missions"));
    await settle();
    expect(next(".mission-settings .mission-start"), "설정").toContain(t(step));
    expect(empty, "빈 탭").toContain(t(step));
  } finally {
    ui.unmount();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previous);
    resetAllMissionState();
  }
});

it.each([
  ["ko", "missions.start.install"], ["en", "missions.start.install"],
  ["ko", "missions.quickSetup.noneFound"], ["en", "missions.quickSetup.noneFound"],
] as const)("설치 안내는 AI 작업에 쓸 수 있는 CLI를 빠짐없이 적는다 (%s · %s)", (language, key) => {
  const text = translate(language, key);
  expect(runtimes.filter(kind => !text.includes(runtimeNames[kind]))).toEqual([]);
});
