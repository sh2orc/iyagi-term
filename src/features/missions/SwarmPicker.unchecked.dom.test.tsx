/** 새 AI 작업: 파일은 찾았지만 버전을 확인하지 못한 CLI를 숨기지 않고, 켤 수 있는 것처럼 보이지도 않는다. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { InstallationStatus } from "../../generated/InstallationStatus";
import type { MissionCreateParams } from "../../generated/MissionCreateParams";
import { t } from "../../i18n";
import { MissionCreate } from "./MissionCreate";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

const program = "/opt/tools/bin/codex";
let client: ReturnType<typeof installMockClient>;
let codex: InstallationStatus, others: "missing" | "ready";
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  localStorage.removeItem("iyagi.missionCrew.v1");
  client = installMockClient();
  const detect = client.runtimeDetect.bind(client);
  const change = (cli: DetectedRuntime): DetectedRuntime => cli.runtime === "codex"
    ? codex === "verified" ? cli : { ...cli, program, version: null, installation: codex, grade: "unverified", verified_roles: [], experimental_roles: [] }
    : others === "ready" ? cli : { ...cli, program: "", version: null, installation: "not_found", grade: "not_installed", alt_models: [] };
  vi.spyOn(client, "runtimeDetect").mockImplementation(async () => ({ runtimes: (await detect()).runtimes.map(change) }));
});
afterEach(() => { client.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem("iyagi.missionCrew.v1"); });

async function open() {
  const ui = renderUi(<MissionCreate initialRepositoryPath="/fixture" onClose={vi.fn()} />);
  await flushAsync(30);
  setValue(ui.container.querySelector("textarea")!, "Fix the sign-in error");
  await flushAsync(6);
  const find = <E extends HTMLElement>(selector: string) => ui.container.querySelector<E>(selector);
  return { ui, find, rows: () => [...ui.container.querySelectorAll(".swarm-others li")].map(row => row.textContent!) };
}

it.each(["failed", "timed_out", "output_limit", "unrecognized_version"] as const)("Codex만 있고 버전 확인이 %s이면 미확인 상태와 원인을 보이고 시작하지 않는다", async status => {
  codex = status; others = "missing";
  const create = vi.spyOn(client, "missionCreate"), save = vi.spyOn(client, "bindingSave");
  const { ui, find, rows } = await open();
  try {
    const [row, ...rest] = rows();
    expect(rest).toEqual([]);
    for (const text of ["Codex", t("missions.quickSetup.versionUnknown"), t(`missions.settings.probeStatus.${status}`), program]) expect(row).toContain(text);
    // It is no choice: nothing to turn on, and no hint to turn one on, sign in or install.
    expect(find("[data-testid=swarm-codex]")).toBeNull();
    const reason = find("[data-testid=create-submit-reason]")!, picker = find("[data-testid=swarm-picker]")!;
    for (const place of [reason, picker]) expect(place.textContent).toContain(t("missions.swarm.hintUnchecked"));
    for (const hint of ["hintNone", "hintFix", "hintMissing"]) expect(picker.textContent).not.toContain(t(`missions.swarm.${hint}`));
    click(reason.querySelector("button")!);
    expect(document.activeElement).toBe(find(".swarm-others li button"));
    click(find("[data-testid=create-submit]")!);
    await flushAsync(30);
    expect(create).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it("다른 CLI로 시작할 수 있어도 확인하지 못한 Codex를 알리고 팀에는 넣지 않는다", async () => {
  codex = "timed_out"; others = "ready";
  const create = vi.spyOn(client, "missionCreate");
  const { ui, find, rows } = await open();
  try {
    expect(rows()).toEqual([expect.stringContaining(t("missions.settings.probeStatus.timed_out"))]);
    expect(find("[data-testid=swarm-picker]")!.textContent).not.toContain(t("missions.swarm.hintUnchecked"));
    click(find("[data-testid=create-submit]")!);
    await flushAsync(60);
    const params = create.mock.calls[0][0] as MissionCreateParams;
    const used = (await client.bindingList()).bindings.filter(binding => params.policy.allowed_binding_ids.includes(binding.id));
    expect(used.map(binding => binding.runtime)).toEqual(["claude"]);
  } finally { ui.unmount(); }
});

it("다시 찾아 버전이 확인되면 안내를 거두고 Codex를 켠다", async () => {
  codex = "timed_out"; others = "missing";
  const { ui, find, rows } = await open();
  try {
    expect(rows()).toHaveLength(1);
    codex = "verified";
    click([...ui.container.querySelectorAll<HTMLElement>(".mission-team-single button")].find(item => item.textContent === t("missions.quickSetup.redetect"))!);
    await flushAsync(30);
    expect(rows()).toEqual([]);
    expect(find<HTMLInputElement>("[data-testid=swarm-codex]")!.checked).toBe(true);
  } finally { ui.unmount(); }
});

it("설치되지 않은 CLI는 확인 실패로 적지 않는다", async () => {
  codex = "not_found"; others = "missing";
  const { ui, find, rows } = await open();
  try {
    expect(rows()).toEqual([]);
    expect(find("[data-testid=swarm-picker]")!.textContent).toContain(t("missions.swarm.hintMissing"));
  } finally { ui.unmount(); }
});
