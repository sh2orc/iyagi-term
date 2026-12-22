import { beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import * as submission from "./messageSubmission";
import FleetSpaces from "./FleetSpaces";
import { roomIndex } from "./MissionMap";
import { createInstructionLog, RoomInstructionReport } from "./RoomInstructionReport";
import { RoomInstructions, type InstructionDrafts } from "./RoomInstructions";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue, uploadMockText } from "./testSupport";

beforeEach(resetAllMissionState);

it.each(["stop", "leave"])("%s 후 처리 중이던 한 팀의 결과만 기록하고 대기 팀은 보내지 않는다", async action => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const rooms = [fakeMission(), fakeMission(), fakeMission()];
  let finish!: () => void;
  const pending = new Promise<"saved">(resolve => { finish = () => resolve("saved"); });
  const send = vi.spyOn(submission, "sendRoomInstruction").mockReturnValue(pending);
  const log = createInstructionLog();
  const ui = renderUi(<RoomInstructions log={log} label="Build" rooms={rooms} disabled={false}
    current={() => true} close={vi.fn()} />);
  try {
    setValue(ui.container.querySelector("textarea")!, "비공개 요청 본문");
    click(ui.container.querySelector(".fleet-recipient-tools button"));
    click(ui.container.querySelector("button.primary"));
    expect(ui.container.querySelectorAll("[data-result=queued]")).toHaveLength(2);
    if (action === "stop") {
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.space.stop"))!);
    } else {
      ui.rerender(<RoomInstructionReport log={log} />);
    }
    expect(ui.container.querySelectorAll("[data-result=notSent]")).toHaveLength(2);
    expect(ui.container.querySelector("[data-result=inFlight]")).toBeTruthy();
    finish();
    await flushAsync();
    expect(send).toHaveBeenCalledTimes(1);
    expect(log.busy()).toBe(false);
    const locate = vi.fn();
    ui.rerender(<RoomInstructionReport log={log} missions={[rooms[1]]} locate={locate} />);
    expect(ui.container.querySelectorAll(".fleet-receipt button")).toHaveLength(1);
    click(ui.container.querySelector(".fleet-receipt button"));
    expect(locate).toHaveBeenCalledWith(rooms[1].id);
    expect(ui.container.querySelectorAll("[data-result=saved]")).toHaveLength(1);
    expect(ui.container.querySelectorAll("[data-result=notSent]")).toHaveLength(2);
    click(ui.container.querySelector(".fleet-unconfirmed"));
    expect(ui.container.querySelector("[data-result=saved]")).toBeNull();
    expect(ui.container.querySelectorAll("[data-result=notSent]")).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.read())).not.toContain("비공개 요청 본문");
  } finally { finish(); ui.unmount(); send.mockRestore(); client.dispose(); }
});

it.each([false, true])("구역 명단만 펼쳐 화면 밖 팀을 선택하고 전송 직전에 필터를 다시 확인한다 (제외 %s)", async removed => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(submission, "sendRoomInstruction").mockResolvedValue("saved");
  const teams = Array.from({ length: 24 }, () => fakeMission({ state: "completed" }));
  const extra = fakeMission({ title: "Offscreen" });
  const other = fakeMission({ title: "Other", repository_path: "/other" });
  const groups = new Map<string, string>();
  const view = (missions: typeof teams) => <FleetSpaces missions={missions} zones={roomIndex(missions, groups)}
    groupNames={groups} cliByBinding={null} onOpen={vi.fn()} targetsCurrent={() => true} />;
  const ui = renderUi(view([...teams, extra, other]));
  try {
    click(ui.container.querySelector(".fleet-zone-sign button"));
    expect(ui.container.querySelectorAll(".fleet-recipients label")).toHaveLength(24);
    click(ui.container.querySelector(".fleet-roster button"));
    expect(ui.container.querySelectorAll(".fleet-recipients label")).toHaveLength(25);
    expect(ui.container.querySelector(".fleet-recipients input:checked")).toBeNull();
    expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(24);
    click(ui.container.querySelector(".fleet-recipient-tools button"));
    expect(ui.container.querySelectorAll(".fleet-recipients input:checked")).toHaveLength(1);
    setValue(ui.container.querySelector("textarea")!, "현황 알려줘");
    if (removed) ui.rerender(view(teams));
    click(ui.container.querySelector("button.primary"));
    await flushAsync();
    if (removed) {
      expect(send).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".fleet-instructions [role=alert]")).toBeTruthy();
    } else {
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(extra);
      click(ui.container.querySelector(".fleet-receipt button"));
      expect(document.activeElement?.getAttribute("data-space-id")).toBe(extra.id);
      expect(ui.container.querySelector(".fleet-instructions")).toBeNull();
    }
  } finally { ui.unmount(); send.mockRestore(); client.dispose(); }
});

it("검색으로 선택한 팀이 가려지면 전송을 막고 구역별로 본문만 복원한다", () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const rooms = [fakeMission({ title: "Alpha" }), fakeMission({ title: "Beta" })];
  const drafts: InstructionDrafts = new Map();
  const panel = (key: string) => <RoomInstructions key={key} label={key} rooms={rooms} disabled={false}
    current={() => true} close={vi.fn()} draftKey={key} drafts={drafts} />;
  const ui = renderUi(panel("A"));
  const field = () => ui.container.querySelector("textarea")!;
  const send = () => ui.container.querySelector<HTMLButtonElement>("button.primary")!;
  try {
    setValue(field(), "모델 점검");
    click(ui.container.querySelector(".fleet-recipient-tools button"));
    expect(send().disabled).toBe(false);
    const search = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    setValue(search, "alpha");
    expect(send().disabled).toBe(true);
    expect(ui.container.querySelector(".fleet-recipient-tools [role=status]")).toBeTruthy();
    click(ui.container.querySelector(".fleet-review-teams"));
    expect(ui.container.querySelectorAll(".fleet-recipients input:checked")).toHaveLength(2);
    expect(send().disabled).toBe(false);
    click(ui.container.querySelector(".fleet-review-teams"));
    expect(send().disabled).toBe(true);
    const restored = ui.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(restored.value).toBe("alpha");
    setValue(restored, "");
    expect(send().disabled).toBe(false);
    ui.rerender(panel("B"));
    expect(field().value).toBe("");
    ui.rerender(panel("A"));
    expect(field().value).toBe("모델 점검");
    expect(send().disabled).toBe(true);
    expect(ui.container.querySelector("input:checked")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("표시된 팀 중 선택한 Lead에게만 보내고 개인 초안과 종료된 팀을 보호한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const template = fakeMission();
  await client.missionCreate({ request_id: crypto.randomUUID(), title: template.title,
    repository_path: template.repository_path, expected_base_oid: template.base_oid,
    goal_ref: await uploadMockText(client, "목표"), requirements: template.requirements,
    policy: template.policy, role_bindings: template.role_bindings });
  const send = vi.spyOn(client, "missionMessage");
  const rooms = [client.missions[0], fakeMission(), fakeMission(), fakeMission({ state: "completed" })];
  await submission.restoreMessageDraft(rooms[1].id, null);
  submission.setMessageDraft(rooms[1].id, null, "개인 초안");
  const ui = renderUi(<RoomInstructions label="Release" rooms={rooms} disabled={false} current={() => true} close={vi.fn()} />);
  try {
    const checks = ui.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checks[3].disabled).toBe(true);
    const submit = ui.container.querySelector<HTMLButtonElement>("button.primary")!;
    setValue(ui.container.querySelector("textarea")!, "배포 전에 변경 사항을 정리해 주세요");
    expect(submit.disabled).toBe(true);
    click(checks[0]);
    click(checks[1]);
    expect(send).not.toHaveBeenCalled();
    click(submit);
    await flushAsync(20);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ mission_id: rooms[0].id, target_task_id: null });
    expect(ui.container.querySelector("[data-result=saved]")).toBeTruthy();
    expect(ui.container.querySelector("[data-result=occupied]")).toBeTruthy();
    expect(ui.container.querySelector("button.primary")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("선택한 팀 구성이 달라지면 첫 업로드 전에 그룹 전송을 막는다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const upload = vi.spyOn(client, "artifactBegin");
  const rooms = [fakeMission(), fakeMission()];
  const ui = renderUi(<RoomInstructions label="Release" rooms={rooms} disabled={false}
    current={m => m === rooms[0]} close={vi.fn()} />);
  try {
    for (const check of ui.container.querySelectorAll('input[type="checkbox"]')) click(check);
    setValue(ui.container.querySelector("textarea")!, "계획 확인");
    click(ui.container.querySelector("button.primary"));
    expect(ui.container.querySelector("[role=alert]")).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});
