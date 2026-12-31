import { act } from "react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { RoleInstruction } from "../../generated/RoleInstruction";
import { t } from "../../i18n";
import { uploadTextArtifact } from "./artifactUpload";
import { getMissionClient, setMissionClient } from "./clientAccess";
import { RoleInstructions } from "./RoleInstructions";
import { click, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

async function setup() {
  const client = installMockClient();
  const instruction = async (role: RoleInstruction["role"], text: string): Promise<RoleInstruction> => ({
    role, source_path: ".iyagi/roles/" + role + ".md", blob_oid: (role === "lead" ? "1" : "2").repeat(40),
    artifact: await uploadTextArtifact(client, text, { mediaType: "text/markdown" }),
  });
  const body = "a".repeat(4095) + "한글 😀\n<img src=x onerror=alert(1)>";
  const lead = await instruction("lead", "Plan first");
  const builder = await instruction("builder", body);
  const mission = fakeMission({ role_instructions: [lead, builder] });
  const original = client.artifactRead.bind(client);
  const read = vi.spyOn(client, "artifactRead");
  const view = (value: Mission) => <RoleInstructions mission={value} currentRole="builder" />;
  const ui = renderUi(view(mission));
  onTestFinished(() => { ui.unmount(); vi.restoreAllMocks(); });
  const trigger = () => ui.container.querySelector<HTMLButtonElement>('[data-testid="role-instructions"]')!;
  const select = () => ui.container.querySelector("select")!;
  const text = () => ui.container.querySelector("pre")?.textContent;
  return { ...ui, original, body, lead, builder, mission, read, trigger, select, text, update: (m: Mission) => ui.rerender(view(m)) };
}

it("열기 전에는 읽지 않고 현재 역할의 원문만 검증한 뒤 경로와 전체 Git ID를 표시한다", async () => {
  const s = await setup();
  expect(s.read).not.toHaveBeenCalled();
  click(s.trigger());
  await flushAsync();
  expect(s.select().value).toBe("builder");
  expect(s.read.mock.calls.map(([p]) => [p.artifact_id, p.offset])).toEqual([
    [s.builder.artifact.id, "0"], [s.builder.artifact.id, "4096"],
  ]);
  expect(s.text()).toBe(s.body);
  expect(s.container.querySelector("img")).toBeNull();
  for (const part of [s.builder.source_path, s.mission.base_oid, s.builder.blob_oid]) {
    expect(s.container.textContent).toContain(part);
  }
  s.update(structuredClone(s.mission));
  expect(s.read).toHaveBeenCalledTimes(2);
  pressKey(s.select(), "Escape");
  expect(s.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(s.trigger());
});

it("역할 지침을 읽다가 연결이 끊겨도 역할 선택에서 Esc로 닫고 열기 버튼으로 돌아간다", async () => {
  const s = await setup();
  click(s.trigger());
  await flushAsync();
  const close = s.container.querySelector<HTMLButtonElement>("dialog button")!;
  expect(document.activeElement).toBe(close);
  pressKey(close, "Tab");
  expect(document.activeElement).toBe(s.select());
  pressKey(s.select(), "Tab");
  expect(document.activeElement).toBe(s.container.querySelector("pre"));
  act(() => setMissionClient(null));
  expect(s.container.querySelector('[role="alert"]')).not.toBeNull();
  expect(document.activeElement).toBe(s.select());
  pressKey(document.activeElement!, "Escape");
  expect(s.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(s.trigger());
});

it("재시도에 초점을 둔 채 연결이 끊기면 역할 선택에서 계속 탐색하고 Esc로 돌아간다", async () => {
  const s = await setup();
  s.read.mockRejectedValueOnce(new Error("offline"));
  click(s.trigger());
  await flushAsync();
  const close = s.container.querySelector<HTMLButtonElement>("dialog button")!;
  const retry = s.container.querySelector<HTMLButtonElement>('[role="alert"] button')!;
  expect(document.activeElement).toBe(close);
  pressKey(close, "Tab", { shiftKey: true });
  expect(document.activeElement).toBe(retry);
  act(() => setMissionClient(null));
  expect(retry.disabled).toBe(true);
  expect(document.activeElement).toBe(s.select());
  pressKey(s.select(), "Tab");
  expect(document.activeElement).toBe(close);
  pressKey(close, "Escape");
  expect(s.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(s.trigger());
});

it("같은 연결로 지시문을 다시 읽는 중에는 이전 오류와 중복 재시도를 숨긴다", async () => {
  const s = await setup();
  const client = getMissionClient()!;
  s.update({ ...s.mission, role_instructions: [s.lead] });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  s.read.mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async params => { await held; return s.original(params); });
  click(s.trigger());
  await flushAsync();
  const retry = () => s.container.querySelector<HTMLButtonElement>('[role="alert"] button');
  expect(retry()?.disabled).toBe(false);
  act(() => setMissionClient(null));
  act(() => setMissionClient(client));
  expect(s.read).toHaveBeenCalledTimes(2);
  expect(s.container.querySelector('[role="alert"]')).toBeNull();
  expect(s.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.instructions.loading"));
  await act(async () => { release(); });
  await flushAsync();
  expect(s.text()).toBe("Plan first");
  expect(s.container.querySelector('[role="status"]')).toBeNull();
  expect(s.read).toHaveBeenCalledTimes(2);
});

it("역할 전환 뒤 늦게 도착한 이전 역할은 표시하지 않고 다음 페이지도 읽지 않는다", async () => {
  const s = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  s.read.mockImplementationOnce(async params => { await held; return s.original(params); });
  click(s.trigger());
  setValue(s.select(), "lead");
  await flushAsync();
  expect(s.text()).toBe("Plan first");
  await act(async () => { release(); });
  await flushAsync();
  expect(s.text()).toBe("Plan first");
  expect(s.read).toHaveBeenCalledTimes(2);
});

it("손상된 응답을 숨기고 같은 역할을 다시 읽을 수 있다", async () => {
  const s = await setup();
  s.read.mockResolvedValueOnce({ data_b64: btoa("fake text!"), next_offset: "10", complete: true });
  s.update({ ...s.mission, role_instructions: [s.lead] });
  click(s.trigger());
  await flushAsync();
  expect(s.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.instructions.failed"));
  expect(s.text()).toBeUndefined();
  const retry = s.container.querySelector<HTMLButtonElement>('[role="alert"] button')!;
  retry.focus();
  click(retry);
  expect(document.activeElement).toBe(s.select());
  await flushAsync();
  expect(s.text()).toBe("Plan first");
  expect(document.activeElement).toBe(s.select());
  pressKey(document.activeElement!, "Escape");
  expect(s.container.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(s.trigger());
});

it("32 KiB 상한을 넘으면 읽지 않고 초기 초안 및 기록 없는 이전 미션에는 단추를 숨긴다", async () => {
  const s = await setup();
  s.update({ ...s.mission, role_instructions: [s.lead, { ...s.builder, artifact: { ...s.builder.artifact, bytes: "32769" } }] });
  click(s.trigger());
  await flushAsync();
  expect(s.container.querySelector('[role="alert"]')).not.toBeNull();
  expect(s.container.querySelector('[role="alert"] button')).toBeNull();
  expect(s.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.reason.roleInstructionInvalid"));
  expect(s.read).not.toHaveBeenCalled();
  setValue(s.select(), "lead");
  await flushAsync();
  expect(s.text()).toBe("Plan first");
  expect(s.container.querySelector('[role="alert"]')).toBeNull();
  for (const mission of [fakeMission(), fakeMission({ role_instructions: [] }), { ...s.mission, state: "draft" as const }]) {
    s.update(mission);
    expect(s.trigger()).toBeNull();
    expect(s.container.querySelector("dialog")).toBeNull();
  }
});

it("역할 지침 단추와 창 안의 닫기는 누르고 있는 Enter의 반복을 받지 않고, 새로 누른 Enter는 받는다", async () => {
  const s = await setup();
  // happy-dom은 keydown을 click으로 바꾸지 않아, 단추의 누름을 막았는지를 기본 동작 취소 여부로 본다.
  const prevented = (element: Element, repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(prevented(s.trigger(), true)).toBe(true);
  expect(prevented(s.trigger(), false)).toBe(false);
  click(s.trigger());
  await flushAsync();
  const close = s.container.querySelector<HTMLButtonElement>('dialog button[aria-keyshortcuts="Escape"]')!;
  expect(prevented(close, true)).toBe(true);
  expect(prevented(close, false)).toBe(false);
  expect(s.container.querySelector("dialog")).not.toBeNull();
});
