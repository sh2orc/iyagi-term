/**
 * agent-view 탭(05 §2·§6): 이 보기가 요청한 동기화가 끝나기 전에는 "기록 없음"을 판단하지 않고
 * 로딩으로 보이며, 끝난 뒤에도 할 일이 없을 때만 탭 닫기를 권한다.
 */

import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { MissionAgentView } from "./MissionAgentView";
import { startMissionSync, useMissionStore } from "./store";
import { click, fakeMission, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, uploadMockText } from "./testSupport";

vi.mock("./RunDetail", async () => {
  const { createElement } = await import("react");
  return {
    RunDetail: (props: { task: { id: string; title: string } }) =>
      createElement("div", { "data-testid": "run-detail", "data-task-id": props.task.id }, props.task.title),
  };
});

const realSyncMission = useMissionStore.getState().syncMission;

beforeEach(() => {
  resetAllMissionState();
  useMissionStore.setState({ syncMission: realSyncMission });
});

function settledStatus(missionId: string): void {
  useMissionStore.setState((state) => ({
    sync: { ...state.sync, [missionId]: { atSeq: "5", revision: "5", loading: false, error: null, dirty: false, hintSeq: null } },
  }));
}

describe("MissionAgentView 기록 없음 판단", () => {
  it("이전 동기화 결과에 할 일이 없어도, 이 보기의 동기화가 끝나기 전에는 기록 없음 대신 로딩을 보인다", async () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    seedStore({ missions: [mission] });
    settledStatus(mission.id);
    const pending: { finish: (() => void) | null } = { finish: null };
    useMissionStore.setState({
      syncMission: (missionId: string) =>
        new Promise<void>((resolve) => {
          pending.finish = () => {
            seedStore({ tasks: [task] });
            settledStatus(missionId);
            resolve();
          };
        }),
    });
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
    try {
      await flushAsync(2);
      expect(ui.container.querySelector("[data-testid=mission-not-found]")).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.sync.loading"));
      act(() => pending.finish?.());
      await flushAsync(2);
      expect(ui.container.querySelector("[data-testid=mission-not-found]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=run-detail]")?.getAttribute("data-task-id")).toBe(task.id);
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: realSyncMission });
    }
  });

  it("이 보기의 동기화가 끝났는데도 할 일이 없으면 탭 닫기를 권한다", async () => {
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    useMissionStore.setState({
      syncMission: async (missionId: string) => {
        settledStatus(missionId);
      },
    });
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId="task-gone" />);
    try {
      await flushAsync(2);
      expect(ui.container.querySelector("[data-testid=mission-not-found]")?.textContent).toContain(t("missions.notFound.title"));
    } finally {
      ui.unmount();
      useMissionStore.setState({ syncMission: realSyncMission });
    }
  });
});

describe("MissionAgentView 조회 실패 복구", () => {
  it.each([
    { error: new RpcClientError("AUTH_REQUIRED", "session expired"), message: "missions.error.code.authRequired" },
    { error: new RpcClientError("BUSY", "snapshot is busy"), message: "missions.error.code.busy" },
    { error: new Error("snapshot read failed"), message: "missions.error.generic" },
  ])("첫 조회 실패($message)를 알리고 같은 탭에서 다시 조회한다", async ({ error, message }) => {
    const client = installMockClient();
    const mission = fakeMission({ goal_ref: await uploadMockText(client, "작업 목표") });
    const task = fakeTask(mission.id, "running");
    const snapshot = vi.spyOn(client, "missionSnapshot").mockRejectedValueOnce(error).mockResolvedValueOnce({
      snapshot_id: "snapshot-2",
      mission_id: mission.id,
      at_seq: "5",
      revision: mission.revision,
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }],
      next_cursor: null,
      expires_at: mission.created_at,
    });
    const stop = startMissionSync(client);
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
    try {
      await flushAsync(2);
      expect(ui.container.textContent).not.toContain(t("missions.sync.loading"));
      const alert = ui.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t(message));
      expect(alert?.querySelector("details")?.textContent).toContain(error.message);
      expect(snapshot).toHaveBeenCalledTimes(1);

      if (message === "missions.error.code.authRequired") {
        const login = alert?.querySelector('[data-action="login"]');
        expect(login?.textContent).toBe(t("missions.error.action.login"));
        click(login!);
        expect(alert?.textContent).toContain(t("missions.error.loginHelp"));
        expect(snapshot).toHaveBeenCalledTimes(1);
      }
      const retry = ui.container.querySelector('[data-action="retry"]');
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));
      click(retry!);
      expect(ui.container.textContent).toContain(t("missions.sync.loading"));
      expect(ui.container.querySelector("button")).toBeNull();
      await flushAsync(2);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(snapshot).toHaveBeenLastCalledWith({ mission_id: mission.id, snapshot_id: null, cursor: null });
      expect(ui.container.querySelector("[data-testid=run-detail]")?.textContent).toBe(task.title);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      ui.unmount();
      stop();
    }
  });
});

describe("MissionAgentView 다시 시도 초점", () => {
  it.each(["INTERNAL", "AUTH_REQUIRED"] as const)("%s로 다시 실패하면 새 알림의 다시 시도로 초점을 옮긴다", async code => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const client = installMockClient();
    const refused = new RpcClientError(code, code === "AUTH_REQUIRED" ? "session expired" : "socket closed");
    vi.spyOn(client, "missionSnapshot").mockRejectedValueOnce(refused).mockRejectedValueOnce(refused);
    const stop = startMissionSync(client);
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
    try {
      await flushAsync(2);
      const retry = ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      click(retry);
      expect(retry.isConnected).toBe(false);
      // 브라우저는 지워진 단추의 초점을 문서로 돌린다 — happy-dom에서도 같은 자리에서 시작하게 맞춘다.
      const sink = document.body.appendChild(document.createElement("input"));
      sink.focus();
      sink.remove();
      await flushAsync(2);
      const again = ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]');
      expect(again).not.toBeNull();
      expect(document.activeElement).toBe(again);
    } finally {
      ui.unmount();
      stop();
    }
  });
});

describe("MissionAgentView 머리글 목표", () => {
  it("목표 조회 실패를 알리고 상세를 유지한 채 목표만 다시 읽는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ goal_ref: await uploadMockText(client, "복구된 목표") });
    const task = fakeTask(mission.id, "running");
    seedStore({ missions: [mission], tasks: [task] });
    const syncMission = vi.fn(async () => settledStatus(mission.id));
    useMissionStore.setState({ syncMission });
    const read = vi.spyOn(client, "artifactRead").mockRejectedValueOnce(new Error("offline"));
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
    try {
      const header = ui.container.querySelector(".mission-header-title")!;
      const detail = ui.container.querySelector("[data-testid=run-detail]");
      expect(detail).not.toBeNull();
      expect.soft(header.querySelector('[role="status"]')?.textContent).toBe(t("missions.agentView.goalLoading"));
      await flushAsync(4);
      expect(header.querySelector('[role="alert"]')?.textContent).toContain(t("missions.agentView.goalFailed"));
      expect(read).toHaveBeenCalledTimes(1);
      click(header.querySelector("button")!);
      expect(header.querySelector('[role="status"]')?.textContent).toBe(t("missions.agentView.goalLoading"));
      await flushAsync(4);
      expect(header.textContent).toContain("복구된 목표");
      expect(header.querySelector('[role="alert"], button')).toBeNull();
      expect(ui.container.querySelector("[data-testid=run-detail]")).toBe(detail);
      expect(read).toHaveBeenCalledTimes(2);
      expect(syncMission).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  async function headerGoal(goal: string): Promise<Element> {
    const client = installMockClient();
    const mission = fakeMission({ goal_ref: await uploadMockText(client, goal) });
    const task = fakeTask(mission.id, "running");
    seedStore({ missions: [mission], tasks: [task] });
    useMissionStore.setState({ syncMission: async () => settledStatus(mission.id) });
    const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
    await flushAsync(4);
    const line = ui.container.querySelector(".mission-header-title .muted")!;
    const copy = line.cloneNode(true) as Element;
    ui.unmount();
    return copy;
  }

  it("80자에서 자른 목표는 …로 잘렸음을 보이고, 전체 목표는 툴팁으로 보인다", async () => {
    // 경계의 이모지(서로게이트 쌍)를 반으로 가르지 않는다.
    const goal = `${"가".repeat(79)}😀 그리고 나머지 요구 사항`;
    const line = await headerGoal(goal);
    expect(line.textContent).toBe(`· ${"가".repeat(79)}😀…`);
    expect(line.getAttribute("title")).toBe(goal);
  });

  it("80자 이하 목표는 그대로 보인다", async () => {
    const line = await headerGoal("로그인 기능을 구현해 주세요.");
    expect(line.textContent).toBe("· 로그인 기능을 구현해 주세요.");
  });

  it("80번째 글자가 자모로 분리된 한글이면 글자를 온전히 보이고 말줄임표를 붙이지 않는다", async () => {
    const goal = "가".repeat(79) + "한".normalize("NFD");
    const line = await headerGoal(goal);
    expect(line.textContent).toBe(`· ${goal}`);
    expect(line.getAttribute("title")).toBe(goal);
  });

  it.each(["👩🏽‍💻", "🇰🇷", "e\u0301"])("80번째 글자 %s 전체를 보인 뒤에만 줄임표를 붙인다", async (last) => {
    const preview = "가".repeat(79) + last;
    const goal = preview + " 추가 요구 사항";
    const line = await headerGoal(goal);
    expect(line.textContent).toBe(`· ${preview}…`);
    expect(line.getAttribute("title")).toBe(goal);
  });
});
