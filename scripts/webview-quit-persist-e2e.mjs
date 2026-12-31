// Real-app check: what the app writes while it quits is still there when it is started again.
//
// Drives the `webdriver-e2e` build of the app through its own quit flow: quit request → quit
// dialog → "remember" → "keep terminals". The last writes of that flow (a marker stored with the
// confirming click, the remembered choice, a tab switch the save batch still held) must survive the relaunch,
// and the quit must have given unsent drafts their save time before it let the app exit.
// IYAGI_E2E_QUIT_PATH picks who asks for the quit:
//   palette       the page (default): the command palette entry, same function as Cmd+Q and the app menu
//   window-close  the shell: a window close request, handled like the title-bar close button
//   tray          the shell: the tray menu's quit item, activated over D-Bus as a desktop panel does
//                 (Linux only; needs gdbus and a session bus, e.g. dbus-run-session)
//   terminate     macOS itself, as the Dock menu and a logout do: no dialog, the shell has the page save first.
//                 The Dock cannot be driven without the screen: this build takes a page event for it (macOS only)
// Unix only (HOME and XDG folders, pgrep). Binaries are built here unless IYAGI_E2E_APP_BINARY (built with
// the TAURI_CONFIG set below, devUrl = http://127.0.0.1:$IYAGI_E2E_VITE_PORT) and IYAGI_E2E_DAEMON_BINARY
// name them. A dev server that already answers on that port is used as it is.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const markerKey = "iyagi.e2e.quit-persist";
const draftWaitKey = "iyagi.e2e.quit-persist.draft-wait";
const quitPath = process.env.IYAGI_E2E_QUIT_PATH ?? "palette";
const children = new Set();
const logFds = [];
let sessionId;
let driverBase;
let daemon;
let work;
let artifactDir;
let succeeded = false;

function builtExecutable(args, name) {
  const stdout = execFileSync("cargo", [...args, "--message-format=json-render-diagnostics"], {
    cwd: root, env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024,
  });
  const artifact = stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    .find(event => event.reason === "compiler-artifact" && event.target?.name === name && event.executable);
  if (!artifact) throw new Error(`Cargo did not produce ${name}`);
  return artifact.executable;
}

function launch(command, args, options) {
  const child = spawn(command, args, { cwd: root, ...options });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

function logFile(name) {
  const fd = openSync(join(work, name), "a");
  logFds.push(fd);
  return fd;
}

// Terminals are not killed with their daemon: end whatever a failed run left under it.
function descendants(pid) {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean)
      .flatMap(child => [...descendants(child), Number(child)]);
  } catch {
    return [];
  }
}

function killChildren() {
  if (daemon?.pid) for (const pid of descendants(daemon.pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let value;
  try { value = text ? JSON.parse(text) : {}; } catch { value = { raw: text }; }
  if (!response.ok || value.value?.error) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(value)}`);
  return value.value;
}

function execute(script, args = []) {
  return request("POST", `/session/${sessionId}/execute/sync`, { script, args });
}

// The driver's execute is synchronous: start the promise, then poll for what it left behind.
// A failure is kept as `reason`: an `error` field in an answer is the driver's own error.
async function settled(expression, args, description) {
  await execute(`window.__iyagiE2e = { pending: true };
    try {
      Promise.resolve(${expression}).then(
        value => { window.__iyagiE2e = { ok: true, value }; },
        error => { window.__iyagiE2e = { ok: false, reason: String(error) }; },
      );
    } catch (error) {
      window.__iyagiE2e = { ok: false, reason: String(error) };
    }
    return true;`, args);
  const result = await waitFor(() => execute("return window.__iyagiE2e && !window.__iyagiE2e.pending ? window.__iyagiE2e : null;"),
    description, 60_000);
  if (!result.ok) throw new Error(`${description}: ${result.reason}`);
  return result.value;
}

const invoke = (command, args = {}) =>
  settled("window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1])", [command, args], `${command} IPC`);
const rpc = (method, params = {}) => invoke("bridge_rpc", { id: crypto.randomUUID(), method, params });
const exists = selector => execute("return Boolean(document.querySelector(arguments[0]));", [selector]);
const click = selector => execute(`const element = document.querySelector(arguments[0]);
  if (!element || element.disabled) return false;
  element.click();
  return true;`, [selector]);
const layout = () => execute(`const tabs = [...document.querySelectorAll('[role="tab"][data-tab-id]')];
  return { tabs: tabs.map(tab => tab.dataset.tabId), active: tabs.find(tab => tab.getAttribute("aria-selected") === "true")?.dataset.tabId ?? null };`);
const runningTerminals = async () => (await rpc("system.snapshot")).workloads.filter(item => item.state === "RUNNING");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function startApp(appBinary, env) {
  const port = await freePort();
  const app = launch(appBinary, [], { env: { ...env, TAURI_WEBDRIVER_PORT: String(port) }, stdio: ["ignore", logFile("app.log"), logFds.at(-1)] });
  const exited = new Promise(done => app.once("exit", (code, signal) => done({ code, signal, at: Date.now() })));
  driverBase = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${driverBase}/status`)).ok, "WebDriver readiness", 60_000);
  sessionId = (await request("POST", "/session", { capabilities: { alwaysMatch: {} } })).sessionId;
  await waitFor(() => exists('.shell-picker, [role="tab"][data-tab-id]'), "application window", 60_000);
  await waitFor(async () => {
    const status = await invoke("bridge_connection_status");
    return status.control_alive && status.data_alive;
  }, "control and data connections", 180_000);
  // An object, so that awaiting the start does not wait for the exit.
  return { exited };
}

// A window that is not on screen gets no animation frames, and a terminal waits for one before it starts.
const keepFrames = () => execute(`if (document.visibilityState === "hidden") {
    window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 16);
  }
  return true;`);

// The first start asks which shell to use: take the first one offered. After that the toolbar starts the saved one.
async function openTerminal(count) {
  await keepFrames();
  let asked = false;
  let chosen = false;
  await waitFor(async () => {
    if ((await runningTerminals()).length >= count) return true;
    if (!chosen && await click(".shell-select-item")) chosen = true;
    else if (!chosen && !asked) asked = await click(".shell-picker > button.primary");
    return false;
  }, `terminal ${count} running`, 60_000);
}

const gdbus = (...args) => execFileSync("gdbus", args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });

// Each way ends in the same quit dialog. The two shell ways get there through `app.exit` → `ExitRequested` →
// `iyagi://quit-requested` (src-tauri/src/quit.rs); the page way opens the dialog itself.
const askToQuit = {
  async palette() {
    await click('[data-testid="command-palette-button"]');
    await waitFor(() => exists("#palette-listbox"), "command palette");
    assert(await settled(`import("/src/i18n/core.ts").then(({ t }) => {
        const entry = [...document.querySelectorAll("#palette-listbox [role=option] button")]
          .find(button => button.firstChild?.textContent === t("palette.quit"));
        entry?.click();
        return Boolean(entry);
      })`, [], "quit entry of the palette"), "the command palette has no quit entry");
  },
  // Tauri's close request runs the handler the title-bar close button runs (`on_close_requested` in
  // tauri-runtime-wry). The product capability does not allow it: TAURI_CONFIG below adds it to this build only.
  "window-close": () => invoke("plugin:window|close", { label: "main" }),
  // The indicator library exports the tray menu on the session bus, and a panel activates an item with the
  // menu's `Event` call. macOS and Windows have no such interface: there the item needs a click on the real screen.
  async tray() {
    assert(process.platform === "linux", "the tray menu can be activated without a screen only on Linux");
    const menu = await waitFor(() => {
      const names = gdbus("call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus",
        "--method", "org.freedesktop.DBus.ListNames").match(/:\d+\.\d+/g) ?? [];
      for (const name of names) {
        let tree = "";
        try { tree = gdbus("introspect", "--session", "--dest", name, "--object-path", "/", "--recurse"); } catch { continue; }
        let path;
        for (const line of tree.split("\n")) {
          path = line.match(/^\s*node (\S+) \{/)?.[1] ?? path;
          if (/^\s*interface com\.canonical\.dbusmenu \{/.test(line)) return { name, path };
        }
      }
      return null;
    }, "tray menu on the session bus");
    const call = (method, ...args) => gdbus("call", "--session", "--dest", menu.name, "--object-path", menu.path,
      "--method", `com.canonical.dbusmenu.${method}`, ...args);
    const items = call("GetLayout", "0", "1", "['label']");
    // src-tauri/src/lib.rs labels the item "종료 · Quit".
    const id = items.match(/\((\d+), \{[^{}]*'label': <'[^']*Quit'>/)?.[1];
    assert(id, `the tray menu has no quit item: ${items.trim()}`);
    call("Event", id, "clicked", "<int32 0>", "0");
  },
};

async function cleanup() {
  if (sessionId && driverBase) {
    try { await request("DELETE", `/session/${sessionId}`); } catch {}
  }
  killChildren();
  for (const fd of logFds.splice(0)) {
    try { closeSync(fd); } catch {}
  }
  if (!work) return;
  if (artifactDir) {
    for (const name of ["app.log", "daemon.log", "vite.log"]) {
      if (existsSync(join(work, name))) await copyFile(join(work, name), join(artifactDir, name));
    }
  }
  if (succeeded) await rm(work, { recursive: true, force: true });
}

process.once("SIGINT", () => { killChildren(); process.exit(130); });
process.once("SIGTERM", () => { killChildren(); process.exit(143); });

try {
  // A quit that macOS starts asks nothing (src-tauri/src/quit/terminate.rs).
  const systemQuit = quitPath === "terminate";
  assert(systemQuit || askToQuit[quitPath],
    `IYAGI_E2E_QUIT_PATH is ${JSON.stringify(quitPath)}: use ${Object.keys(askToQuit).join(", ")}, terminate`);
  assert(!systemQuit || process.platform === "darwin", "terminate is the macOS system quit");
  const vitePort = Number(process.env.IYAGI_E2E_VITE_PORT ?? 1420);
  const viteUrl = `http://127.0.0.1:${vitePort}`;
  process.env.TAURI_CONFIG = JSON.stringify({
    identifier: "ai.iyagi.term.quit-persist-e2e", productName: "IYAGI Quit E2E", build: { devUrl: viteUrl },
    // The product capability as it is, plus the close request of the "window-close" path.
    app: { security: { capabilities: ["default",
      { identifier: "quit-e2e-window-close", windows: ["main"], permissions: ["core:window:allow-close"] }] } },
  });
  const appBinary = process.env.IYAGI_E2E_APP_BINARY ??
    builtExecutable(["build", "--locked", "-p", "iyagi-app", "--features", "webdriver-e2e"], "iyagi-app");
  const daemonBinary = process.env.IYAGI_E2E_DAEMON_BINARY ??
    builtExecutable(["build", "--locked", "-p", "iyagi-termd"], "iyagi-termd");

  work = await mkdtemp(join(tmpdir(), "iyagi-webview-quit-persist-e2e-"));
  artifactDir = process.env.IYAGI_E2E_ARTIFACT_DIR ? resolve(process.env.IYAGI_E2E_ARTIFACT_DIR) : undefined;
  if (artifactDir) await mkdir(artifactDir, { recursive: true });
  const dataDir = join(work, "xdg", "Iyagi");
  const homeDir = join(work, "home");
  await mkdir(dataDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  // The app, the daemon and its shells see only this run's folders: a developer shell carries IYAGI_*
  // variables that point at the real data folder, and macOS keeps WebView storage under CFFIXED_USER_HOME.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("IYAGI_") && key !== "TAURI_CONFIG")),
    HOME: homeDir, CFFIXED_USER_HOME: homeDir, XDG_DATA_HOME: join(work, "xdg"), IYAGI_TERMD_PATH: daemonBinary, HISTFILE: "/dev/null",
  };

  daemon = launch(daemonBinary, ["--data-dir", dataDir, "--no-idle-exit"], { env, stdio: ["ignore", logFile("daemon.log"), logFds.at(-1)] });
  await waitFor(() => existsSync(join(dataDir, "runtime", "endpoint")) && existsSync(join(dataDir, "runtime", "token")),
    "daemon readiness", 60_000);
  const viteAnswers = async () => (await fetch(viteUrl)).ok;
  if (!(await viteAnswers().catch(() => false))) {
    launch(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort"],
      { env: process.env, stdio: ["ignore", logFile("vite.log"), logFds.at(-1)] });
  }
  await waitFor(viteAnswers, "Vite readiness");

  // First start: three terminals in three tabs, then the first tab is made active again.
  let app = await startApp(appBinary, env);
  for (const count of [1, 2, 3]) {
    if (count > 1) await click(".tab-add");
    await openTerminal(count);
  }
  const opened = await waitFor(async () => {
    const now = await layout();
    return now.tabs.length === 3 ? now : null;
  }, "three tabs");
  await click(`[role="tab"][data-tab-id="${opened.tabs[0]}"]`);
  await waitFor(async () => (await layout()).active === opened.tabs[0], "first tab active");
  const shellSyncsStorage = (await invoke("app_quit_ack")) === true;
  // The quit waits (bounded) for unsent drafts to be stored. No draft is stored here: the draft store keeps its
  // key in IndexedDB, WebKit wraps such a key with one from the keychain, and this run's empty home has none
  // (macOS then asks on the screen and the page blocks). The app's own draft store (the dev server serves one
  // module per URL) leaves a mark when the quit asks it instead.
  await settled(`(key => import("/src/features/summary/draftStore.ts").then(({ useDraftStore }) => {
      const flush = useDraftStore.flush;
      useDraftStore.flush = limit => { localStorage.setItem(key, String(limit)); return flush(limit); };
      return true;
    }))(arguments[0])`, [draftWaitKey], "draft store");

  if (!systemQuit) {
    // The app's own quit flow, as a user drives it.
    await askToQuit[quitPath]();
    await waitFor(() => exists(".quit-dialog"), `quit dialog after the ${quitPath} request`);
    await click("#quit-remember");
    await waitFor(() => execute('return document.querySelector("#quit-remember").checked;'), "remember checked");
  }
  // The webdriver-e2e build turns this page event into the `terminate:` the Dock menu sends.
  const lastStep = systemQuit
    ? 'window.__TAURI_INTERNALS__.invoke("plugin:event|emit", { event: "iyagi://e2e-terminate", payload: null });'
    : 'document.querySelector(".quit-choice:not(.quit-choice-danger)").click();';
  const marker = crypto.randomUUID();
  const confirmedAt = Date.now();
  try {
    // One task, nothing in between: a layout change the app's save batch still holds, the marker, the choice.
    // Of two changes within its interval (WORKSPACE_SAVE_INTERVAL_MS) the batch has written the first at most:
    // the switch to the last tab is only in memory, and only the exit can write it. In the app such a change
    // is a terminal's new title or folder.
    await execute(`const tab = id => document.querySelector('[role="tab"][data-tab-id="' + id + '"]');
      tab(arguments[2]).click();
      tab(arguments[3]).click();
      localStorage.setItem(arguments[0], arguments[1]);
      ${lastStep}
      return true;`, [markerKey, marker, opened.tabs[1], opened.tabs[2]]);
  } catch {
    // The app may already be gone when the driver would answer.
  }
  const quit = await Promise.race([app.exited, sleep(30_000).then(() => null)]);
  if (!quit) {
    const shown = await execute('return document.querySelector(".quit-dialog")?.innerText ?? null;').catch(() => null);
    throw new Error(`the app did not exit after the ${systemQuit ? "terminate request" : "quit was confirmed"} (dialog: ${JSON.stringify(shown)})`);
  }
  assert(quit.code === 0, `the app exited with ${quit.code ?? quit.signal}`);
  sessionId = undefined;

  // Second start: everything comes from disk.
  app = await startApp(appBinary, env);
  const restored = await waitFor(async () => {
    const now = await layout();
    return now.tabs.length > 0 ? now : null;
  }, "restored tabs");
  const stored = await execute("return localStorage.getItem(arguments[0]);", [markerKey]);
  const quitBehavior = await settled('import("/src/store/preferences.ts").then(({ usePreferences }) => usePreferences.getState().quitBehavior)',
    [], "stored quit choice");
  const draftWait = await execute("return localStorage.getItem(arguments[0]);", [draftWaitKey]);
  const kept = await runningTerminals();
  for (const item of kept) await rpc("workload.cancel", { request_id: crypto.randomUUID(), workload_id: item.workload_id, force: true });

  const lost = [];
  if (stored !== marker) lost.push(`marker stored with the confirming click (now ${JSON.stringify(stored)})`);
  // Nothing was asked on a system quit, so nothing was remembered.
  const choice = systemQuit ? "ask" : "keep";
  if (quitBehavior !== choice) lost.push(`quit choice (${JSON.stringify(quitBehavior)} instead of ${JSON.stringify(choice)})`);
  if (JSON.stringify(restored.tabs) !== JSON.stringify(opened.tabs)) {
    lost.push(`tabs (${JSON.stringify(opened.tabs)} became ${JSON.stringify(restored.tabs)})`);
  } else if (restored.active !== opened.tabs[2]) {
    lost.push(`switch to the last tab (active is ${restored.active === opened.tabs[0] ? "the first" : "the second"} tab)`);
  }
  assert(lost.length === 0, `not kept across the relaunch: ${lost.join("; ")}`);
  assert(kept.length === 3, `${kept.length} terminals were still running after "keep terminals"`);
  // The quit's own limit for that wait (useDraftStore.flush(1_000) in sessionController.ts).
  assert(draftWait === "1000", `the quit did not wait for unsent drafts before the exit (mark: ${JSON.stringify(draftWait)})`);

  const result = {
    ok: true,
    platform: process.platform,
    quitPath,
    shellSyncsStorage,
    exitAfterConfirmMs: quit.at - confirmedAt,
    draftSaveWaitMs: Number(draftWait),
    afterRelaunch: { marker: true, quitBehavior, tabs: restored.tabs.length, lastTabActive: true, terminalsKept: kept.length },
  };
  if (artifactDir) await writeFile(join(artifactDir, "result.json"), JSON.stringify(result, null, 2) + "\n");
  succeeded = true;
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.stack ?? error);
  if (sessionId) {
    try {
      console.error("page", JSON.stringify(await execute(`return {
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map(dialog => dialog.innerText.slice(0, 300)),
        tabs: document.querySelectorAll('[role="tab"][data-tab-id]').length,
        text: document.body.innerText.slice(0, 600),
      };`)));
    } catch {
      // The app is gone: nothing to show.
    }
  }
  if (work) console.error(`E2E work folder: ${work}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
