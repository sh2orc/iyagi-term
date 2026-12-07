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

**Latest: [0.1.27](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.27)** (2026-12-07) —
Terminals reattach on their own after a short connection problem instead of showing the red
"Could not attach to the session" overlay, and paste during replay is kept. macOS only; Windows
stays on [0.1.25](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.25).
See [what's new](#whats-new-in-0127).

<p align="center">
  <a href="https://github.com/sh2orc/iyagi-term/releases/latest">
    <img src="https://img.shields.io/badge/Download-macOS%20%C2%B7%20Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download IYAGI Terminal for macOS (Apple Silicon)">
  </a>
  <a href="https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.25">
    <img src="https://img.shields.io/badge/Download-Windows%20%C2%B7%20x64-0078D4?style=for-the-badge" alt="Download IYAGI Terminal for Windows (x64)">
  </a>
</p>

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.27_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.27/IYAGI.Term_0.1.27_aarch64.dmg) | 18 MB | `45d3b74a2d1be197393a9b9a2955b1cf49a3c67f75366529107f6c5a017886d7` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.25_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64-setup.exe) | 12 MB | `acf2d6fd373a00407933ee726ec347a4c199f068bf19e82cee98fa2c0f22ae6a` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.25_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64_en-US.msi) | 17 MB | `0b860db9e6f33962b0c8d467a02e624f87148a1bca1175147e9ea6e80b009be5` |

Windows installers for 0.1.27 have not been built yet, so the Windows button and rows
above point to 0.1.25.

Check the download before opening it:

```sh
# macOS
shasum -a 256 ~/Downloads/IYAGI.Term_0.1.27_aarch64.dmg
```

```powershell
# Windows
Get-FileHash "$HOME\Downloads\IYAGI.Term_0.1.25_x64-setup.exe" -Algorithm SHA256
```

The result must match the hash above, the hash in [RELEASE.md](RELEASE.md) and the digest
GitHub shows next to the asset on the release page.

<details>
<summary>Windows: unsigned installers and requirements</summary>

The Windows installers and the programs inside them are **not code-signed**. SmartScreen may show
"Windows protected your PC"; after checking the hash, choose **More info › Run anyway**. Use one of
the two installers, not both. The daemon needs the Microsoft Visual C++ 2015–2022 Redistributable
(x64), and the app uses the WebView2 runtime.

They were built on a Windows machine from the unmodified `v0.1.25` tag. The memory resource guard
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

## What's new in 0.1.27

- **Terminals reattach on their own.** A timed-out attach or a reconnect that stopped halfway used
  to leave every pane on a red "Could not attach to the session" overlay until you pressed Retry.
  A pane now stays on "Replaying history…" and retries by itself; the overlay is left for a session
  that is gone or a failure that lasts about a minute.
- **A busy request no longer closes the daemon connection.** Events queued behind one request
  could fill the connection's queue and close it. The daemon now drains the queue while a request
  runs.
- **Paste during replay is kept**, and Auto Input buttons show a request in flight and keep a
  failed one visible.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.26

- **Opening Auto Input no longer disconnects the app.** The rule list's recent changes outgrew the
  64 KiB message limit, and the daemon closed the whole connection, which showed "rpc timed out" in
  the AI connection box and broke attach and input with it. The list now sends the newest changes
  that fit, and an oversized answer fails only its own call.
- **Keys typed while a terminal catches up are kept** and sent in order once it is live, instead of
  being dropped during attach or replay.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.25

- **Typing goes back to the terminal.** After a split, a tab switch, closing a pane or dialog, or
  using the bell, status bar, shell picker or tab menu, the pane you see takes input again. Toolbar
  buttons no longer take focus on a click, dialogs take focus and close with Esc, and Tab into a
  pane makes it the focused pane.
- **No more "rpc timed out" from a slow call.** AI writer connection calls, session search and the
  process list run off the connection's request loop, so an unreachable AI address no longer
  blocks attach and input.
- **Login item.** Safe when two app processes register at once, and the row says when macOS needs
  background activity approval.
- **Auto Input and Settings.** A half-written rule survives leaving the page; Reset to defaults
  keeps integrations, shortcuts and trackpad settings; clearing a custom font applies right away.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.24

- **Terminal handoff.** A session can be handed to Claude, Codex, OpenCode or Kimi with an excerpt
  from its journal; automatic handoff can continue a session when its usage limit is reached.
- **Git branch in the header.** The terminal header shows the current branch.
- **Palette, search and layouts.** Command palette and search dialogs, and a dialog to move tabs
  between layouts.
- **Missions, monitor and settings.** Mission screens, the resource monitor and settings (Shortcuts
  and Terminal panels) were reworked, and startup shows a loading state while the daemon comes up.

## What's new in 0.1.23

- **Auto input: Codex turns without hooks.** "When the response finishes" sees a Codex turn end
  from Codex's own session log, so it works without registering and trusting the Codex hook.
- **Auto input: sends to Codex submit.** Text no longer stays in Codex's input with an empty line
  under it when Codex was busy as it arrived.
- **Auto input: no stopping for you.** A half-typed line is cleared and the rule sends, and the AI
  writer decides where you would step in instead of pausing (HOLD). It still ends a terminal when
  the goal is met.
- **AI writer and page.** Failures are sorted by what fixes them, secrets in the output are masked
  before they go to the API, and Create stays in view on the Auto Input page.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.22

- **Auto input: no stall on a background shell.** When Claude ends its turn with a shell still
  running in the background (a dev server, a watcher), "when the response finishes" now sends
  instead of waiting for that shell.
- **Auto input: why a rule waits.** The rule list shows "the AI CLI is working" while the agent
  still reports work, such as background agents after an interim report.
- **Auto input fixes.** Typing after an automatic resume pauses the terminal again, a typed API key
  is sent only to its own server, and several page layout fixes.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.21

- **Auto input: pick the model from a list.** Enter the API address and key and the AI connection
  loads the models that address offers into a dropdown; you can still type a model id.
- **Auto input: paused terminals resume.** A terminal paused because you typed in it resumes once
  you have not typed there for a while (2 minutes by default, set per rule, or never). A pause where
  the AI asked for you still waits for Resume.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.20

- **Terminal display after sleep.** Glyphs that the GPU reclaimed while the Mac slept or the
  window was hidden are uploaded again, so text no longer goes blank or garbled. Closed renderers
  are reused, so a live pane keeps its WebGL context while you switch tabs.
- **Scheduled commands in pages.** The schedule list loads 50 rows at a time, and scheduled and
  auto-continue input waits out approval menus, password prompts and your own typing.
- **Auto input history in the database.** The last 1,000 events survive a daemon restart, the rule
  form is split into guided steps, and a missing CLI is reported separately from a spawn failure.
- **Windows.** `ccd` and `ccg` can be installed into PowerShell 7 and Windows PowerShell profiles.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.19

- **Auto input: “AI writes it.”** Give a rule a goal and connect an OpenAI-compatible API
  (address, model, key — OpenAI, OpenRouter, Ollama, LM Studio and the like). Each time the rule
  fires, the AI reads the terminal's recent output and writes the next instruction; when the goal
  is met it ends that terminal, and when you should look it pauses it and tells you why. The key
  stays in the OS keychain; note that terminal output is sent to that API.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.18

- **“When the response ends” works in new Claude Code sessions.** In a session that had not saved
  a conversation yet (just started, or right after `/clear`), auto input missed the end of the
  first response and typed nothing. It sees it now, and a brand-new session waits for its first
  response to end instead of getting the text right away.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.17

- **Scheduled sends submit in AI CLIs.** A command scheduled into Claude Code or Codex was typed
  but not submitted, and the next automatic send typed below it. Automatic sends now type the
  text, wait until the terminal has shown it, then press Enter on their own, and they hold
  instead of typing below text that was not submitted.
- **Upgrading.** Restart the daemon from Settings › General. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.16

- **Auto input.** A new page (top-bar button, menu bar, pane right-click menu, command palette)
  for rules that type a text and press Enter in chosen terminals when an AI CLI finishes its
  response, every N minutes, after output goes quiet or when a phrase appears. Rules can send
  steps in order and stop on a phrase, after a number of runs, after unchanged turns or at an end
  time; **Send now** sends once. It holds and tells you why instead of sending into an approval
  menu, a password prompt, half-typed input or an AI CLI waiting for your answer.
- **One-off timed sends** moved onto the same page and get the same safety checks.
- **Upgrading.** Restart the daemon from Settings › General. For Codex, apply its hook again in
  Settings › Integrations to add `Stop`. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.15

Windows installers only; macOS is still on 0.1.14. No feature changes: the source is 0.1.14 plus
Windows build fixes, lint cleanups, and CI moved to GitHub-hosted runners.

## What's new in 0.1.14

- **GLM-5.4 preset.** Settings › Integrations › Z.ai Coding Plan › Main model offers
  `glm-5.4[1m]`; the default stays `glm-5.3[1m]`.
- **Custom model ids.** Pick **Custom…** and type any Z.ai id (lowercase, starting with `glm`,
  e.g. `glm-5.4[1m]`). Panes, `ccg` and the generated launch-profile script all accept it, and the
  1M compaction window is set only for ids ending in `[1m]`. Re-apply Launch profiles › ccd / ccg
  to move `ccg` to the new model. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.13

- **Up to 10 panes per tab.** Splitting, moving a pane to another tab, dropping a pane onto a
  tab and merging tabs now stop at 10 panes instead of 8; the limit message shows the new count.
- **Two rows of five.** Regrouping by project lays a tab out in two rows of up to five: 9 panes
  become 5 over 4, 10 become 5 over 5, and larger groups are split across tabs of up to 10.
  Splitting by hand still divides the focused pane, as before. Full notes:
  [RELEASE.md](RELEASE.md).

## What's new in 0.1.12

- **`kimi-code` is detected.** Panes running the Kimi Code CLI under its `kimi-code` binary
  (for example `~/.kimi-code/bin/kimi-code`) were not recognized; only `kimi` was. They now get
  the agent badge with provider, model and effort, working/waiting markers and a place in the
  status bar's agent count, which lists Kimi after OpenCode. Restart the daemon from
  Settings › General to apply it.
- **The window title names the agent.** It used to add only the model and effort of the focused
  pane's agent; it now starts with the agent's name — `Kimi Code · K3.1 Pro · high`,
  `Codex · gpt-5.6-sol · high`, `Z.ai · glm-5.3` for Claude Code on GLM. Full notes:
  [RELEASE.md](RELEASE.md).

## What's new in 0.1.11

- **Works behind corporate TLS inspection.** The app and the daemon now trust the certificates
  in the macOS keychain together with their bundled Mozilla roots, so a company CA (ePrism and
  similar) installed on the Mac is accepted: usage gauges, the Kimi login refresh, the gateway
  and auto-continue's network check no longer fail TLS behind such a proxy. CLIs running inside
  terminals still use their own trust settings (e.g. `NODE_EXTRA_CA_CERTS`). Restart the daemon
  from Settings › General to apply it there. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.10

- **Kimi CLI login that stays usable.** When the `kimi` CLI's access token has expired or is
  rejected, the app now refreshes it through the CLI's OAuth endpoint, holding the CLI's own
  `oauth/<slot>.lock` so the two never rotate the refresh token at once, and writes the new
  token back to the CLI's credential file (`0600`). 0.1.9 used the token only while it was
  still valid. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.9

- **Kimi usage that reads, membership only.** The gauge uses the `kimi` CLI login while its token
  is valid (read-only, never refreshed) or a membership key, in whichever region (kimi.ai or
  kimi.com) accepts it — 0.1.8 asked only kimi.com and sent the key without `Bearer`. The
  pay-as-you-go Open Platform and the `cck` launcher are removed; the Kimi CLI is a built-in
  launch profile instead. Re-apply the shell commands once if you installed them in 0.1.8.
  Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.8

- **Kimi integration.** Settings › Integrations › Kimi stores Kimi Code membership and Open
  Platform keys in separate encrypted slots. The new `cck` shell command starts Claude Code on
  the selected platform and model (K3 or K3.1 Pro, 1M/256K context), the usage popover shows
  membership quota and Open Platform balance, and the `kimi` CLI is detected in panes with its
  model and provider. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.7

- **Cleaner WebGL glyph atlas in long sessions.** Clearing the atlas now checks and resets
  every page, not just the first, so glyphs left on merged pages can no longer reappear as
  fragments of other characters. If the atlas layout keeps changing within one frame, the
  pane switches to the DOM renderer (WebGL returns shortly after) instead of drawing stale
  coordinates. Full notes: [RELEASE.md](RELEASE.md).

## What's new in 0.1.6

- **The tab bar reveals the group you swipe to.** A two-finger swipe to a group scrolled out
  of the tab bar now scrolls the bar just enough to bring it into view — and leaves the
  position untouched when the group is already visible. Full notes:
  [RELEASE.md](RELEASE.md).

## What's new in 0.1.5

- **Resource governance.** Memory pressure freezes workloads in stages — the pane you are
  watching last — and revives them automatically as headroom returns. CPU monopolists yield,
  admission limits scale to the host, and process accounting is native (the daemon's own CPU
  cost dropped). Agent starts queue up instead of thundering.
- **Crisp glyphs on fractional DPI.** Windows 125 %/150 % scaling no longer smears text: the
  glyph atlas bakes at integer device pixels and the canvas keeps its exact size. Full notes:
  [RELEASE.md](RELEASE.md).

## What's new in 0.1.4

- **Held keys repeat on macOS.** Holding a letter key — `h`/`j`/`k`/`l` in vim, for example — now
  repeats like the arrow keys instead of moving once and stopping. Full notes:
  [RELEASE.md](RELEASE.md).

## What's new in 0.1.3

- **Token usage observatory** (Settings › Integrations). Z.ai-routed Claude Code terminals can
  send their model requests through a loopback gateway in the daemon. It keeps a per-session
  token ledger and has a **kill switch** that refuses every routed request at once. Bodies are
  never stored, and the real API key never reaches the terminal. Off by default.
- **API key pool.** Register several Z.ai keys and the gateway rotates them per session
  (round-robin or fill-first). A rate-limited key rests while the same request moves on to the
  next key, and a key that fails authentication is set aside until you register it again.
- **`Shift+Space` for every CJK input source.** The input-source toggle now works with Chinese
  and Japanese input sources as well as Korean.
- **Regroup names tabs after their project.** Tabs are named after the project folder, with
  `-2`, `-3`… when two projects share a name.
- **WebGL renderer.** A fix that had been missing from the shipped bundle is back, so resizing
  no longer throws away and redraws the glyph atlas. A GPU that keeps losing contexts no longer
  makes panes flip between renderers.

After upgrading, open **Settings › General** and restart the daemon if it says a newer version is
installed — the gateway needs the 0.1.3 daemon. Full notes: [RELEASE.md](RELEASE.md).

## Quick start

1. macOS: open the DMG and drag **IYAGI Term** into Applications. Windows: run the installer.
   The shortcuts below are the macOS ones; see [Features](#features) for Windows.
2. Run `claude`, `codex` or `opencode` in any pane as you always do. IYAGI detects them by
   process and shows the agent, model and working/waiting state in the pane header.
3. Split with `Cmd+D` / `Cmd+Shift+D`. Open the command palette with `Cmd+Shift+P`, settings with
   `Cmd+,` and the managed-run queue with `Cmd+B`.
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
- **Auto input.** Types text and presses Enter in chosen terminals (or all of them) when an AI
  CLI finishes its response, on an interval, after output has been quiet for a while, or when a
  phrase appears — to send `continue` to an AI CLI that has no loop of its own, or to repeat a
  command. “When a response finishes” uses Claude Code's session status, the Codex session log
  (daemon 0.1.23 and later), or the OpenCode plugin's completion signal. It
  holds and tells you instead of sending while the AI CLI waits for your answer, a permission
  request is pending (hooks) or an approval or selection menu or a password prompt is on
  screen; a half-typed line left in the input is cleared before sending; it waits while you type
  or while Claude Code is still working. When a
  response ends right after a send (usage limit, error, nothing left to do) it backs off from 30
  seconds upward, and when Claude Code reports its usage limit used up it sends after the reset.
  Instead of repeating one text, “Steps in order” sends a list (plan → implement → test …) one
  step per turn, and a step that could not be written is retried shortly rather than skipped.
  With “AI writes it” the text comes from an AI: write a goal and connect an OpenAI-compatible
  API (address, model and key — OpenAI, OpenRouter, Ollama, LM Studio and the like), and each
  send passes the goal and the terminal's recent output (up to about 12,000 characters) to that
  API and types the instruction it returns; values in that output that look like keys, tokens or
  passwords are masked before it is sent. By default, the rule ends for that terminal when the AI reports completion.
  Select **Continue without a send limit** to keep sending instructions after completion until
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
  “Send now” on a running rule sends once without waiting for its condition; the same safety
  checks apply, and if one blocks the send you see why.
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
  managed runs, with desktop notifications while the window is hidden. It works through
  Claude/Codex hooks and an injected OpenCode plugin — your global CLI config is never edited
- Subscription usage gauges for Codex, Claude, Z.ai and Kimi Code in the status bar. The popover shows
  each window's usage and reset time, rounded up to the next minute — providers roll windows at
  second boundaries (e.g. 16:59:59) that their own dashboards already show rounded (17:00)

**Z.ai routing, token observatory and key pool**

- One switch under **Settings › Integrations › Z.ai Coding Plan** routes Claude Code terminals
  (quickstart, Claude profiles, the `ccd`/`ccg` shell functions, resume and one-shot
  `claude-exec`) to Z.ai (GLM). The key lives in an encrypted local store (`term-secrets`,
  AES-256-GCM) and never enters a launch request
  ([guide](docs/orchestration/USER_GUIDE.md#claude-code-terminals--zai-glm))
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

- Searchable settings: General, Terminal, Integrations, Managed run, Launch profiles, Keyboard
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

Requirements: Rust ≥ 1.89 (MSRV), Node 22 LTS, Python 3. Targets: macOS arm64/x86_64, Windows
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
Apple Silicon; omit it on x86_64 hosts. The image pins Rust 1.89, the workspace MSRV.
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
| [docs/implementation/resource-governance-plan.md](docs/implementation/resource-governance-plan.md) | Resource guard and pressure relief design and thresholds (Korean) |
| [docs/security/](docs/security/) | Security audit records |
| [RELEASE.md](RELEASE.md) | Release notes for every version |
| [releases/README.md](releases/README.md) | How releases are built, signed, notarized and published |

## Status & Roadmap

**0.1.27** is the current release. **R1 — local terminal + managed execution** has shipped since
0.1.0, and each release since has refined resource governance, agent awareness and input; see
[RELEASE.md](RELEASE.md) for the history.

- **O1 — AI missions: implemented behind a development-build gate.** The daemon engine,
  storage, RPC, adapters and the full mission UI are in place, and a complete real-model mission
  (plan → two builders → integration → sandboxed verification → independent review →
  acceptance) has passed on macOS. Still open: enabling it in release builds, compatibility
  evidence for other CLI/OS/authentication combinations, Windows native recovery and the items
  in [implementation status](docs/orchestration/IMPLEMENTATION_STATUS.md)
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
