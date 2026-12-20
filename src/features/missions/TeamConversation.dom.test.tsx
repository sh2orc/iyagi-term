import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { createFleetTalkSession, FleetTalk } from "./FleetTalk";
import { TeamConversation } from "./TeamConversation";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { useMissionUiStore } from "./uiStore";
import { newBinding } from "./configuration";
import { teamLogText } from "./activityDisplay";
import { setMissionClient } from "./clientAccess";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { click, fakeDecision, fakeMessage, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient,
  renderUi, resetAllMissionState, seedStore, setValue, uploadMockText } from "./testSupport";

const original = useWorkbenchStore.getState();
beforeEach(() => {
  resetAllMissionState();
  // happy-dom never reports intersections; team bubbles only read output once they are on screen.
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private report: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.report([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    disconnect() {}
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  useWorkbenchStore.setState({ panes: original.panes, modal: original.modal });
  resetAllMissionState();
});

it("shows a question as speech without inventing text for a partial result", () => {
  const raw = JSON.stringify({ result: { kind: "question", question_text: "Which page?" } });
  expect(teamLogText(raw)).toBe("Which page?");
  expect(teamLogText(raw.slice(0, -2))).toBe(raw.slice(0, -2));
});

it.each([0, 1200])("shows a bare result with %i extra emoji only after its final page and keeps the preceding failure", async size => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const partial = '{"kind":"report","report_text":"[command:failed] 예시' + "📦".repeat(size);
  const first = await uploadMockText(client, "[command:failed] npm test · exit 1\n" + partial);
  const last = await uploadMockText(client, '입니다","knowledge":[]}\n');
  const activity = vi.spyOn(client, "missionActivity")
    .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
    .mockResolvedValueOnce({ body_ref: last, next_offset: String(Number(first.bytes) + Number(last.bytes)), complete: true });
  vi.useFakeTimers();
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false} />);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const bubble = ui.container.querySelector(".team-bubble")!;
    const latest = () => bubble.querySelector(".mission-fleet-output");
    expect(latest()?.textContent).toBe(Array.from(partial).slice(-160).join(""));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    const message = latest()?.textContent ?? "";
    if (size) {
      expect(message).toMatch(/^\[command:failed\] 예시📦+…📦+입니다$/u);
      expect(Array.from(message)).toHaveLength(160);
    } else {
      expect(message).toBe("[command:failed] 예시입니다");
    }
    expect(latest()?.hasAttribute("data-problem")).toBe(false);
    expect(bubble.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test · exit 1");
    expect(activity.mock.calls.map(([params]) => params.after_offset)).toEqual(["0", first.bytes]);
  } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
});

it.each([
  { event: "[search:failed] rg ·", result: " · exit -1 · 2301 ms" },
  { event: "[review.patch:timedOut]", result: " · 18000 ms" },
])("keeps the result outside the clipped description when $event moves to recent issues", async ({ event, result }) => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const failure = await uploadMockText(client, event + " " + "module-".repeat(30) + "release.ts" + result + " ".repeat(180));
  const progress = await uploadMockText(client, "\r\nChecking another path · 12 ms");
  vi.spyOn(client, "missionActivity")
    .mockResolvedValueOnce({ body_ref: failure, next_offset: failure.bytes, complete: false })
    .mockResolvedValueOnce({ body_ref: progress, next_offset: String(Number(failure.bytes) + Number(progress.bytes)), complete: true });
  vi.useFakeTimers();
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false} />);
  try {
    const bubble = () => ui.container.querySelector(".team-bubble")!;
    const checkResult = (selector: string) => {
      const issue = bubble().querySelector(selector)!;
      const description = issue.querySelector(".mission-fleet-issue-text")!;
      expect(description.textContent).toContain("…");
      expect(description.textContent).toMatch(/release\.ts$/);
      expect(description.nextElementSibling?.matches("bdi.mission-fleet-exit[dir=ltr]")).toBe(true);
      expect(description.nextElementSibling?.textContent).toBe(result);
      expect(issue.getAttribute("title")?.endsWith(result)).toBe(true);
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    checkResult(".mission-fleet-output[data-problem]");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    checkResult(".mission-fleet-recent-issue");
    expect(bubble().querySelector(".mission-fleet-output")?.textContent).toBe("Checking another path · 12 ms");
    expect(bubble().querySelector(".mission-fleet-output .mission-fleet-exit")).toBeNull();
  } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
});

it.each(["generation change", "disconnect and recovery", "same client re-registration"])(
  "refreshes only the team bubble after %s and ignores the old pending page", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const first = await uploadMockText(client, "[command:failed] npm test · exit 1\n");
    const late = await uploadMockText(client, "late output\n");
    const fresh = await uploadMockText(client, "new connection\n");
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldPage = new Promise<void>(resolve => { releaseOld = resolve; });
    const newPage = new Promise<void>(resolve => { releaseNew = resolve; });
    const reads = vi.spyOn(client, "artifactRead");
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockImplementationOnce(async () => {
        await oldPage;
        return { body_ref: late, next_offset: String(Number(first.bytes) + Number(late.bytes)), complete: false };
      })
      .mockImplementationOnce(async () => {
        await newPage;
        return { body_ref: fresh, next_offset: fresh.bytes, complete: false };
      })
      .mockResolvedValue({ body_ref: null, next_offset: fresh.bytes, complete: false });
    resetMissionConnectionForTests();
    applyConnection("connected", 1);
    vi.useFakeTimers();
    const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false} />);
    const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick();
      const speaker = ui.container.querySelector<HTMLButtonElement>(".team-speaker")!;
      const output = () => speaker.querySelector(".mission-fleet-output");
      expect(output()?.hasAttribute("data-problem")).toBe(true);
      speaker.focus();
      await tick(1000);
      expect(activity).toHaveBeenCalledTimes(2);
      if (mode === "disconnect and recovery") {
        act(() => applyConnection("disconnected", 1));
        await tick(3000);
        expect(activity).toHaveBeenCalledTimes(2);
        expect(speaker.textContent).toContain(t("missions.fleet.lastOutput"));
        expect(output()?.textContent).toContain("npm test");
        act(() => applyConnection("connected", 1));
      } else if (mode === "generation change") {
        act(() => applyConnection("connected", 2));
      } else {
        act(() => { setMissionClient(null); setMissionClient(client); });
      }
      await tick();
      expect(document.activeElement).toBe(speaker);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, "0"]);
      expect(output()).toBeNull();
      expect(speaker.textContent).toContain(t("missions.detail.activityLoading"));
      releaseOld();
      await tick();
      expect(reads.mock.calls.some(([p]) => p.artifact_id === late.id)).toBe(false);
      expect(output()).toBeNull();
      releaseNew();
      await tick();
      expect(output()?.textContent).toBe("new connection");
      expect(speaker.querySelector("[data-problem], .mission-fleet-recent-issue")).toBeNull();
      await tick(1000);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, "0", fresh.bytes]);
    } finally {
      ui.unmount();
      releaseOld();
      releaseNew();
      vi.useRealTimers();
      resetMissionConnectionForTests();
      client.dispose();
    }
  },
);

it("로봇별 현재 실행의 전달 결과를 열어도 다른 담당자의 초안과 받는 사람이 유지된다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const api = fakeTask(mission.id, "running", { title: "API", attempt_count: 2 });
  const web = fakeTask(mission.id, "running", { title: "Web" });
  const a = fakeRun(mission.id, api, "running");
  const b = fakeRun(mission.id, web, "running");
  const prior = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: "previous",
    delivery: "rejected", body_ref: await uploadMockText(client, "Past instruction") });
  const issue = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: a.id, delivery: "unknown",
    created_at: "2026-09-13T02:00:00Z", body_ref: await uploadMockText(client, "Check API pagination") });
  const delivered = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: a.id,
    created_at: "2026-09-13T03:00:00Z", body_ref: await uploadMockText(client, "Latest instruction") });
  const oldQueue = fakeMessage(mission.id, "user", { target_task_id: api.id, run_id: "previous",
    delivery: "queued", created_at: "2026-09-13T04:00:00Z", body_ref: prior.body_ref });
  const pending = fakeMessage(mission.id, "user", { target_task_id: api.id, delivery: "queued", body_ref: prior.body_ref });
  const webHistory = fakeMessage(mission.id, "user", { target_task_id: web.id, run_id: "web-old", body_ref: prior.body_ref });
  const reads = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  seedStore({ missions: [mission], tasks: [api, web], runs: [a, b],
    messages: [prior, oldQueue, issue, delivered, pending, webHistory] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[api, web]} disconnected={false} />);
  try {
    const [first, second] = ui.container.querySelectorAll<HTMLButtonElement>(".team-speaker");
    const review = first.parentElement!.querySelector<HTMLButtonElement>(".team-speaker-review")!;
    const receipt = first.parentElement!.querySelector(".team-speaker-receipt")!;
    expect(receipt.textContent).toContain(t("missions.delivery.delivered"));
    expect(receipt.textContent).toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    expect(review.textContent).toBe(t("missions.talk.reviewDelivery", { count: 1 }));
    expect(second.parentElement!.querySelector(".team-speaker-receipt")).toBeNull();
    await flushAsync();
    expect(reads).not.toHaveBeenCalled();
    click(first);
    await flushAsync();
    expect(ui.container.querySelector(".team-last-instruction")?.textContent).toBe(receipt.textContent);
    click(second);
    await flushAsync();
    expect(ui.container.querySelector(".team-last-instruction")).toBeNull();
    const draft = ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
    setValue(draft, "Check mobile");
    click(review);
    await flushAsync(15);
    const select = ui.container.querySelector<HTMLSelectElement>(".team-delivery-review select")!;
    expect(select.value).toBe(issue.id);
    expect(select.options[0].textContent).toContain(t("missions.talk.previousRun"));
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("Check API pagination");
    expect(second.getAttribute("aria-pressed")).toBe("true");
    expect(draft.value).toBe("Check mobile");
    click(ui.container.querySelector(".team-review-toggle"));
    expect(document.activeElement).toBe(review);
    expect(send).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    client.dispose();
  }
});

it("collects only actionable delivery problems from older pages and keeps the original recipient during review", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const api = fakeTask(mission.id, "planned", { title: "API" });
  const finished = fakeTask(mission.id, "succeeded");
  const first = fakeMessage(mission.id, "user", { delivery: "unknown", target_task_id: api.id,
    created_at: "2026-09-12T01:00:00Z", body_ref: await uploadMockText(client, "Check pagination") });
  const lead = fakeMessage(mission.id, "user", { delivery: "rejected",
    created_at: "2026-09-12T02:00:00Z", body_ref: await uploadMockText(client, "Review scope") });
  const replaced = fakeMessage(mission.id, "user", { delivery: "rejected" });
  const answer = fakeMessage(mission.id, "user", { delivery: "unknown", created_at: "2026-09-13T03:00:00Z" });
  const body = await uploadMockText(client, "More messages");
  const messages = [first, lead, replaced, answer,
    fakeMessage(mission.id, "user", { supersedes_message_id: replaced.id, delivery: "queued" }),
    fakeMessage(mission.id, "user", { delivery: "unknown", target_task_id: finished.id }),
    fakeMessage(mission.id, "user", { delivery: "rejected", target_task_id: "missing" }),
    fakeMessage(mission.id, "agent", { delivery: "rejected", target_task_id: api.id }),
    fakeMessage("another-team", "user", { delivery: "rejected" }),
    ...Array.from({ length: 13 }, () => fakeMessage(mission.id, "user", {
      body_ref: body, delivery: "delivered", created_at: "2026-09-13T02:00:00Z" }))];
  seedStore({ missions: [mission], tasks: [api, finished], messages,
    decisions: [fakeDecision(mission.id, { state: "answered", answer_message_id: answer.id })] });
  const focusTask = vi.fn();
  const ui = renderUi(<TeamConversation mission={mission} tasks={[api, finished]} disconnected={false} focusTask={focusTask} />);
  const review = () => ui.container.querySelector(".team-review-toggle");
  const open = () => click(ui.container.querySelector('[data-testid="message-replace-open"]'));
  const editor = () => ui.container.querySelector<HTMLTextAreaElement>('[data-testid="message-replacement-body"]')!;
  try {
    expect(review()?.textContent).toBe(t("missions.talk.reviewDelivery", { count: 2 }));
    expect(ui.container.querySelector(".team-delivery-review")).toBeNull();
    click(review());
    await flushAsync(20);
    expect(ui.container.querySelector(".team-original")?.textContent).toBe("Check pagination");
    const choose = ui.container.querySelector<HTMLSelectElement>(".team-delivery-review select")!;
    expect(choose.value).toBe(first.id);
    click(ui.container.querySelector(".team-delivery-review [data-chat-locate]"));
    expect(focusTask).toHaveBeenCalledWith(api.id, "review-" + first.id);
    open();
    expect(editor().value).toBe("Check pagination");
    setValue(editor(), "Check API pagination");
    setValue(choose, lead.id);
    await flushAsync(20);
    open();
    expect(editor().value).toBe("Review scope");
    setValue(choose, first.id);
    await flushAsync();
    open();
    expect(editor().value).toBe("Check API pagination");
    const followUp = fakeMessage(mission.id, "user", { target_task_id: api.id,
      supersedes_message_id: first.id, delivery: "queued", body_ref: body });
    act(() => seedStore({ messages: [followUp] }));
    expect(editor()).toBeNull();
    expect(ui.container.querySelector(".team-delivery-review [role=status]")?.textContent).toContain(t("missions.delivery.queued"));
    click(review());
    expect(review()?.textContent).toBe(t("missions.talk.reviewDelivery", { count: 1 }));
    click(ui.container.querySelector(".team-talk header button"));
    const last = () => ui.container.querySelector(".team-last-instruction");
    expect(last()?.textContent).toContain(t("missions.delivery.delivered"));
    expect(last()?.textContent).toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    setValue(ui.container.querySelector<HTMLSelectElement>(".team-talk select")!, api.id);
    expect(last()?.textContent).toContain(t("missions.delivery.queued"));
    expect(last()?.textContent).not.toContain(t("missions.talk.queuedInstructions", { count: 1 }));
    act(() => seedStore({ messages: [{ ...followUp, delivery: "delivered" }, { ...lead, delivery: "delivered" }] }));
    expect(last()?.textContent).toContain(t("missions.delivery.delivered"));
    expect(review()).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await flushAsync();
  } finally { ui.unmount(); client.dispose(); }
});

it("keeps the originating task separate from the receiving run and targets the selected speaker", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const sender = fakeTask(mission.id, "running", { title: "API" });
  const recipient = fakeTask(mission.id, "running", { title: "Client" });
  const prior = fakeRun(mission.id, sender, "failed", { binding_snapshot: newBinding("claude") });
  const codex = newBinding("codex");
  codex.capabilities.steer = { supported: true, reason_code: null };
  const a = fakeRun(mission.id, sender, "running", { binding_snapshot: codex, observed_model: "new-model" });
  const b = fakeRun(mission.id, recipient, "running", { binding_snapshot: newBinding("claude") });
  const body = await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] Schema ready`);
  const message = fakeMessage(mission.id, "agent", { body_ref: body, run_id: b.id, target_task_id: recipient.id });
  seedStore({ missions: [mission], tasks: [sender, recipient], runs: [prior, a, b], messages: [message] });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[sender, recipient]} disconnected={false} />);
  try {
    await flushAsync(30);
    const note = ui.container.querySelector(".team-note")!;
    expect(note.textContent).toMatch(/API.*→.*Client/);
    expect(note.textContent).toContain(t("missions.delivery.delivered"));
    expect(note.querySelector("p")?.textContent).toBe("Schema ready");
    const speakers = ui.container.querySelectorAll(".team-speaker");
    expect(speakers).toHaveLength(2);
    click(speakers[1]);
    await flushAsync();
    expect(ui.container.querySelector<HTMLSelectElement>("select")?.value).toBe(recipient.id);
    expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent).toContain("Client");
    expect(ui.container.querySelector(".team-delivery")?.textContent).toContain(t("missions.talk.next"));
    click(note.querySelector("button"));
    const hint = ui.container.querySelector(".team-delivery")?.textContent;
    expect(hint).toContain(t("missions.talk.now"));
    expect(hint).toContain("Codex");
    expect(hint).toContain("new-model");
    expect(hint).not.toContain("Claude");
    expect(ui.container.querySelector<HTMLSelectElement>("select")?.value).toBe(sender.id);
    expect(ui.container.querySelector("[data-testid=task-recipient]")?.textContent).toContain("API");
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=task-composer-input]"));
    await flushAsync();
    const field = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
    const send = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
    setValue(field(), "Review the schema");
    expect(send().disabled).toBe(false);
    click(ui.container.querySelector(".team-talk header button"));
    const retry = { ...sender, attempt_count: sender.attempt_count + 1 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    ui.rerender(<TeamConversation mission={mission} tasks={[retry, recipient]} disconnected={false} />);
    click(ui.container.querySelector(".team-talk header button"));
    await flushAsync();
    expect(ui.container.querySelector(".team-note button")).toBeNull();
    expect(field().value).toBe("Review the schema");
    expect(send().disabled).toBe(true);
    expect(ui.container.querySelector(".team-delivery")?.textContent).toContain(t("missions.talk.replyChanged"));
    click(ui.container.querySelector(".team-delivery button"));
    expect(send().disabled).toBe(false);
    expect(field().value).toBe("Review the schema");
    expect(document.activeElement).toBe(field());
    ui.rerender(<TeamConversation mission={mission} tasks={[{ ...sender, state: "succeeded" }, recipient]} disconnected={false} />);
    expect(ui.container.querySelector(".team-note button")).toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
  } finally { ui.unmount(); client.dispose(); }
});

it("받은 메모를 현재 실행별로 구분하고 답장을 선택할 때만 수신자를 바꾼다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const sender = fakeTask(mission.id, "running", { title: "API" });
  const recipient = fakeTask(mission.id, "running", { title: "리뷰", ordinal: 1 });
  const peer = fakeTask(mission.id, "running", { title: "리뷰", ordinal: 2 });
  const a = fakeRun(mission.id, sender, "running");
  const b = fakeRun(mission.id, recipient, "running");
  const c = fakeRun(mission.id, peer, "running");
  const note = fakeMessage(mission.id, "agent", { run_id: b.id, target_task_id: recipient.id,
    body_ref: await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${a.id}] API 준비 완료`) });
  const old = fakeMessage(mission.id, "agent", { run_id: "old", target_task_id: recipient.id,
    body_ref: await uploadMockText(client, "이전 시도") });
  const other = fakeMessage(mission.id, "agent", { run_id: c.id, target_task_id: peer.id,
    body_ref: await uploadMockText(client, "다른 담당자") });
  seedStore({ missions: [mission], tasks: [sender, recipient, peer], runs: [a, b, c], messages: [note, old, other] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const view = (receiver = recipient) => <TeamConversation mission={mission} tasks={[sender, receiver, peer]} disconnected={false} />;
  const ui = renderUi(view());
  const editor = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  const target = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!.value;
  try {
    click(ui.container.querySelectorAll(".team-speaker")[2]);
    await flushAsync();
    setValue(editor(), "작성 중인 지시");
    const inbox = ui.container.querySelector(".team-inbox")!;
    expect(inbox.textContent).toBe(t("missions.talk.received", { count: 1 }));
    expect(inbox.getAttribute("aria-label")).toContain("#2");
    click(inbox);
    await flushAsync();
    expect(target()).toBe(peer.id);
    expect(editor().value).toBe("작성 중인 지시");
    expect(ui.container.querySelectorAll(".team-note")).toHaveLength(1);
    expect(ui.container.querySelector(".team-note p")?.textContent).toBe("API 준비 완료");
    expect(document.activeElement).toBe(ui.container.querySelector(".team-notes"));
    click(ui.container.querySelector(".team-note button"));
    expect(target()).toBe(sender.id);
    expect(ui.container.querySelector(".team-inbox-heading")?.textContent).toContain("#2");
    const retry = { ...recipient, attempt_count: 2 };
    const next = fakeRun(mission.id, retry, "running");
    const replacement = fakeMessage(mission.id, "agent", { target_task_id: retry.id, run_id: next.id,
      body_ref: await uploadMockText(client, "다시 시작") });
    act(() => ui.container.querySelector<HTMLElement>(".team-notes")!.focus());
    act(() => seedStore({ tasks: [retry], runs: [next], messages: [replacement] }));
    ui.rerender(view(retry));
    expect(ui.container.textContent).toContain(t("missions.talk.inboxEnded"));
    expect(ui.container.querySelector(".team-note")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".team-inbox-heading button"));
    click(ui.container.querySelector(".team-inbox"));
    await flushAsync();
    expect(ui.container.querySelector(".team-note p")?.textContent).toBe("다시 시작");
    click(ui.container.querySelector(".team-inbox-heading button"));
    click(ui.container.querySelectorAll(".team-speaker")[2]);
    await flushAsync();
    expect(editor().value).toBe("작성 중인 지시");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("다른 담당자의 새 메모와 스크롤 중 도착한 메모를 접거나 전환해도 중복 없이 표시한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const a = fakeTask(mission.id, "running"), b = fakeTask(mission.id, "running");
  const runs = [fakeRun(mission.id, a, "running"), fakeRun(mission.id, b, "running")];
  const body = await uploadMockText(client, "메모");
  const note = (task: typeof a, second: number) => fakeMessage(mission.id, "agent", {
    run_id: task.active_run_id, target_task_id: task.id, body_ref: body,
    created_at: `2026-09-13T01:00:0${second}.000Z`,
  });
  seedStore({ missions: [mission], tasks: [a, b], runs, messages: [note(a, 1), note(b, 2)] });
  useMissionUiStore.setState({ showFleetOutput: false });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[a, b]} disconnected={false} />);
  const buttons = () => ui.container.querySelectorAll(".team-inbox");
  try {
    click(buttons()[0]);
    const list = ui.container.querySelector<HTMLElement>(".team-notes")!;
    act(() => {
      list.scrollTop = 80;
      list.dispatchEvent(new Event("scroll"));
    });
    const next = note(b, 4);
    act(() => seedStore({ messages: [note(a, 3), next] }));
    expect(ui.container.querySelector(".team-note-latest")?.textContent).toContain(t("missions.talk.newNotes", { count: 1 }));
    expect(ui.container.querySelector(".team-inbox-heading")?.textContent).toContain(t("missions.talk.otherNotes", { count: 1 }));
    expect(buttons()[1].hasAttribute("data-fresh")).toBe(true);
    click(ui.container.querySelector(".team-talk header button"));
    expect(ui.container.querySelector(".team-note-count")?.textContent).toContain(t("missions.talk.newPeers", { count: 2 }));
    click(buttons()[1]);
    expect(buttons()[0].hasAttribute("data-fresh")).toBe(true);
    expect(buttons()[1].hasAttribute("data-fresh")).toBe(false);
    act(() => seedStore({ messages: [{ ...next, delivery: "rejected" }] }));
    click(buttons()[0]);
    expect(ui.container.querySelector(".team-inbox-heading [role=status]")).toBeNull();
    click(ui.container.querySelector(".team-talk header button"));
    expect(ui.container.querySelector(".team-note-count")).toBeNull();
    await flushAsync();
  } finally { ui.unmount(); client.dispose(); }
});

it("새 메모를 도착 순서로 확인해도 목록의 이전 페이지와 초안 수신자를 유지한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["설계", "API", "검토"].map((title, ordinal) => fakeTask(mission.id, "running", { title, ordinal }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const body = await uploadMockText(client, "기존 메모");
  const note = (index: number, second: number, body_ref = body) => fakeMessage(mission.id, "agent", {
    target_task_id: tasks[index].id, run_id: runs[index].id, body_ref,
    created_at: `2026-09-13T01:00:${String(second).padStart(2, "0")}.000Z`,
  });
  const first = note(1, 20, await uploadMockText(client, "API 첫 메모"));
  const second = note(2, 21, await uploadMockText(client, "검토 메모"));
  const third = note(1, 22, await uploadMockText(client, "API 다음 메모"));
  const send = vi.spyOn(client, "missionMessage");
  const read = vi.spyOn(client, "artifactRead");
  seedStore({ missions: [mission], tasks, runs, messages: Array.from({ length: 13 }, (_, i) => note(0, i)) });
  useMissionUiStore.setState({ showFleetOutput: false });
  const ui = renderUi(<TeamConversation mission={mission} tasks={tasks} disconnected={false} />);
  const next = () => ui.container.querySelector(".team-next-note");
  const back = () => ui.container.querySelector(".team-resume-inbox");
  const text = () => ui.container.querySelector(".team-reading p")?.textContent;
  const list = () => ui.container.querySelector<HTMLElement>(".team-notes")!;
  const draft = () => ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!;
  try {
    click(ui.container.querySelectorAll(".team-speaker")[2]);
    await flushAsync();
    setValue(draft(), "검토 요청 초안");
    click(ui.container.querySelector(".team-inbox"));
    click([...ui.container.querySelectorAll(".team-note-nav button")]
      .find(el => el.textContent === t("missions.talk.older"))!);
    await flushAsync();
    expect(ui.container.querySelectorAll(".team-note")).toHaveLength(1);
    act(() => seedStore({ messages: [third, first, second] }));
    expect(next()?.textContent).toContain("API");
    click(next());
    await flushAsync();
    expect(text()).toBe("API 첫 메모");
    expect(document.activeElement).toBe(ui.container.querySelector(".team-reading"));
    expect(read.mock.calls.some(([p]) => [second.body_ref.id, third.body_ref.id].includes(p.artifact_id))).toBe(false);
    expect(ui.container.querySelector(".fleet-peer-nav .link")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    expect(next()?.textContent).toContain("검토");
    click(next());
    await flushAsync();
    expect(text()).toBe("검토 메모");
    expect(back()?.textContent).toContain("설계");
    act(() => seedStore({ messages: [note(0, 23), { ...first, delivery: "rejected" }] }));
    click(back());
    await flushAsync();
    expect(document.activeElement).toBe(list());
    expect(ui.container.querySelector(".team-note-nav")?.textContent).toContain("13–13 / 13");
    expect(ui.container.querySelector(".team-note-latest")?.textContent).toContain(t("missions.talk.newNotes", { count: 1 }));
    expect(next()?.textContent).toContain(t("missions.talk.otherNotes", { count: 1 }));
    click(next());
    await flushAsync();
    expect(text()).toBe("API 다음 메모");
    const retry = { ...tasks[0], attempt_count: 2 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(back()).toBeNull();
    expect(next()).toBeNull();
    expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe(tasks[2].id);
    expect(draft().value).toBe("검토 요청 초안");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("접힌 팀 대화에서 새 메모를 열 때 교체된 실행의 메모를 건너뛴다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = ["설계", "API"].map(title => fakeTask(mission.id, "running", { title }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "running"));
  const body = await uploadMockText(client, "확인할 메모");
  const read = vi.spyOn(client, "artifactRead");
  seedStore({ missions: [mission], tasks, runs });
  useMissionUiStore.setState({ showFleetOutput: false });
  const ui = renderUi(<TeamConversation mission={mission} tasks={tasks} disconnected={false} />);
  try {
    const messages = tasks.map((task, i) => fakeMessage(mission.id, "agent", {
      target_task_id: task.id, run_id: runs[i].id, body_ref: body, created_at: `2026-09-13T01:00:0${i}.000Z`,
    }));
    act(() => seedStore({ messages }));
    await flushAsync();
    expect(read.mock.calls.some(([p]) => p.artifact_id === body.id)).toBe(false);
    expect(ui.container.querySelector(".team-next-note")?.textContent).toContain("설계");
    act(() => ui.container.querySelector<HTMLButtonElement>(".team-next-note")!.focus());
    const retry = { ...tasks[0], attempt_count: 2 };
    const replacement = fakeRun(mission.id, retry, "running");
    act(() => seedStore({ tasks: [retry], runs: [replacement] }));
    expect(document.activeElement).toBe(ui.container.querySelector(".team-talk header button"));
    expect(ui.container.querySelector(".team-next-note")?.textContent).toContain("API");
    click(ui.container.querySelector(".team-next-note"));
    await flushAsync();
    expect(ui.container.querySelector(".team-inbox-heading")?.textContent).toContain("API");
    expect(ui.container.querySelector(".team-reading p")?.textContent).toBe("확인할 메모");
    expect(ui.container.querySelector(".team-next-note")).toBeNull();
    expect(ui.container.querySelector(".team-resume-inbox")).toBeNull();
    expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe("");
  } finally { ui.unmount(); client.dispose(); }
});

it("holds the page while new messages arrive, updates delivery, and filters the full history by author", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "planned");
  const user = await uploadMockText(client, "User note");
  const peer = await uploadMockText(client, "Peer note");
  const messages = Array.from({ length: 13 }, (_, index) => fakeMessage(mission.id, index ? "user" : "agent", {
    body_ref: index ? user : peer, target_task_id: task.id, delivery: "queued",
    created_at: `2026-09-13T01:00:${String(index).padStart(2, "0")}.000Z`,
  }));
  seedStore({ missions: [mission], tasks: [task], messages });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false} />);
  const nav = (key: "newer" | "older") => [...ui.container.querySelectorAll(".team-note-nav button")]
    .find(button => button.textContent === t(`missions.talk.${key}`))!;
  const notes = () => ui.container.querySelectorAll(".team-note");
  try {
    expect(ui.container.querySelector(".team-note-count")).toBeNull();
    click(ui.container.querySelector(".team-talk header button"));
    await flushAsync();
    expect(notes()).toHaveLength(12);
    const list = ui.container.querySelector<HTMLElement>(".team-notes")!;
    act(() => {
      list.scrollTop = 64;
      list.dispatchEvent(new Event("scroll"));
    });
    const latest = fakeMessage(mission.id, "agent", { body_ref: peer, target_task_id: task.id, delivery: "queued",
      created_at: "2026-09-13T01:01:00.000Z" });
    act(() => seedStore({ messages: [latest, { ...messages[12], delivery: "delivered" }] }));
    expect(notes()[0].getAttribute("data-delivery")).toBe("delivered");
    expect(list.textContent).not.toContain("Peer note");
    expect(ui.container.querySelector(".team-note-latest")?.textContent).toContain(t("missions.talk.newNotes", { count: 1 }));
    click(nav("older"));
    await flushAsync();
    expect(notes()).toHaveLength(1);
    expect(list.textContent).toContain("Peer note");
    click(nav("newer"));
    expect(list.textContent).not.toContain("Peer note");
    click(ui.container.querySelector(".team-note-latest"));
    expect(notes()[0].textContent).toContain("Peer note");
    expect(list.scrollTop).toBe(0);
    click(ui.container.querySelector(".team-note-nav [aria-pressed]"));
    expect(notes()).toHaveLength(2);
    expect(list.textContent).not.toContain("User note");
    expect(ui.container.querySelector(".team-note-latest")).toBeNull();
    click(ui.container.querySelector(".team-talk header button"));
    act(() => seedStore({ messages: [
      { ...latest, delivery: "delivered" },
      fakeMessage(mission.id, "agent", { body_ref: peer, created_at: "2026-09-13T01:02:00.000Z" }),
      fakeMessage(mission.id, "user", { body_ref: user, created_at: "2026-09-13T01:03:00.000Z" }),
    ] }));
    expect(ui.container.querySelector(".team-note-count")?.textContent).toContain(t("missions.talk.newPeers", { count: 1 }));
    click(ui.container.querySelector(".team-talk header button"));
    expect(ui.container.querySelector(".team-note-count")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("returns from a filtered task to its exact note, preserving the draft recipient across board visits", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const sender = fakeTask(mission.id, "succeeded", { title: "API", ordinal: 0 });
  const receiver = fakeTask(mission.id, "planned", { title: "API", ordinal: 1 });
  const run = fakeRun(mission.id, sender, "succeeded");
  sender.active_run_id = null;
  const body = await uploadMockText(client, `[TEAM_NOTE ${sender.id} ${run.id}] Ready`);
  const message = fakeMessage(mission.id, "agent", { body_ref: body, target_task_id: receiver.id });
  seedStore({ missions: [mission], tasks: [sender, receiver], runs: [run], messages: [message] });
  useMissionUiStore.getState().patchUi(mission.id, { boardQuery: "unrelated" });
  const board = <OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} openDecision={vi.fn()} />;
  const ui = renderUi(board);
  const target = () => ui.container.querySelector<HTMLSelectElement>(".team-talk select")!;
  try {
    await flushAsync(20);
    click(ui.container.querySelector(".team-talk header button"));
    setValue(target(), receiver.id);
    await flushAsync();
    setValue(ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")!, "Check compatibility");
    const [from, to] = ui.container.querySelectorAll("[data-chat-locate]");
    expect(from.textContent).toContain("#1");
    expect(to.textContent).toContain("#2");
    click(from);
    expect(document.activeElement).toBe(ui.container.querySelector(`[data-board-task="${sender.id}"] .orchestration-title`));
    expect(target().value).toBe(receiver.id);
    act(() => seedStore({ messages: Array.from({ length: 13 }, () =>
      fakeMessage(mission.id, "agent", { body_ref: body, target_task_id: receiver.id, created_at: "2026-09-13T02:00:00.000Z" })) }));
    expect(ui.container.querySelector(".team-note-latest")?.textContent).toContain(t("missions.talk.newNotes", { count: 13 }));
    click(ui.container.querySelector(".orchestration-restore"));
    expect(document.activeElement).toBe(from);
    expect(ui.container.querySelector("[data-board-task]")).toBeNull();
    ui.rerender(<div />);
    ui.rerender(board);
    expect(target().value).toBe(receiver.id);
    expect(ui.container.querySelector<HTMLTextAreaElement>(".team-talk textarea")?.value).toBe("Check compatibility");
  } finally { ui.unmount(); client.dispose(); }
});

it("같은 질문을 한 두 로봇 중 인증 실패 기록이 있는 담당자에게만 이전 CLI를 표시한다", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const next = newBinding("codex");
  const tasks = ["API", "UI"].map(title =>
    fakeTask(mission.id, "awaiting_input", { title, binding_id: next.id, attempt_count: 2 }));
  const failed = fakeRun(mission.id, tasks[0], "failed", {
    binding_snapshot: newBinding("claude"), failure_code: "AUTH_REQUIRED", attempt: 1,
  });
  const runs = tasks.map(task => fakeRun(mission.id, task, "succeeded", { binding_snapshot: next }));
  const ref = await uploadMockText(client, "Claude 인증을 복원할까요?");
  const decisions = tasks.map((task, index) => {
    task.active_run_id = null;
    return fakeDecision(mission.id, { requesting_run_id: runs[index].id, affected_task_ids: [task.id], question_ref: ref });
  });
  seedStore({ missions: [mission], tasks, runs: [failed, ...runs], decisions });
  const ui = renderUi(<TeamConversation mission={mission} tasks={tasks} decisions={decisions} disconnected={false} />);
  try {
    await flushAsync(12);
    const [api, web] = ui.container.querySelectorAll(".team-speaker");
    expect(api.querySelector(".fleet-question-history")?.textContent)
      .toBe(t("missions.talk.authHistory", { runtime: "Claude Code" }));
    expect(api.querySelector(".team-request-stamp")?.textContent).toContain("Codex");
    expect(web.querySelector(".fleet-question-history")).toBeNull();
    expect(web.querySelector(".fleet-question-preview")?.textContent).toContain("Claude");
    act(() => useMissionUiStore.setState({ showFleetOutput: false }));
    expect(ui.container.querySelector(".fleet-question-history")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("shows the CLI that asked the question even after the next assignment changes", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const next = { ...newBinding("codex"), model_id: "next-codex" };
  client.bindingList = vi.fn(async () => ({ bindings: [next] }));
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: next.id });
  const run = fakeRun(mission.id, task, "succeeded", { binding_snapshot: newBinding("claude") });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, { affected_task_ids: [task.id], requesting_run_id: run.id });
  question.question_ref.bytes = "65537";
  const read = vi.spyOn(client, "artifactRead");
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [question] });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false}
    decisions={[question]} openDecision={openDecision} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector(".team-request-stamp")?.textContent).toMatch(/Claude.*Codex.*next-codex/);
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("time")?.dateTime).toBe(question.created_at);
    expect(read).not.toHaveBeenCalled();
    click(ui.container.querySelector(".team-speaker"));
    expect(openDecision).toHaveBeenCalledWith(question.id);
  } finally { ui.unmount(); client.dispose(); }
});

it("opens other requests directly from the right robot, prioritizes blockers and leaves the composer alone", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const tasks = [0, 1, 2].map(ordinal => fakeTask(mission.id, "awaiting_input", { title: "API", ordinal }));
  const runs = tasks.map(task => fakeRun(mission.id, task, "awaiting_input"));
  const requests = [0, 1, 2, 2].map((index, i) => fakeDecision(mission.id, {
    affected_task_ids: [tasks[index].id], requesting_run_id: runs[index].id,
    blocking: i === 3, created_at: `2026-09-13T02:00:0${i === 0 ? 2 : i}.000Z`,
  }));
  const read = vi.spyOn(client, "artifactRead");
  const send = vi.spyOn(client, "missionMessage");
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks, runs, decisions: requests });
  useMissionUiStore.setState({ showFleetOutput: false });
  const view = (disconnected = false) => <TeamConversation mission={mission} tasks={tasks} disconnected={disconnected}
    decisions={requests} openDecision={openDecision} />;
  const ui = renderUi(view());
  try {
    const robots = [...ui.container.querySelectorAll(".team-speaker")];
    expect(robots.map(robot => robot.querySelector("b")?.textContent?.match(/#\d+/)?.[0])).toEqual(["#3", "#2", "#1"]);
    expect(robots[0].textContent).toContain(t("missions.decision.blocking"));
    click(robots[0]);
    const more = ui.container.querySelector<HTMLDetailsElement>(".team-speaker-request .chat-requests")!;
    act(() => {
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
    });
    click(more.querySelector("button"));
    expect(openDecision.mock.calls).toEqual([[requests[3].id], [requests[2].id]]);
    expect(ui.container.querySelector("textarea")).toBeNull();
    ui.rerender(view(true));
    expect(more.querySelector("button")?.disabled).toBe(true);
    ui.rerender(view());
    more.querySelector("button")!.focus();
    ui.rerender(<TeamConversation mission={mission} tasks={tasks} disconnected={false}
      decisions={requests.slice(0, 3)} openDecision={openDecision} />);
    expect(document.activeElement).toBe(robots[0]);
    click(document.activeElement);
    expect(openDecision).toHaveBeenLastCalledWith(requests[2].id);
    await flushAsync();
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("keeps an agent's question actionable after its run ends without counting a live slot", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "awaiting_input", { active_run_id: null });
  const question = fakeDecision(mission.id, { affected_task_ids: [task.id],
    question_ref: await uploadMockText(client, "Which page should I change?") });
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [task], decisions: [question] });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false}
    decisions={[question]} openDecision={openDecision} />);
  try {
    await flushAsync(30);
    expect(ui.container.textContent).toContain(t("missions.talk.live", { count: 0, max: 4 }));
    expect(ui.container.querySelector(".team-question")?.textContent).toBe("Which page should I change?");
    click(ui.container.querySelector(".team-speaker"));
    expect(openDecision).toHaveBeenCalledWith(question.id);
    expect(ui.container.querySelector("textarea")).toBeNull();
  } finally { ui.unmount(); client.dispose(); }
});

it("keeps approval review separate from instructions and ignores approvals from an earlier run", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const task = fakeTask(mission.id, "awaiting_input");
  const run = fakeRun(mission.id, task, "awaiting_input");
  const approval = fakeDecision(mission.id, { kind: "approval", blocking: true, requesting_run_id: run.id, affected_task_ids: [task.id],
    question_ref: await uploadMockText(client, JSON.stringify({ provider_request_id: "internal-id", question: "Allow?" })) });
  const stale = { ...approval, id: "stale", requesting_run_id: "previous-run" };
  const question = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id],
    question_ref: await uploadMockText(client, "Which path?") });
  const read = vi.spyOn(client, "artifactRead");
  const openDecision = vi.fn();
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [stale, approval, question] });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false}
    decisions={[stale, approval, question]} openDecision={openDecision} />);
  try {
    await flushAsync();
    expect(ui.container.textContent).not.toContain("internal-id");
    expect(ui.container.querySelector(".team-question")?.textContent).toBe("Allow?");
    click(ui.container.querySelector(".team-speaker-request > .link"));
    expect(ui.container.querySelector(".team-delivery .chat-request-first")?.textContent).toContain("Allow?");
    expect(ui.container.querySelector<HTMLSelectElement>("select")?.value).toBe(task.id);
    expect(ui.container.querySelector(".team-delivery")?.textContent).toContain(t("missions.talk.separateApproval"));
    const draft = ui.container.querySelector<HTMLTextAreaElement>("textarea")!;
    setValue(draft, "Keep the local changes");
    click(ui.container.querySelector(".team-delivery button"));
    click(ui.container.querySelector(".team-speaker"));
    expect(openDecision.mock.calls).toEqual([[approval.id], [approval.id]]);
    const more = ui.container.querySelector<HTMLDetailsElement>(".team-delivery .chat-requests")!;
    expect(more.textContent).toContain(t("missions.office.moreRequests", { count: 1 }));
    expect(read.mock.calls.some(([params]) => params.artifact_id === question.question_ref.id)).toBe(false);
    act(() => {
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
    });
    await flushAsync();
    expect(more.textContent).toContain("Which path?");
    click(more.querySelector("button"));
    expect(openDecision).toHaveBeenLastCalledWith(question.id);
    expect(draft.value).toBe("Keep the local changes");
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it.each(["before", "after"])("keeps a task draft available for copying when it finishes %s switching to Lead", async timing => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const send = vi.spyOn(client, "missionMessage");
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { title: "API" });
  const other = fakeTask(mission.id, "running", { title: "API" });
  seedStore({ missions: [mission], tasks: [task, other] });
  const view = (done: boolean) => <TeamConversation mission={mission} disconnected={false}
    tasks={[done ? { ...task, state: "succeeded" } : task, other]} />;
  const ui = renderUi(view(false));
  const textarea = () => ui.container.querySelector("textarea")!;
  try {
    const toggle = ui.container.querySelector(".team-talk header button")!;
    click(toggle);
    const select = ui.container.querySelector("select")!;
    const option = (id: string) => select.querySelector<HTMLOptionElement>(`option[value="${id}"]`)!;
    setValue(select, task.id);
    await flushAsync();
    setValue(textarea(), "Check the API response");
    expect(option(task.id).textContent).toContain(t("missions.talk.draft"));
    if (timing === "before") ui.rerender(view(true));
    setValue(select, "");
    await flushAsync();
    setValue(textarea(), "Lead draft");
    if (timing === "after") ui.rerender(view(true));
    expect(select.value).toBe("");
    expect(textarea().value).toBe("Lead draft");
    expect(option(task.id).disabled).toBe(false);
    expect(option(task.id).textContent).toContain(t("missions.talk.readOnlyDraft"));
    expect(option(task.id).textContent).toContain("#" + (task.ordinal + 1));
    expect(option(other.id).textContent).not.toContain(t("missions.talk.draft"));
    expect(toggle.textContent).toContain(t("missions.talk.draftCount", { count: 2 }));
    setValue(select, task.id);
    const input = textarea();
    expect(input.readOnly).toBe(true);
    expect(input.disabled).toBe(false);
    input.select();
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("Check the API response");
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    setValue(select, "");
    expect(textarea().value).toBe("Lead draft");
    setValue(textarea(), "");
    expect(toggle.textContent).toContain(t("missions.talk.draftCount", { count: 1 }));
    expect(send).not.toHaveBeenCalled();
  } finally { ui.unmount(); client.dispose(); }
});

it("keeps a closed mission's task draft accessible without opening a new Lead composer", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  seedStore({ missions: [mission], tasks: [task] });
  const ui = renderUi(<TeamConversation mission={mission} tasks={[task]} disconnected={false} />);
  try {
    const toggle = ui.container.querySelector(".team-talk header button")!;
    click(toggle);
    setValue(ui.container.querySelector("select")!, task.id);
    await flushAsync();
    setValue(ui.container.querySelector("textarea")!, "Keep this draft");
    setValue(ui.container.querySelector("select")!, "");
    click(toggle);
    ui.rerender(<TeamConversation mission={{ ...mission, state: "completed" }} tasks={[task]} disconnected={false} />);
    click(ui.container.querySelector(".team-talk header button"));
    expect(ui.container.querySelector("textarea")).toBeNull();
    const select = ui.container.querySelector("select")!;
    expect(select.options[0].textContent).toBe(t("missions.talk.chooseDraft"));
    setValue(select, task.id);
    expect(ui.container.querySelector("textarea")?.value).toBe("Keep this draft");
    expect(ui.container.querySelector("textarea")?.readOnly).toBe(true);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")?.disabled).toBe(true);
    await flushAsync();
  } finally { ui.unmount(); client.dispose(); }
});

it("counts verification runs and connects waiting tasks to their prerequisites and decisions", async () => {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  mission.policy.max_parallel_runs = 1;
  const verify = fakeTask(mission.id, "running", { kind: "verify", title: "Check build" });
  const run = fakeRun(mission.id, verify, "running");
  const next = fakeTask(mission.id, "planned", { depends_on: [verify.id] });
  const ready = fakeTask(mission.id, "ready");
  const tasks = [verify, next, ready];
  const gate = fakeDecision(mission.id, { blocking: true });
  const focusTask = vi.fn(), openDecision = vi.fn();
  seedStore({ missions: [mission], tasks, runs: [run] });
  const props = { mission, tasks, focusTask, openDecision, disconnected: false };
  const ui = renderUi(<TeamConversation {...props} decisions={[gate]} />);
  try {
    expect(ui.container.textContent).toContain(t("missions.talk.live", { count: 1, max: 1 }));
    expect(ui.container.querySelector(".team-speaker")).toBeNull();
    click(ui.container.querySelector(".team-talk header button"));
    const select = ui.container.querySelector("select")!;
    setValue(select, next.id);
    click(ui.container.querySelector(".team-delivery [data-chat-locate]"));
    expect(focusTask).toHaveBeenCalledWith(verify.id, `parent:${next.id}:${verify.id}`);
    expect(ui.container.querySelector(".team-delivery .task-contact-chat")).toBeNull();
    click(ui.container.querySelector(".team-delivery button"));
    expect(openDecision).toHaveBeenCalledWith(gate.id);
    setValue(select, ready.id);
    ui.rerender(<TeamConversation {...props} />);
    expect(ui.container.textContent).toContain(t("missions.talk.full"));
    ui.rerender(<TeamConversation {...props} mission={{ ...mission, state: "paused" }} />);
    expect(ui.container.textContent).toContain(t("missions.team.pausedReady"));
    await flushAsync();
  } finally { ui.unmount(); client.dispose(); }
});

it("quotes locally and submits checked panes concurrently with their own reviewed sequences", async () => {
  const pane = (id: string): PaneMeta => ({
    leafId: id, viewId: id, title: id, phase: "live", sessionId: id, workloadId: null,
    agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false,
  });
  const panes = { a: pane("a"), b: pane("b"), c: { ...pane("c"), readOnly: true } };
  useWorkbenchStore.setState({ panes, modal: { kind: "mission-list" } });
  const members = Object.values(panes).map(pane => ({ pane, label: pane.title, open: vi.fn() }));
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const sendDraft = vi.fn((_id: string, _text: string, current: () => boolean, _seq: string) => {
    expect(current()).toBe(true);
    return _id === "a" ? Promise.resolve() : pending;
  });
  const controller = {
    agentScreen: (id: string) => ({ seq: id === "a" ? "2" : "5", text: "Output " + id }),
    draftOutputSeq: (id: string) => id === "a" ? "2" : "5",
    draftInputGuard: () => () => true, sendDraft,
  } as unknown as SessionController;
  const session = createFleetTalkSession();
  const chat = <ControllerContext.Provider value={controller}>
    <FleetTalk session={session} prefix="test-" members={members} />
  </ControllerContext.Provider>;
  const ui = renderUi(chat);
  try {
    const boxes = ui.container.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect(boxes[2].disabled).toBe(true);
    click(boxes[0]);
    click(boxes[1]);
    click(ui.container.querySelector("footer button:last-child"));
    const draft = ui.container.querySelector("textarea")!;
    expect(draft.value).toContain("Output a");
    expect(sendDraft).not.toHaveBeenCalled();
    setValue(draft, "Review the schema");
    const bubble = ui.container.querySelector("pre")!;
    Object.defineProperties(bubble, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
    act(() => { bubble.dispatchEvent(new Event("scroll")); });
    expect(ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")?.disabled).toBe(true);
    click(ui.container.querySelector("footer .link"));
    expect(bubble.scrollTop).toBe(500);
    click(ui.container.querySelector(".fleet-talk-send button"));
    expect(sendDraft.mock.calls.map(([id, text, , seq]) => [id, text, seq])).toEqual([
      ["a", "Review the schema", "2"], ["b", "Review the schema", "5"],
    ]);
    await flushAsync();
    expect(ui.container.querySelector("[data-receipt=sent]")?.textContent).toContain("a");
    expect(ui.container.querySelector("[data-receipt=pending]")?.textContent).toContain("b");
    ui.rerender(<div />);
    ui.rerender(chat);
    expect(ui.container.querySelector("textarea")?.value).toBe("Review the schema");
    expect(ui.container.querySelector("textarea")?.readOnly).toBe(true);
    expect(ui.container.querySelector("input:checked")).toBeNull();
    await act(async () => { finish(); await pending; });
    expect(ui.container.querySelector("textarea")?.value).toBe("");
    expect(ui.container.querySelectorAll("[data-receipt=sent]")).toHaveLength(2);
  } finally { finish(); ui.unmount(); }
});

it("stops a stale broadcast and retains the draft without retrying an uncertain write", async () => {
  const members = ["a", "b"].map((id): { pane: PaneMeta; label: string; open: () => void } => ({
    pane: { leafId: id, viewId: id, title: id, phase: "live", sessionId: id, workloadId: null,
      agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false },
    label: id, open: vi.fn(),
  }));
  useWorkbenchStore.setState({ panes: Object.fromEntries(members.map(m => [m.pane.leafId, m.pane])),
    modal: { kind: "mission-list" } });
  let revision = 1;
  const sendDraft = vi.fn(async (id: string) => { if (id === "b") throw new Error(t("summary.sendUnknown")); });
  const controller = {
    agentScreen: () => ({ seq: "1", text: "Ready" }), draftOutputSeq: () => "1",
    draftInputGuard: (id: string) => {
      const atSelection = revision;
      return () => id !== "b" || atSelection === revision;
    }, sendDraft,
  } as unknown as SessionController;
  const ui = renderUi(<ControllerContext.Provider value={controller}>
    <FleetTalk session={createFleetTalkSession()} prefix="test-" members={members} />
  </ControllerContext.Provider>);
  try {
    const boxes = ui.container.querySelectorAll("input");
    const send = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")!;
    setValue(ui.container.querySelector("textarea")!, "Check API");
    click(boxes[0]);
    click(boxes[1]);
    revision++;
    click(send);
    expect(sendDraft).not.toHaveBeenCalled();
    expect(ui.container.querySelector("[role=alert]")?.textContent).toBe(t("missions.talk.changed"));
    click(boxes[0]);
    click(boxes[1]);
    click(send);
    await flushAsync();
    expect(sendDraft).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector("[data-receipt=check]")?.textContent).toContain(t("summary.sendUnknown"));
    expect(ui.container.querySelector("textarea")?.value).toBe("Check API");
    expect(send.disabled).toBe(true);
    expect(ui.container.querySelector("input:checked")).toBeNull();
  } finally { ui.unmount(); }
});
