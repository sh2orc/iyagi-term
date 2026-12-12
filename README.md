# IYAGI Terminal

**Your Interface to AGI** — Talk to AI. Build with AGI.

English | **[한국어](README_KR.md)** · [Download](#download) · [Release notes](RELEASE.md) ·
[How AI missions work](docs/orchestration/USER_GUIDE.md)

<img src="iyagi.png" alt="IYAGI" width="400">

IYAGI Terminal is a desktop terminal that runs the AI coding CLIs you already use — **Claude
Code, Codex, OpenCode** — exactly as they are, and governs the machine resources they consume.

Model choice, LLM calls and conversations stay with each CLI. IYAGI owns everything underneath:
the PTYs, process groups, admission control, CPU/memory pressure and the sessions themselves,
through a user-privileged Rust daemon (`iyagi-termd`) that outlives the window. It is built on
Tauri 2 + React + xterm.js.

<p align="center">
  <a href="docs/media/iyagi-term-intro.mp4">
    <img src="docs/media/iyagi-term-intro.webp" alt="IYAGI Term in 30 seconds: existing AI coding CLIs, admission control, resource guard, and sessions that outlive the window" width="800">
  </a>
  <br>
  <sub>30-second intro · <a href="docs/media/iyagi-term-intro.mp4">MP4, 1080p</a></sub>
</p>

## Download

Installers are published as **[GitHub Releases](https://github.com/sh2orc/iyagi-term/releases)**.

**Latest: [0.1.30](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.30)** (2026-12-12) —
Auto Input rules show a draft for you to send instead of typing it, terminals on other computers
open next to local ones, an AI summary panel reports on the terminals you choose, and Claude Code
can run on a MiniMax M Plan. macOS only; Windows stays on
[v0.1.29](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.29).
What changed in every version: [RELEASE.md](RELEASE.md).

<p align="center">
  <a href="https://github.com/sh2orc/iyagi-term/releases/latest">
    <img src="https://img.shields.io/badge/Download-macOS%20%C2%B7%20Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download IYAGI Terminal for macOS (Apple Silicon)">
  </a>
  <a href="https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.29">
    <img src="https://img.shields.io/badge/Download-Windows%20%C2%B7%20x64-0078D4?style=for-the-badge" alt="Download IYAGI Terminal for Windows (x64)">
  </a>
</p>

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.30_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.30/IYAGI.Term_0.1.30_aarch64.dmg) | 27 MB | `58c41bd940321073854331dadd4f8c3ec17793fa62f4a1c05d7c2fdf2383e948` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.29_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64-setup.exe) | 12 MB | `fafc8e0c2c2fc396d9a79dc3c11f0c5bd4b7b5a6b55ad5abe260fb6c0c12b692` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.29_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64_en-US.msi) | 17 MB | `a7d0d72614ac8dff1f1b494ca6defd9d0c8a0c47ea8b22ee4eec21ce9541a52a` |

The Windows installers are still 0.1.29 and carry the changes through 0.1.28; the app changes of
0.1.29 and 0.1.30 are macOS-only until Windows catches up.

Check the download before opening it:

```sh
# macOS
shasum -a 256 ~/Downloads/IYAGI.Term_0.1.30_aarch64.dmg
```

```powershell
# Windows
Get-FileHash "$HOME\Downloads\IYAGI.Term_0.1.29_x64-setup.exe" -Algorithm SHA256
```

The result must match the hash above, the hash in [RELEASE.md](RELEASE.md) and the digest
GitHub shows next to the asset on the release page.

<details>
<summary>Windows: unsigned installers and requirements</summary>

The Windows installers and the programs inside them are **not code-signed**. SmartScreen may show
"Windows protected your PC"; after checking the hash, choose **More info › Run anyway**. Use one of
the two installers, not both. The daemon needs the Microsoft Visual C++ 2015–2022 Redistributable
(x64), and the app uses the WebView2 runtime.

They were built on a Windows machine from the unmodified `v0.1.29` tag. The memory resource guard
does not act on Windows yet (no per-process suspend or kernel memory-pressure signal). The
installers and the app window have not been tested.
</details>

<details>
<summary>Signing & trust on macOS</summary>

The app and the DMG are signed with a Developer ID, built with hardened runtime and notarized,
with the ticket stapled to the DMG, so it opens without Gatekeeper warnings — `spctl` reports
`source=Notarized Developer ID`.

macOS installers are still built and notarized on a release Mac rather than in CI. See
[releases/README.md](releases/README.md) for how a release is produced and for the release
integrity roadmap.
</details>

<details>
<summary>Other platforms & building from source</summary>

Installers are published for macOS (Apple Silicon) and Windows (x64). CI
([.github/workflows/ci.yml](.github/workflows/ci.yml)) builds a Linux `.deb` and Windows/macOS
release binaries without installers.

From source: `npm ci && npm run tauri build` (see [Development](#development)).
</details>

<details>
<summary>Older versions</summary>

Every version is on the [releases page](https://github.com/sh2orc/iyagi-term/releases) with its
installer and notes. Until 0.1.2 the DMGs were committed under `releases/`; they now live only
as release assets.
</details>

## Quick start

1. macOS: open the DMG and drag **IYAGI Term** into Applications. Windows: run the installer.
   The shortcuts below are the macOS ones; see [Features](#features) for Windows.
2. Run `claude`, `codex` or `opencode` in any pane as you always do. IYAGI detects them by
   process and shows the agent, model and working/waiting state in the pane header.
3. Split with `Cmd+D` / `Cmd+Shift+D` and move between split panes with `Cmd`+arrow keys. Open
   the command palette with `Cmd+Shift+P`, settings with `Cmd+,` and the managed-run queue with
   `Cmd+B`.
4. Close the window — terminals keep running in the daemon. Reopen the app and they reattach
   with their history.

> [!IMPORTANT]
> When IYAGI launches Claude Code or Codex for you — the one-click **quickstart cards** in an empty
> tab, managed runs and session resume — **full autonomy is on by default**. It adds
> `--dangerously-skip-permissions` (Claude Code) or `--dangerously-bypass-approvals-and-sandbox`
> (Codex), so the agent acts without asking for approval. Turn it off with the toggle beside the
> quickstart cards or under **Settings › Integrations**. A CLI you type into a pane yourself runs
> exactly as you typed it.

## Why IYAGI

Running several AI coding agents on one dev machine easily saturates CPU and memory. IYAGI
doesn't wrap another chat UI around that problem. It works below the conversation, at the OS
level, where the work actually runs:

- **Admission control.** Before a managed job starts, IYAGI checks telemetry freshness, host
  pressure, concurrency, CPU slots and memory headroom, and queues the job if needed. Waiting
  jobs gain priority as they age.
- **Whole process trees.** Each managed job is grouped **with its descendants** and can be
  stopped at once — Windows Job Objects, Linux cgroup v2 when a delegated subtree is available,
  and on macOS an independent guardian process plus an observed process tree. CPU, memory and
  process caps are enforced only where the OS supports them.
- **Pressure relief shares CPU instead of freezing it.** Background agents under CPU pressure,
  and any terminal that stays over its CPU limit, drop to a lower scheduling tier — never
  stopped — and come back when the pressure ends.
- **Resource guard for memory.** While host memory is under pressure, a terminal whose process
  tree stays over its memory limit is suspended. At critical pressure (under 1 GiB available, or
  when the kernel reports a crisis) the largest unfocused one goes first. They resume on their
  own, one at a time, once memory recovers. The session you are looking at and terminals you
  protect are never frozen automatically. **Not available on Windows yet:** Windows has no
  per-process suspend or kernel memory-pressure signal wired in, so this guard does not act there.
- **Sessions outlive the app.** The daemon owns the PTYs. Closing the window or quitting the
  app leaves terminals running, and reopening reattaches with a screen snapshot plus the journal
  tail instead of re-rendering the whole session.
- **Honest numbers.** Usage is attributed per process tree, and a value that can't be measured
  is shown as unknown with a reason — never as a fake `0`.

## Features

**Terminal workbench**

- Tabs and nested splits, up to 10 panes per tab (macOS `Cmd+D` / `Cmd+Shift+D`; Windows/Linux
  `Ctrl+Shift+D` / `Ctrl+Shift+E`). Drag dividers or move them with the arrow keys;
  double-click evens them out
- **Move between split panes from the keyboard** — macOS `Cmd+←` `→` `↑` `↓`, Windows/Linux
  `Ctrl+Shift+←` `→` `↑` `↓`. The focus goes to the neighbouring pane in that direction and
  stays put at an edge. iTerm2's and VS Code's `Cmd+Option+arrows` are not used, because `Option`
  stays the terminal's Meta. The combos can be changed under Settings → Shortcuts
- Maximize a pane (`Cmd+Shift+Enter` / `Ctrl+Shift+Enter`), open a tab (`Cmd+T` / `Ctrl+Shift+T`) or
  go to one by number (macOS `Cmd+1`–`9`), and clear the screen (`Cmd+K` / `Ctrl+Shift+K`)
- **Terminals on other computers.** Pair another computer's daemon under **Settings › Hosts** and its
  terminals open, show and take input here, in the same tabs and splits as local ones. A new
  terminal opens on the host you choose, or on one with enough free CPU, memory, GPU and journal
  disk. Remote access is off by default; the daemon accepts only paired devices, on a Tailscale or
  loopback address. Not yet tried between real computers
  ([design](docs/implementation/10-remote-multi-host.md), Korean)
- Shell picker with detected shells and a default shell
- Per-pane zoom (`Cmd/Ctrl` `=` `-` `0`), input broadcast to every pane in the tab
  (`Cmd+Shift+B` / `Ctrl+Shift+B`), and search over the scrollback or the whole session journal
  (`Cmd+F` / `Ctrl+Shift+F`)
- **Continue with another AI** in the pane menu or quota badge opens Codex, Claude Code (including Z.ai), OpenCode, or Kimi Code in the same directory with recent terminal output. The new agent can read earlier journal records on demand. Choose a model and reasoning effort for each provider under Settings → Integrations or when switching. Reserve a one-time switch and choose **Keep terminals and quit** on quit. The daemon checks the original conversation, idle state, child processes and destination quota before launching. Reopening the app shows the result. OpenCode can use the quota of a matching ChatGPT login with an explicit `openai/…` model. Kimi Code checks the managed CLI login. Other routes with unknown quota can be selected manually.
- On macOS, **Settings → General → Start the daemon at macOS login** registers a per-user LaunchAgent for the next login. It starts the daemon without opening a window, so reserved handoffs can resume before you open the app. Disabling it keeps current terminals running. If macOS blocks the login item, allow background activity in System Settings → General → Login Items.
- After the daemon and source CLI exit or the machine reboots, the next daemon startup recovers the reservation. A recorded limit authorizes delivery from the verified source journal. To continue automatically even if the source exits before a limit is observed, enable that option when scheduling. Otherwise, choose whether to continue or cancel in the queue. Delivery ends at the last verified source record. If the target CLI may already have started, its terminal remains available for inspection in the queue.
- Kimi receives the task with `--prompt`. Its handoff dialog provides the `config.toml` hook entries for detecting limits and recording conversation IDs. A recorded conversation reopens interactively with `kimi --session <id>`.
- Command palette (`Cmd/Ctrl+Shift+P`), rebindable shortcuts, and a macOS menu bar that exposes
  every feature with live check marks and your shortcut overrides
- Right-click menu for links, clipboard, find, font size, split, broadcast, moving panes,
  copying the path or the agent resume command, restart and close. It also opens over TUIs that
  capture the mouse; `Shift`+right-click sends the click to the app instead
- **Regrouping.** Drag a pane header onto another pane (beside or swap), onto a tab, or between
  tabs; drag tabs to reorder or hold over one to merge. The layout editor (`Cmd+Shift+G`) shows
  every group as a card with a mini-map, and can regroup everything by Git repository after a
  preview — tabs are named after the project, with `-2`, `-3`… for duplicates
- **Auto input.** Prepares the text to send to chosen terminals (or all of them) when an AI
  CLI finishes its response, on an interval, after output has been quiet for a while, or when a
  phrase appears — such as `continue` for an AI CLI that has no loop of its own — and shows it as a
  draft in a notice for you to send. “When a response finishes” uses Claude Code's session status, the Codex session log
  (daemon 0.1.23 and later), or the OpenCode plugin's completion signal. It
  holds and tells you instead of sending while the AI CLI waits for your answer, a permission
  request is pending (hooks) or an approval or selection menu or a password prompt is on
  screen; a half-typed line left in the input is never erased — it waits until you send it
  (Enter) or clear it (Ctrl-U); it waits while you type
  or while Claude Code is still working. No rule types into the terminal, whatever is in front:
  a write cannot be tied to the program that reads it, so the program in front can change between
  any check and the write (an AI CLI exits and the shell runs the text, or a program starts and
  gets the shell command). When its turn comes a rule shows the text as a draft in a notice and
  pauses that terminal; once you send it (or anything else) there, the rule waits for the next
  turn. Until you do, no other rule shows a draft for that terminal either, so overlapping rules
  give one draft per turn. A daemon restart ends its terminals and the pending draft is not kept:
  when you continue the conversation in the same pane, a rule may draft there again, and the
  notification center then replaces the earlier identical draft that pointed at the closed
  terminal (an AI-written draft can differ and stays). If the AI CLI a rule is limited to (including a CLI that took over at a quota limit) is
  exiting, suspended (Ctrl-Z) or in the background, you are told instead of getting a draft. A
  one-time scheduled send is a shell command: it is typed with Enter only while nothing but the
  shell takes the input, and skipped with a notice while an AI CLI, an editor, ssh or any other
  program is in front. Right before the text and again before the Enter it checks that the shell
  still holds the terminal, so a program the shell started in between gets no Enter (you are told
  the text was left unsent). The check and the write still cannot be made one step: a program
  that takes the terminal in the last few milliseconds, or a child that a script shell without
  job control starts in between, can still receive the command. When Claude Code reports its
  usage limit used up, a rule whose text the AI writes drafts after the reset.
  Instead of repeating one text, “Steps in order” drafts a list (plan → implement → test …) one
  step per turn, and a step that could not be drafted is retried shortly rather than skipped.
  With “AI writes it” the text comes from an AI: write a goal and connect an OpenAI-compatible
  API (address, model and key — OpenAI, OpenRouter, Ollama, LM Studio and the like), and each
  draft passes the goal and the terminal's recent output (up to about 12,000 characters) to that
  API and drafts the instruction it returns; values in that output that look like keys, tokens or
  passwords are masked before it is sent. By default, the rule ends for that terminal when the AI reports completion.
  In a new rule, set **When quota runs out** to **Switch to an available AI automatically** or select a CLI.
  Creating the rule schedules one switch for each currently running target AI terminal. On an existing rule, use
  **Schedule automatic handoff**. For per-terminal model and effort choices, use **Choose an AI to take over at the limit**.
  If the CLI exhausts its usage allowance or the writer API reports exhausted quota, the daemon checks the
  selected CLI’s subscription and passes it the goal and work history in the same directory. The rule keeps
  its send count and stop conditions. If the writer API ran out of quota, the new CLI works from the goal
  and further automatic input resumes when you restore the API connection.
  Select **Continue without a draft limit** to keep drafting instructions after completion until
  you pause the rule or a configured stop condition is reached. It never pauses to wait for you: when the agent asks something, lacks a key
  or faces a risky step, the AI decides (the safest way that still moves toward the goal) and
  keeps it going. Brief API failures (a dropped connection, a 5xx, a
  rate limit) are retried, waiting as long as the API asks; when the API rejects the key or the
  request (model, address, credit), the terminal pauses with the reason and resumes by itself once
  you save a fixed connection. The key stays in the OS keychain and is never shown again; note
  that terminal output is sent to that API.
  With an unchanged-turn limit, it stops and tells you when that many turns in a row leave the
  AI CLI's Git repository without a new commit or a changed file (it looks only at file names,
  sizes and modification times, never contents). An end time (say 7 AM) stops an overnight rule
  on schedule, and if it passed while the computer slept the rule ends as soon as it wakes.
  “Draft now” on a running rule drafts once without waiting for its condition; the same safety
  checks apply, and if one blocks it you see why.
  Rules can stop on a phrase or after a number of runs and can be limited to panes running
  an AI CLI; one-off timed sends live on the same page (top-bar button, pane right-click menu,
  command palette). The daemon runs the rules, so they keep going with the window closed
- Trackpad two-finger swipe between tabs (configurable)
- **Safe clipboard and links.** Pastes over 1 MiB are refused and control sequences stripped,
  bracketed paste is used only when the program enables it, program clipboard writes (OSC 52)
  are off by default, and only http(s) links open, through the OS opener
- **Images and files arrive as paths.** Paste a screenshot or drop files onto a pane and the
  terminal receives the path, so an AI CLI can read it. Clipboard images go to a temporary
  file that is cleaned up a day later
- Pane headers follow the program's title and working directory (OSC 0/2/7) and show the Git
  branch, CPU/RAM and replay or flow-control state
- WebGL rendering with a patched, vendored addon (12 concurrent contexts, retry on context
  loss) and a DOM fallback; Unicode 11 widths for Hangul jamo and emoji
- **Workspace restore.** Tabs, splits and live sessions come back on relaunch. Closing panes or
  quitting asks whether to keep the terminals running; the tray icon keeps them alive in the
  background

**AI agent awareness**

- Detects Claude Code, Codex, OpenCode and Kimi CLI (`kimi` or `kimi-code`) in any pane by
  observing processes, not by scanning output. The pane header shows agent, session, provider,
  model and effort, and panes, tabs and the window title carry working/waiting markers
- Ended sessions offer **Resume** in place, and the recent agent sessions dialog jumps to,
  resumes or forgets a session. On relaunch, restored panes resume their conversation — at most
  three at a time, and not while host memory is critical
- Notification center for permission requests, questions, finished responses and finished
  managed runs, with desktop notifications while the window is hidden. Claude's questions
  and permission requests and Claude/Codex finished responses need no setup; the rest works
  through Claude/Codex hooks and an injected OpenCode plugin — your global CLI config is never edited
- **AI summary** (pane menu, off by default): a status and up to three lines for each terminal you turn
  on, written through the AI connection saved for Auto Input. A suggested reply is a draft that you
  review and send
- The status strip names running builds and tests (cargo, rustc, xcodebuild, Vitest, Jest, tsc), and
  agents the app reopens at startup wait up to two minutes for them
- Subscription usage gauges for Codex, Claude, Z.ai, MiniMax and Kimi Code in the status bar. The popover shows
  each window's usage and reset time, rounded up to the next minute — providers roll windows at
  second boundaries (e.g. 16:59:59) that their own dashboards already show rounded (17:00)

**Z.ai and MiniMax routing, token observatory and key pool**

- One switch under **Settings › Integrations › Z.ai Coding Plan** routes Claude Code terminals
  (quickstart, Claude profiles, the `ccd`/`ccg` shell functions and one-shot `claude-exec`)
  to Z.ai (GLM). A resumed conversation stays on the provider it last used. The key lives in
  an encrypted local store (`term-secrets`, AES-256-GCM) and never enters a launch request
  ([guide](docs/orchestration/USER_GUIDE.md#claude-code-terminals--zai-glm))
- **MiniMax M Plan**: the subscription key under **Settings › Integrations › MiniMax** goes into the same
  store. It shows the 5-hour and weekly usage, runs Claude Code on MiniMax with the `ccm` shell
  function, and can route Claude Code terminals; Z.ai and MiniMax routing are never on together
- **Token usage observatory** (off by default): routed terminals go through a loopback
  gateway in the daemon, which meters tokens per session and offers a kill switch. Request and
  response bodies are never stored ([design](docs/implementation/08-local-gateway.md))
- **API key pool**: several keys rotate per session (round-robin or fill-first), with a
  cooldown after rate limits, quarantine after authentication errors, and one failover before
  the response starts streaming. Keys never change mid-conversation
  ([design](docs/implementation/09-key-pool-rotation.md))

**Kimi integration**

- Kimi Code membership quota (5-hour, weekly, monthly) in the usage gauges — read from your `kimi`
  CLI login, refreshing expired OAuth tokens through the CLI's shared lock, or from a membership API
  key stored under **Settings › Integrations › Kimi**, in whichever region (kimi.ai or kimi.com) the account lives
- Kimi CLI is a built-in launch profile, and panes show the provider/model it runs.
  Pay-as-you-go Open Platform keys are not supported

**Korean and CJK input**

- A dedicated IME bridge for macOS WKWebView × xterm 6 delivers Korean 2-set input to the PTY
  exactly as typed, including right after startup and 한/영 switches
  ([contract](docs/implementation/07-korean-ime.md))
- `Shift+Space` toggles your enabled CJK input source (Korean, Chinese or Japanese) ↔ Latin on
  macOS (Auto / Always / Off); a balloon shows CapsLock 한/영 switches
- Bundled Korean coding font (Nanum Gothic Coding; D2Coding when installed) and UTF-8 PTY
  locale defaults

**Managed execution**

- Launch profiles (auto-discovery, compatibility matrix, JSON import/export) run your
  executables and arguments as-is
- Managed-run composer (Settings › Managed run) with priority, memory reservation and the
  autonomy toggle described in [Quick start](#quick-start)
- Queue drawer (`Cmd+B` / `Ctrl+B`) with wait reasons, cancel, attach and terminate
- Idempotent starts — replaying a request never launches the CLI twice
- One daemon and one app instance per user and data directory. Terminals outlive the window
  and the app, but not a daemon restart. **Settings › General** shows when the running daemon is
  older than the installed one and restarts it after a confirmation

**Resource governance & monitoring**

- Admission checks in a fixed order — telemetry freshness, host pressure, 2 concurrent managed
  jobs, CPU slots, reservation budget, memory headroom — with a 64-job queue whose priorities age
- Memory pressure from the kernel's own verdict (macOS memory-status level, Linux PSI) plus a
  1 GiB available floor; CPU pressure at 85 % / 95 % used. Thresholds ship inside the daemon
  ([defaults.json](docs/implementation/defaults.json))
- Resource strip with CPU, RAM and pressure, disk, network, the AI agents in your terminals and
  the managed queue, plus 5-minute graphs with per-metric source and quality labels
- Flow-controlled output (a slow view blocks only itself) and rolling session journals
  (128 MiB per session, 2 GiB in total, 7-day retention)

**AI missions (preview, development builds only)**

- Hand a goal to an AI team: a Lead conversation, task list, run details, a single decisions
  panel and result acceptance. Underneath is a daemon engine with plan validation, DAG
  scheduling, isolated Git worktrees, budget gates and recovery, plus Codex, Claude Code and
  OpenCode adapters
- Quick setup detects installed runtimes and models and builds a four-role team in one click
- Off in release builds. A full real-model mission has passed end to end on macOS with a Codex
  subscription ([evidence](docs/orchestration/CODEX_MACOS_MISSION_01540.md),
  [how it works](docs/orchestration/USER_GUIDE.md))

**Settings & appearance**

- Searchable settings: General, Terminal, Integrations, Hosts, Managed run, Launch profiles, Keyboard
  shortcuts and Compatibility
- System / Dark / Light themes that follow the OS live; Korean and English UI

## Architecture

```mermaid
flowchart LR
  X[React / xterm.js] --> T[Tauri Rust bridge]
  T <-->|control + data IPC| D[iyagi-termd]
  D --> A[Admission controller]
  D --> J[SQLite + bounded journal]
  D --> P[PTY session actors]
  D --> W[Loopback model gateway]
  P --> G[Launch helper + OS group]
  G --> C[Existing CLI and children]
  D --> M[OS telemetry adapters]
```

```text
src/                  React app (tabs, split terminals, missions, monitor, queue, settings, profiles)
src-tauri/            Tauri shell (window, tray, detached daemon spawn, IPC bridge)
crates/
  term-contracts/     Cross-layer types, validation, TS generation (dependency hub)
  term-core/          State machines, admission, queueing, idempotency, mission planning (pure logic)
  term-platform/      OS resource groups (Linux cgroup / Windows Job / macOS guardian), telemetry
  term-pty/           PTY session actors, MTJ1 journal, output flow control, launch gates
  term-storage/       SQLite metadata, migrations, fingerprints, crash recovery
  term-secrets/       App-local encrypted secret store and key pool (AES-256-GCM, owner-only files)
  iyagi-termd/        Execution manager daemon, launch helper, agent watch, gateway, mission service
  term-fixture/       Deterministic load and protocol fixtures (not in the product bundle)
  iyagi-bench/        Benchmark harness over the real daemon (latency, idle, flood, queue, replay)
```

Dependencies point `UI → bridge → contracts → core`. `term-core` reaches platform, PTY and
storage through traits and never references Tauri or React. Resource-admission truth lives in
exactly one place — the daemon.

**Tech stack:** React 18 · TypeScript 5.9 · xterm.js 6 · Zustand 4 · Vite 5 · Vitest 2 ·
Playwright · Tauri 2.11 · Rust 2021 (tokio, portable-pty, rusqlite, sysinfo, ts-rs).

## Development

Requirements: Rust ≥ 1.91 (MSRV), Node 22 LTS, Python 3. Targets: macOS arm64/x86_64, Windows
x86_64, Linux x86_64. Lockfiles are committed; CI uses `npm ci` and `cargo --locked`.

```sh
npm ci
npm run tauri dev                            # stage a debug daemon, start Vite and the app

npm run typecheck && npm run test:unit       # TS + vitest unit tests
npm run test:mission-ui                      # Playwright mission UI tests against a mock daemon
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
python3 scripts/smoke_e2e.py                 # E2E smoke against the real daemon binary
python3 docs/orchestration/verify_spec.py    # mission spec asset/link checks
npm run tauri build                          # bundle the app
```

<details>
<summary>Stable code signing for local macOS builds</summary>

`npm run tauri dev|build` signs local builds with a keychain identity named `iyagi-dev` when
one exists (`scripts/tauri.mjs`; set `IYAGI_SIGNING_IDENTITY` to use another, `-` to stay
ad-hoc). Ad-hoc signatures change on every build, so macOS asks for privacy grants such as
"would like to access data from other apps" again after each rebuild; a stable identity keeps
them. Create one in Keychain Access → Certificate Assistant → Create a Certificate… (Identity
Type: Self Signed Root, Certificate Type: Code Signing). Hosts without it, such as CI, ad-hoc
sign the whole bundle.
</details>

<details>
<summary>Windows hosts without a complete MSVC setup</summary>

Run `source scripts/dev-env.sh` before cargo in Git Bash (GNU toolchain + w64devkit).
</details>

<details>
<summary>Linux verification image</summary>

Tests that depend on Linux behavior — PTY actors, cgroup paths, process groups, gate helpers —
should run on real Linux. From a macOS host, use the Docker image instead of cross-compiling:

```sh
docker build --platform linux/arm64 -t iyagi-ubuntu:24.04 scripts/docker/ubuntu-24.04
docker run --rm --platform linux/arm64 \
  -v "$PWD":/work -v iyagi-termd-target:/work/target -v iyagi-termd-cargo:/cache/cargo-home \
  -e CARGO_TARGET_DIR=/work/target \
  iyagi-ubuntu:24.04 bash -lc 'cd /work && cargo test --workspace --locked'
```

The named volumes keep build and cargo caches between runs. `--platform linux/arm64` is for
Apple Silicon; omit it on x86_64 hosts. The image pins Rust 1.91, the workspace MSRV.
</details>

### Releasing

Releases are tagged `v<version>` and published as GitHub Releases with the signed, notarized
macOS DMG and the unsigned Windows installers attached; installers are no longer committed to the repository. The full checklist — version
bump, build, notarization, `gh release create` — is in [releases/README.md](releases/README.md).

## Documentation

| Document | Content |
|---|---|
| [docs/orchestration/USER_GUIDE.md](docs/orchestration/USER_GUIDE.md) (+ KR, details) | How AI missions work — setup, decisions, recovery |
| [ORCHESTRATION_SPEC.md](ORCHESTRATION_SPEC.md) + [docs/orchestration/](docs/orchestration/) | Mission engine spec, tickets, and [implementation status](docs/orchestration/IMPLEMENTATION_STATUS.md) |
| [docs/implementation/07-korean-ime.md](docs/implementation/07-korean-ime.md) | Korean/CJK IME bridge contract (macOS WKWebView × xterm) |
| [docs/implementation/08-local-gateway.md](docs/implementation/08-local-gateway.md) | Loopback observability gateway and kill switch (Korean) |
| [docs/implementation/09-key-pool-rotation.md](docs/implementation/09-key-pool-rotation.md) | API key pool and rotation engine (Korean) |
| [docs/implementation/10-remote-multi-host.md](docs/implementation/10-remote-multi-host.md) | Terminals on other computers: pairing, Linux setup, security, limits (Korean) |
| [docs/implementation/resource-governance-plan.md](docs/implementation/resource-governance-plan.md) | Resource guard and pressure relief design and thresholds (Korean) |
| [docs/security/](docs/security/) | Security audit records |
| [RELEASE.md](RELEASE.md) | Release notes for every version |
| [releases/README.md](releases/README.md) | How releases are built, signed, notarized and published |

## Status & Roadmap

**0.1.30** is the current release. **R1 — local terminal + managed execution** has shipped since
0.1.0, and each release since has refined resource governance, agent awareness and input; see
[RELEASE.md](RELEASE.md) for the history.

- **O1 — AI missions: implemented behind a development-build gate.** The daemon engine,
  storage, RPC, adapters and the full mission UI are in place, and a complete real-model mission
  (plan → two builders → integration → sandboxed verification → independent review →
  acceptance) has passed on macOS. Still open: enabling it in release builds, compatibility
  evidence for other CLI/OS/authentication combinations, Windows native recovery and the items
  in [implementation status](docs/orchestration/IMPLEMENTATION_STATUS.md)
- **Remote hosts: shipped in 0.1.30, not yet tried between real computers.** Pairing, terminals on
  several hosts, placement and AI summaries are in place; checks with a second Mac, a Linux server
  and a phone are open, and the Android app is not released
- **Gateway Phase 2–3** — Codex traffic observation, then quota-aware account pools behind an
  explicit opt-in ([roadmap](docs/implementation/09-key-pool-rotation.md))
- **R2** — remote execution over SSH, terminal state checkpoints, per-CLI deep integration
- **R3** — task DAGs with explicit completion conditions, verified shared tool services

## The name

IYAGI reads as *iyagi* — 이야기, the Korean word for "story" — with **AGI** hiding in plain sight:

```text
IY AGI
   ───
```

You don't merely issue commands to AI — you talk with it, and it thinks and executes alongside
you. You never handle AGI bare-handed: you work with it through an interface. IYAGI Terminal is
the first product of that family:

```text
IYAGI Terminal     → AI Coding / Agentic Engineering   (this repository)
IYAGI Workspace    → Knowledge / Work
IYAGI Agent        → Autonomous Tasks
IYAGI Studio       → Build & Orchestrate Agents
```

## License

Apache-2.0. See [LICENSE.md](LICENSE.md).
