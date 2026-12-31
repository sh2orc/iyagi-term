import { beforeEach, expect, it, vi } from "vitest";
import type { Finding } from "../../generated/Finding";
import { FindingReview } from "./FindingReview";
import { MISSION_TEXT_MAX_BYTES, uploadTextArtifact } from "./artifactUpload";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { click, fakeMission, fakeRef, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue, uploadMockText } from "./testSupport";

vi.mock("./artifactUpload", async original => ({ ...await original<typeof import("./artifactUpload")>(), uploadTextArtifact: vi.fn() }));

beforeEach(() => { resetAllMissionState(); vi.mocked(uploadTextArtifact).mockReset(); });

function setup() {
  const client = installMockClient();
  const mission = fakeMission({ phase: "reviewing", candidate_id: "current-candidate" });
  const finding: Finding = { id: "current-finding", mission_id: mission.id, candidate_id: mission.candidate_id!, reviewer_run_id: "reviewer",
    severity: "major", path: "api.txt", line: 1, evidence_ref: fakeRef(), requirement_id: null, resolution: "open", resolution_ref: null };
  const reference = fakeRef();
  vi.mocked(uploadTextArtifact).mockResolvedValue(reference);
  const resolve = vi.spyOn(client, "missionFindingResolve").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [finding.id] });
  const onRefresh = vi.fn();
  const props = { mission, finding, disabled: false, onRefresh };
  return { client, props, reference, resolve };
}

it("리뷰 지적 본문 조회가 다시 실패해도 해제 사유를 유지하고 재시도로 근거를 복구한다", async () => {
  const { client, props, resolve } = setup();
  const evidence = await uploadMockText(client, "응답 필드가 누락됩니다.");
  const finding = { ...props.finding, evidence_ref: evidence };
  const read = vi.spyOn(client, "artifactRead")
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("timeout"));
  const ui = renderUi(<FindingReview {...props} finding={finding} />);
  const retry = () => [...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.finding.retryEvidence"));
  const body = () => ui.container.querySelector(".mission-finding-body")!;
  const field = () => ui.container.querySelector("textarea")!;
  try {
    await flushAsync();
    expect(body().textContent).toBe(t("missions.finding.bodyError"));
    setValue(field(), "작성 중인 해제 사유");
    ui.rerender(<FindingReview {...props} mission={{ ...props.mission, revision: "6" }} finding={{ ...finding }} />);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(1);
    expect(retry()).toBeDefined();
    retry()!.focus();
    click(retry()!);
    expect(retry()).toBeUndefined();
    expect(body().getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=finding-review]"));
    await flushAsync();
    expect(body().textContent).toBe(t("missions.finding.bodyError"));
    expect(field().value).toBe("작성 중인 해제 사유");

    click(retry()!);
    await flushAsync();
    expect(read.mock.calls.map(([params]) => params.artifact_id)).toEqual([evidence.id, evidence.id, evidence.id]);
    expect(body().textContent).toBe("응답 필드가 누락됩니다.");
    expect(retry()).toBeUndefined();
    expect(field().value).toBe("작성 중인 해제 사유");
    expect(uploadTextArtifact).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(props.onRefresh).not.toHaveBeenCalled();
  } finally { ui.unmount(); }
});

it.each(["ko", "en"] as const)("%s 리뷰 지적 본문 중 선택한 해제 사유만 다시 조회한다", async language => {
  useI18nStore.setState({ language });
  const { client, props } = setup();
  const evidence = await uploadMockText(client, "검토 근거");
  const reason = await uploadMockText(client, "이전 버전에서만 발생합니다.");
  const read = vi.spyOn(client, "artifactRead")
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"));
  const finding: Finding = { ...props.finding, resolution: "dismissed", evidence_ref: evidence, resolution_ref: reason };
  const ui = renderUi(<FindingReview {...props} finding={finding} />);
  try {
    await flushAsync();
    const buttons = [...ui.container.querySelectorAll("button")];
    expect(buttons.map(button => button.textContent)).toEqual([t("missions.finding.retryEvidence"), t("missions.finding.retryReason")]);
    click(buttons.find(button => button.textContent === t("missions.finding.retryReason"))!);
    await flushAsync();
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][0].artifact_id).toBe(reason.id);
    expect([...ui.container.querySelectorAll(".mission-finding-body")].map(node => node.textContent))
      .toEqual([t("missions.finding.bodyError"), "이전 버전에서만 발생합니다."]);
  } finally { ui.unmount(); }
});

it("보관 기간이 지난 리뷰 근거는 만료만 안내하고 일시 오류가 난 해제 사유만 다시 읽는다", async () => {
  const { client, props } = setup();
  const evidence = await uploadMockText(client, "검토 근거");
  const reason = await uploadMockText(client, "이전 버전에서만 발생합니다.");
  let busy = true;
  const original = client.artifactRead.bind(client);
  const read = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
    if (params.artifact_id === evidence.id) throw new RpcClientError("CONTENT_EXPIRED", "expired");
    if (busy) throw new RpcClientError("STORAGE_UNAVAILABLE", "busy", true);
    return original(params);
  });
  const finding: Finding = { ...props.finding, resolution: "dismissed", evidence_ref: evidence, resolution_ref: reason };
  const ui = renderUi(<FindingReview {...props} finding={finding} />);
  const bodies = () => [...ui.container.querySelectorAll(".mission-finding-body")];
  try {
    await flushAsync();
    expect(bodies().map(node => node.textContent)).toEqual([t("missions.error.code.contentExpired"), t("missions.finding.bodyError")]);
    expect(bodies()[0].getAttribute("role")).toBe("status");
    expect(bodies()[0].getAttribute("aria-busy")).toBe("false");
    const buttons = [...ui.container.querySelectorAll("button")];
    expect(buttons.map(button => button.textContent)).toEqual([t("missions.finding.retryReason")]);
    busy = false;
    click(buttons[0]);
    await flushAsync();
    expect(bodies().map(node => node.textContent)).toEqual([t("missions.error.code.contentExpired"), "이전 버전에서만 발생합니다."]);
    expect(ui.container.querySelector("button")).toBeNull();
    expect(read.mock.calls.filter(([params]) => params.artifact_id === evidence.id)).toHaveLength(1);
  } finally { ui.unmount(); }
});

it("결과 화면을 나갔다 돌아오면 해당 지적의 해제 사유 초안만 복원하고 직접 지운 내용은 되살리지 않는다", () => {
  const { props, resolve } = setup();
  const ui = renderUi(<FindingReview {...props} />);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>('[data-testid="finding-reason"]')!;
  const draft = "  첫 줄의 근거\n두 번째 줄은 작성 중  ";
  setValue(field(), draft);
  for (const other of [
    { ...props, finding: { ...props.finding, id: "another-finding" } },
    { ...props, mission: { ...props.mission, candidate_id: "other-candidate" }, finding: { ...props.finding, candidate_id: "other-candidate" } },
    { ...props, mission: { ...props.mission, id: "other-mission" }, finding: { ...props.finding, mission_id: "other-mission" } },
  ]) {
    ui.rerender(<div />);
    ui.rerender(<FindingReview {...other} />);
    expect(field().value).toBe("");
  }
  ui.rerender(<div />);
  ui.rerender(<FindingReview {...props} mission={{ ...props.mission, revision: "6" }} />);
  expect(field().value).toBe(draft);
  setValue(field(), "");
  ui.rerender(<div />);
  ui.rerender(<FindingReview {...props} />);
  expect(field().value).toBe("");
  expect(uploadTextArtifact).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
  ui.unmount();
});

it("해제 사유 저장 중 화면을 다시 열어도 중복 전송을 막고 실패한 초안은 재시도 성공 후에만 비운다", async () => {
  const { props, resolve } = setup();
  let fail!: (error: Error) => void;
  resolve.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const ui = renderUi(<FindingReview {...props} />);
  const field = () => ui.container.querySelector<HTMLTextAreaElement>('[data-testid="finding-reason"]')!;
  const button = () => ui.container.querySelector<HTMLButtonElement>('[data-testid="finding-dismiss"]')!;
  const status = () => ui.container.querySelector('.mission-finding-form [role="status"]')?.textContent;
  const reopen = () => {
    ui.rerender(<div />);
    ui.rerender(<FindingReview {...props} />);
  };
  setValue(field(), "확인한 근거");
  click(button());
  expect(status()).toBe(t("missions.common.saving"));
  await flushAsync();
  reopen();
  expect(field().disabled).toBe(true);
  expect(button().disabled).toBe(true);
  expect(status()).toBe(t("missions.common.saving"));
  fail(new Error("receipt unavailable"));
  await flushAsync();
  expect(field().value).toBe("확인한 근거");
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("receipt unavailable");
  expect(button().disabled).toBe(false);
  expect(status()).toBeFalsy();
  reopen();
  click(button());
  await flushAsync();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls[1][0]).toEqual(resolve.mock.calls[0][0]);
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  reopen();
  expect(ui.container.querySelector('[data-testid="finding-saved"]')).not.toBeNull();
  expect(ui.container.querySelector('[data-testid="finding-reason"]')).toBeNull();
  ui.rerender(<FindingReview {...props} finding={{ ...props.finding, resolution: "dismissed" }} />);
  reopen();
  expect(field().value).toBe("");
  ui.unmount();
});

it.each(["ko", "en"] as const)("%s 근거를 같은 미션에 저장한 뒤 현재 지적을 해제한다", async language => {
  useI18nStore.setState({ language });
  const { client, props, reference, resolve } = setup();
  const ui = renderUi(<FindingReview {...props} />);
  const button = ui.container.querySelector<HTMLButtonElement>('[data-testid="finding-dismiss"]')!;
  expect(button.disabled).toBe(true);
  const field = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(ui.container.querySelector("label")?.htmlFor).toBe(field.id);
  setValue(field, "  This behavior is required by the public contract.  ");
  click(button);
  await flushAsync();
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  const upload = vi.mocked(uploadTextArtifact).mock.calls[0];
  expect(upload[0] === client).toBe(true);
  expect(upload[1]).toBe("This behavior is required by the public contract.");
  expect(upload[2]).toMatchObject({ missionId: props.mission.id });
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ mission_id: props.mission.id, finding_id: props.finding.id,
    expected_revision: props.mission.revision, resolution: "dismissed", reason_ref: reference }));
  expect(props.onRefresh).toHaveBeenCalledTimes(1);
  expect(ui.container.querySelector('[data-testid="finding-saved"]')?.textContent).toBe(t("missions.finding.saved"));
  ui.unmount();
});

it("해제 사유 칸은 작성 안내를 설명으로 갖고, 너무 긴 사유면 잘못된 입력으로 표시해 오류를 먼저 연결한다", () => {
  const { props } = setup();
  const ui = renderUi(<FindingReview {...props} />);
  const field = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
  const described = () => (field.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
    .map(id => ui.container.querySelector(`[id="${id}"]`)?.textContent ?? null);
  expect(described()).toEqual([t("missions.finding.reasonHelp")]);
  expect(field.getAttribute("aria-invalid")).toBeNull();
  setValue(field, "a".repeat(MISSION_TEXT_MAX_BYTES + 1));
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(described()).toEqual([t("missions.finding.tooLarge"), t("missions.finding.reasonHelp")]);
  setValue(field, "Reviewed and justified.");
  expect(field.getAttribute("aria-invalid")).toBeNull();
  expect(described()).toEqual([t("missions.finding.reasonHelp")]);
  ui.unmount();
});

it.each([["ko", "  "], ["en", ""]] as const)("%s 저장 오류에 설명이 없어도 재시도를 안내하고 수정한 사유를 새로 저장한다", async (language, message) => {
  useI18nStore.setState({ language });
  const { props, resolve } = setup();
  resolve.mockRejectedValueOnce(new Error(message));
  const ui = renderUi(<FindingReview {...props} />);
  try {
    const field = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
    const button = ui.container.querySelector<HTMLButtonElement>('[data-testid="finding-dismiss"]')!;
    setValue(field, "  First reason  ");
    click(button);
    await flushAsync();
    expect(field.value).toBe("  First reason  ");
    expect(button.disabled).toBe(false);
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.finding.dismiss"));
    expect(props.onRefresh).not.toHaveBeenCalled();

    const revised = fakeRef();
    vi.mocked(uploadTextArtifact).mockResolvedValueOnce(revised);
    setValue(field, "Revised reason");
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    click(button);
    await flushAsync();
    expect(vi.mocked(uploadTextArtifact).mock.calls[1][1]).toBe("Revised reason");
    expect(resolve.mock.calls[1][0].reason_ref).toEqual(revised);
    expect(resolve.mock.calls[1][0].request_id).not.toBe(resolve.mock.calls[0][0].request_id);
    expect(ui.container.querySelector('[data-testid="finding-saved"]')?.textContent).toBe(t("missions.finding.saved"));
  } finally {
    ui.unmount();
  }
});

it("응답이 끊긴 저장은 사유와 요청 ID를 유지하여 명시적으로 재시도한다", async () => {
  const { props, resolve } = setup();
  resolve.mockRejectedValueOnce(new Error("receipt unavailable"));
  const ui = renderUi(<FindingReview {...props} />);
  const field = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
  setValue(field, "Reviewed and justified.");
  click(ui.container.querySelector('[data-testid="finding-dismiss"]')!);
  await flushAsync();
  expect(field.value).toBe("Reviewed and justified.");
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("receipt unavailable");
  expect(ui.container.querySelector('[data-testid="finding-saved"]')).toBeNull();
  click(ui.container.querySelector('[data-testid="finding-dismiss"]')!);
  await flushAsync();
  expect(resolve.mock.calls[1][0]).toEqual(resolve.mock.calls[0][0]);
  expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
  ui.unmount();
});

it("사유 업로드 중 후보가 바뀌면 이전 지적 해제를 전송하지 않는다", async () => {
  const { props, reference, resolve } = setup();
  let finish!: (ref: typeof reference) => void;
  vi.mocked(uploadTextArtifact).mockReturnValue(new Promise(res => { finish = res; }));
  const ui = renderUi(<FindingReview {...props} />);
  setValue(ui.container.querySelector("textarea")!, "The reviewed candidate is correct.");
  click(ui.container.querySelector('[data-testid="finding-dismiss"]')!);
  ui.rerender(<FindingReview {...props} mission={{ ...props.mission, candidate_id: "new-candidate" }} />);
  finish(reference);
  await flushAsync();
  expect(resolve).not.toHaveBeenCalled();
  expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.finding.changed"));
  ui.unmount();
});

it.each([
  ["ko", "blocking", "차단"],
  ["ko", "major", "주요"],
  ["ko", "minor", "보통"],
  ["ko", "note", "참고"],
  ["en", "blocking", "Blocking"],
  ["en", "note", "Note"],
] as const)("%s 심각도 %s는 원문 enum 대신 '%s' 라벨로 보인다", (language, severity, label) => {
  useI18nStore.setState({ language });
  const { props } = setup();
  const ui = renderUi(<FindingReview {...props} finding={{ ...props.finding, severity }} />);
  const shown = ui.container.querySelector('[data-testid="finding-severity"]');
  expect(shown?.textContent).toBe(label);
  expect(shown?.textContent).toBe(t(`missions.severity.${severity}`));
  expect(ui.container.querySelector('[data-testid="finding-review"]')?.getAttribute("data-anchor")).toBe(`finding:${props.finding.id}`);
  ui.unmount();
});

it("완료 미션과 다른 미션·후보의 지적은 해제 입력을 제공하지 않는다", () => {
  const { props } = setup();
  for (const changed of [
    { ...props, mission: { ...props.mission, state: "failed" as const } },
    { ...props, finding: { ...props.finding, mission_id: "other-mission" } },
    { ...props, finding: { ...props.finding, candidate_id: "old-candidate" } },
    { ...props, disabled: true },
  ]) {
    const ui = renderUi(<FindingReview {...changed} />);
    expect(ui.container.querySelector("textarea")).toBeNull();
    ui.unmount();
  }
});

it("해제를 누른 뒤 초점을 돌려준다 — 저장 중 단추가 비활성이 되며 브라우저가 초점을 빼, 실패하면 다시 누를 곳도 성공 뒤 머물 곳도 없었다", async () => {
  const { props, resolve } = setup();
  resolve.mockRejectedValueOnce(new Error("receipt unavailable"));
  const ui = renderUi(<FindingReview {...props} />);
  setValue(ui.container.querySelector<HTMLTextAreaElement>("textarea")!, "Reviewed and justified.");
  const press = async () => {
    const button = ui.container.querySelector<HTMLButtonElement>('[data-testid="finding-dismiss"]')!;
    button.focus();
    click(button);
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    expect(button.disabled).toBe(true);
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    await flushAsync();
  };
  await press();
  expect(document.activeElement).toBe(ui.container.querySelector('[data-testid="finding-dismiss"]'));
  await press();
  expect(ui.container.querySelector('[data-testid="finding-saved"]')).not.toBeNull();
  expect(document.activeElement).toBe(ui.container.querySelector('[data-testid="finding-review"]'));
  ui.unmount();
});

it("지적 해제 시 버전이 충돌하면 최신 작업을 조회하고 같은 사유로 직접 재시도한다", async () => {
  const { props, resolve, reference } = setup();
  resolve.mockRejectedValueOnce(Object.assign(new Error("revision conflict"), { code: "REVISION_CONFLICT" }));
  const ui = renderUi(<FindingReview {...props} />);
  try {
    const dismiss = () => click(ui.container.querySelector("[data-testid=finding-dismiss]")!);
    const reason = "이 경로는 검토한 예외에 해당합니다.";
    setValue(ui.container.querySelector("textarea")!, reason);
    dismiss();
    await flushAsync();
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain("revision conflict");

    ui.rerender(<FindingReview {...props} mission={{ ...props.mission, revision: "6" }} />);
    expect(ui.container.querySelector("textarea")!.value).toBe(reason);
    expect(resolve).toHaveBeenCalledTimes(1);
    dismiss();
    await flushAsync();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[1][0]).toMatchObject({ expected_revision: "6", reason_ref: reference });
    expect(resolve.mock.calls[1][0].request_id).not.toBe(resolve.mock.calls[0][0].request_id);
    expect(uploadTextArtifact).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[data-testid=finding-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
  }
});
