import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

// Cargo 출력은 deps의 하드 링크일 수 있다. 원본 inode에 chmod하지 않는다.
export function pinDaemon(source: string, dir: string) {
  const binary = join(dir, process.platform === "win32" ? "iyagi-termd.exe" : "iyagi-termd");
  copyFileSync(source, binary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  chmodSync(binary, 0o500);
  return binary;
}

// IYAGI_TEST_DAEMON=1 enables real-daemon tests. Only the runner's private
// Cargo snapshot can be launched. Restarts retain the test's data directory.
export function startTestDaemon(dir: string) {
  const snapshot = process.env.IYAGI_DAEMON_SNAPSHOT;
  if (!snapshot) throw new Error("Missing test daemon build. Use playwright.terminal.config.ts");
  const binDir = mkdtempSync(join(dirname(snapshot), "process-"));
  const binary = pinDaemon(snapshot, binDir);
  const child = spawn(binary, ["--data-dir", dir], { stdio: "ignore" });
  child.once("close", () => rmSync(binDir, { recursive: true, force: true }));
  return child;
}

// Only Node sees the isolated daemon's credentials. Each request gets a control connection.
export async function rpc(dir: string, method: string, params: unknown, options?: {
  beforeSend?: () => Promise<void>;
  followUp?: (result: any) => { method: string; params: unknown };
}) {
  const runtime = (name: string) => readFile(join(dir, "runtime", name), "utf8").then(s => s.trim());
  const token = await runtime("token");
  const socket = createConnection(await runtime("endpoint"));
  socket.setTimeout(5000, () => socket.destroy(new Error("daemon timeout")));
  const send = (id: string, method: string, params: unknown) => {
    const body = Buffer.from(JSON.stringify({ v: 1, id, method, params }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    socket.write(Buffer.concat([header, body]));
  };
  try {
    send("hello", "hello", { client_id: randomUUID(), token, role: "control" });
    let pending = Buffer.alloc(0);
    for await (const chunk of socket) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE()) {
        const end = 4 + pending.readUInt32LE();
        const frame = JSON.parse(pending.subarray(4, end).toString());
        pending = pending.subarray(end);
        if (frame.id === "request" && options?.followUp && !frame.error) {
          // session.input must use the same control connection as session.attach.
          const next = options.followUp(frame.result);
          send("follow-up", next.method, next.params);
          continue;
        }
        if (frame.id === "request" || frame.id === "follow-up") return frame;
        if (frame.id === "hello") {
          if (frame.error) throw new Error("daemon hello failed");
          if (options?.beforeSend) await options.beforeSend();
          send("request", method, params);
        }
      }
    }
    throw new Error("daemon closed the connection");
  } finally {
    socket.destroy();
  }
}
