import { expect, it, vi } from "vitest";
import { mockProject } from "./mockProject";

it("프로젝트 생성 중 다른 프로젝트의 이어쓰기를 거부하고 원래 요청만 한 번 저장한다", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  try {
    const request = {
      action: "write" as const, id: crypto.randomUUID(), name: "개발",
      upload: crypto.randomUUID(), revision: null,
    };
    const raw = JSON.stringify({ version: 3, tabs: [], panes: {}, activeTabId: null, focusedLeafId: null });
    const first = { ...request, offset: 0, complete: false, data_b64: btoa(raw.slice(0, -1).padEnd(36000)) };
    const last = { ...request, offset: 36000, complete: true, data_b64: btoa("}") };
    expect(mockProject(first)).toEqual({ kind: "pending" });
    expect(() => mockProject({ ...last, id: crypto.randomUUID() })).toThrow();
    expect(() => mockProject({ ...last, name: "다른 프로젝트" })).toThrow();
    expect(mockProject({ action: "list" })).toEqual({ kind: "list", projects: [], deleted: [] });
    expect(mockProject(last).kind).toBe("saved");
    expect(() => mockProject(last)).toThrow();
    expect(mockProject({ action: "list" })).toMatchObject({
      projects: [{ id: request.id, name: request.name, tabs: 0 }],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
