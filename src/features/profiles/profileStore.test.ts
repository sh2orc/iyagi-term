/**
 * 프로필 스토어: CRUD/라벨 중복 가드, localStorage 지속화 round-trip,
 * 기본 시드(03 §8 정확값), JSON 가져오기/내보내기(version 위조 거부).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROFILES_EXPORT_VERSION,
  PROFILES_SEEDED_KEY,
  PROFILES_STORAGE_KEY,
  createProfilesStore,
  normalizeProfileShape,
  parseEnvelope,
  seedProfiles,
  serializeProfiles,
  type ProfilesStorage,
} from "./profileStore";
import type { LaunchProfile } from "./types";
import { defaultProfilePolicy } from "./types";

class MemoryStorage implements ProfilesStorage {
  map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

let seq = 0;
const uuid = () => `id-${++seq}`;

function makeProfile(label: string, overrides: Partial<LaunchProfile> = {}): LaunchProfile {
  return {
    id: uuid(),
    label,
    descriptor: {
      kind: "custom",
      program: "C:\\Tools\\agent.exe",
      argv_prefix: [],
      detected_version: null,
      transport: "pty",
      capabilities: { turn_events: false, resume: false, concurrency_control: false },
    },
    cwd: "D:\\work",
    policy: defaultProfilePolicy(),
    env: [],
    notes: "",
    interpreter: null,
    ...overrides,
  };
}

beforeEach(() => {
  seq = 0;
});

describe("기본 시드 (04 §5 + 03 §8)", () => {
  it("codex/claude/opencode/kimi/mcode/gemini 여섯 프로필, program은 감지 전까지 비어 있음", () => {
    const profiles = seedProfiles(uuid);
    expect(profiles.map((p) => p.descriptor.kind)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);
    expect(profiles.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);
    for (const p of profiles) {
      expect(p.descriptor.program).toBe("");
      expect(p.descriptor.detected_version).toBeNull();
      expect(p.descriptor.transport).toBe("pty");
      expect(p.descriptor.capabilities).toEqual({
        turn_events: false,
        resume: false,
        concurrency_control: false,
      });
    }
  });

  it("기본 정책은 03 §8 정확값: observe + 2 GiB + cpu_slots 1 + cap 전부 null", () => {
    const [codex] = seedProfiles(uuid);
    expect(codex.policy).toEqual({
      enforcement: "observe",
      reservation_bytes: "2147483648",
      cpu_slots: 1,
      memory_max_bytes: null,
      cpu_max_cores: null,
      pids_max: null,
    });
  });
});

describe("CRUD + 라벨 중복 가드", () => {
  function setup() {
    const storage = new MemoryStorage();
    return { storage, store: createProfilesStore(() => storage, uuid) };
  }

  it("추가·수정·삭제", () => {
    const { store } = setup();
    const added = store.getState().addProfile(makeProfile("내 프로필"));
    expect(added.ok).toBe(true);
    const id = added.ok && added.id ? added.id : "";
    expect(store.getState().profileById(id)?.label).toBe("내 프로필");

    const renamed = store.getState().updateProfile(id, { notes: "메모" });
    expect(renamed.ok).toBe(true);
    expect(store.getState().profileById(id)?.notes).toBe("메모");

    expect(store.getState().removeProfile(id)).toBe(true);
    expect(store.getState().profileById(id)).toBeNull();
    expect(store.getState().removeProfile(id)).toBe(false);
  });

  it("저장소 쓰기 실패는 상태를 바꾸지 않고 복구 후 추가·수정을 재시도한다", () => {
    const { store, storage } = setup();
    const write = storage.setItem.bind(storage);
    storage.setItem = () => { throw new Error("storage full"); };
    expect(store.getState().addProfile(makeProfile("재시도")).ok).toBe(false);
    expect(store.getState().profileByLabel("재시도")).toBeNull();

    storage.setItem = write;
    const added = store.getState().addProfile(makeProfile("재시도"));
    expect(added.ok).toBe(true);
    const id = added.ok ? added.id! : "";
    storage.setItem = () => { throw new Error("storage full"); };
    expect(store.getState().updateProfile(id, { notes: "저장 실패" }).ok).toBe(false);
    expect(store.getState().profileById(id)?.notes).not.toBe("저장 실패");

    storage.setItem = write;
    expect(store.getState().updateProfile(id, { notes: "저장 복구" }).ok).toBe(true);
    expect(store.getState().profileById(id)?.notes).toBe("저장 복구");
  });

  it("같은 라벨 추가/변경을 거부한다", () => {
    const { store } = setup();
    expect(store.getState().addProfile(makeProfile("claude"))).toEqual({
      ok: false,
      error: expect.stringContaining("claude"),
    });
    const mine = store.getState().addProfile(makeProfile("내 프로필"));
    const myId = mine.ok && mine.id ? mine.id : "";
    const clash = store.getState().updateProfile(myId, { label: "codex" });
    expect(clash.ok).toBe(false);
  });

  it("빈 라벨 거부", () => {
    const { store } = setup();
    expect(store.getState().addProfile(makeProfile("  ")).ok).toBe(false);
  });

  it("기존 프로필을 복제해 추가하면 새 항목의 ID를 돌려준다", () => {
    const { store } = setup();
    const original = store.getState().profiles[0];
    const added = store.getState().addProfile({ ...original, label: "별도 환경" });
    expect(added).toMatchObject({ ok: true, id: expect.any(String) });
    if (!added.ok) throw new Error(added.error);
    expect(added.id).not.toBe(original.id);
    expect(store.getState().profileById(original.id)).toBe(original);
    expect(store.getState().profileById(added.id ?? null)).toMatchObject({ label: "별도 환경" });
  });
});

describe("localStorage 지속화 round-trip (iyagi.profiles.v1)", () => {
  it("변경 즉시 저장되고 같은 storage의 새 스토어가 그대로 읽는다", () => {
    const storage = new MemoryStorage();
    const a = createProfilesStore(() => storage, uuid);
    a.getState().addProfile(makeProfile("round-trip"));
    const added = a.getState().profileByLabel("round-trip");
    expect(added).not.toBeNull();
    a.getState().updateProfile((added as LaunchProfile).id, { notes: "변경" });

    const raw = storage.getItem(PROFILES_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const envelope = JSON.parse(raw as string) as { version: number; profiles: LaunchProfile[] };
    expect(envelope.version).toBe(PROFILES_EXPORT_VERSION);
    expect(envelope.profiles).toHaveLength(7);

    const b = createProfilesStore(() => storage, uuid);
    expect(b.getState().profiles.map((p) => p.label)).toContain("round-trip");
    expect(b.getState().profileByLabel("round-trip")?.notes).toBe("변경");
  });

  it("storage가 없어도 동작하고 손상된 데이터는 시드로 되돌린다", () => {
    const noStorage = createProfilesStore(() => null, uuid);
    expect(noStorage.getState().profiles).toHaveLength(6);

    const broken = new MemoryStorage();
    broken.setItem(PROFILES_STORAGE_KEY, "{not json");
    const recovered = createProfilesStore(() => broken, uuid);
    expect(recovered.getState().profiles).toHaveLength(6);
  });
});

describe("새 기본 CLI 시드 마이그레이션 (iyagi.profiles.seeded.v1)", () => {
  /** 시드 기록 키가 생기기 전 스토어: codex/claude/opencode만 저장돼 있다. */
  function legacyStorage(extra: LaunchProfile[] = []): MemoryStorage {
    const storage = new MemoryStorage();
    const legacy = seedProfiles(uuid).filter((p) => p.descriptor.kind !== "kimi" && p.descriptor.kind !== "mcode" && p.descriptor.kind !== "gemini");
    legacy[1] = { ...legacy[1], descriptor: { ...legacy[1].descriptor, program: "/opt/homebrew/bin/claude" } };
    storage.setItem(PROFILES_STORAGE_KEY, serializeProfiles([...legacy, ...extra]));
    return storage;
  }

  it("옛 스토어에 kimi·mcode·gemini 기본 프로필을 끝에 한 번 붙이고 저장한다", () => {
    const storage = legacyStorage();
    const store = createProfilesStore(() => storage, uuid);
    const profiles = store.getState().profiles;
    expect(profiles.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);
    expect(profiles[3].descriptor).toMatchObject({ kind: "kimi", program: "" });
    expect(profiles[4].descriptor).toMatchObject({ kind: "mcode", program: "" });
    // 기존 프로필(사용자가 고른 경로)은 그대로.
    expect(profiles[1].descriptor.program).toBe("/opt/homebrew/bin/claude");

    const saved = parseEnvelope(storage.getItem(PROFILES_STORAGE_KEY) as string).profiles;
    expect(saved.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);
    expect(JSON.parse(storage.getItem(PROFILES_SEEDED_KEY) as string)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]);
  });

  it("사용자가 지운 kimi 프로필은 다음 실행에서 되살리지 않는다", () => {
    const storage = legacyStorage();
    const first = createProfilesStore(() => storage, uuid);
    const kimi = first.getState().profileByLabel("kimi") as LaunchProfile;
    expect(first.getState().removeProfile(kimi.id)).toBe(true);

    const second = createProfilesStore(() => storage, uuid);
    expect(second.getState().profiles.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "mcode", "gemini"]);
  });

  it("새 설치에서 첫 변경 전에 지워도 되살리지 않는다", () => {
    const storage = new MemoryStorage();
    const first = createProfilesStore(() => storage, uuid);
    const kimi = first.getState().profileByLabel("kimi") as LaunchProfile;
    first.getState().removeProfile(kimi.id);

    const second = createProfilesStore(() => storage, uuid);
    expect(second.getState().profiles.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "mcode", "gemini"]);
  });

  it.each(["kimi", "mcode", "gemini"] as const)("같은 라벨의 사용자 프로필(%s)이 있으면 건드리지 않는다", (kind) => {
    const storage = legacyStorage([makeProfile(kind)]);
    const store = createProfilesStore(() => storage, uuid);
    const labelled = store.getState().profiles.filter((p) => p.label === kind);
    expect(labelled).toHaveLength(1);
    expect(labelled[0].descriptor.kind).toBe("custom");
    expect(JSON.parse(storage.getItem(PROFILES_SEEDED_KEY) as string)).toContain(kind);
  });

  it.each(["kimi", "mcode", "gemini"] as const)("%s 종류 프로필을 가져오기·복원에서 받아들인다", (kind) => {
    const [profile] = seedProfiles(uuid).filter((p) => p.descriptor.kind === kind);
    expect(normalizeProfileShape(profile)?.descriptor.kind).toBe(kind);
  });
});

describe("JSON 내보내기/가져오기 (버전 필드 검증)", () => {
  function setup() {
    const storage = new MemoryStorage();
    return { storage, store: createProfilesStore(() => storage, uuid) };
  }

  it("내보낸 JSON은 version 1 + 프로필 배열이고 다시 가져올 수 있다", () => {
    const a = setup();
    const text = a.store.getState().exportJson();
    expect(parseEnvelope(text).version).toBe(1);

    const b = setup();
    const result = b.store.getState().importJson(text);
    expect(result.ok).toBe(true);
    expect(b.store.getState().profiles).toEqual(a.store.getState().profiles);
  });

  it("저장한 프로필의 모든 지원 필드를 JSON으로 내보내고 다른 저장소에 가져온 뒤에도 보존한다", () => {
    const source = setup();
    const profile = makeProfile("개발 도구", {
      descriptor: {
        kind: "custom", program: "C:\\My Tools\\agent.cmd", transport: "pty",
        argv_prefix: ["--message", " 첫 줄\n둘째 줄 ", ""], detected_version: "2.3.4",
        capabilities: { turn_events: true, resume: true, concurrency_control: true },
      },
      interpreter: {
        executable: "C:\\Program Files\\nodejs\\node.exe",
        scriptArgvPrefix: ["C:\\My Tools\\agent.js", "--verbose"],
      },
      cwd: "D:\\작업 폴더",
      policy: {
        enforcement: "require", reservation_bytes: "3221225472", cpu_slots: 2,
        memory_max_bytes: "4294967296", cpu_max_cores: 1.5, pids_max: 128,
      },
      env: [
        { key: "MODE", value: "development", secretRef: null },
        { key: "TOKEN", value: null, secretRef: "keychain:dev-token" },
      ],
      notes: "첫 줄\n둘째 줄",
    });
    const expected = [...source.store.getState().profiles, profile];
    expect(source.store.getState().addProfile(profile).ok).toBe(true);
    const text = createProfilesStore(() => source.storage, uuid).getState().exportJson();
    expect(JSON.parse(text)).toStrictEqual({ version: PROFILES_EXPORT_VERSION, profiles: expected });

    const target = setup();
    expect(target.store.getState().importJson(text).ok).toBe(true);
    expect(target.store.getState().profiles).toStrictEqual(expected);
    expect(createProfilesStore(() => target.storage, uuid).getState().profiles).toStrictEqual(expected);
  });

  it.each([0, 1])("저장소 복구 후 같은 백업을 반복해서 가져와도 재시작 때 제외한 기본 프로필을 되살리지 않는다 (%i개)", count => {
    const storage = new MemoryStorage();
    let available = false;
    const store = createProfilesStore(() => available ? storage : null, uuid);
    const backup = serializeProfiles(count ? [makeProfile("내 설정")] : []);
    const before = store.getState().exportJson();
    expect(store.getState().importJson(backup).ok).toBe(false);
    expect(store.getState().exportJson()).toBe(before);
    available = true;
    for (let i = 0; i < 2; i++) {
      expect(store.getState().importJson(backup).ok).toBe(true);
      expect(store.getState().exportJson()).toBe(backup);
    }
    const restored = createProfilesStore(() => storage, uuid);
    expect(restored.getState().profiles.map(p => p.label)).toEqual(count ? ["내 설정"] : []);
    expect(restored.getState().exportJson()).toBe(backup);
  });

  it.each([PROFILES_SEEDED_KEY, PROFILES_STORAGE_KEY])("가져오기 중 %s 쓰기가 실패하면 기존 목록과 기본 프로필 기록을 보존한다", key => {
    const storage = new MemoryStorage();
    const original = serializeProfiles([makeProfile("기존")]);
    storage.setItem(PROFILES_STORAGE_KEY, original);
    let available = false;
    const store = createProfilesStore(() => available ? storage : null, uuid);
    available = true;
    const write = vi.spyOn(storage, "setItem").mockImplementation((target, value) => {
      if (target === key) throw new Error("quota");
      storage.map.set(target, value);
    });
    const backup = serializeProfiles([]);
    expect(store.getState().importJson(backup).ok).toBe(false);
    expect(storage.getItem(PROFILES_STORAGE_KEY)).toBe(original);
    expect(storage.getItem(PROFILES_SEEDED_KEY)).toBeNull();
    write.mockRestore();
    expect(store.getState().importJson(backup).ok).toBe(true);
    expect(createProfilesStore(() => storage, uuid).getState().exportJson()).toBe(backup);
  });

  it("version이 다르면(위조) 거부한다", () => {
    const { store } = setup();
    const tampered = JSON.stringify({
      version: PROFILES_EXPORT_VERSION + 1,
      profiles: seedProfiles(uuid),
    });
    const result = store.getState().importJson(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("version");
    // 기존 프로필은 유지된다(거부 시 교체 없음).
    expect(store.getState().profiles).toHaveLength(6);
  });

  it("version 없음·잘못된 JSON·불완전한 프로필 형식 거부", () => {
    const { store } = setup();
    expect(store.getState().importJson(JSON.stringify({ profiles: [] })).ok).toBe(false);
    expect(store.getState().importJson("[][]not-json").ok).toBe(false);
    const badShape = JSON.stringify({ version: 1, profiles: [{ id: "x", label: "l" }] });
    expect(store.getState().importJson(badShape).ok).toBe(false);
  });

  it("지원하지 않는 전송 방식이 섞인 백업은 기존 목록을 보존하고 수정한 백업만 복원한다", () => {
    const { storage, store } = setup();
    const before = serializeProfiles([makeProfile("기존")]);
    expect(store.getState().importJson(before).ok).toBe(true);
    const profiles = [makeProfile("개발"), makeProfile("운영")];
    const invalid = JSON.stringify({ version: 1, profiles: [
      profiles[0], { ...profiles[1], descriptor: { ...profiles[1].descriptor, transport: "unsupported" } },
    ] });
    expect(store.getState().importJson(invalid).ok).toBe(false);
    expect(store.getState().exportJson()).toBe(before);
    expect(storage.getItem(PROFILES_STORAGE_KEY)).toBe(before);

    const corrected = serializeProfiles(profiles);
    expect(store.getState().importJson(corrected).ok).toBe(true);
    expect(createProfilesStore(() => storage, uuid).getState().exportJson()).toBe(corrected);
  });

  it.each([
    ["잘린 JSON", (): string => '{"version":1,"profiles":['],
    ["지원하지 않는 버전", () => JSON.stringify({ version: 2, profiles: [] })],
    ["빈 실행 파일", () => interpreterBackup(" ", ["cli.js"])],
    ["빈 스크립트 인수 배열", () => interpreterBackup("C:\\Tools\\node.exe", [])],
    ["공백뿐인 스크립트 인수", () => interpreterBackup("C:\\Tools\\node.exe", ["", "  "])],
  ] as const)("%s 거부 시 저장하지 않고 수정한 백업만 복원한다", (_, invalid) => {
    const { storage, store } = setup();
    const before = serializeProfiles([makeProfile("기존")]);
    expect(store.getState().importJson(before).ok).toBe(true);
    const writes = vi.spyOn(storage, "setItem");
    const result = store.getState().importJson(invalid());
    expect.soft(writes).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(store.getState().exportJson()).toBe(before);
    expect(storage.getItem(PROFILES_STORAGE_KEY)).toBe(before);

    const corrected = interpreterBackup("C:\\Tools\\node.exe", ["cli.js", ""]);
    expect(store.getState().importJson(corrected).ok).toBe(true);
    expect(createProfilesStore(() => storage, uuid).getState().exportJson()).toBe(corrected);
  });

  function interpreterBackup(executable: string, scriptArgvPrefix: string[]): string {
    return serializeProfiles([makeProfile("개발"), makeProfile("운영", { interpreter: { executable, scriptArgvPrefix } })]);
  }

  it("가져오기 항목 간 라벨 중복 거부", () => {
    const { store } = setup();
    const dup = serializeProfiles([makeProfile("같음"), makeProfile("같음")]);
    expect(store.getState().importJson(dup).ok).toBe(false);
  });

  it("가져온 라벨도 생성·수정과 같이 앞뒤 공백을 제거한다", () => {
    const { store } = setup();
    const result = store.getState().importJson(serializeProfiles([makeProfile("  배포 서버  ")]));
    expect(result.ok).toBe(true);
    expect(store.getState().profiles.map(profile => profile.label)).toContain("배포 서버");
    expect(store.getState().profiles.some(profile => profile.label !== profile.label.trim())).toBe(false);
  });

  it.each([
    ["공백만 있는 이름", ["   "]],
    ["공백을 제거하면 같은 이름", ["배포 서버", " 배포 서버 "]],
  ])("가져오기에서 %s은 기존 프로필을 교체하지 않고 거부한다", (_, labels) => {
    const { store } = setup();
    const before = store.getState().profiles;
    const result = store.getState().importJson(serializeProfiles(labels.map(label => makeProfile(label))));
    expect(result.ok).toBe(false);
    expect(store.getState().profiles).toEqual(before);
  });

  it("serialize→parse 항등", () => {
    const profiles = seedProfiles(uuid);
    expect(parseEnvelope(serializeProfiles(profiles)).profiles).toEqual(profiles);
  });

  it.each(["가져오기", "기존 저장본 복원"])("%s 후 ID가 겹친 프로필을 독립적으로 편집·삭제한다", (source) => {
    const { storage, store } = setup();
    const original = makeProfile("운영");
    const copy = { ...original, label: "개발", cwd: "/dev" };
    const noId = makeProfile("실험", { id: "" });
    // 다음에 생성될 ID가 뒤쪽의 정상 항목에 이미 쓰인 경우.
    const other = { ...original, id: `id-${seq + 1}`, label: "별도 작업" };
    const backup = serializeProfiles([original, copy, noId, other]);
    if (source === "기존 저장본 복원") storage.setItem(PROFILES_STORAGE_KEY, backup);
    const writes = vi.spyOn(storage, "setItem");
    if (source === "가져오기") expect(store.getState().importJson(backup).ok).toBe(true);
    const current = source === "가져오기" ? store : createProfilesStore(() => storage, uuid);
    const profiles = current.getState().profiles;
    expect(profiles.map((p) => p.label)).toEqual(["운영", "개발", "실험", "별도 작업"]);
    expect(new Set(profiles.map((p) => p.id)).size).toBe(4);
    expect(profiles[2].id).not.toBe("");
    expect(profiles[0]).toEqual(original);
    expect(profiles[3]).toEqual(other);
    expect(writes.mock.calls).toEqual([[PROFILES_STORAGE_KEY, serializeProfiles(profiles)]]);

    writes.mockClear();
    const reloaded = createProfilesStore(() => storage, uuid).getState();
    expect(reloaded.profiles).toEqual(profiles);
    expect(writes).not.toHaveBeenCalled();
    const copyId = profiles[1].id;
    expect(reloaded.profileById(copyId)).toMatchObject({ label: "개발", cwd: "/dev" });
    expect(reloaded.updateProfile(copyId, { cwd: "/new-dev" }).ok).toBe(true);
    expect(reloaded.profileById(copyId)?.cwd).toBe("/new-dev");
    expect(reloaded.profileById(original.id)).toEqual(original);
    expect(reloaded.removeProfile(copyId)).toBe(true);
    expect(reloaded.profileById(copyId)).toBeNull();
    expect(reloaded.profileById(original.id)).toEqual(original);
  });
});

describe("가져온 프로필의 누락 필드 보충(D#5)", () => {
  const minimal = {
    id: "p-min",
    label: "minimal",
    descriptor: { kind: "custom", program: "/x", argv_prefix: [] },
    policy: { enforcement: "observe" },
    env: [{ key: "A" }],
  };

  it("cwd·notes·interpreter·env 값·정책 수치가 없어도 기본값으로 채워 렌더가 죽지 않는다", () => {
    const text = JSON.stringify({ version: 1, profiles: [minimal] });
    const [profile] = parseEnvelope(text).profiles;
    expect(profile.cwd).toBe("");
    expect(profile.notes).toBe("");
    expect(profile.interpreter).toBeNull();
    expect(profile.env).toEqual([{ key: "A", value: null, secretRef: null }]);
    expect(profile.policy.reservation_bytes).toBe("2147483648");
    expect(profile.policy.cpu_slots).toBe(1);
    expect(profile.descriptor.detected_version).toBeNull();
    expect(profile.descriptor.capabilities).toEqual({ turn_events: false, resume: false, concurrency_control: false });
    // 이전에 `profile.cwd.trim is not a function`으로 죽던 경로.
    expect(() => profile.cwd.trim()).not.toThrow();
  });

  it("있는데 타입이 다른 필드는 거부한다", () => {
    expect(normalizeProfileShape({ ...minimal, interpreter: {} })).toBeNull();
    expect(normalizeProfileShape({ ...minimal, env: [{ key: "A", value: 3 }] })).toBeNull();
    expect(normalizeProfileShape({ ...minimal, cwd: 7 })).toBeNull();
    expect(normalizeProfileShape({ ...minimal, policy: { enforcement: "observe", cpu_slots: 1.5 } })).toBeNull();
  });
});

describe("읽지 못하는 저장 항목 하나 (다른 버전이 쓴 CLI 종류·손상)", () => {
  function mixedStorage() {
    const storage = new MemoryStorage();
    const mine = makeProfile("mine");
    const future = { ...makeProfile("future"), descriptor: { ...mine.descriptor, kind: "future-cli" }, extra: { flags: [1, 2] } };
    storage.setItem(PROFILES_STORAGE_KEY, JSON.stringify({ version: 1, profiles: [future, mine] }));
    const saved = () => JSON.parse(storage.getItem(PROFILES_STORAGE_KEY)!).profiles;
    return { storage, mine, future, saved };
  }

  it("기본 프로필 추가와 편집·재실행 후에도 다른 버전의 항목은 저장소에만 한 번 남긴다", () => {
    const { storage, mine, future, saved } = mixedStorage();
    const first = createProfilesStore(() => storage, uuid).getState();
    expect(saved()).toEqual([future, mine, ...first.profiles.slice(1)]);
    expect(first.updateProfile(mine.id, { label: "edited" }).ok).toBe(true);
    const second = createProfilesStore(() => storage, uuid).getState();
    expect(second.profileById(mine.id)?.label).toBe("edited");
    expect(second.profileById(future.id)).toBeNull();
    expect(parseEnvelope(second.exportJson()).profiles).toEqual(second.profiles);
    expect(second.removeProfile(mine.id)).toBe(true);
    expect(saved()).toEqual([future, ...second.profiles.slice(1)]);
  });

  it("전체 교체 저장에 실패해도 다음 편집에서 다른 버전의 항목을 보존한다", () => {
    const { storage, mine, future, saved } = mixedStorage();
    const store = createProfilesStore(() => storage, uuid);
    vi.spyOn(storage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    expect(store.getState().importJson(serializeProfiles([makeProfile("new")])).ok).toBe(false);
    expect(store.getState().updateProfile(mine.id, { notes: "edited" }).ok).toBe(true);
    expect(saved()).toEqual([future, ...store.getState().profiles]);
  });

  it.each(["import", "reset"])("전체 교체(%s) 뒤에는 이전 버전의 숨은 항목을 다시 붙이지 않는다", (action) => {
    const { storage, saved } = mixedStorage();
    const store = createProfilesStore(() => storage, uuid);
    const state = store.getState();
    const result = action === "reset" ? state.resetToDefaults() : state.importJson(serializeProfiles([makeProfile("new")]));
    expect(result.ok).toBe(true);
    expect(state.addProfile(makeProfile("another")).ok).toBe(true);
    expect(saved()).toEqual(store.getState().profiles);
  });

  it("그 항목만 건너뛰고 나머지 사용자 프로필을 살린다 — 예전에는 전부 기본 프로필로 바뀌었다; 가져오기는 그대로 거부한다", () => {
    const storage = new MemoryStorage();
    const mine = makeProfile("mine");
    const future = { ...makeProfile("future"), descriptor: { ...makeProfile("x").descriptor, kind: "future-cli" } };
    const text = JSON.stringify({ version: PROFILES_EXPORT_VERSION, profiles: [...seedProfiles(uuid), mine, future] });
    storage.setItem(PROFILES_STORAGE_KEY, text);
    storage.setItem(PROFILES_SEEDED_KEY, JSON.stringify(["codex", "claude", "opencode", "kimi", "mcode", "gemini"]));

    const store = createProfilesStore(() => storage, uuid);
    expect(store.getState().profiles.map((p) => p.label)).toEqual(["codex", "claude", "opencode", "kimi", "mcode", "gemini", "mine"]);
    // 바꾼 것이 없으면 저장본을 다시 쓰지 않는다 — 그 항목을 아는 버전으로 돌아가면 그대로 있다.
    expect(storage.getItem(PROFILES_STORAGE_KEY)).toBe(text);
    expect(store.getState().importJson(text).ok).toBe(false);

    // 하나도 읽지 못하면 예전처럼 기본 프로필.
    storage.setItem(PROFILES_STORAGE_KEY, JSON.stringify({ version: PROFILES_EXPORT_VERSION, profiles: [future] }));
    expect(createProfilesStore(() => storage, uuid).getState().profiles).toHaveLength(6);
  });
});
