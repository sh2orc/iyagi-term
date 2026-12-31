import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { t } from "../../i18n";
import type { MockDaemonClient } from "../daemon/mockClient";
import { MissionSettings } from "./MissionSettings";
import { click, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue } from "./testSupport";

const KEY = "not-a-real-key-0000";
const id = "11111111-1111-4111-8111-111111111111";
const refs = { endpoint_ref: id, credential_ref: "keyring:" + id };
const ROUTES: Record<string, { provider_id: string; auth_route: string }> = {
  "zai-coding": { provider_id: "zai-coding-plan", auth_route: "subscription" },
  "openai-api": { provider_id: "openai", auth_route: "api_key" },
  "codex-api": { provider_id: "openai", auth_route: "api_key" },
  "claude-api": { provider_id: "anthropic", auth_route: "api_key" },
};
const host = window as unknown as { __TAURI_INTERNALS__?: unknown };
let register: ReturnType<typeof vi.fn>;
let client: MockDaemonClient;

beforeEach(() => {
  resetAllMissionState();
  client = installMockClient();
  client.runtimeDetect = async () => ({ runtimes: (["codex", "claude", "opencode"] as const).map((runtime): DetectedRuntime => ({
    runtime, program: "/fixture/" + runtime, version: "1.0.0", installation: "verified", login: "unknown", configured_model_id: null,
    suggested_provider_id: runtime === "claude" ? "anthropic" : "openai", proven_model_id: null, models: [], verified_roles: [], grade: "unverified", experimental_roles: [] })) });
  register = vi.fn(async ({ preset }: { preset: string }) => ({ ...refs, ...ROUTES[preset] }));
  // 실제 어댑터를 그대로 지나가고 앱 쪽 응답만 흉내 낸다.
  host.__TAURI_INTERNALS__ = { invoke: async (command: string, args: { preset: string }) =>
    command === "connection_key_add" ? register(args) : { configured: false } };
});
afterEach(() => { delete host.__TAURI_INTERNALS__; client.dispose(); });

async function open(runtime = "opencode") {
  const ui = renderUi(<MissionSettings client={client} />);
  await flushAsync(3);
  const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
  const field = (key: string) => [...form.querySelectorAll("label")].find(label => label.firstChild?.textContent === t(key))
    ?.querySelector<HTMLInputElement>("input,select");
  const button = (key: string, root: Element = form) => [...root.querySelectorAll("button")].find(item => item.textContent === t(key)) ?? null;
  if (runtime === "opencode") click(button("missions.settings.advanced", ui.container.querySelector('[data-runtime="opencode"]')!));
  else { form.open = true; setValue(field("missions.settings.runtime")!, runtime); }
  return { ui, form, field, button };
}

it("명령을 몰라도 키를 붙여넣어 OpenCode 연결을 저장한다", async () => {
  const save = vi.spyOn(client, "bindingSave");
  const { ui, field, button } = await open();
  try {
    // 등록하기 전에 저장하면 명령이 아니라 바로 할 수 있는 일을 알려 준다.
    setValue(field("missions.settings.label")!, "x");
    setValue(field("missions.settings.model")!, "x");
    click(button("missions.settings.saveModel"));
    await flushAsync();
    expect(ui.container.textContent).toContain(t("missions.connectionKey.required"));
    setValue(field("missions.settings.label")!, "");

    setValue(field("missions.connectionKey.kind")!, "zai-coding");
    expect(field("missions.settings.provider")!.value).toBe("zai-coding-plan");
    expect(button("missions.connectionKey.add")!.disabled).toBe(true);
    setValue(field("missions.connectionKey.key")!, ` ${KEY}\n`);
    click(button("missions.connectionKey.add"));
    await flushAsync();
    expect(register.mock.calls).toEqual([[{ preset: "zai-coding", apiKey: KEY }]]);
    expect(field("missions.settings.credentialRef")!.value).toBe(refs.credential_ref);
    expect(field("missions.settings.endpointRef")!.value).toBe(refs.endpoint_ref);
    expect(field("missions.connectionKey.key")!.value).toBe("");
    expect(ui.container.textContent).toContain(t("missions.connectionKey.added", { action: t("missions.settings.saveModel") }));

    // 남은 일은 모델 ID뿐이다. 이름·경로·제공자·인증 방식은 채워져 있다.
    setValue(field("missions.settings.model")!, "glm-5.4");
    click(button("missions.settings.saveModel"));
    await flushAsync();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0].binding).toMatchObject({ runtime: "opencode", program: "/fixture/opencode", model_id: "glm-5.4",
      label: "OpenCode · Z.ai Coding Plan", ...ROUTES["zai-coding"], ...refs });
    expect(JSON.stringify(save.mock.calls)).not.toContain(KEY);
    expect(ui.container.innerHTML).not.toContain(KEY);
  } finally { ui.unmount(); }
});

it.each([["codex", "codex-api"], ["claude", "claude-api"]])("%s의 API 키 연결도 같은 칸에서 등록한다", async (runtime, preset) => {
  const { ui, field, button } = await open(runtime);
  try {
    // CLI 로그인으로 쓰는 구독 연결에는 키 칸이 없다.
    expect(field("missions.connectionKey.key")).toBeFalsy();
    setValue(field("missions.settings.auth")!, "api_key");
    setValue(field("missions.settings.label")!, "내 연결");
    setValue(field("missions.connectionKey.key")!, KEY);
    pressKey(field("missions.connectionKey.key")!, "Enter");
    await flushAsync();
    expect(register.mock.calls).toEqual([[{ preset, apiKey: KEY }]]);
    expect(field("missions.settings.credentialRef")!.value).toBe(refs.credential_ref);
    expect(field("missions.settings.label")!.value).toBe("내 연결");
    expect(button("missions.settings.saveModel")!.disabled).toBe(false);
  } finally { ui.unmount(); }
});

it.each([["credential_locked", "credential_locked"], ["connection_add_failed", "failed"]])(
  "등록하지 못하면(%s) 할 일을 알리고 적은 키로 다시 등록할 수 있다", async (message, text) => {
    register.mockRejectedValueOnce({ code: "INVALID_ARGUMENT", message });
    const { ui, field, button } = await open();
    try {
      setValue(field("missions.connectionKey.key")!, KEY);
      click(button("missions.connectionKey.add"));
      await flushAsync();
      expect(ui.container.querySelector("[role=alert]")?.textContent).toContain(t("missions.connectionKey.error." + text));
      expect(field("missions.settings.credentialRef")!.value).toBe("");
      click(button("missions.connectionKey.add"));
      await flushAsync();
      expect(field("missions.settings.credentialRef")!.value).toBe(refs.credential_ref);
    } finally { ui.unmount(); }
  });

it("키 종류를 바꾸면 다른 제공자의 키와 참조를 남기지 않는다", async () => {
  const { ui, field, button } = await open();
  try {
    setValue(field("missions.connectionKey.key")!, KEY);
    click(button("missions.connectionKey.add"));
    await flushAsync();
    setValue(field("missions.connectionKey.key")!, KEY);
    setValue(field("missions.connectionKey.kind")!, "zai-coding");
    for (const key of ["missions.connectionKey.key", "missions.settings.credentialRef", "missions.settings.endpointRef"]) expect(field(key)!.value).toBe("");
  } finally { ui.unmount(); }
});

it("팀 고르기의 OpenCode 안내에서 바로 연결 양식을 연다", async () => {
  const ui = renderUi(<MissionSettings client={client} />);
  try {
    await flushAsync(3);
    const hint = ui.container.querySelector("[data-testid=team-hint-opencode]")!;
    expect(hint.textContent).not.toContain("iyagi-termd");
    click(hint.querySelector("button"));
    const form = ui.container.querySelector<HTMLDetailsElement>("[data-testid=mission-model-advanced]")!;
    expect(form.open).toBe(true);
    expect(form.querySelector("[data-testid=connection-key]")).not.toBeNull();
  } finally { ui.unmount(); }
});

it("키를 넘길 앱이 없는 브라우저에서는 기존 명령 안내를 그대로 보여 준다", async () => {
  delete host.__TAURI_INTERNALS__;
  const { ui, form } = await open();
  try {
    expect(form.querySelector("[data-testid=connection-key]")).toBeNull();
    expect(form.textContent).toContain(t("missions.settings.connectionHint"));
    expect(ui.container.querySelector("[data-testid=team-hint-opencode]")?.textContent).toBe(t("missions.settings.opencodeTeamHint"));
  } finally { ui.unmount(); }
});
