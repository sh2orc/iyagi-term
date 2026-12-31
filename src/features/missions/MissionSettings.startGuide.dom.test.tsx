/** 저장된 팀이 없을 때 설정의 시작 안내는 CLI가 있으면 새 AI 작업을, 하나도 없으면 설치와 설정을 먼저 권한다. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { MockDaemonClient } from "../daemon/mockClient";
import { MissionSettings } from "./MissionSettings";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState } from "./testSupport";

const original = useWorkbenchStore.getState();
let client: MockDaemonClient;
beforeEach(() => {
  resetAllMissionState();
  useWorkbenchStore.setState({ page: "settings", settingsGroup: "missions", missionProtocol: 1, modal: null, missionCreate: null });
  client = installMockClient();
});
afterEach(() => {
  client.dispose();
  useWorkbenchStore.setState(original, true);
  resetAllMissionState();
});

function cli(runtime: "codex" | "claude", installation: DetectedRuntime["installation"]): DetectedRuntime {
  const missing = installation === "not_found";
  return {
    runtime, installation, program: missing ? "" : "/fixture/" + runtime, version: installation === "verified" ? "1.0.0" : null,
    login: "unknown", configured_model_id: null, suggested_provider_id: runtime === "codex" ? "openai" : "anthropic",
    proven_model_id: null, models: [], verified_roles: [], grade: missing ? "not_installed" : "unverified", experimental_roles: [],
  };
}

async function open() {
  const ui = renderUi(<MissionSettings client={client} />);
  await flushAsync();
  const guide = ui.container.querySelector(".mission-start")!;
  const button = (key: string, root: Element = guide) => [...root.querySelectorAll("button")].find(item => item.textContent === t(key));
  return { ...ui, guide, button, next: () => guide.querySelector('[aria-current="step"]')?.textContent };
}

it.each([
  ["설치된 CLI", async () => ({ runtimes: [cli("codex", "verified"), cli("claude", "not_found")] })],
  ["버전 확인이 늦은 CLI", async () => ({ runtimes: [cli("codex", "timed_out"), cli("claude", "not_found")] })],
  ["감지 실패", async () => { throw new Error("offline"); }],
])("CLI가 없다고 확인되지 않으면 새 AI 작업을 먼저 권하고 빠른 설정은 선택으로 남긴다 (%s)", async (_, detect) => {
  vi.spyOn(client, "runtimeDetect").mockImplementation(detect);
  const ui = await open();
  try {
    expect(ui.next()).toContain(t("missions.start.create"));
    const setup = ui.button("missions.start.openSetup")!;
    expect(setup.closest("li")!.textContent).toContain(t("missions.start.optional") + " " + t("missions.start.setup"));
    click(setup);
    expect(document.activeElement).toBe(ui.container.querySelector(".mission-quick-setup h3"));
    click(ui.button("app.empty.missionNew")!);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", missionCreate: { kind: "mission-create" } });
  } finally { ui.unmount(); }
});

it("CLI가 하나도 없으면 설치와 설정을 먼저 권하고, 설치한 뒤 다시 찾으면 새 AI 작업으로 바꾼다", async () => {
  const detect = vi.spyOn(client, "runtimeDetect")
    .mockResolvedValue({ runtimes: [cli("codex", "not_found"), cli("claude", "not_found")] });
  const ui = await open();
  try {
    expect(ui.next()).toContain(t("missions.start.install"));
    expect(ui.guide.textContent).not.toContain(t("missions.start.optional"));
    expect(ui.button("missions.start.openSetup")!.closest("li")!.getAttribute("aria-current")).toBe("step");
    detect.mockResolvedValue({ runtimes: [cli("codex", "verified"), cli("claude", "not_found")] });
    click(ui.button("missions.quickSetup.redetect", ui.container)!);
    await flushAsync();
    expect(ui.next()).toContain(t("missions.start.create"));
    expect(ui.guide.textContent).toContain(t("missions.start.optional"));
  } finally { ui.unmount(); }
});
