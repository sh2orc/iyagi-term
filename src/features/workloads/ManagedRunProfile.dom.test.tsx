import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import { t } from "../../i18n";
import { usePreferences } from "../../store/preferences";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { RealDaemonClient } from "../bridge/realClient";
import { createProfilesStore, PROFILES_STORAGE_KEY, seedProfiles, serializeProfiles, useProfilesStore } from "../profiles/profileStore";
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

async function mount(profiles: LaunchProfile[], { inlineProfile = false } = {}) {
  useProfilesStore.setState({ profiles });
  const launch = vi.fn(async (_request: LaunchRequest) => ({ workload_id: "w1", state: "QUEUED" }));
  const client = { systemSnapshot: async () => ({ capabilities: null }), workloadLaunch: launch } as unknown as DaemonClient;
  await act(async () => root.render(
    <ManagedRunDialog client={client} platform="darwin" onOpenProfiles={inlineProfile ? undefined : vi.fn()} onOpenCompatibility={vi.fn()}
      onLaunched={vi.fn()} onClose={vi.fn()} />,
  ));
  return {
    launch,
    select: container.querySelector<HTMLSelectElement>(`select[aria-label="${t("managed.profileAria")}"]`)!,
    run: [...container.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(button => button.textContent === t("managed.submit"))!,
    increase: container.querySelector<HTMLButtonElement>(`button[aria-label="${t("policy.reservation.increase")}"]`)!,
  };
}

it("같은 실행 파일을 쓰는 프로필의 CLI를 구분하고 선택한 에이전트의 인수로 실행한다", async () => {
  const profiles = (["codex", "gemini"] as const).map((kind, index) => {
    const profile = makeProfile(`team-${index}`, 1);
    profile.descriptor = { ...profile.descriptor, kind, program: "/bin/node", argv_prefix: [`/tools/${kind}.js`] };
    return profile;
  });
  const { select, run, launch } = await mount(profiles);
  expect([...select.options].map(option => option.textContent)).toEqual([
    "team-0 · Codex CLI — /bin/node",
    "team-1 · Gemini CLI — /bin/node",
  ]);
  act(() => {
    select.value = profiles[1].id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledOnce();
  expect(launch.mock.calls[0][0]).toMatchObject({ profile_id: profiles[1].id, program: "/bin/node" });
  expect(launch.mock.calls[0][0].argv[0]).toBe("/tools/gemini.js");
});

it("관리 실행의 자율 실행 저장 실패 후 선택을 되돌리거나 그대로 다시 저장할 수 있다", async () => {
  const profile = makeProfile("claude", 1);
  profile.descriptor.kind = "claude";
  const { launch } = await mount([profile]);
  const toggle = container.querySelector<HTMLInputElement>('[data-setting-id="claudeFullAutonomy"] input')!;
  const initial = toggle.checked;
  const key = "iyagi.terminal-preferences.v1";
  const original = localStorage.getItem(key);
  const saved = () => JSON.parse(localStorage.getItem(key)!).state.claudeFullAutonomy;
  const alert = () => container.querySelector('[data-setting-id="claudeFullAutonomy"] [role="alert"]');
  act(() => usePreferences.getState().setCliAutonomy("claude", initial));
  const storage = localStorage;
  const write = vi.fn(storage.setItem.bind(storage));
  vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: write });
  const fail = () => write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
  try {
    fail();
    act(() => toggle.click());
    expect(toggle.checked).toBe(!initial);
    expect(saved()).toBe(initial);
    expect(alert()?.textContent).toContain(t("settings.saveQuota"));
    act(() => toggle.click());
    expect(toggle.checked).toBe(initial);
    expect(saved()).toBe(initial);
    expect(alert()).toBeNull();

    fail();
    act(() => toggle.click());
    const retry = alert()!.querySelector("button")!;
    act(() => retry.click());
    expect(alert()).toBeNull();
    expect(toggle.checked).toBe(!initial);
    expect(saved()).toBe(!initial);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    vi.stubGlobal("localStorage", storage);
    act(() => usePreferences.getState().setCliAutonomy("claude", initial));
    if (original === null) localStorage.removeItem(key);
    else localStorage.setItem(key, original);
  }
});

it("추가 인수의 한도와 오류를 입력 칸에 연결하고 입력마다 카운터를 알리지 않는다", async () => {
  const { run } = await mount([makeProfile("agent", 1)]);
  const input = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("managed.extraArgsAria")}"]`)!;
  const description = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(description).not.toBeNull();
  expect(description?.textContent).toContain("/256");
  expect(description?.hasAttribute("aria-live")).toBe(false);
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(run.disabled).toBe(false);

  const edit = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  edit(Array.from({ length: 257 }, () => "arg").join("\n"));
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const count = document.getElementById(input.getAttribute("aria-describedby")!)?.textContent?.match(/(\d+)\/256/)?.[1];
  expect(Number(count)).toBeGreaterThan(256);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(count);
  expect(run.disabled).toBe(true);

  edit("arg");
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(run.disabled).toBe(false);
});

it("인라인 프로필 저장과 관리 실행을 독립적으로 제출한다", async () => {
  const profile = makeProfile("agent", 1);
  const { launch, run } = await mount([profile], { inlineProfile: true });
  const editor = container.querySelector<HTMLDetailsElement>("details.profile-edit")!;
  editor.open = true;
  const cwd = editor.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.cwdAria")}"]`)!;
  const save = editor.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/edited");
    cwd.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => save.click());
  expect(useProfilesStore.getState().profileById(profile.id)?.cwd).toBe("/edited");
  expect(launch).not.toHaveBeenCalled();
  expect(container.querySelector("form form")).toBeNull();
  expect(save.form).toBe(cwd.form);
  expect(run.form).toBe(container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!.form);
  expect(run.form).not.toBe(save.form);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ profile_id: profile.id, cwd: "/edited" }));
});

function focusTerminal(cwd: string) {
  const pane: PaneMeta = {
    leafId: "p", viewId: "v", sessionId: "s", workloadId: null, title: "shell", cwd,
    phase: "live", error: null, usage: null, flowBlocked: false,
  };
  act(() => useWorkbenchStore.setState({ panes: { p: pane }, focusedLeafId: pane.leafId }));
}

it("필수 상한 적용이 실행 전에 거절되면 입력을 유지하고 정책을 바꿔 재시도한다", async () => {
  const profile = makeProfile("agent", 1);
  profile.policy = { ...profile.policy, enforcement: "require", memory_max_bytes: "4294967296" };
  const requests: LaunchRequest[] = [];
  const message = "requested limits cannot be enforced on this platform";
  const client = new RealDaemonClient({
    channel: () => ({}),
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      if (command !== "bridge_rpc") return null as T;
      if (args?.method === "system.snapshot") return { capabilities: null } as T;
      requests.push(args?.params as LaunchRequest);
      if (requests.length === 1) throw {
        code: "CAPABILITY_UNAVAILABLE", message, retryable: false, details: { missing: ["memory_max_bytes"] },
      };
      return { workload_id: "w1", state: "QUEUED" } as T;
    },
  });
  const launched = vi.fn();
  try {
    await act(async () => root.render(<ManagedRunDialog client={client} platform="darwin" profiles={[profile]}
      onOpenProfiles={vi.fn()} onLaunched={launched} onClose={vi.fn()} />));
    const run = container.querySelector<HTMLButtonElement>('button[type="submit"][form]')!;
    const cwd = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work/edited");
      cwd.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => run.click());
    expect(requests[0].policy.enforcement).toBe("require");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(t("managed.errorCapabilityUnavailable", { message }));
    expect(cwd.value).toBe("/work/edited");
    act(() => container.querySelector<HTMLInputElement>('.enforcement-segment input[value="prefer"]')!.click());
    expect(run.disabled).toBe(false);
    await act(async () => run.click());
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ cwd: "/work/edited", policy: { enforcement: "prefer", memory_max_bytes: "4294967296" } });
    expect(launched).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    client.dispose();
  }
});

it("실행 대기 중 프로필을 바꾸면 이전 실행 실패를 알리고 새 입력으로 재시도한다", async () => {
  const { launch, select, run } = await mount([makeProfile("first", 1), makeProfile("second", 1)]);
  const cwd = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  let reject!: (error: RpcClientError) => void;
  launch.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await act(async () => run.click());
  expect(run.disabled).toBe(true);
  expect(select.disabled).toBe(false);
  act(() => {
    select.value = "second";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work/new");
    cwd.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => reject(new RpcClientError("PROGRAM_NOT_FOUND", "/bin/first not found", false)));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("PROGRAM_NOT_FOUND");
  expect(select.hasAttribute("aria-invalid")).toBe(false);
  expect(select.value).toBe("second");
  expect(cwd.value).toBe("/work/new");
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch.mock.calls.map(([request]) => request.program)).toEqual(["/bin/first", "/bin/second"]);
  expect(launch.mock.calls[1][0].cwd).toBe("/work/new");
  expect(container.textContent).not.toContain("PROGRAM_NOT_FOUND");
});

it("실행 프로그램을 바꾸면 이전 프로그램을 찾지 못한 오류가 사라지고 새 프로그램으로 재시도한다", async () => {
  const { launch, select, run } = await mount([makeProfile("first", 1), makeProfile("second", 1)]);
  const cwd = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work/project");
    cwd.dispatchEvent(new Event("input", { bubbles: true }));
  });
  launch.mockRejectedValueOnce(new RpcClientError("PROGRAM_NOT_FOUND", "/bin/first not found", false));
  await act(async () => run.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("PROGRAM_NOT_FOUND");
  expect(cwd.value).toBe("/work/project");
  expect(select.value).toBe("first");
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(select.getAttribute("aria-describedby")!)?.textContent).toContain("PROGRAM_NOT_FOUND");
  act(() => {
    select.value = "second";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(container.textContent).not.toContain("PROGRAM_NOT_FOUND");
  expect(select.hasAttribute("aria-invalid")).toBe(false);
  expect(select.hasAttribute("aria-describedby")).toBe(false);
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch.mock.calls.map(([request]) => request.program)).toEqual(["/bin/first", "/bin/second"]);
  expect(launch.mock.calls[1][0].cwd).toBe("/work/project");
});

it("데몬이 거절한 작업 디렉터리를 수정하면 이전 오류가 사라지고 새 경로로 재실행한다", async () => {
  const { launch, run } = await mount([makeProfile("agent", 1)]);
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  launch.mockRejectedValueOnce(new RpcClientError("CWD_UNAVAILABLE", "cwd cannot be canonicalized", false, {
    reason_code: "cwd_missing",
  }));
  await act(async () => run.click());
  expect(container.textContent).toContain("CWD_UNAVAILABLE");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain("CWD_UNAVAILABLE");
  expect(run.disabled).toBe(false);

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "/work/fixed");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).not.toContain("CWD_UNAVAILABLE");
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(launch).toHaveBeenCalledOnce();
  await act(async () => run.click());
  expect(launch.mock.calls.map(([request]) => request.cwd)).toEqual(["/work/agent", "/work/fixed"]);
});

it("상대 경로 오류를 작업 디렉터리 칸에 연결하고 수정하면 실행할 수 있다", async () => {
  const { launch, run } = await mount([makeProfile("agent", 1)]);
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  edit("project");
  expect(run.disabled).toBe(true);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  const error = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(error?.textContent).toBe(t("profile.error.cwdAbsolute"));
  expect(launch).not.toHaveBeenCalled();
  edit("/project");
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  expect(input.hasAttribute("aria-describedby")).toBe(false);
  expect(container.textContent).not.toContain(t("profile.error.cwdAbsolute"));
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/project" }));
});

it.each([
  { source: "프로필", profileCwd: "/profile", draft: "", expected: "/profile" },
  { source: "터미널", profileCwd: "", draft: "   ", expected: "/terminal" },
  { source: "직접 입력", profileCwd: "/profile", draft: "/new project", expected: "/new project" },
])("작업 경로를 편집한 뒤 $source 경로로 실행한다", async ({ profileCwd, draft, expected }) => {
  focusTerminal("/terminal");
  const profile = { ...makeProfile("agent", 1), cwd: profileCwd };
  const { launch, run } = await mount([profile]);
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, draft);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe(draft);
  if (draft.trim() === "") {
    const hint = document.getElementById(input.getAttribute("aria-describedby")!);
    expect(hint?.textContent).toBe(t("managed.cwdDefaultHint", { path: expected }));
  } else {
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  }
  expect(run.disabled).toBe(false);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ cwd: expected }));
  expect(useProfilesStore.getState().profileById(profile.id)?.cwd).toBe(profileCwd);
});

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

it("실행 프로필을 바꾸면 이전 명령의 추가 인수를 보내지 않고 돌아오면 복원한다", async () => {
  const { launch, select, run } = await mount([makeProfile("first", 1), makeProfile("second", 1)]);
  const args = container.querySelector<HTMLTextAreaElement>(".argv-editor textarea")!;
  const choose = (id: string) => act(() => {
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(args, "--config\n/first/config");
    args.dispatchEvent(new Event("input", { bubbles: true }));
  });
  choose("second");
  expect(args.value).toBe("");
  choose("first");
  expect(args.value).toBe("--config\n/first/config");
  choose("second");
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledOnce();
  expect(launch.mock.calls[0][0].program).toBe("/bin/second");
  expect(launch.mock.calls[0][0].argv).not.toContain("/first/config");
});

it.each([
  { change: "프로그램", program: "/bin/second", interpreter: null },
  { change: "인터프리터", program: "/bin/first", interpreter: { executable: "/bin/node2", scriptArgvPrefix: ["/first.js"] } },
  { change: "스크립트", program: "/bin/first", interpreter: { executable: "/bin/node", scriptArgvPrefix: ["/second.js"] } },
])("같은 프로필의 $change 변경 전후에 추가 인수를 분리하고 복원한다", async ({ program, interpreter }) => {
  const profile = makeProfile("first", 1);
  if (interpreter) profile.interpreter = { executable: "/bin/node", scriptArgvPrefix: ["/first.js"] };
  const { launch, run } = await mount([profile]);
  const args = container.querySelector<HTMLTextAreaElement>(".argv-editor textarea")!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(args, value);
    args.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const changed = { ...profile, descriptor: { ...profile.descriptor, program }, interpreter };
  const switchProgram = (next: LaunchProfile) => act(() => {
    useProfilesStore.getState().updateProfile(profile.id, next);
  });
  edit("--config\n/first/config");
  switchProgram(changed);
  await act(async () => run.click());
  expect(launch).toHaveBeenCalledOnce();
  const request = launch.mock.calls[0][0];
  expect(request.program).toBe(interpreter?.executable ?? program);
  if (interpreter) expect(request.argv[0]).toBe(interpreter.scriptArgvPrefix[0]);
  expect(request.argv).not.toContain("/first/config");
  expect(args.value).toBe("");
  edit("--second");
  switchProgram(profile);
  expect(args.value).toBe("--config\n/first/config");
  switchProgram(changed);
  expect(args.value).toBe("--second");
});

it("같은 프로필에서 고정 인수로 지정한 스크립트를 전환하면 추가 인수를 분리하고 복원한다", async () => {
  const profile = makeProfile("scripts", 1);
  profile.descriptor = { ...profile.descriptor, program: "/bin/node", argv_prefix: ["/first.js"] };
  const { select, launch, run } = await mount([profile]);
  const args = container.querySelector<HTMLTextAreaElement>(".argv-editor textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(args, "--first-only");
    args.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    useProfilesStore.getState().updateProfile(profile.id, {
      descriptor: { ...profile.descriptor, argv_prefix: ["/second.js"] },
    });
  });
  expect(select.value).toBe(profile.id);
  await act(async () => run.click());
  expect(launch.mock.calls[0][0].argv).toContain("/second.js");
  expect(launch.mock.calls[0][0].argv).not.toContain("--first-only");
  expect(args.value).toBe("");
  act(() => { useProfilesStore.getState().updateProfile(profile.id, profile); });
  expect(args.value).toBe("--first-only");
});

it("저장소에 접근할 수 없으면 선택한 프로필을 유지하고 복구 후 마지막 프로필을 삭제하면 실행을 막는다", async () => {
  const profile = makeProfile("only", 2);
  const { select, run, launch } = await mount([profile]);
  const storage = localStorage;
  storage.setItem(PROFILES_STORAGE_KEY, serializeProfiles([profile]));
  const restored = () => createProfilesStore(() => storage).getState().profiles.map(p => p.id);
  vi.stubGlobal("localStorage", undefined);
  try {
    act(() => { expect(useProfilesStore.getState().removeProfile(profile.id)).toBe(false); });
    expect(select.value).toBe(profile.id);
    expect(restored()).toEqual([profile.id]);
  } finally {
    vi.stubGlobal("localStorage", storage);
  }
  act(() => { expect(useProfilesStore.getState().removeProfile(profile.id)).toBe(true); });
  expect(select.value).toBe("");
  expect(run.disabled).toBe(true);
  expect(restored()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
});

it("선택한 프로필이 삭제되면 남은 프로필과 그 자원 설정으로 실행한다", async () => {
  const first = makeProfile("first", 1);
  const second = makeProfile("second", 3);
  const { launch, select, run, increase } = await mount([first, second]);
  act(() => increase.click());
  act(() => { useProfilesStore.getState().removeProfile(first.id); });
  expect(select.value).toBe(second.id);
  expect(createProfilesStore(() => localStorage).getState().profiles.map(p => p.id)).toEqual([second.id]);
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

it("프로그램 경로가 없다는 경고 안에서 바로 프로필 편집으로 간다", async () => {
  // 예전에는 경고가 맨 위에 있어도 경로를 넣을 "프로필 편집"은 긴 양식 맨 아래에만 있었다.
  const profile = { ...makeProfile("agent", 1), descriptor: { ...seed.descriptor, program: "" } };
  useProfilesStore.setState({ profiles: [profile] });
  const onOpenProfiles = vi.fn();
  const client = { systemSnapshot: async () => ({ capabilities: null }), workloadLaunch: vi.fn() } as unknown as DaemonClient;
  await act(async () => root.render(
    <ManagedRunDialog client={client} platform="darwin" onOpenProfiles={onOpenProfiles} onOpenCompatibility={vi.fn()}
      onLaunched={vi.fn()} onClose={vi.fn()} />,
  ));
  const warning = [...container.querySelectorAll<HTMLElement>('[role="alert"]')].find((el) => el.textContent?.includes(t("profile.error.programRequired")));
  expect(warning).toBeDefined();
  const edit = [...warning!.querySelectorAll("button")].find((button) => button.textContent === t("managed.editProfile"));
  expect(edit).toBeDefined();
  act(() => edit!.click());
  expect(onOpenProfiles).toHaveBeenCalledTimes(1);
});
