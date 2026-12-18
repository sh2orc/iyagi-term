/**
 * 빠른 설정 카드: 팀 만들기가 막히거나 실패한 뒤 모델을 바꾸면 그 안내를 내린다.
 * 예전에는 앞 모델로 시도한 결과("설치 확인 시간 초과" 등)가 새로 고른 모델 아래에 그대로 남아,
 * 새 모델도 쓸 수 없는 것처럼 읽혔다.
 */

import { beforeEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { Binding } from "../../generated/Binding";
import type { BindingSaveParams } from "../../generated/BindingSaveParams";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import { t } from "../../i18n";
import { QuickSetup } from "./QuickSetup";
import { click, flushAsync, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("막힌 안내는 모델을 바꾸면 사라진다", async () => {
  const codex: DetectedRuntime = {
    runtime: "codex", program: "/usr/local/bin/codex", version: "0.154.0", installation: "verified", login: "found",
    configured_model_id: null, suggested_provider_id: "openai", proven_model_id: "gpt-5.6-luna",
    models: [{ id: "gpt-5.6-luna", efforts: [] }, { id: "gpt-6-astra", efforts: [] }],
    verified_roles: ["lead", "builder", "reviewer", "integrator"], grade: "verified", experimental_roles: [],
  };
  const saved: Binding[] = [];
  const client = {
    runtimeDetect: vi.fn(async () => ({ runtimes: [codex] })),
    bindingList: vi.fn(async () => ({ bindings: [] })),
    bindingSave: vi.fn(async (params: BindingSaveParams) => {
      saved.push({ ...params.binding, revision: "1" });
      return { binding: saved[saved.length - 1] };
    }),
    bindingProbe: vi.fn(async () => ({ binding: saved[saved.length - 1], models: [], installation: "timed_out" })),
  } as unknown as DaemonClient;
  const ui = renderUi(<QuickSetup client={client} />);
  await flushAsync();
  const card = ui.container.querySelector<HTMLElement>('[role=group][aria-label="Codex"]')!;
  const create = [...card.querySelectorAll("button")].find((button) => button.textContent === t("missions.quickSetup.create"))!;

  click(create);
  await flushAsync();
  expect(card.querySelector("[role=alert]")?.textContent).toBe(t("missions.quickSetup.probeFailed", {
    reason: t("missions.settings.probeStatus.timed_out"),
    action: t("missions.quickSetup.create"),
  }));

  setValue(card.querySelector<HTMLSelectElement>("[data-testid=quick-setup-model]")!, "gpt-6-astra");
  expect(card.querySelector("[role=alert]")).toBeNull();
  ui.unmount();
});
