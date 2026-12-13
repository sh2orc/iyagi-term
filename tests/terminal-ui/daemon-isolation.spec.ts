import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinDaemon, rpc, startTestDaemon } from "./daemonRpc";

test("공용 데몬 교체 후에도 고정된 바이너리와 독립 프로세스만 사용한다", async () => {
  const optIn = process.env.IYAGI_TEST_DAEMON;
  test.skip(!optIn, "requires the real daemon");
  // Two sequential cold starts, each with the same readiness budget as the PTY tests.
  test.setTimeout(45_000);
  const root = await mkdtemp(join(tmpdir(), "iyagi-iso-"));
  const shared = join(root, "target", "debug", "iyagi-termd");
  const children: Array<{ child: ReturnType<typeof startTestDaemon>; closed: Promise<unknown> }> = [];
  try {
    // 기존 경로를 실행 직전 읽으면 구버전을 고르게 된다. 하드 링크도 제자리 쓰기에는 취약하다.
    await mkdir(join(root, "target", "debug"), { recursive: true });
    await writeFile(shared, "current");
    const pinned = pinDaemon(shared, root);
    await writeFile(shared, "overwritten");
    await writeFile(join(root, "replacement"), "obsolete");
    await rename(join(root, "replacement"), shared);
    process.env.IYAGI_TEST_DAEMON = shared;
    expect(await readFile(shared, "utf8")).toBe("obsolete");
    expect(await readFile(pinned, "utf8")).toBe("current");

    const dirs = [join(root, "a"), join(root, "b")];
    for (const dir of dirs) {
      await mkdir(dir);
      const child = startTestDaemon(dir);
      children.push({ child, closed: once(child, "close") });
      expect(child.spawnfile).not.toBe(shared);
      expect(child.spawnfile).not.toBe(process.env.IYAGI_DAEMON_SNAPSHOT);
      expect((await stat(child.spawnfile)).mode & 0o222).toBe(0);
      await expect.poll(async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`daemon ${child.pid} exited during startup: ${child.exitCode ?? child.signalCode}`);
        }
        try {
          const { result, error } = await rpc(dir, "automation.list", {});
          if (error) throw new Error(`automation.list failed: ${error.code}`);
          return result.rules;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ECONNREFUSED") return code;
          throw error;
        }
      }, {
        timeout: 15_000,
        intervals: [50, 100, 200, 250],
        message: `daemon ${child.pid} should start with an empty rule list`,
      }).toEqual([]);
      const configured = await rpc(dir, "automation.ai.set", {
        base_url: "http://127.0.0.1:11434/v1", model: "isolated-" + children.length,
      });
      expect(configured.error).toBeUndefined();
    }
    const [first, second] = children.map(item => item.child);
    expect(first.pid).toBeTruthy();
    expect(second.pid).toBeTruthy();
    expect(first.pid).not.toBe(second.pid);
    expect(first.spawnfile).not.toBe(second.spawnfile);
    for (const [i, dir] of dirs.entries()) {
      expect((await rpc(dir, "automation.ai.get", {})).result.config.model).toBe("isolated-" + (i + 1));
    }
  } finally {
    process.env.IYAGI_TEST_DAEMON = optIn!;
    for (const { child } of children) child.kill();
    await Promise.all(children.map(item => item.closed));
    await rm(root, { recursive: true, force: true });
  }
});
