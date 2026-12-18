/**
 * 작업별 마지막 모습(제목·에이전트) 저장: 제목 문자열과 아는 에이전트 id만,
 * 최근 것부터 상한만큼 남기고, 망가진 값·막힌 저장소에서도 앱을 멈추지 않는다.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKLOAD_MEMORY_RETAINED,
  WORKLOAD_MEMORY_SAVE_INTERVAL_MS,
  WORKLOAD_MEMORY_STORAGE_KEY,
  decodeWorkloadMemory,
  encodeWorkloadMemory,
  flushWorkloadMemorySave,
  isShellExitTitle,
  readWorkloadMemory,
  rememberWorkloadAgents,
  rememberWorkloadRecovery,
  rememberWorkloadTitle,
  rememberedWorkload,
  pruneWorkloadMemory,
  saveWorkloadMemory,
  scheduleWorkloadMemorySave,
  type RememberedWorkload,
  type WorkloadMemory,
} from "./workloadMemory";

function stubStorage(initial: Record<string, string> = {}): Map<string, string> {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  });
  return data;
}

afterEach(() => {
  flushWorkloadMemorySave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("workload memory codec", () => {
  it("round-trips titles and agents in insertion order", () => {
    const memory: Record<string, RememberedWorkload> = {
      "w-1": { title: "✳ Fix login bug", agent: "claude" },
      "w-2": { title: "vim README.md", agent: null },
      "w-3": { title: null, agent: "opencode" },
    };
    const encoded = encodeWorkloadMemory(memory);
    expect(JSON.parse(encoded)).toEqual([
      ["w-1", "✳ Fix login bug", "claude"],
      ["w-2", "vim README.md", null],
      ["w-3", null, "opencode"],
    ]);
    const decoded = decodeWorkloadMemory(encoded);
    expect(decoded).toEqual(memory);
    expect(Object.keys(decoded)).toEqual(["w-1", "w-2", "w-3"]);
  });

  it("keeps only the most recent entries", () => {
    const memory = Object.fromEntries(
      Array.from({ length: WORKLOAD_MEMORY_RETAINED + 3 }, (_, index) => [`w-${index}`, { title: `t${index}`, agent: null }]),
    );
    const decoded = decodeWorkloadMemory(encodeWorkloadMemory(memory));
    expect(Object.keys(decoded)).toHaveLength(WORKLOAD_MEMORY_RETAINED);
    expect(decoded["w-0"]).toBeUndefined();
    expect(decoded[`w-${WORKLOAD_MEMORY_RETAINED + 2}`]).toEqual({ title: `t${WORKLOAD_MEMORY_RETAINED + 2}`, agent: null });
  });

  it.each(["title", "agent", "recovery"] as const)("retains an older workload updated through %s when storage is full", (field) => {
    let memory: WorkloadMemory = Object.fromEntries(
      Array.from({ length: WORKLOAD_MEMORY_RETAINED + 1 }, (_, i) => [`w-${i}`, { title: `t${i}`, agent: null }]),
    );
    if (field === "title") memory = rememberWorkloadTitle(memory, "w-0", "new title");
    if (field === "agent") memory = rememberWorkloadAgents(memory, [{ workload_id: "w-0", agent: { agent: "codex" } } as never]);
    if (field === "recovery") memory = rememberWorkloadRecovery(memory, "w-0", "w-new");

    const decoded = decodeWorkloadMemory(encodeWorkloadMemory(memory));
    expect(decoded["w-0"]).toEqual(memory["w-0"]);
    expect(decoded["w-1"]).toBeUndefined();
    expect(Object.keys(decoded)).toHaveLength(WORKLOAD_MEMORY_RETAINED);
  });

  it("redacts sensitive titles even when controls separate the key from its value", () => {
    const serialized = JSON.stringify([["w", "tok\u0007en=private", null]]);
    expect(decodeWorkloadMemory(serialized).w.title).toBe("[redacted]");
    expect(encodeWorkloadMemory({ w: { title: "token=private", agent: null } })).not.toContain("private");
  });

  it("drops corrupt entries one by one and re-sanitizes stored values", () => {
    const raw = JSON.stringify([
      "junk",
      ["", "no id", null],
      ["x".repeat(129), "id too long", null],
      ["w-ctrl", "]0;evil title ", "claude"],
      ["w-long", "y".repeat(500), null],
      ["w-unknown-agent", null, "aider"],
      ["w-empty", "   ", null],
      ["w-types", 42, 7],
      ["__proto__", "own property", "codex"],
    ]);
    const decoded = decodeWorkloadMemory(raw);
    expect(Object.keys(decoded).sort()).toEqual(["__proto__", "w-ctrl", "w-long"].sort());
    expect(decoded["w-ctrl"]).toEqual({ title: "]0;evil title", agent: "claude" });
    expect(decoded["w-long"]?.title).toHaveLength(200);
    // `__proto__`도 평범한 자기 속성이다 — 프로토타입을 바꾸지 않는다.
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(rememberedWorkload(decoded, "__proto__")).toEqual({ title: "own property", agent: "codex" });
    expect(decodeWorkloadMemory("{not json")).toEqual({});
    expect(decodeWorkloadMemory(JSON.stringify({ "w-1": "title" }))).toEqual({});
    expect(decodeWorkloadMemory(null)).toEqual({});
  });

  it("stores the workload that recovered an entry and drops a self-reference", () => {
    const memory = {
      "w-1": { title: "sh2orc@mac:~/project", agent: "claude", recoveredBy: "w-2" },
      "w-2": { title: "✳ Fix login bug", agent: "claude" },
    };
    const encoded = encodeWorkloadMemory(memory);
    expect(JSON.parse(encoded)).toEqual([
      ["w-1", "sh2orc@mac:~/project", "claude", "w-2"],
      ["w-2", "✳ Fix login bug", "claude"],
    ]);
    expect(decodeWorkloadMemory(encoded)).toEqual(memory);
    // 아무것도 기억하지 않았어도 이어받은 작업만으로 항목이 남는다. 자기 자신·잘못된 값은 버린다.
    expect(decodeWorkloadMemory(JSON.stringify([["w-3", null, null, "w-4"], ["w-5", null, null, "w-5"], ["w-6", null, null, 42]]))).toEqual({
      "w-3": { title: null, agent: null, recoveredBy: "w-4" },
    });
  });

  it("keeps every remembered field when another one changes", () => {
    let memory = rememberWorkloadRecovery({}, "w-1", "w-2");
    expect(memory).toEqual({ "w-1": { title: null, agent: null, recoveredBy: "w-2" } });
    memory = rememberWorkloadTitle(memory, "w-1", "sh2orc@mac:~/project");
    memory = rememberWorkloadAgents(memory, [{ workload_id: "w-1", agent: { agent: "codex", pid: 1, detected_at_ms: 1 } } as never]);
    expect(memory["w-1"]).toEqual({ title: "sh2orc@mac:~/project", agent: "codex", recoveredBy: "w-2" });
    expect(rememberWorkloadRecovery(memory, "w-1", "w-2")).toBe(memory);
    expect(rememberWorkloadRecovery(memory, "w-9", "w-9")).toBe(memory);
  });

  it("reads only own entries", () => {
    expect(rememberedWorkload({}, "toString")).toBeNull();
    const memory = rememberWorkloadTitle({}, "constructor", "own");
    expect(rememberedWorkload(memory, "constructor")).toEqual({ title: "own", agent: null });
    expect(rememberWorkloadTitle(memory, "constructor", "own")).toBe(memory);
  });
});

describe("shell exit titles", () => {
  it("명령 끝에 세미콜론을 붙여 종료해도 최근 종료 목록에 직전 제목을 보존한다", () => {
    const memory = rememberWorkloadTitle({}, "w-1", "~/project");
    for (const command of ["exit;", "exit 0 ;", "logout;"]) {
      const next = rememberWorkloadTitle(memory, "w-1", command);
      expect(decodeWorkloadMemory(encodeWorkloadMemory(next))["w-1"].title).toBe("~/project");
    }
    expect(isShellExitTitle("exit; echo done")).toBe(false);
  });

  it("recognizes only the commands that end the shell", () => {
    for (const title of ["exit", "exit 1", "exit -1", " logout ", "bye"]) expect(isShellExitTitle(title)).toBe(true);
    for (const title of ["exit now", "exiting", "git commit -m exit", "Exit", "vim exit.txt", ""]) {
      expect(isShellExitTitle(title)).toBe(false);
    }
  });

  it("never replaces the remembered title", () => {
    const memory = rememberWorkloadTitle({}, "w-1", "sh2orc@mac:~/project");
    expect(rememberWorkloadTitle(memory, "w-1", "exit")).toBe(memory);
    expect(rememberWorkloadTitle({}, "w-2", "logout")).toEqual({});
  });
});

describe("workload memory storage", () => {
  it("saves when the memory object changes and reads it back", () => {
    const data = stubStorage();
    const memory = { "w-1": { title: "✳ Fix login bug", agent: "claude" } };
    saveWorkloadMemory(memory);
    expect(JSON.parse(data.get(WORKLOAD_MEMORY_STORAGE_KEY) ?? "null")).toEqual([["w-1", "✳ Fix login bug", "claude"]]);
    expect(readWorkloadMemory()).toEqual(memory);
    // 같은 객체면 다시 쓰지 않는다(store의 다른 변경마다 불린다).
    data.delete(WORKLOAD_MEMORY_STORAGE_KEY);
    saveWorkloadMemory(memory);
    expect(data.has(WORKLOAD_MEMORY_STORAGE_KEY)).toBe(false);
    saveWorkloadMemory({ ...memory, "w-2": { title: null, agent: "codex" } });
    expect(readWorkloadMemory()).toEqual({ ...memory, "w-2": { title: null, agent: "codex" } });
  });

  it("writes the first change at once and coalesces a spinner burst into one write per interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const writes: string[] = [];
    vi.stubGlobal("localStorage", {
      getItem: () => writes.at(-1) ?? null,
      setItem: (_key: string, value: string) => void writes.push(value),
    });
    let memory = rememberWorkloadTitle({}, "w-1", "sh2orc@mac:~/project");
    scheduleWorkloadMemorySave(memory);
    expect(writes).toHaveLength(1);
    // 스피너 프레임(100ms 간격) 20개 — 간격 안에서는 쓰지 않는다.
    const frames = ["⠋", "⠙", "⠹", "⠸"];
    for (let frame = 0; frame < 20; frame++) {
      vi.advanceTimersByTime(100);
      memory = rememberWorkloadTitle(memory, "w-1", `${frames[frame % frames.length]} Fix login bug`);
      scheduleWorkloadMemorySave(memory);
      // store의 다른 변경도 같은 객체로 다시 부른다.
      scheduleWorkloadMemorySave(memory);
    }
    expect(writes.length).toBeLessThanOrEqual(3);
    vi.advanceTimersByTime(WORKLOAD_MEMORY_SAVE_INTERVAL_MS);
    // 저장되는 제목에는 스피너 글리프가 없다(프레임이 달라도 같은 값 → 중복 쓰기 없음).
    expect(readWorkloadMemory()).toEqual({ "w-1": { title: "Fix login bug", agent: null } });
    const settled = writes.length;
    vi.advanceTimersByTime(WORKLOAD_MEMORY_SAVE_INTERVAL_MS * 5);
    expect(writes).toHaveLength(settled);
  });

  it("flushes the pending change on demand", () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000_000);
    const data = stubStorage();
    scheduleWorkloadMemorySave({ "w-1": { title: "first", agent: null } });
    scheduleWorkloadMemorySave({ "w-1": { title: "last", agent: "codex" } });
    expect(readWorkloadMemory()).toEqual({ "w-1": { title: "first", agent: null } });
    flushWorkloadMemorySave();
    expect(JSON.parse(data.get(WORKLOAD_MEMORY_STORAGE_KEY) ?? "null")).toEqual([["w-1", "last", "codex"]]);
  });

  it.each(["quota", "missing"] as const)("keeps the latest recovery link for the pagehide flush after a %s storage failure", (failure) => {
    vi.useFakeTimers();
    stubStorage();
    const storage = globalThis.localStorage;
    const original = rememberWorkloadTitle({}, "finished", `Project build (${failure})`);
    scheduleWorkloadMemorySave(original);
    flushWorkloadMemorySave();
    const recovered = rememberWorkloadRecovery(original, "finished", "replacement");
    const write = vi.spyOn(storage, "setItem");
    if (failure === "quota") write.mockImplementationOnce(() => { throw new Error("quota exceeded"); });
    else vi.stubGlobal("localStorage", undefined);

    scheduleWorkloadMemorySave(recovered);
    vi.advanceTimersByTime(WORKLOAD_MEMORY_SAVE_INTERVAL_MS);
    vi.stubGlobal("localStorage", storage);
    expect(readWorkloadMemory()).toEqual(original);
    flushWorkloadMemorySave();
    expect(readWorkloadMemory()).toEqual(recovered);
  });

  it("retries unchanged workload memory on the next store update without polling an idle store", () => {
    vi.useFakeTimers();
    stubStorage();
    const original = rememberWorkloadTitle({}, "job", "Starting");
    scheduleWorkloadMemorySave(original);
    flushWorkloadMemorySave();
    const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("storage busy"); });
    const latest = rememberWorkloadTitle(original, "job", "Ready");
    scheduleWorkloadMemorySave(latest);
    vi.advanceTimersByTime(WORKLOAD_MEMORY_SAVE_INTERVAL_MS * 2);
    expect(write).toHaveBeenCalledTimes(1);

    scheduleWorkloadMemorySave(latest);
    scheduleWorkloadMemorySave(latest);
    vi.advanceTimersByTime(WORKLOAD_MEMORY_SAVE_INTERVAL_MS);
    expect(readWorkloadMemory()).toEqual(latest);
    flushWorkloadMemorySave();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("keeps working when storage is missing or throws", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(readWorkloadMemory()).toEqual({});
    expect(() => saveWorkloadMemory({ "w-1": { title: "a", agent: null } })).not.toThrow();
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    });
    expect(readWorkloadMemory()).toEqual({});
    expect(() => saveWorkloadMemory({ "w-1": { title: "b", agent: null } })).not.toThrow();
  });
});

// 에이전트가 작업하는 동안 제목은 초당 한 번 스피너 프레임으로 바뀐다(2026-12-07 실측: 이 기기의
// 저널에서 제목 변경의 94–100%). 프레임마다 기억 객체가 바뀌면 열린 패널이 그 속도로 다시
// 그려지고 저장기가 매초 깨어난다. 글리프는 이스케이프로 — 점자·반원은 글자가 서로 비슷하다.
describe("spinner frames are one title", () => {
  const frames = ["\u25d1", "\u25d2", "\u280b", "\u2819", "\u2736", "\u2737"]; // 반원·점자·목록에 없는 별

  it("맨 앞 글리프만 바뀌는 프레임은 같은 기억 객체를 돌려준다", () => {
    const first = rememberWorkloadTitle({}, "w-1", "\u25d0 Fix login bug");
    for (const frame of frames) {
      expect(rememberWorkloadTitle(first, "w-1", `${frame} Fix login bug`)).toBe(first);
    }
    expect(rememberedWorkload(first, "w-1")?.title).toBe("\u25d0 Fix login bug");
  });

  it("제목 글자가 바뀌거나 글리프가 사라지면 새로 기억한다", () => {
    const first = rememberWorkloadTitle({}, "w-1", "\u25d0 Fix login bug");
    const renamed = rememberWorkloadTitle(first, "w-1", "\u25d1 Ship the importer");
    expect(renamed).not.toBe(first);
    expect(rememberedWorkload(renamed, "w-1")?.title).toBe("\u25d1 Ship the importer");
    const plain = rememberWorkloadTitle(renamed, "w-1", "Ship the importer");
    expect(plain).not.toBe(renamed);
    expect(rememberedWorkload(plain, "w-1")?.title).toBe("Ship the importer");
  });

  it("첫 글자만 다른 글자 제목은 다른 제목이다", () => {
    const first = rememberWorkloadTitle({}, "w-1", "alpha");
    expect(rememberWorkloadTitle(first, "w-1", "gamma")).not.toBe(first);
  });
});


describe("remote workload memory keys", () => {
  it("uses host prefixes for titles, agents, recovery and pruning without changing local keys", () => {
    let memory = rememberWorkloadTitle({}, "same", "local title");
    memory = rememberWorkloadTitle(memory, "same", "remote title", "host-a");
    expect(Object.keys(memory).sort()).toEqual(["host-a:same", "same"]);
    expect(rememberedWorkload(memory, "same")?.title).toBe("local title");
    expect(rememberedWorkload(memory, "same", "host-a")?.title).toBe("remote title");
    memory = rememberWorkloadAgents(memory, [{ workload_id: "same", hostId: "host-a", agent: { agent: "codex" } } as never]);
    expect(rememberedWorkload(memory, "same", "host-a")?.agent).toBe("codex");
    memory = rememberWorkloadRecovery(memory, "same", "replacement", "host-a");
    expect(rememberedWorkload(memory, "same", "host-a")?.recoveredBy).toBe("host-a:replacement");
    const pruned = pruneWorkloadMemory(memory, [{ workload_id: "same", hostId: "host-a" } as never], {});
    expect(rememberedWorkload(pruned, "same", "host-a")).not.toBeNull();
    expect(rememberedWorkload(pruned, "same")).toBeNull();
  });
});
