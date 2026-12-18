import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import { autoConfigureDetectedProfiles } from "../profiles/autoDiscovery";
import { seedProfiles, useProfilesStore } from "../profiles/profileStore";
import type { SessionController } from "../terminal/sessionController";
import { ManagedRunDialog } from "./ManagedRunDialog";

const original = useProfilesStore.getState().profiles;
const { focusedLeafId } = useWorkbenchStore.getState();
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useProfilesStore.setState({ profiles: original });
  useWorkbenchStore.setState({ focusedLeafId });
  vi.unstubAllGlobals();
});

it.each(["automatic", "manual", "editing"])("첫 관리 실행에서 탐색 중 준비된 프로필과 사용자 선택을 유지한다 (%s)", async mode => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  useWorkbenchStore.setState({ focusedLeafId: null });
  const profiles = seedProfiles();
  useProfilesStore.setState({ profiles });
  const launch = vi.fn(async () => ({ workload_id: "work", session_id: "session", state: "RUNNING" }));
  const client = { systemSnapshot: async () => ({ capabilities: null }), workloadLaunch: launch } as unknown as DaemonClient;
  const attach = vi.fn();
  const controller = { registerWorkloadHost: () => true, attachSessionToNewPane: attach } as unknown as SessionController;
  root = createRoot(document.body.appendChild(host));
  await act(async () => root.render(
    <ControllerContext.Provider value={controller}>
      <ManagedRunDialog client={client} platform="darwin" probe={null} onClose={vi.fn()} />
    </ControllerContext.Provider>,
  ));
  const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${t("managed.profileAria")}"]`)!;
  const run = host.querySelector<HTMLButtonElement>('button[type="submit"][form]')!;
  const cwd = host.querySelector<HTMLInputElement>(`input[aria-label="${t("managed.cwdAria")}"]`)!;
  const name = () => host.querySelector<HTMLInputElement>(`input[aria-label="${t("profile.form.nameAria")}"]`)!;
  const expected = profiles.find(p => p.label === (mode === "manual" ? "opencode" : mode === "editing" ? "codex" : "claude"))!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(cwd, "/work");
    cwd.dispatchEvent(new Event("input", { bubbles: true }));
    if (mode === "manual") {
      select.value = expected.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (mode === "editing") {
      host.querySelector<HTMLDetailsElement>(".profile-edit")!.open = true;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name(), "Draft");
      name().dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  expect(run.disabled).toBe(true);
  let finish!: (version: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  const scan = autoConfigureDetectedProfiles({
    listClis: async () => [
      { kind: "codex", program: "/bin/codex", installForm: "native", resolvedTarget: null },
      { kind: "claude", program: "/bin/claude", installForm: "native", resolvedTarget: null },
    ],
    queryVersion: async program => program === "/bin/codex" ? pending : "1.0",
  });
  try {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(select.textContent).toContain("/bin/claude");
    expect(select.value).toBe(expected.id);
    expect(run.disabled).toBe(mode !== "automatic");
    if (mode === "automatic") {
      await act(async () => run.click());
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({
        profile_id: expected.id, program: "/bin/claude", cwd: "/work",
      }));
      expect(attach).toHaveBeenCalledWith("session", "work", "local");
    }
  } finally {
    await act(async () => { finish("2.0"); await scan; });
  }
  expect(select.value).toBe(expected.id);
  if (mode === "editing") expect(name().value).toBe("Draft");
  expect(launch).toHaveBeenCalledTimes(mode === "automatic" ? 1 : 0);
});
