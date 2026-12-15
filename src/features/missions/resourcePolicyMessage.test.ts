/**
 * 저장된 연결의 resource_policy가 LaunchPolicy 범위 밖일 때의 안내 — 디스패치 blocked_code
 * `capability_resource_policy`, 시작 reason_code `resource_policy`. 기능 미검증 문구
 * ("설치를 확인하거나 다른 모델로")로 넘어가지 않고 연결을 다시 저장하라고 말한다.
 */
import { beforeEach, expect, it } from "vitest";
import type { Binding } from "../../generated/Binding";
import { t, useI18nStore } from "../../i18n";
import { RESOURCE_POLICY_BLOCKED, capabilityBlocked, resourcePolicyBlocked } from "./bindingSupport";
import { bindingForSave, defaultResourcePolicy, newBinding, validResourcePolicy } from "./configuration";
import { missionError } from "./errors";
import { blockedReasonLabel } from "./labels";

beforeEach(() => useI18nStore.setState({ language: "ko" }));

/** 기능 미검증 안내에만 있는 흔적 — 정책 문구 어디에도 있으면 안 된다. */
const CAPABILITY_ADVICE = {
  ko: ["설치를 확인", "다른 모델로 바꾸", "기능이 검증되지 않", "기능을 지원하지 않"],
  en: ["Check installation", "Choose another model", "compatible model", "capability"],
} as const;
/** 정책 안내가 반드시 말해야 할 것: 원인(자원 정책)과 복구('모델 저장'). */
const POLICY_GUIDANCE = { ko: ["자원 정책", "모델 저장"], en: ["resource policy", "Save model"] } as const;

it.each(["ko", "en"] as const)("%s 정책 안내 네 문구는 기능 미검증 안내를 섞지 않는다", (language) => {
  useI18nStore.setState({ language });
  for (const key of [
    "missions.blocked.resourcePolicy",
    "missions.notice.resourcePolicyWaiting",
    "missions.compatibility.resourcePolicyWaiting",
    "missions.error.reason.resourcePolicy",
  ]) {
    const text = t(key);
    expect(text, `${key} is translated`).not.toBe(key);
    for (const fragment of CAPABILITY_ADVICE[language]) {
      expect(text, `${key} must not contain "${fragment}"`).not.toContain(fragment);
    }
  }
  for (const key of ["missions.compatibility.resourcePolicyWaiting", "missions.error.reason.resourcePolicy"]) {
    for (const fragment of POLICY_GUIDANCE[language]) {
      expect(t(key), `${key} must contain "${fragment}"`).toContain(fragment);
    }
  }
});

it.each(["ko", "en"] as const)("%s 차단 이유·시작 오류가 정책 문구와 '설정 열기'를 고른다", (language) => {
  useI18nStore.setState({ language });
  // 여전히 capability_ 대기이다: 시도·예산을 쓰지 않고 재배정할 수 있다.
  expect(capabilityBlocked(RESOURCE_POLICY_BLOCKED)).toBe(true);
  expect(resourcePolicyBlocked(RESOURCE_POLICY_BLOCKED)).toBe(true);
  expect(resourcePolicyBlocked("capability_structured_result")).toBe(false);
  expect(resourcePolicyBlocked(null)).toBe(false);
  expect(blockedReasonLabel(t, RESOURCE_POLICY_BLOCKED)).toBe(t("missions.blocked.resourcePolicy"));
  // 기능이 정말로 부족한 차단은 제 문구를 그대로 쓴다.
  expect(blockedReasonLabel(t, "capability_structured_result")).toBe(t("missions.blocked.capability"));

  const start = missionError(t, {
    code: "INVALID_ARGUMENT",
    message: "cpu_slots out of 1..=1024",
    details: { reason_code: "resource_policy" },
  });
  expect(start.message).toBe(t("missions.error.reason.resourcePolicy"));
  expect(start.action).toBe("open_settings");
  expect(start.detail).toContain("INVALID_ARGUMENT: cpu_slots out of 1..=1024");
  expect(start.detail).toContain("reason_code: resource_policy");
});

it("validResourcePolicy는 데몬 LaunchPolicy::validate와 같은 범위를 본다", () => {
  const base = defaultResourcePolicy();
  expect(validResourcePolicy(base)).toBe(true);
  const refused = [
    { ...base, cpu_slots: 0 },
    { ...base, cpu_slots: 1025 },
    { ...base, cpu_slots: 1.5 },
    { ...base, reservation_bytes: "0" },
    { ...base, reservation_bytes: "" },
    { ...base, reservation_bytes: "1x" },
    { ...base, memory_max_bytes: "0" },
    { ...base, cpu_max_cores: 0 },
    { ...base, cpu_max_cores: Number.NaN },
    { ...base, cpu_max_cores: 1024.5 },
    { ...base, pids_max: 0 },
  ];
  for (const policy of refused) expect(validResourcePolicy(policy), JSON.stringify(policy)).toBe(false);
  const accepted = [
    { ...base, cpu_slots: 1024 },
    { ...base, reservation_bytes: "1" },
    { ...base, memory_max_bytes: "1" },
    { ...base, cpu_max_cores: 0.5 },
    { ...base, cpu_max_cores: 1024 },
    { ...base, pids_max: 1 },
  ];
  for (const policy of accepted) expect(validResourcePolicy(policy), JSON.stringify(policy)).toBe(true);
});

it("다시 저장할 때 데몬이 거절할 정책만 기본값으로 바로잡는다", () => {
  const template = defaultResourcePolicy();
  const broken: Binding = { ...newBinding("claude"), label: "legacy", resource_policy: { ...template, cpu_slots: 0 } };
  const healed = bindingForSave(broken);
  expect(healed.resource_policy).toEqual(template);
  expect(healed).toMatchObject({ label: "legacy", runtime: "claude" });
  expect(broken.resource_policy.cpu_slots).toBe(0);

  const custom = { ...template, cpu_slots: 2, reservation_bytes: "4294967296", enforcement: "prefer" as const };
  const stored: Binding = { ...newBinding("codex"), resource_policy: custom };
  expect(bindingForSave(stored)).toBe(stored);
});
