import { execFile } from "node:child_process";
import type { FullConfig } from "@playwright/test";
import { pinDaemon } from "./daemonRpc";
import warmUp from "../mission-ui/globalSetup";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function buildDaemon(target: string) {
  // Cargo 1.91+에서 중간 캐시만 공유한다. 다른 빌드가 바꾸는 target/debug는 읽지 않는다.
  const cache = process.env.CARGO_BUILD_BUILD_DIR ??
    resolve(root, process.env.CARGO_TARGET_DIR ?? process.env.CARGO_BUILD_TARGET_DIR ?? "target");
  const { stdout, stderr } = await promisify(execFile)("cargo", [
    "build", "--locked", "--jobs=1", "-p", "iyagi-termd", "--bin", "iyagi-termd",
    "--target-dir", target, "--message-format=json-render-diagnostics",
  ], { cwd: root, env: { ...process.env, CARGO_BUILD_BUILD_DIR: cache }, maxBuffer: 16 * 1024 * 1024 });
  process.stderr.write(stderr);
  const artifacts = stdout.trim().split("\n").map(line => JSON.parse(line)).filter(event =>
    event.reason === "compiler-artifact" && event.target?.name === "iyagi-termd" &&
    event.target.kind.includes("bin") && event.executable);
  if (artifacts.length !== 1) throw new Error("Expected one iyagi-termd executable from Cargo");
  const executable = await realpath(artifacts[0].executable);
  const path = relative(target, executable);
  if (isAbsolute(path) || path.startsWith(".." + sep)) throw new Error("Daemon artifact outside isolated target");
  return executable;
}

export default async function setup(config: FullConfig) {
  // 이 스위트의 개발 서버는 실행마다 새로 떠서, 첫 화면의 모듈을 처음 변환하는 시간이 첫 시험에 얹힌다 — 미션 스위트처럼 시험 한도 밖에서 한 번 데운다.
  await warmUp(config);
  // 기존 환경변수는 실제 데몬 시험을 켜는 용도로만 쓴다. 전달된 경로로 대체 실행하지 않는다.
  if (!process.env.IYAGI_TEST_DAEMON) return;
  const dir = await realpath(await mkdtemp(join(tmpdir(), "iyagi-e2e-bin-")));
  const cleanup = async () => {
    delete process.env.IYAGI_DAEMON_SNAPSHOT;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const executable = await buildDaemon(join(dir, "cargo"));
    process.env.IYAGI_DAEMON_SNAPSHOT = pinDaemon(executable, dir);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
