/**
 * 프로필 스토어 (zustand): localStorage 버전 키 `iyagi.profiles.v1`에
 * 지속화한다. CRUD + 라벨 중복 가드 + JSON 내보내기/가져오기(version 필드
 * 위조/불일치 거부) + 네 CLI 기본 시드(program은 감지될 때까지 비어 있음).
 * 시드 목록에 새 CLI가 늘면 기존 스토어에도 그 기본 프로필을 한 번만 더한다
 * (`iyagi.profiles.seeded.v1`) — 사용자가 지운 기본 프로필은 되살리지 않는다.
 *
 * 비밀은 저장하지 않는다(01 §7): env 항목은 값 또는 OS 보안 저장소 참조
 * 라벨뿐이며 raw 비밀 입력 경로가 아예 없다.
 */

import { create } from "zustand";
import { parseU64 } from "../monitor/format";
import type { CliKind, LaunchProfile, ProfileEnvEntry, ProfileInterpreter } from "./types";
import { DEFAULT_CPU_SLOTS, DEFAULT_RESERVATION_BYTES, defaultCliCapabilities, defaultProfilePolicy, effectiveCommand } from "./types";
import { argvBudgetMessage, validateArgvBudget, validateEnvEntries } from "./validation";
import { t } from "../../i18n";

export const PROFILES_STORAGE_KEY = "iyagi.profiles.v1";
export const PROFILES_EXPORT_VERSION = 1;
/** 이 스토어에 이미 시드한 기본 CLI 종류(JSON 배열). 없으면 [`LEGACY_SEEDED_KINDS`]. */
export const PROFILES_SEEDED_KEY = "iyagi.profiles.seeded.v1";

/** 최소 localStorage 형태(테스트는 메모리 mock 주입). */
export interface ProfilesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ProfileEnvelope {
  version: number;
  profiles: LaunchProfile[];
}

const CLI_KINDS = ["codex", "claude", "opencode", "kimi", "mcode", "gemini", "custom"] as const;

type SeedKind = Exclude<CliKind, "custom">;
/** 기본 시드 순서. 새 CLI는 끝에 붙인다. */
export const SEED_KINDS: readonly SeedKind[] = ["codex", "claude", "opencode", "kimi", "mcode", "gemini"];
/** 시드 기록 키가 생기기 전(0.1.8 이하) 스토어가 받은 시드. */
const LEGACY_SEEDED_KINDS: readonly SeedKind[] = ["codex", "claude", "opencode"];

function defaultUuid(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (g.crypto && typeof g.crypto.randomUUID === "function") return g.crypto.randomUUID();
  return `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function seedProfile(kind: SeedKind, uuid: () => string): LaunchProfile {
  return {
    id: uuid(),
    label: kind,
    descriptor: {
      kind,
      program: "",
      argv_prefix: [],
      detected_version: null,
      transport: "pty",
      capabilities: defaultCliCapabilities(),
    },
    cwd: "",
    policy: defaultProfilePolicy(),
    env: [],
    notes: "",
    interpreter: null,
  };
}

export function seedProfiles(uuid: () => string = defaultUuid): LaunchProfile[] {
  return SEED_KINDS.map((kind) => seedProfile(kind, uuid));
}

function readSeededKinds(storage: ProfilesStorage): readonly string[] {
  try {
    const raw = storage.getItem(PROFILES_SEEDED_KEY);
    if (raw === null) return LEGACY_SEEDED_KINDS;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every(isString) ? parsed : LEGACY_SEEDED_KINDS;
  } catch {
    return LEGACY_SEEDED_KINDS;
  }
}

/**
 * 저장된 스토어에 아직 시드한 적 없는 기본 CLI 프로필을 붙인다. 같은 종류의
 * 프로필이나 같은 라벨이 이미 있으면 사용자의 것을 두고 건너뛴다.
 */
export function addUnseededProfiles(
  profiles: readonly LaunchProfile[],
  seeded: readonly string[],
  uuid: () => string = defaultUuid,
): LaunchProfile[] {
  const next = [...profiles];
  for (const kind of SEED_KINDS) {
    if (seeded.includes(kind)) continue;
    if (next.some((p) => p.descriptor.kind === kind || p.label === kind)) continue;
    next.push(seedProfile(kind, uuid));
  }
  return next;
}

// -------------------------------------------------------------- 형식 검증

function isString(v: unknown): v is string {
  return typeof v === "string";
}

/** 가져오기/지속화 복원 시 프로필 최소 형식 검증(위조·불완전 거부). */
export function isValidProfileShape(v: unknown): v is LaunchProfile {
  if (v === null || typeof v !== "object") return false;
  const p = v as Partial<LaunchProfile>;
  if (!isString(p.id) || !isString(p.label)) return false;
  if (!p.descriptor || typeof p.descriptor !== "object") return false;
  if (!(CLI_KINDS as readonly string[]).includes(p.descriptor.kind as string)) return false;
  if (!isString(p.descriptor.program)) return false;
  if (!Array.isArray(p.descriptor.argv_prefix) || !p.descriptor.argv_prefix.every(isString)) return false;
  if (!p.policy || typeof p.policy !== "object") return false;
  if (!["observe", "prefer", "require"].includes(p.policy.enforcement as string)) return false;
  if (!Array.isArray(p.env)) return false;
  return true;
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function isNullableNumber(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isString);
}

/** env 항목: 누락된 value/secretRef는 null로 보충, 타입 불일치는 거부. */
function normalizeEnvEntry(v: unknown): ProfileEnvEntry | null {
  if (v === null || typeof v !== "object") return null;
  const e = v as { key?: unknown; value?: unknown; secretRef?: unknown };
  const value = e.value ?? null;
  const secretRef = e.secretRef ?? null;
  if (!isString(e.key) || !isNullableString(value) || !isNullableString(secretRef)) return null;
  return { key: e.key, value, secretRef };
}

function normalizeInterpreter(v: unknown): { ok: true; value: ProfileInterpreter | null } | { ok: false } {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (typeof v !== "object") return { ok: false };
  const i = v as { executable?: unknown; scriptArgvPrefix?: unknown };
  if (!isString(i.executable) || !isStringArray(i.scriptArgvPrefix)) return { ok: false };
  return { ok: true, value: { executable: i.executable, scriptArgvPrefix: i.scriptArgvPrefix } };
}

/**
 * 형식 검증 + 누락 필드 기본값 보충. 가져오기/복원 파일에서 선택 필드
 * (cwd·notes·interpreter·env 값·정책 수치)가 빠져 있으면 기본값으로 채우고,
 * 있는데 타입이 다르면(env 값이 숫자, interpreter가 빈 객체 등) null —
 * 렌더 중 `.trim()`/`.includes()` 예외로 실행 패널이 죽지 않게 한다.
 */
export function normalizeProfileShape(v: unknown, strictImport = false): LaunchProfile | null {
  if (!isValidProfileShape(v)) return null;
  const p = v as unknown as Record<string, unknown>;
  const d = p.descriptor as Record<string, unknown>;
  if (strictImport && d.transport !== undefined && d.transport !== "pty") return null;
  const policy = p.policy as Record<string, unknown>;
  const cwd = p.cwd ?? "";
  const notes = p.notes ?? "";
  if (!isString(cwd) || !isString(notes)) return null;
  const interpreter = normalizeInterpreter(p.interpreter);
  if (!interpreter.ok) return null;
  const env: Array<ProfileEnvEntry | null> = (p.env as unknown[]).map(normalizeEnvEntry);
  if (env.some((e) => e === null)) return null;
  const detectedVersion = d.detected_version ?? null;
  if (!isNullableString(detectedVersion)) return null;
  const caps = d.capabilities ?? defaultCliCapabilities();
  if (caps === null || typeof caps !== "object") return null;
  const c = caps as Record<string, unknown>;
  // 가져오기에서는 잘못된 값을 false로 바꿔 저장하지 않는다. 누락된 항목은 기본값을 유지한다.
  if (strictImport && (Array.isArray(caps) || [c.turn_events, c.resume, c.concurrency_control]
    .some(value => value !== undefined && typeof value !== "boolean"))) return null;
  // 백업에서 생략한 정책값만 기본값으로 보충하고 명시적으로 넣은 null은 거부한다.
  if (strictImport && (policy.reservation_bytes === null || policy.cpu_slots === null)) return null;
  const reservation = policy.reservation_bytes ?? DEFAULT_RESERVATION_BYTES;
  const cpuSlots = policy.cpu_slots ?? DEFAULT_CPU_SLOTS;
  const memoryMax = policy.memory_max_bytes ?? null;
  const cpuMax = policy.cpu_max_cores ?? null;
  const pidsMax = policy.pids_max ?? null;
  if (
    !isString(reservation) ||
    typeof cpuSlots !== "number" ||
    !Number.isInteger(cpuSlots) ||
    !isNullableString(memoryMax) ||
    !isNullableNumber(cpuMax) ||
    !isNullableNumber(pidsMax)
  ) {
    return null;
  }
  return {
    id: p.id as string,
    label: p.label as string,
    descriptor: {
      kind: d.kind as CliKind,
      program: d.program as string,
      argv_prefix: d.argv_prefix as string[],
      detected_version: detectedVersion,
      transport: "pty",
      capabilities: {
        turn_events: c.turn_events === true,
        resume: c.resume === true,
        concurrency_control: c.concurrency_control === true,
      },
    },
    cwd,
    policy: {
      enforcement: policy.enforcement as LaunchProfile["policy"]["enforcement"],
      reservation_bytes: reservation,
      cpu_slots: cpuSlots,
      memory_max_bytes: memoryMax,
      cpu_max_cores: cpuMax,
      pids_max: pidsMax,
    },
    env: env as ProfileEnvEntry[],
    notes,
    interpreter: interpreter.value,
  };
}

/** `keepValid`(저장본 복원): 형식에 어긋난 항목만 건너뛴다. 가져오기는 하나라도 어긋나면 거부한다. 전부 어긋나면 둘 다 거부. */
export function parseEnvelope(text: string, keepValid = false): ProfileEnvelope {
  return readEnvelope(text, keepValid ? [] : undefined);
}

type SkippedProfile = { index: number; value: unknown };

function readEnvelope(text: string, skipped?: SkippedProfile[]): ProfileEnvelope {
  let raw: { version?: unknown; profiles?: unknown };
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(t("profile.error.invalidJson"));
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(t("profile.error.notObject"));
  if (raw.version === undefined) throw new Error(t("profile.error.missingVersion", { expected: PROFILES_EXPORT_VERSION }));
  if (!Number.isSafeInteger(raw.version)) throw new Error(t("profile.error.invalidVersion", { expected: PROFILES_EXPORT_VERSION }));
  if (raw.version !== PROFILES_EXPORT_VERSION) {
    throw new Error(
      t("profile.error.unsupportedVersion", { actual: String(raw.version), expected: PROFILES_EXPORT_VERSION }),
    );
  }
  if (!Array.isArray(raw.profiles)) throw new Error(t("profile.error.noProfilesArray"));
  const profiles: LaunchProfile[] = [];
  for (const [index, p] of raw.profiles.entries()) {
    const normalized = normalizeProfileShape(p, !skipped);
    if (normalized) profiles.push(normalized);
    else if (skipped) skipped.push({ index, value: p });
    else throw new Error(t("profile.error.invalidEntry", { position: index + 1 }));
  }
  if (profiles.length === 0 && raw.profiles.length > 0) throw new Error(t("profile.error.badShape"));
  return { version: PROFILES_EXPORT_VERSION, profiles };
}

export function serializeProfiles(profiles: LaunchProfile[]): string {
  const envelope: ProfileEnvelope = { version: PROFILES_EXPORT_VERSION, profiles };
  return JSON.stringify(envelope, null, 2);
}

export function parseProfileImport(text: string): LaunchProfile[] {
  const { profiles } = parseEnvelope(text);
  const labels = new Set<string>();
  for (const [index, profile] of profiles.entries()) {
    profile.label = profile.label.trim();
    if (!profile.label) throw new Error(t("profile.error.labelRequired"));
    if (labels.has(profile.label)) throw new Error(t("profile.error.importDuplicate", { label: profile.label }));
    labels.add(profile.label);
    const interpreter = profile.interpreter;
    if (interpreter && (!interpreter.executable.trim() || !interpreter.scriptArgvPrefix.some(arg => arg.trim()))) {
      const reason = !interpreter.executable.trim() ? "profile.error.interpreterRequired" : "profile.error.scriptPrefixRequired";
      throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} ${t(reason)}`);
    }
    const argvError = argvBudgetMessage(validateArgvBudget(effectiveCommand(profile).argv));
    if (argvError) throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} ${argvError}`);
    for (const field of ["reservation_bytes", "memory_max_bytes"] as const) {
      const bytes = profile.policy[field];
      if (bytes !== null && !parseU64(bytes)) {
        throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} (policy.${field})`);
      }
    }
    // 형식 검증을 통과한 CPU 값도 실행 계약의 허용 범위에 있어야 한다.
    for (const field of ["cpu_slots", "cpu_max_cores"] as const) {
      const value = profile.policy[field];
      if (value !== null && (value <= 0 || value > 1024)) {
        throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} (policy.${field})`);
      }
    }
    // 실행 계약에서 pids_max는 지정된 경우 양의 u32여야 한다.
    const pids = profile.policy.pids_max;
    if (pids !== null && (!Number.isInteger(pids) || pids < 1 || pids > 0xffff_ffff)) {
      throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} (policy.pids_max)`);
    }
    // 전체 교체 전에 실행 단계와 같은 환경 변수 검증을 거친다.
    const [issue] = validateEnvEntries(profile.env).issues;
    if (issue) throw new Error(`${t("profile.error.invalidEntry", { position: index + 1 })} ${issue.message}`);
  }
  return profiles;
}

/** 중복 ID는 첫 프로필에 남긴다. 새 ID를 고를 때는 목록 뒤쪽의 ID까지 제외한다. */
function withUniqueProfileIds(profiles: LaunchProfile[], uuid: () => string): LaunchProfile[] {
  const reserved = new Set(profiles.map((profile) => profile.id));
  const seen = new Set<string>();
  return profiles.map((profile) => {
    if (profile.id.trim() && !seen.has(profile.id)) {
      seen.add(profile.id);
      return profile;
    }
    let id = uuid();
    while (reserved.has(id)) id = uuid();
    reserved.add(id);
    return { ...profile, id };
  });
}

// ------------------------------------------------------------------ 스토어

export type ProfileMutationResult = { ok: true; id?: string } | { ok: false; error: string };
type ProfileSaveMode = "persistent" | "allow-session";

export function profileLabelError(profiles: readonly LaunchProfile[], label: string, editingId?: string): string | null {
  if (!label) return t("profile.error.labelRequired");
  if (profiles.some(p => p.id !== editingId && p.label === label)) return t("profile.error.duplicate", { label });
  return null;
}

export interface ProfilesState {
  profiles: LaunchProfile[];
  addProfile(input: Omit<LaunchProfile, "id"> & { id?: string }, mode?: ProfileSaveMode): ProfileMutationResult;
  updateProfile(id: string, patch: Partial<Omit<LaunchProfile, "id">>, mode?: ProfileSaveMode): ProfileMutationResult;
  removeProfile(id: string): boolean;
  resetToDefaults(): ProfileMutationResult;
  exportJson(): string;
  importJson(text: string): ProfileMutationResult;
  profileById(id: string | null): LaunchProfile | null;
  profileByLabel(label: string): LaunchProfile | null;
}

export type ProfilesStore = ReturnType<typeof createProfilesStore>;

export function createProfilesStore(
  getStorage: () => ProfilesStorage | null,
  uuid: () => string = defaultUuid,
) {
  // 읽지 못한 항목은 로컬 저장본에만 보존한다. 실행 목록과 내보내기에는 넣지 않는다.
  const skipped: SkippedProfile[] = [];
  const persist = (profiles: LaunchProfile[], mode: ProfileSaveMode | "replace" = "persistent"): boolean => {
    try {
      const storage = getStorage();
      if (!storage) return mode === "allow-session";
      if (mode === "replace") {
        // 시작 때 저장소가 막혔어도 전체 교체에서 제외한 기본 프로필을 다음 실행에 추가하지 않는다.
        const previous = storage.getItem?.(PROFILES_SEEDED_KEY) ?? null;
        const seeded = JSON.stringify(SEED_KINDS);
        if (previous !== seeded) storage.setItem(PROFILES_SEEDED_KEY, seeded);
        try {
          storage.setItem(PROFILES_STORAGE_KEY, serializeProfiles(profiles));
        } catch (error) {
          if (previous !== seeded && storage.getItem(PROFILES_SEEDED_KEY) === seeded) {
            if (previous === null) storage.removeItem(PROFILES_SEEDED_KEY);
            else storage.setItem(PROFILES_SEEDED_KEY, previous);
          }
          throw error;
        }
        skipped.length = 0;
      } else if (!skipped.length) {
        storage.setItem(PROFILES_STORAGE_KEY, serializeProfiles(profiles));
      } else {
        const entries: unknown[] = [...profiles];
        for (const { index, value } of skipped) entries.splice(index, 0, value);
        storage.setItem(PROFILES_STORAGE_KEY, JSON.stringify({ version: PROFILES_EXPORT_VERSION, profiles: entries }, null, 2));
      }
      return true;
    } catch {
      return false;
    }
  };

  const markAllSeeded = (): void => {
    try {
      getStorage()?.setItem(PROFILES_SEEDED_KEY, JSON.stringify(SEED_KINDS));
    } catch {
      // 기록 실패 시 다음 실행에서 다시 판단한다(같은 종류가 있으면 건너뛴다).
    }
  };

  const freshSeed = (): LaunchProfile[] => {
    // 지금 시드한 목록을 기록해 둔다 — 첫 변경 전에 기본 프로필을 지워도
    // 다음 실행이 옛 스토어로 착각해 되살리지 않게.
    markAllSeeded();
    return seedProfiles(uuid);
  };

  const loadInitial = (): LaunchProfile[] => {
    try {
      const storage = getStorage();
      if (!storage) return seedProfiles(uuid);
      const raw = storage.getItem(PROFILES_STORAGE_KEY);
      if (raw === null) return freshSeed();
      // 한 항목을 이 버전이 읽지 못해도(다른 버전이 쓴 CLI 종류·손상) 나머지 사용자 프로필은 살린다 — 예전에는 전부
      // 기본 프로필로 바뀌고 다음 저장이 덮어써 사라졌다.
      const { profiles } = readEnvelope(raw, skipped);
      const seeded = readSeededKinds(storage);
      const needsSeeds = SEED_KINDS.some((kind) => !seeded.includes(kind));
      const migrated = needsSeeds ? addUnseededProfiles(profiles, seeded, uuid) : profiles;
      const restored = withUniqueProfileIds(migrated, uuid);
      if (restored.some((profile, index) => profile !== profiles[index])) persist(restored);
      if (needsSeeds) markAllSeeded();
      return restored;
    } catch {
      return freshSeed();
    }
  };

  return create<ProfilesState>((set, get) => ({
    profiles: loadInitial(),

    addProfile: (input, mode = "allow-session") => {
      const label = input.label.trim();
      const error = profileLabelError(get().profiles, label);
      if (error) return { ok: false, error };
      const profile: LaunchProfile = { ...input, label, id: input.id ?? uuid() };
      const profiles = withUniqueProfileIds([...get().profiles, profile], uuid);
      if (!persist(profiles, mode)) return { ok: false, error: t("profile.error.importSave") };
      set({ profiles });
      return { ok: true, id: profiles[profiles.length - 1].id };
    },

    updateProfile: (id, patch, mode = "allow-session") => {
      const current = get().profiles.find((p) => p.id === id);
      if (!current) return { ok: false, error: t("profile.error.notFound") };
      const label = (patch.label ?? current.label).trim();
      const error = profileLabelError(get().profiles, label, id);
      if (error) return { ok: false, error };
      const profiles = get().profiles.map((p) => (p.id === id ? { ...p, ...patch, label, id } : p));
      if (!persist(profiles, mode)) return { ok: false, error: t("profile.error.importSave") };
      set({ profiles });
      return { ok: true, id };
    },

    removeProfile: (id) => {
      if (!get().profiles.some((p) => p.id === id)) return false;
      const profiles = get().profiles.filter((p) => p.id !== id);
      if (!persist(profiles)) return false;
      set({ profiles });
      return true;
    },

    resetToDefaults: () => {
      const profiles = seedProfiles(uuid);
      if (!persist(profiles, "replace")) return { ok: false, error: t("profile.error.importSave") };
      set({ profiles });
      return { ok: true };
    },

    exportJson: () => serializeProfiles(get().profiles),

    importJson: (text) => {
      let profiles: LaunchProfile[];
      try {
        profiles = withUniqueProfileIds(parseProfileImport(text), uuid);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : t("profile.error.importFailed") };
      }
      if (!persist(profiles, "replace")) return { ok: false, error: t("profile.error.importSave") };
      set({ profiles });
      return { ok: true };
    },

    profileById: (id) => (id ? get().profiles.find((p) => p.id === id) ?? null : null),

    profileByLabel: (label) => get().profiles.find((p) => p.label === label) ?? null,
  }));
}

function browserStorage(): ProfilesStorage | null {
  try {
    const w = globalThis as { localStorage?: ProfilesStorage };
    return w.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 앱 기본 스토어 — localStorage(없으면 세션 내 상태만). */
export const useProfilesStore = createProfilesStore(browserStorage);
