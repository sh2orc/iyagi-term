import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import { PROFILES_STORAGE_KEY, seedProfiles, useProfilesStore } from "../profiles/profileStore";
import type { LaunchProfile } from "../profiles/types";
import { ManagedRunDialog } from "./ManagedRunDialog";

const seed = seedProfiles()[0];
function makeProfile(id: string, cpuSlots: number): LaunchProfile {
  return {
    ...seed, id, label: id, cwd: `/work/${id}`,
    descriptor: { ...seed.descriptor, program: `/bin/${id}` },
    policy: { ...seed.policy, cpu_slots: cpuSlots, reservation_bytes: String(2 ** 30) },
  };
}

let container: HTMLElement;
let root: Root;
const initialProfiles = useProfilesStore.getState().profiles;
const storedProfiles = localStorage.getItem(PROFILES_STORAGE_KEY);
const { panes, focusedLeafId } = useWorkbenchStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkbenchStore.setState({ panes, focusedLeafId });
  useProfilesStore.setState({ profiles: initialProfiles });
  if (storedProfiles === null) localStorage.removeItem(PROFILES_STORAGE_KEY);
  else localStorage.setItem(PROFILES_STORAGE_KEY, storedProfiles);
  vi.unstubAllGlobals();
});

async function mount(profiles: LaunchProfile[]) {
  useProfilesStore.setState({ profiles });
  const launch = vi.fn(async (_request: LaunchRequest) => ({ workload_id: "w1", state: "QUEUED" }));
  const client = { systemSnapshot: async () => ({ capabilities: null }), workloadLaunch: launch } as unknown as DaemonClient;
  await act(async () => root.render(
    <ManagedRunDialog client={client} platform="darwin" onOpenProfiles={vi.fn()} onOpenCompatibility={vi.fn()}
      onLaunched={vi.fn()} onClose={vi.fn()} />,
  ));
  return {
    launch,
    select: container.querySelector<HTMLSelectElement>(`select[aria-label="${t("managed.profileAria")}"]`)!,
    run: container.querySelector<HTMLButtonElement>('button[type="submit"]')!,
    increase: container.querySelector<HTMLButtonElement>(`button[aria-label="${t("policy.reservation.increase")}"]`)!,
  };
}

function focusTerminal(cwd: string) {
  const pane: PaneMeta = {
    leafId: "p", viewId: "v", sessionId: "s", workloadId: null, title: "shell", cwd,
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  act(() => useWorkbenchStore.setState({ panes: { p: pane }, focusedLeafId: pane.leafId }));
}

it("프로필 기본 경로와 터미널 경로를 오가고 마지막으로 선택한 경로에서 실행한다", async () => {
  const project = "/projects/My App";
  const profile = makeProfile("agent", 1);
  focusTerminal(project);
  const { launch, run } = await mount([profile]);
  const group = container.querySelector('[role="group"][aria-label="' + t("managed.cwdAria") + '"]')!;
  const buttons = [...group.querySelectorAll("button")];
  const terminal = buttons.find(button => button.textContent === t("managed.useTerminalCwd"))!;
  const reset = buttons.find(button => button.textContent === t("managed.useProfileCwd"))!;
  const input = container.querySelector<HTMLInputElement>('input[aria-label="' + t("managed.cwdAria") + '"]')!;
  expect(input.value).toBe(profile.cwd);
  expect(reset.disabled).toBe(true);
  act(() => terminal.click());
  expect(input.value).toBe(project);
  act(() => reset.click());
  expect(input.value).toBe(profile.cwd);
  act(() => terminal.click());
  focusTerminal("/projects/other");
  expect(input.value).toBe(project);
  expect(launch).not.toHaveBeenCalled();
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ cwd: project, profile_id: profile.id }));
  expect(useProfilesStore.getState().profileById(profile.id)?.cwd).toBe(profile.cwd);
});

it("터미널과 프로필 경로가 같으면 같은 경로 버튼을 중복 표시하지 않는다", async () => {
  const profile = makeProfile("agent", 1);
  focusTerminal(profile.cwd);
  await mount([profile]);
  const group = container.querySelector('[role="group"][aria-label="' + t("managed.cwdAria") + '"]')!;
  expect(group.querySelectorAll("button")).toHaveLength(1);
  expect(group.querySelector("button")?.disabled).toBe(true);
});

it("선택한 프로필이 삭제되면 남은 프로필과 그 자원 설정으로 실행한다", async () => {
  const first = makeProfile("first", 1);
  const second = makeProfile("second", 3);
  const { launch, select, run, increase } = await mount([first, second]);
  act(() => increase.click());
  act(() => { useProfilesStore.getState().removeProfile(first.id); });
  expect(select.value).toBe(second.id);
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({
    profile_id: second.id, program: second.descriptor.program, cwd: second.cwd,
    policy: expect.objectContaining({ cpu_slots: 3, reservation_bytes: second.policy.reservation_bytes }),
  }));
});

it("빈 목록에 첫 프로필을 추가하면 설정을 다시 열지 않고 실행할 수 있다", async () => {
  const first = makeProfile("first", 2);
  const { launch, run } = await mount([]);
  expect(run.disabled).toBe(true);
  act(() => { useProfilesStore.getState().addProfile(first); });
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ profile_id: first.id }));
});

it("선택한 프로필을 편집하면 이번 실행에서 덮어쓴 값과 새 기본값을 함께 쓴다", async () => {
  const first = makeProfile("first", 1);
  const second = makeProfile("second", 2);
  const { launch, select, run, increase } = await mount([first, second]);
  act(() => {
    select.value = second.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => increase.click());
  act(() => {
    useProfilesStore.getState().updateProfile(second.id, {
      policy: { ...second.policy, reservation_bytes: String(4 * 2 ** 30), cpu_slots: 5 },
    });
  });
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({
    profile_id: second.id,
    policy: expect.objectContaining({ cpu_slots: 5, reservation_bytes: String(1.25 * 2 ** 30) }),
  }));
});
