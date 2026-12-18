import { describe, expect, it, vi } from "vitest";
import type { SystemProbe } from "./probeTypes";
import { autoConfigureDetectedProfiles, discoverAgentPrograms, discoverResumeProgram } from "./autoDiscovery";
import { createProfilesStore, type ProfilesStorage } from "./profileStore";
import { validateProfileForLaunch } from "./validation";

class MemoryStorage implements ProfilesStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

const probe: SystemProbe = {
  async listClis() {
    return [
      { program: "/nvm/bin/codex", kind: "codex", resolvedTarget: null, installForm: "symlink" },
      { program: "/local/bin/claude", kind: "claude", resolvedTarget: null, installForm: "native" },
    ];
  },
  async queryVersion(program) {
    return program.includes("codex") ? "0.153.4" : "2.1.266";
  },
};

function testStore() {
  const storage = new MemoryStorage();
  let id = 0;
  return createProfilesStore(() => storage, () => `id-${++id}`);
}

describe("built-in profile auto discovery", () => {
  it("등록할 CLI가 있을 때만 기본 프로필 저장소를 불러온다", async () => {
    const store = testStore();
    const load = vi.fn(() => ({ useProfilesStore: store }));
    vi.doMock("./profileStore", load);
    try {
      expect(await autoConfigureDetectedProfiles({ ...probe, listClis: async () => [] })).toBe(0);
      expect(load).not.toHaveBeenCalled();
      expect(await autoConfigureDetectedProfiles(probe)).toBe(2);
      expect(load).toHaveBeenCalledOnce();
      expect(store.getState().profileByLabel("codex")?.descriptor.program).toBe("/nvm/bin/codex");
    } finally {
      vi.doUnmock("./profileStore");
    }
  });

  it("fills untouched built-ins and leaves missing tools empty", async () => {
    const store = testStore();
    expect(await autoConfigureDetectedProfiles(probe, store)).toBe(2);
    expect(store.getState().profileByLabel("codex")?.descriptor).toMatchObject({
      program: "/nvm/bin/codex",
      detected_version: "0.153.4",
    });
    expect(store.getState().profileByLabel("claude")?.descriptor.program).toBe("/local/bin/claude");
    expect(store.getState().profileByLabel("opencode")?.descriptor.program).toBe("");
  });

  it("첫 관리 실행에서 다른 CLI의 버전 조회가 끝나기 전에 준비된 프로필을 쓸 수 있다", async () => {
    const store = testStore();
    const codex = () => store.getState().profileByLabel("codex")!;
    expect(validateProfileForLaunch(codex(), "other").ok).toBe(false);
    let finish!: (version: string) => void;
    const slow = new Promise<string>(resolve => { finish = resolve; });
    const scan = autoConfigureDetectedProfiles({
      ...probe,
      queryVersion: program => program.includes("claude") ? slow : probe.queryVersion(program),
    }, store);
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(validateProfileForLaunch(codex(), "other").ok).toBe(true);
      expect(codex().descriptor.program).toBe("/nvm/bin/codex");
      expect(store.getState().profileByLabel("claude")!.descriptor.program).toBe("");
    } finally {
      finish("2.1.266");
    }
    expect(await scan).toBe(2);
    expect(store.getState().profileByLabel("claude")!.descriptor.program).toBe("/local/bin/claude");
  });

  it("fills the kimi built-in from a discovered kimi CLI", async () => {
    const store = testStore();
    const kimiProbe: SystemProbe = {
      async listClis() {
        return [{ program: "/home/dev/.kimi-code/bin/kimi", kind: "kimi", resolvedTarget: null, installForm: "native" }];
      },
      async queryVersion() { return "2.5.2"; },
    };
    expect(await autoConfigureDetectedProfiles(kimiProbe, store)).toBe(1);
    expect(store.getState().profileByLabel("kimi")?.descriptor).toMatchObject({
      kind: "kimi",
      program: "/home/dev/.kimi-code/bin/kimi",
      detected_version: "2.5.2",
    });
  });

  it("fills the mcode built-in from a discovered mcode CLI", async () => {
    const store = testStore();
    const mcodeProbe: SystemProbe = {
      async listClis() {
        return [{ program: "/home/dev/.minimax-code/bin/mcode", kind: "mcode", resolvedTarget: null, installForm: "native" }];
      },
      async queryVersion() { return "0.8.8"; },
    };
    expect(await autoConfigureDetectedProfiles(mcodeProbe, store)).toBe(1);
    expect(store.getState().profileByLabel("mcode")?.descriptor).toMatchObject({
      kind: "mcode",
      program: "/home/dev/.minimax-code/bin/mcode",
      detected_version: "0.8.8",
    });
  });

  it("fills a launchable Gemini CLI profile from detection", async () => {
    const store = testStore();
    const program = "/opt/AI Tools/bin/gemini";
    expect(await autoConfigureDetectedProfiles({
      async listClis() { return [{ program, kind: "gemini", resolvedTarget: null, installForm: "native" }]; },
      async queryVersion() { return "0.30.0"; },
    }, store)).toBe(1);
    const profile = store.getState().profileByLabel("gemini")!;
    expect(profile.descriptor).toMatchObject({ kind: "gemini", program, detected_version: "0.30.0" });
    expect(validateProfileForLaunch(profile, "other").ok).toBe(true);
  });

  it("never overwrites a user-selected program", async () => {
    const store = testStore();
    const codex = store.getState().profileByLabel("codex")!;
    store.getState().updateProfile(codex.id, {
      descriptor: { ...codex.descriptor, program: "/my/codex" },
    });
    await autoConfigureDetectedProfiles(probe, store);
    expect(store.getState().profileByLabel("codex")?.descriptor.program).toBe("/my/codex");
  });
});

describe("Windows npm shim 처리(W3 #4)", () => {
  const CLAUDE_CLI = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
  const claudeShim = {
    program: "C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd",
    kind: "claude" as const,
    resolvedTarget: CLAUDE_CLI,
    installForm: "cmd-shim",
  };
  const codexShim = {
    program: "C:\\Users\\u\\AppData\\Roaming\\npm\\codex",
    kind: "codex" as const,
    resolvedTarget: null,
    installForm: "script",
  };
  const codexExe = {
    program: "C:\\Users\\u\\.local\\bin\\codex.exe",
    kind: "codex" as const,
    resolvedTarget: null,
    installForm: "native",
  };

  it("resumes with the first runnable Codex on PATH when a second installation also has a native exe", async () => {
    const script = "C:/npm/node_modules/@openai/codex/bin/codex.js";
    const npm = { ...codexShim, program: "C:/npm/codex.cmd", installForm: "cmd-shim", resolvedTarget: script };
    const winProbe: SystemProbe = {
      ...probe,
      listClis: async () => [codexShim, npm, codexExe],
      locateProgram: async () => "C:/node/node.exe",
    };
    expect(await discoverResumeProgram(winProbe, "codex")).toEqual({
      program: npm.program,
      interpreter: { executable: "C:/node/node.exe", scriptArgvPrefix: [script] },
    });
    expect(await discoverResumeProgram({ ...winProbe, locateProgram: async () => null }, "codex"))
      .toEqual({ program: codexExe.program, interpreter: null });
  });

  it("uses the recorded npm installation after PATH order changes", async () => {
    const script = "D:/My Tools/npm/node_modules/@openai/codex/bin/codex.js";
    const npm = { ...codexShim, program: "D:/My Tools/npm/codex.cmd", installForm: "cmd-shim", resolvedTarget: script };
    const winProbe: SystemProbe = {
      ...probe,
      listClis: async () => [codexExe, npm],
      locateProgram: async () => "C:/node/node.exe",
    };
    const saved = "d:\\MY TOOLS\\npm\\codex";
    expect(await discoverResumeProgram(winProbe, "codex", saved)).toEqual({
      program: npm.program,
      interpreter: { executable: "C:/node/node.exe", scriptArgvPrefix: [script] },
    });
    expect(await discoverResumeProgram(winProbe, "codex", "Z:/removed/codex"))
      .toEqual({ program: codexExe.program, interpreter: null });
  });

  it("같은 종류에 native 후보가 있으면 shim이 먼저 나열돼도 native를 고른다", async () => {
    const store = testStore();
    const winProbe: SystemProbe = {
      async listClis() {
        return [codexShim, codexExe];
      },
      async queryVersion() {
        return "0.20.0";
      },
    };
    expect(await autoConfigureDetectedProfiles(winProbe, store)).toBe(1);
    const codex = store.getState().profileByLabel("codex")!;
    expect(codex.descriptor.program).toBe(codexExe.program);
    expect(codex.interpreter).toBeNull();
  });

  it("npm 실행 파일이 가리키는 패키지 내부 exe를 직접 등록한다", async () => {
    const target = "C:/npm/node_modules/claude-code/bin/claude.exe";
    const winProbe = { ...probe, listClis: async () => [{ ...claudeShim, resolvedTarget: target }] };
    const store = testStore();
    await autoConfigureDetectedProfiles(winProbe, store);
    const profile = store.getState().profileByLabel("claude");
    expect(profile?.descriptor.program).toBe(target);
    expect(profile?.interpreter).toBeNull();
  });

  it("첫 화면에서 Node 조회 실패를 빈 목록과 구분하고 재시도하면 실행 후보를 표시한다", async () => {
    const winProbe = { ...probe, listClis: async () => [claudeShim] };
    const failure = new Error("probe unavailable");
    await expect(discoverAgentPrograms({ ...winProbe, locateProgram: async () => { throw failure; } }))
      .rejects.toBe(failure);
    const missing = await discoverAgentPrograms({ ...winProbe, locateProgram: async () => null });
    expect(missing.size).toBe(0);
    const programs = await discoverAgentPrograms({ ...winProbe, locateProgram: async () => "C:/node.exe" });
    expect(programs.get("claude")?.interpreter?.executable).toBe("C:/node.exe");
  });

  it("Node 조회에 실패해도 첫 화면에 바로 실행할 수 있는 CLI는 남긴다", async () => {
    const programs = await discoverAgentPrograms({
      ...probe,
      listClis: async () => [claudeShim, codexExe],
      locateProgram: async () => { throw new Error("probe unavailable"); },
    });
    expect([...programs.keys()]).toEqual(["codex"]);
  });

  it("shim뿐이고 node 경로를 모르면 건너뛴다 — 띄울 수 없는 프로필을 만들지 않는다", async () => {
    const store = testStore();
    const winProbe: SystemProbe = {
      async listClis() {
        return [claudeShim];
      },
      async queryVersion() {
        return "2.0.0";
      },
    };
    expect(await autoConfigureDetectedProfiles(winProbe, store)).toBe(0);
    expect(store.getState().profileByLabel("claude")?.descriptor.program).toBe("");
  });

  it("shim뿐이어도 브리지가 node를 찾아 주면 interpreter 형태(node + cli.js)로 자동 등록한다", async () => {
    const store = testStore();
    const NODE = "C:\\Program Files\\nodejs\\node.exe";
    const winProbe = {
      async listClis() {
        return [claudeShim];
      },
      async queryVersion() {
        return "2.0.0";
      },
      async locateProgram(name: string) {
        return name === "node.exe" ? NODE : null;
      },
    } satisfies SystemProbe & { locateProgram(name: string): Promise<string | null> };
    expect(await autoConfigureDetectedProfiles(winProbe, store)).toBe(1);
    const claude = store.getState().profileByLabel("claude")!;
    // program은 shim 그대로(셸 모드·신원 표시), 관리 실행은 interpreter로.
    expect(claude.descriptor.program).toBe(claudeShim.program);
    expect(claude.descriptor.detected_version).toBe("2.0.0");
    expect(claude.interpreter).toEqual({ executable: NODE, scriptArgvPrefix: [CLAUDE_CLI] });
  });
});
