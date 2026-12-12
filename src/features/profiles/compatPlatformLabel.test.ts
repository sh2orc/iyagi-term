/**
 * 실제 데몬은 플랫폼을 `<OS>-<방식>` 꼴로 보고한다(macos-observed-tree, windows-job,
 * linux-cgroup.v2). 예전에는 호환성 표의 현재 실행 행과 안내 문구에 이 내부 id가 그대로 나왔다.
 */

import { expect, it } from "vitest";
import type { Capabilities } from "../../generated/Capabilities";
import { buildCompatRows, platformLabel } from "./compatMatrix";

it.each([
  ["macos-observed-tree", "macOS"],
  ["windows-job", "Windows"],
  ["linux-cgroup.v2", "Linux"],
  ["darwin", "macOS"],
  ["mock", "mock"],
])("%s → %s", (platform, label) => {
  expect(platformLabel(platform)).toBe(label);
});

it("Mac의 현재 실행 행과 안내 문구는 macOS로 쓴다", () => {
  const capabilities = {
    memory_limit_kind: { support: "unsupported", reason: null },
    cpu_quota: { support: "unsupported", reason: null },
    process_count_limit: { support: "unsupported", reason: null },
    tree_accounting: { support: "supported" },
    reattach: { support: "supported" },
    resume: { support: "unsupported", reason: null },
    scheduling_yield: { support: "supported" },
    suspend_resume: { support: "supported" },
    platform: "macos-observed-tree",
    claude_provider_routing: false,
    claude_minimax_routing: false,
  } as Capabilities;
  const live = buildCompatRows(capabilities)[3];
  expect(live.platform).toBe("현재 실행 · macOS");
  expect(live.notice).toBe("관측만 가능: 이 macOS 실행에서는 메모리 강제 상한을 적용할 수 없습니다.");
});
