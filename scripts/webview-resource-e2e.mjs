import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const GiB = 1024 ** 3;
const combinedChoice = "__auto_gpu_cpu_memory_journal_v1__";
const elementKey = "element-6066-11e4-a52e-4f735466cecf";
const children = new Set();
const logFds = [];
let sessionId;
let driverBase;
let work;
let artifactDir;
let succeeded = false;

function runCargo(args) {
  const stdout = execFileSync("cargo", args, {
    cwd: root,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function executable(events, name) {
  const artifact = events.find(event => event.reason === "compiler-artifact" &&
    event.target?.name === name && event.executable);
  if (!artifact) throw new Error(`Cargo did not produce ${name}`);
  return artifact.executable;
}

function launch(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, ...options });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

function killChildren() {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function logFile(path) {
  const fd = openSync(path, "a");
  logFds.push(fd);
  return fd;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(check, description, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out: ${description}${lastError ? ` (${lastError.message})` : ""}`);
}

async function request(method, path, body) {
  const response = await fetch(`${driverBase}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let value;
  try { value = text ? JSON.parse(text) : {}; } catch { value = { raw: text }; }
  if (!response.ok || value.value?.error) {
    throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value)}`);
  }
  return value.value;
}

function execute(script, args = []) {
  return request("POST", `/session/${sessionId}/execute/sync`, { script, args });
}

async function invoke(command, args = {}) {
  await execute(`window.__iyagiE2eRpc = { pending: true };
    try {
      window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(
        value => { window.__iyagiE2eRpc = { ok: true, value }; },
        error => { window.__iyagiE2eRpc = { ok: false, error: String(error) }; },
      );
    } catch (error) {
      window.__iyagiE2eRpc = { ok: false, error: String(error) };
    }
    return true;`, [command, args]);
  const result = await waitFor(() => execute("return window.__iyagiE2eRpc && !window.__iyagiE2eRpc.pending ? window.__iyagiE2eRpc : null;"),
    `${command} WebView IPC result`, 60_000);
  if (!result?.ok) throw new Error(`${command}: ${JSON.stringify(result)}`);
  return result.value;
}

function rpc(method, params = {}) {
  return invoke("bridge_rpc", { id: crypto.randomUUID(), method, params });
}

async function find(selector) {
  const result = await request("POST", `/session/${sessionId}/element`, {
    using: "css selector", value: selector,
  });
  return result[elementKey];
}

async function click(selector) {
  const element = await find(selector);
  await request("POST", `/session/${sessionId}/element/${element}/click`, {});
}

async function hostInfo() {
  return rpc("host.info");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function placementSummary(info) {
  return {
    reservation: info.reservation_placement_v1,
    disk: info.journal_disk_placement_v1,
    gpu: info.gpu_placement_v1,
  };
}

async function cleanup() {
  if (sessionId && driverBase) {
    try { await request("DELETE", `/session/${sessionId}`); } catch {}
  }
  killChildren();
  for (const fd of logFds.splice(0)) {
    try { closeSync(fd); } catch {}
  }
  if (work) {
    if (succeeded && !artifactDir) await rm(work, { recursive: true, force: true });
    else if (artifactDir) {
      await mkdir(artifactDir, { recursive: true });
      for (const name of ["app.log", "fixture.log", "vite.log"]) {
        if (existsSync(join(work, name))) await copyFile(join(work, name), join(artifactDir, name));
      }
      if (!succeeded) await writeFile(join(artifactDir, "work-dir.txt"), work);
    }
  }
}

process.once("SIGINT", () => { killChildren(); process.exit(130); });
process.once("SIGTERM", () => { killChildren(); process.exit(143); });

try {
  const vitePort = Number(process.env.IYAGI_E2E_VITE_PORT ?? 1420);
  const webdriverPort = await freePort();
  const testConfig = JSON.stringify({
    identifier: "ai.iyagi.term.resource-e2e",
    productName: "IYAGI Resource E2E",
    build: { devUrl: `http://127.0.0.1:${vitePort}` },
  });
  process.env.TAURI_CONFIG = testConfig;

  const appBinary = process.env.IYAGI_E2E_APP_BINARY ?? (() => {
    const events = runCargo([
      "build", "--locked", "-p", "iyagi-app", "--features", "webdriver-e2e",
      "--message-format=json-render-diagnostics",
    ]);
    return executable(events, "iyagi-app");
  })();
  const fixtureBinary = process.env.IYAGI_PLACEMENT_TEST_BINARY ?? (() => {
    const events = runCargo([
      "test", "--locked", "-p", "iyagi-termd", "--test", "atomic_shell_placement",
      "--no-run", "--message-format=json-render-diagnostics",
    ]);
    return executable(events, "atomic_shell_placement");
  })();

  work = await mkdtemp(join(tmpdir(), "iyagi-webview-resource-e2e-"));
  artifactDir = process.env.IYAGI_E2E_ARTIFACT_DIR ? resolve(process.env.IYAGI_E2E_ARTIFACT_DIR) : undefined;
  if (artifactDir) await mkdir(artifactDir, { recursive: true });
  const dataDir = join(work, "xdg", "Iyagi");
  const homeDir = join(work, "home");
  await mkdir(dataDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(dataDir, "fixed-memory"), `${64 * GiB} ${48 * GiB}`);
  await writeFile(join(dataDir, "fixed-cpu"), "8 1");
  await writeFile(join(dataDir, "mock-gpu"), "");
  const configPath = join(dataDir, "test-config.json");
  await writeFile(configPath, JSON.stringify({
    timing_ms: { data_token_ttl: 120_000 },
    admission: {
      host_reserve_min_bytes: 1,
      host_reserve_percent: 0,
      managed_budget_percent: 100,
      critical_available_percent: 0,
      critical_available_bytes: 0,
      warning_available_percent: 0,
      recovery_available_percent: 0,
    },
  }));
  const marker = join(work, "gpu-binding.txt");
  const appLog = logFile(join(work, "app.log"));
  const fixtureLog = logFile(join(work, "fixture.log"));
  const viteLog = logFile(join(work, "vite.log"));

  launch(fixtureBinary, ["--exact", "placement_fixture_daemon", "--ignored", "--nocapture"], {
    env: {
      ...process.env,
      IYAGI_PLACEMENT_FIXTURE_DIR: dataDir,
      IYAGI_TEST_CONFIG: configPath,
      HISTFILE: "/dev/null",
    },
    stdio: ["ignore", fixtureLog, fixtureLog],
  });
  await waitFor(() => existsSync(join(dataDir, "runtime", "endpoint")) &&
    existsSync(join(dataDir, "runtime", "token")), "fixture daemon readiness", 60_000);

  launch(process.execPath, [
    join(root, "node_modules", "vite", "bin", "vite.js"),
    "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort",
  ], { env: process.env, stdio: ["ignore", viteLog, viteLog] });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${vitePort}`)).ok, "Vite readiness");

  launch(appBinary, [], {
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_DATA_HOME: join(work, "xdg"),
      TAURI_WEBDRIVER_PORT: String(webdriverPort),
      HISTFILE: "/dev/null",
    },
    stdio: ["ignore", appLog, appLog],
  });
  driverBase = `http://127.0.0.1:${webdriverPort}`;
  await waitFor(async () => (await fetch(`${driverBase}/status`)).ok, "WebDriver readiness", 60_000);
  const created = await request("POST", "/session", { capabilities: { alwaysMatch: {} } });
  sessionId = created.sessionId;
  await waitFor(() => find(".shell-picker .host-select"), "application shell picker", 60_000);
  await invoke("plugin:window|show", { label: "main" });
  await invoke("plugin:window|set_focus", { label: "main" });
  await request("POST", `/session/${sessionId}/window/maximize`, {});
  await execute("localStorage.clear(); window.__iyagiBeforeReload = true; return true;");
  await request("POST", `/session/${sessionId}/refresh`, {});
  await waitFor(() => execute(`return window.__iyagiBeforeReload === undefined &&
    Boolean(document.querySelector(".shell-picker .host-select"));`), "application reload", 60_000);
  await invoke("plugin:window|show", { label: "main" });
  await invoke("plugin:window|set_focus", { label: "main" });
  await execute(`if (document.visibilityState === "hidden") {
    window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 16);
  }
  return document.visibilityState;`);

  await waitFor(async () => {
    const status = await invoke("bridge_connection_status");
    return status.control_alive && status.data_alive ? status : null;
  }, "control and data connections", 180_000);
  const before = await waitFor(async () => {
    const info = await hostInfo();
    return info.journal_disk_placement_v1 && info.gpu_placement_v1 ? info : null;
  }, "initial host resources");
  assert(before.reservation_placement_v1.reservation_bytes === "0", "initial memory reservation is not zero");
  assert(before.reservation_placement_v1.cpu_slots === 0, "initial CPU reservation is not zero");
  assert(before.reservation_placement_v1.active === 0, "initial active reservation is not zero");
  assert(before.journal_disk_placement_v1.available_bytes === String(8 * GiB), "unexpected initial journal capacity");
  assert(before.gpu_placement_v1.available === 1, "initial GPU is unavailable");
  await sleep(2_000);

  await execute(`window.__iyagiE2eRaf = 0;
    requestAnimationFrame(() => { window.__iyagiE2eRaf += 1; });
    return true;`);
  await execute(`const select = document.querySelector(".shell-picker .host-select");
    select.value = arguments[0];
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.value;`, [combinedChoice]);
  await click(".shell-picker > button.primary");
  await waitFor(() => execute(`return Boolean(document.querySelector(".shell-select-item") ||
    document.querySelector(".terminal-pane .xterm textarea"));`), "shell selection or reserved terminal", 10_000);
  if (await execute("return Boolean(document.querySelector('.shell-select-item'));")) {
    await click(".shell-select-item");
  }

  const running = await waitFor(async () => {
    const info = await hostInfo();
    return info.reservation_placement_v1.active === 1 ? info : null;
  }, "multi-resource admission");
  assert(running.reservation_placement_v1.reservation_bytes === String(4 * GiB), "memory reservation mismatch");
  assert(running.reservation_placement_v1.cpu_slots === 2, "CPU reservation mismatch");
  assert(running.journal_disk_placement_v1.available_bytes === String(7 * GiB), "journal reservation mismatch");
  assert(running.gpu_placement_v1.total === 1 && running.gpu_placement_v1.available === 0, "GPU reservation mismatch");

  const snapshot = await rpc("system.snapshot");
  const workload = snapshot.workloads.find(item => item.state === "RUNNING" && item.cpu_slots === 2 &&
    item.reservation_bytes === String(4 * GiB));
  assert(workload, "running reserved workload is absent from system.snapshot");
  await waitFor(() => find(".terminal-pane.focused .xterm textarea"), "reserved terminal");
  const viewId = crypto.randomUUID();
  const attached = await rpc("session.attach", {
    session_id: workload.session_id, view_id: viewId, access: "reader", client_label: "webview-resource-e2e",
  });
  assert(attached.owner_view_id, "the application terminal has no input owner");
  const takeover = await rpc("session.take_control", {
    session_id: workload.session_id, view_id: viewId, expected_owner: attached.owner_view_id,
  });
  await rpc("session.input", {
    session_id: workload.session_id,
    epoch: takeover.epoch,
    input_id: crypto.randomUUID(),
    data_b64: Buffer.from(`printf '%s' "$CUDA_VISIBLE_DEVICES" > '${marker}'\n`).toString("base64"),
  });
  await waitFor(async () => existsSync(marker) && (await readFile(marker, "utf8")) === "mock-gpu-0",
    "child CUDA_VISIBLE_DEVICES", 15_000);

  const screenshot = await request("GET", `/session/${sessionId}/screenshot`);
  const screenshotPath = join(artifactDir ?? work, "webview-resource-e2e.png");
  await writeFile(screenshotPath, Buffer.from(screenshot, "base64"));

  await click(".tab.active .tab-close");
  await waitFor(() => execute("return Boolean(document.querySelector('.close-panes-dialog .danger'));"),
    "termination confirmation");
  await execute("document.querySelector('.close-panes-dialog .danger').click(); return true;");

  const released = await waitFor(async () => {
    const info = await hostInfo();
    const reservation = info.reservation_placement_v1;
    return reservation.reservation_bytes === "0" && reservation.cpu_slots === 0 && reservation.active === 0 &&
      info.journal_disk_placement_v1.available_bytes === String(8 * GiB) &&
      info.gpu_placement_v1.available === 1 ? info : null;
  }, "complete resource release", 30_000);
  const cancelled = await rpc("system.snapshot");
  const cancelledWorkload = cancelled.workloads.find(item => item.workload_id === workload.workload_id);
  assert(cancelledWorkload?.state === "CANCELLED", "reserved workload did not reach CANCELLED");

  const result = {
    ok: true,
    choice: combinedChoice,
    workloadId: workload.workload_id,
    childCudaVisibleDevices: "mock-gpu-0",
    before: placementSummary(before),
    running: placementSummary(running),
    released: placementSummary(released),
    screenshot: artifactDir ? screenshotPath : undefined,
  };
  if (artifactDir) await writeFile(join(artifactDir, "result.json"), JSON.stringify(result, null, 2) + "\n");
  succeeded = true;
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.stack ?? error);
  if (sessionId) {
    try {
      console.error("shell picker", await execute("return document.querySelector('.shell-picker')?.innerText || null;"));
      console.error("animation", JSON.stringify(await execute("return { raf: window.__iyagiE2eRaf, visibility: document.visibilityState, hasFocus: document.hasFocus() };")));
      console.error("snapshot", JSON.stringify(await rpc("system.snapshot")));
      const screenshot = await request("GET", `/session/${sessionId}/screenshot`);
      await writeFile(join(artifactDir ?? work, "failure.png"), Buffer.from(screenshot, "base64"));
    } catch (diagnosticError) {
      console.error("diagnostics", diagnosticError);
    }
  }
  if (work) console.error(`E2E artifacts: ${artifactDir ?? work}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
