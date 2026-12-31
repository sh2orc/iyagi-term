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

**Latest: [0.1.51](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.51)** (2026-12-31) —
Several AI CLIs on one mission, answers linked from one terminal to another, optional automatic decisions, and missions started, stopped and archived from Mission overview.
What changed in every version: [RELEASE.md](RELEASE.md).

<p align="center">
  <a href="https://github.com/sh2orc/iyagi-term/releases/latest">
    <img src="https://img.shields.io/badge/Download-macOS%20%C2%B7%20Apple%20Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download IYAGI Terminal for macOS (Apple Silicon)">
  </a>
  <a href="https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41">
    <img src="https://img.shields.io/badge/Download-Windows%20%C2%B7%20x64-0078D4?style=for-the-badge" alt="Download IYAGI Terminal for Windows (x64)">
  </a>
</p>

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.51_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.51/IYAGI.Term_0.1.51_aarch64.dmg) | 32.0 MB | `7b16015063256cd505620804c558177e555bc045361e0c297225287e78b24fcd` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.41_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.41/IYAGI.Term_0.1.41_x64-setup.exe) | 19 MB | `b82ada18d781a81505b3635ecef6e9e5ad9362a14779e7d0fb5aef87cde4ea96` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.41_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.41/IYAGI.Term_0.1.41_x64_en-US.msi) | 27 MB | `e0b7451bc259817df036a52df1e55c16807308d28568726718a89204127f9954` |

Windows installers remain on 0.1.41; the 0.1.51 installer is available for macOS.

Check the download before opening it:

```sh
# macOS
shasum -a 256 ~/Downloads/IYAGI.Term_0.1.51_aarch64.dmg
```

```powershell
# Windows
Get-FileHash "$HOME\Downloads\IYAGI.Term_0.1.41_x64-setup.exe" -Algorithm SHA256
```

The result must match the hash above, the hash in [RELEASE.md](RELEASE.md) and the digest
GitHub shows next to the asset on the release page.

<details>
<summary>Windows: unsigned installers and requirements</summary>

The Windows installers and the programs inside them are **not code-signed**. SmartScreen may show
"Windows protected your PC"; after checking the hash, choose **More info › Run anyway**. Use one of
the two installers, not both. The daemon needs the Microsoft Visual C++ 2015–2022 Redistributable
(x64), and the app uses the WebView2 runtime.

They were built on a Windows machine from the unmodified `v0.1.41` tag. The memory resource guard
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
   the command palette with `Cmd+K`, settings with `Cmd+,` and the managed-run queue with
   `Cmd+B`.
4. Close the window — terminals keep running in the daemon. Reopen the app and they reattach
   with their history.
5. Updating the app does not restart the daemon — it keeps running the previous version. When
   the updated app attaches to the old daemon, IYAGI tells you once with a toast. Restart
   **Background run manager (daemon)** under Settings › General to apply the update (every open
   terminal ends).

> [!IMPORTANT]
> When IYAGI launches Claude Code or Codex for you — the one-click **quickstart cards** in an empty
> tab, managed runs and session resume — **full autonomy is on by default**, so the agent acts
> without asking for approval. On macOS it runs **inside the CLI's own sandbox**: file writes stay in
> the working folder and the internet is blocked. To let Codex reach the network, or to run either CLI
> without the sandbox, use the sandbox switches under **Settings › Integrations**. Resuming a Claude
> Code session is the exception: it always starts with every permission allowed
> (`--dangerously-skip-permissions`, no sandbox), whatever these settings say. On Windows and Linux
> the sandbox is off by default and IYAGI adds `--dangerously-skip-permissions` (Claude Code) or
> `--dangerously-bypass-approvals-and-sandbox` (Codex). Turn full autonomy off with the toggle beside
> the quickstart cards or in the same settings. A CLI you type into a pane yourself runs exactly as
> you typed it.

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
  go to one by number (macOS `Cmd+1`–`9`), and clear the screen (`Cmd+Shift+K` / `Ctrl+Shift+K`)
- **Terminals on other computers.** Pair another computer's daemon under **Settings › Hosts** and its
  terminals open, show and take input here, in the same tabs and splits as local ones. A new
  terminal opens on the host you choose, or on one with enough free CPU, memory, GPU and journal
  disk. Remote access is off by default; the daemon accepts only paired devices, on a Tailscale or
  loopback address. On the host, enable remote access under **Invite to this computer** and
  choose **Create invitation**. **Input history** on the same card shows how much input this computer
  and each paired device sent in the last 30 days: counts and bytes, never the text. On the other device, paste the code or open the QR image within
  five minutes, check the address and host ID, then connect. On a headless host, use
  `iyagi-termd remote pair --qr` or `iyagi-termd remote pair --invite` to issue an invitation.
  **Registered hosts › Check connection** shows the daemon response time and the state of
  both control and data channels, with an option to reconnect. Not yet tried between real computers
  ([design](docs/implementation/10-remote-multi-host.md), Korean)
- Shell picker with detected shells and a default shell
- Per-pane zoom (`Cmd/Ctrl` `=` `-` `0`), input broadcast to every pane in the tab
  (`Cmd+Shift+B` / `Ctrl+Shift+B`), and search over the scrollback or the whole session journal
  (`Cmd+F` / `Ctrl+Shift+F`)
- **Continue with another AI** in the pane menu or quota badge opens Codex, Claude Code (including Z.ai), OpenCode, or Kimi Code in the same directory with recent terminal output. The new agent can read earlier journal records on demand. Choose a model and reasoning effort for each provider under Settings → Integrations or when switching. Reserve a one-time switch and choose **Keep terminals and quit** on quit. The daemon checks the original conversation, idle state, child processes and destination quota before launching. Reopening the app shows the result. OpenCode can use the quota of a matching ChatGPT login with an explicit `openai/…` model. Kimi Code checks the managed CLI login. Other routes with unknown quota can be selected manually.
- On macOS, **Settings → General → Start the daemon at macOS login** registers a per-user LaunchAgent for the next login. It starts the daemon without opening a window, so reserved handoffs can resume before you open the app. Disabling it keeps current terminals running. If macOS blocks the login item, allow background activity in System Settings → General → Login Items.
- After the daemon and source CLI exit or the machine reboots, the next daemon startup recovers the reservation. A recorded limit authorizes delivery from the verified source journal. To continue automatically even if the source exits before a limit is observed, enable that option when scheduling. Otherwise, choose whether to continue or cancel in the queue. Delivery ends at the last verified source record. If the target CLI may already have started, its terminal remains available for inspection in the queue.
- A manual switch opens an interactive Kimi tab and sends the task once the editor is ready. Scheduled switches run the task once with `--prompt`. The handoff dialog provides the `config.toml` hook entries for detecting limits and recording conversation IDs. A recorded conversation reopens interactively with `kimi --session <id>`.
- **Command palette** opens with `Cmd+K` on macOS or `Ctrl+K` on Windows and Linux.
  `Cmd/Ctrl+Shift+P` also works. Rebind the palette or pass the shortcut through to keep shell
  line editing on Ctrl+K. The macOS menu reflects your shortcut overrides.
- Search app commands, open terminal tabs, templates and recent runs together. Use **New command**
  to save and pin a one-line shell workflow such as `cd {{folder}} && git status`. Supply up to
  12 variables without whitespace or shell operators. Preview the target and expanded command
  before approving delivery with Enter to an idle shell. High-risk commands require an extra
  confirmation. A sent receipt records delivery only. Check the terminal for the exit result.
- Each host keeps up to 500 templates and the latest 10,000 palette runs in `data/palette.db`.
  The library excludes variable values and blocks detected secrets. Omit credentials since shell
  history and terminal output may retain inputs. Check the terminal before repeating an uncertain
  delivery. The `terminal.palette` RPC issues a 90-second session-bound ticket on `preview`.
  `execute` consumes it once. Unused tickets expire on daemon restart.
- Right-click an AI terminal and choose **Continue with another AI** to preview recent output and
  select a service. When the terminal reports a quota limit, this option moves near the top of the menu.
- With an AI connection saved in **Auto Input**, the model receives recent output at switch time
  and summarizes **completed work** and **next steps**. Manual switches use the previewed excerpt.
  New reservations use the log at launch and include the rule goal when linked to Auto Input.
  Handoffs share the hourly summary budget. If the budget runs out or summarization fails,
  the next agent still receives the log.
- Right-click menu for links, clipboard, find, font size, split, broadcast, moving panes,
  copying the path or the agent resume command, restart and close. It also opens over TUIs that
  capture the mouse; `Shift`+right-click sends the click to the app instead
- **Regrouping.** Drag a pane header onto another pane (beside or swap), onto a tab, or between
  tabs; drag tabs to reorder or hold over one to merge. The layout editor (`Cmd+Shift+G`) shows
  every group as a card with a mini-map, and can regroup everything by Git repository after a
  preview — tabs are named after the project, with `-2`, `-3`… for duplicates
- **Auto input.** When an AI CLI finishes a response, on an interval, after output has been
  quiet for a while, or when a phrase appears, the rule types directly into the chosen terminals
  (or all of them) and presses Enter when `submit` is enabled. **Protected mode is opt-in** in the
  rule editor: password prompts and unsent input hold the rule, and AI-written text waits for
  approval. You can approve the exact text, reject that turn, see when a hold clears, or turn
  protection off again. Legacy delegated rules send directly except for high-risk and sensitive inputs. With protection off, **Send now** reconciles a conflict with the latest active rule and targets, then retries once; if another rule is writing, the request stays queued until the terminal is free. “When a response finishes” uses Claude Code session state, Codex session
  records, or the OpenCode plugin signal. “Output stops” looks only at terminal output, so a rule with protection off or FULL ACCESS also sends while an AI CLI works without printing (the CLI queues that input as its next message); choose “When a response finishes” to send only after the turn ends. With “Only while an AI CLI runs”, it also checks that the
  selected CLI still takes input; an exiting, suspended, or background CLI is not sent text. One-off
  scheduled shell commands still run only when the shell alone takes input.
  Send one text repeatedly or several steps (plan → implement → test …) in order; an unsent step is
  retried instead of skipped. “Send now” types and submits once without waiting for the trigger.
  Choose **Review before sending** as the trigger to require approval before every AI request.
  In **Select context and preview**, choose one target. Start with the goal alone, then optionally
  include its recent output (up to 3,000 characters), project documents and individual files.
  Paths are relative to the session launch directory recorded by the daemon. Only allowed UTF-8
  files in that directory or its `src`, `docs`, `tests` and `lib` trees are eligible. Links, hidden
  files and secret configuration are excluded. Select up to four files including docs, 8 KiB each,
  with a 16 KiB total source budget including output.
  Input tokens are estimated from serialized bytes. The estimate uses adjustable sample prices
  and assumes 512 output tokens. Check the masked prompt for any remaining private data.
  **Approve and send once to AI** authorizes only the shown provider, model and masked messages.
  Changed sources require a new preview. There are no automatic retries or fallbacks. Cancellation
  discards late replies but cannot recall data or charges. Review and approve terminal input separately.
  The control RPC `automation.context` returns a two-minute, single-use ticket from `preview` for
  `approve`, `status` and `cancel`. Check status after a lost reply. Tickets expire on daemon restart.
  File selections and prompt bodies are never persisted.

  For other triggers with “AI writes it”, the OpenAI-compatible API receives the goal, up to about
  12,000 characters of terminal output, up to 24 recent inputs for this rule and target
  (about 3,000 characters of excerpts), a work summary and estimated results. The writer
  separates output since the last input from older observations. Three consecutive instances
  of the same failure prompt a change of approach. New results during drafting invalidate the draft.

  **FULL ACCESS** types and presses Enter without review, even for rules saved as insert-only.
  Switching tabs leaves the original terminal as the destination. A change in input ownership
  stops delivery.
  If the input line changes before typing starts, the writer drops the old response and uses
  fresh context once input settles. **FULL ACCESS has no per-rule AI call limit.** Retries and
  fallback requests can incur additional costs. The writer retries rejected requests after
  five minutes. For exhausted quotas it uses the provider's reset time when available.
  Configured stop conditions still apply. Explicit stops and uncertain writes never trigger
  an automatic replay.

  With FULL ACCESS off, the **AI calls left** meter explains the count. All terminals in one
  rule share 64 calls. Each request counts when it starts, so retries and fallback calls can
  raise usage above the number of terminal inputs. After the last call, the rule pauses when
  outstanding requests finish. Select **Resume** to start with 64 calls again. Clearing history
  or restarting the daemon preserves the remaining count.

  At startup, the daemon resumes older FULL ACCESS rules targeting all terminals when the
  history and counters confirm a budget pause. Manually paused rules stay paused.

  A daemon restart ends rules that target chosen terminals. After **Resume** reopens them,
  **Resume** on the rule restarts it in the terminals that resumed its targets (targets not
  reopened are left out). With several such rules, **Restart all (n)** at the top restarts them
  in one go; a rule the daemon rejects stays ended and shows why on its card.
  To change the targets use **Edit**: it has those terminals selected
  in their place, and targets not resumed yet must be picked by hand.

  Expand **AI work progress** to see the goal, completed work, remaining requirements, blockers,
  the reason for the selected step and the last five inputs. Only inputs submitted with Enter
  receive an estimated result on the next request. You can still edit or discard typed-only input.
  Models that reply in plain text may leave some fields blank.
  The working summary and comparison history stay in daemon memory until you clear all recent
  history or restart the daemon.

  With FULL ACCESS off, new AI writer rules **Suggest Git commits after completed milestones**. Edit existing
  rules to opt in. The writer looks for fresh evidence on the next turn after submitting an input
  with Enter to a detected AI CLI. This requires structured model output and a Git checkout on a
  branch. Manual context and typed-only rules are excluded. Auto Input continues and keeps the latest
  proposal per terminal. Open **Review changes** in the terminal results, even after a rule ends.

  Paths already dirty when the first instruction was prepared and currently staged files are excluded.
  Other terminals may have edited files since then. Use **Choose files** to pick up to 24 paths
  across pages for inspection. In the preview, check the files to commit and edit the subject before
  approving a **local commit**. You can review the remaining candidates with a new subject or dismiss
  the suggestion.

  Under **FULL ACCESS**, **Commit locally in Git after completed milestones** is on by default.
  AI selects the files and subject without waiting for approval, even if an older rule had
  delegation turned off. Turn off automatic commits to skip this feature. Recent terminal output
  must show completion and repository-relative paths. Iyagi records the changes locally before
  calling the model and commits only explicitly selected files whose contents still match.
  It skips unverified changes and continues without opening a review.
  **AI approved** appears next to the resulting commit ID.

  Approval uses the existing terminal log without sending an additional diff. Whole-file commits
  can include other edits to the same file. Separate Git worktrees help isolate concurrent tasks.
  The commit feature runs no verification commands and never pushes.

  The two-minute preview is bound to the branch, HEAD and selected changes. If the branch moves
  forward, request a new preview for paths whose base content is unchanged. The diff stays out of
  model requests. Sensitive patterns, links, binary files, filtered files and large files are excluded.
  Use your Git client if a single file exceeds the preview limit or hooks or signing are required.
  A quota handoff bound to the rule carries the latest approved commit ID and pending review status.
  Switching providers does not create a commit.

  The writer requests one revision for repeated or vague instructions such as “keep going”.
  When commit suggestions are enabled, detected Git writes share that one revision attempt.
  If there is still no concrete step, or continuous mode gets two completion replies, it waits
  without counting a send. FULL ACCESS retries NO_STEP after 60 seconds even without new output.
  When continuous work is off, longer interval or idle settings take precedence.
  A hook-reported approval falls back to Enter when its menu is not recognized on screen.
  Echoes and recognized status updates alone skip the next API call.
  After a wait, earlier logs remain available as background and only fresh output counts as
  new evidence. Fresh output and a matching trigger allow another attempt. **Draft now** requests one manually.

  In protected mode, **Draft now** requests review by default.
  Select **Awaiting approval** to jump to the next suggestion. If the terminal or AI connection
  changes, regenerate the instruction or reject it. Neither action counts as a send.
  Open **Review and edit lines** to accept, edit or reject lines and optionally turn off Enter.
  Instructions over 32 lines stay together. Each edit must fit on one line and the combined input
  must fit in 4,000 UTF-8 bytes. **Validate selection** shows the expected input and any issues.
  **Apply selection** updates only the draft. **Undo selection** restores the original text and
  Enter setting before final approval. It cannot reverse commands sent to the terminal. Restarting
  the daemon clears pending input and preserves the audit history.
  Confidence uses final human decisions on the same line position and text for the same rule,
  version, terminal and Enter setting. It adds one observation each to acceptances and misses
  (edits or rejections) before computing the acceptance rate. It cannot authorize automatic delivery.
  Call `automation.fields` with `rule_id`, `session_id`, the latest `review_id`, `submit`, `action`
  and ordered `choices`. For `preview` and `apply`, send one of `{"kind":"accept"}`,
  `{"kind":"edit","text":"replacement"}` or `{"kind":"reject"}` per line. A non-null `issue`
  prevents application. For `undo`, use `choices: []` and `submit: false`. After applying, undoing
  or losing a reply, refresh the draft and review ID with `automation.list`.
  Protected mode asks for extra confirmation on some commands that delete, overwrite, or deploy.
  Check the full instruction and target even when no warning appears. Each approval works once.
  In **AI configuration versions**, choose a new or existing AI rule. Import targets and advanced
  conditions from the rule form. Save, validate, compare, approve and publish. Validation checks
  settings and targets locally without contacting a provider. New rules start paused. Publication
  preserves an existing rule’s status and resets per-terminal progress. Finish pending reviews,
  deliveries and partial inputs first. Versioned instructions require approval by default. Choose additional
  confirmation for risky commands, also Enter and multiline inputs, or every instruction.
  A version pins the endpoint and model. An AI connection is required. Only the same configured
  address receives the saved key. Other addresses receive the goal and recent terminal output
  without credentials. Detected secrets are refused before saving. Keep sensitive text out of prompts.
  The daemon keeps one new-rule draft plus one draft and up to 20 versions per rule. For an existing
  protected rule, v0 captures its original settings. Rollback prepares a draft for the same checks and
  publishes a new version. Deleting a rule removes its version book. Reload after an uncertain reply.
  Call the control RPC `automation.versions` with `action: "read"`. Supply `rule_id` for an existing rule
  and the latest response's `revision` for every mutation. Send `save` with `spec` or `rollback` with
  `version`, then `validate`, `compare`, `approve` and `publish` in order. Use `discard` to remove just the draft.
  Approval records local confirmation without authenticating a separate reviewer.

  **AI input execution policy** is part of the versioned `spec.writer.policy.safety`. Omit it to keep
  the existing approval flow. Set `low`, `medium` and `high` to `approve`, `preview` or `block`. Only
  `low` accepts `auto`. Low risk requires an exact match for `pwd`, `git status`, `git status --short`,
  `git diff --stat` or `git diff --name-only`. High risk includes deletions, deployments and multiline
  input. Other instructions are medium risk. Classification uses text patterns. Check the target
  because terminal settings and the active program can change the meaning of an instruction.

  Set `min_confidence` to an integer from 70 to 95 (UI default 80). For the same rule, version,
  terminal, exact text and Enter setting, S counts manually approved successful deliveries and F
  counts rejected or failed proposals in retained history. Count each proposal ID once per category.
  The score is `floor(100 × (S + 1) / (S + F + 2))`. Automatic successes never increase it.
  Fewer than two manual successes, low confidence, high risk, duplicates and stricter confirmation
  thresholds require explicit acknowledgement before delivery. Clearing history or changing versions
  requires fresh evidence. **Draft and apply policy** may immediately deliver qualifying inputs.

  Reject a preview to dismiss it. Approval requests cannot send it. Detected sensitive input is blocked
  without exposing its text or issuing a review ID. Resolve the cause, then pause and resume the rule.
  Inspect `targets[].safety` and `audit.safety` for the decision, score and reason. Audit storage failure
  prevents delivery. Check the terminal before retrying uncertain delivery. Pending approvals are
  never replayed on restart.

  **Staged rollout** supports prompt, provider, model and risk threshold changes on published rules.
  Use full publication for schedule or targeting changes. After approval, select **Start with selected
  terminals** and choose 1–3 terminals, leaving at least one on the baseline. This preserves send
  counts and rule status. Resume a paused rule to start collecting results. Promotion defaults to manual
  and requires at least one successful delivery and the minimum observation time (1–86,400 seconds).
  Reaching either the error or rejection limit (1–20 each) or restarting the daemon stops the pilot.
  Stopping invalidates pending pilot approvals. Immediate rollback restores the previously approved
  version. It cannot undo delivered input. After promotion, resolve in-flight or partial deliveries first.
  The table counts successful deliveries, drafting and delivery errors, and approvals divided by all
  decisions in retained activity. Clearing activity leaves the live safety counters intact.
  Use `canary` with a `plan` containing `sessions`, `observe_seconds`, `max_errors` and `max_rejections`.
  Use `stop`, `promote` or `revert` to control the rollout. An identical retry of the last transition
  does not repeat it. After an uncertain response use `read` to check the rollout and active version.

  **Automatic assessment** runs in the daemon even with the panel closed. Opt in by adding
  `plan.auto` to the `automation.versions` canary request. The UI defaults are listed below.
  Percentages and percentage-point limits accept integers from 0 to 100.
  - `min_samples` requires 10 approvals plus rejections per cohort since rollout start (range 1–1,000).
  - `min_approval_pct`, `max_error_pct` and `max_rejection_pct` default to 90%, 5% and 10%.
    Approval and rejection rates use total review decisions. Error rate uses errors plus successful deliveries.
  - `max_approval_drop_pp`, `max_error_increase_pp` and `max_rejection_increase_pp` allow deterioration
    of 5, 3 and 5 percentage points respectively against the concurrent baseline.

  Once time and sample requirements are met and work has settled, the daemon compares unrounded
  rates. Exceeding a limit stops the pilot and restores the baseline. The absolute error and rejection
  count caps trigger rollback even during observation. Promotion requires outcomes in both cohorts
  and a successful pilot delivery. Insufficient samples hold the rollout. Manual promotion is disabled
  in this mode. Each input follows the policy of its assigned version. The candidate's `history[].decision` keeps
  the reason, timing, thresholds and aggregate counts for the lifetime of the version, even after
  activity is cleared.

  **Pause all automation** preserves each rule's status and pending reviews. It cannot retract
  delivered input. Resuming lets previously active rules check their triggers again. Call
  `automation.providers` with `{"action":"read"}`, then send `pause` or `resume` with the returned
  `revision`. Read again after a lost reply. The switch survives daemon restarts.

  Review, approve and publish a per-request timeout (1–120 seconds, default 120) and optional fallback
  in the AI settings version editor. An approved fallback receives the masked goal and terminal context.
  Only an exact match with the primary URL can reuse its key. Other destinations receive no key.
  Temporary failures retry after 2 and 4 seconds. Three consecutive failures or a server delay above
  20 seconds open the circuit for at least 60 seconds before a single recovery probe. Timeouts
  can switch immediately. Authentication errors and refusals never trigger fallback. The retry
  loop only covers generation, leaving approvals and terminal delivery single-use.

  **Provider status and requests** keeps totals for up to 64 URL/model pairs and the latest 100
  requests and control changes. Latency averages completed HTTP attempts. Only reported `usage`
  counts toward token and cost totals (`cost_usd` or USD `cost`). These amounts may differ from billing.
  Each attempt has an `X-Request-ID` and shares the proposal's `X-Correlation-ID` for audit lookup.
  Connection tests and AI summaries are excluded.

  **Automation diagnostics** shows totals since startup and recovery steps for recent issues.
  **Find related activity** uses a correlation ID to find retained proposals or job outcomes.
  After a delivery timeout, inspect the terminal for pending or executed input before approving again.
  The control RPC `automation.health` reports readiness after a successful loop check within five
  seconds, with no pending audit writes, restore failure or shutdown. `automation.diagnostics`
  also returns p95 latency for the last 128 jobs and RPC calls separately. Drafting and approved
  delivery count as separate jobs. The in-memory incident list retains up to 20 issues for 24 hours.
  Daemon logs rotate daily with a limit of 14 files. Automation diagnostics omit terminal text,
  credentials, and single-use review IDs.
  Choose an optional reason and reject to flag a false positive. **AI proposal quality** ranks
  rules using retained proposals, final decisions, confirmed delivery attempts, reported false
  positives and repeats. The score never grants approval. Feedback stays local and expires with history.
  For the same rule, terminal and Enter setting, a repeat is held for 10 minutes after
  rejection, 1 hour for wrong context or 24 hours for other reports. Some wording variations
  such as “check” and “please verify” count as repeats. Masked and clipped inputs are excluded.
  Once a repeat is detected, automatic requests wait for new output or the end of the hold.
  Fresh output lets the writer propose a different action during the hold.
  **Draft now** lets you review a repeat. Approving it clears the hold.
  **Recent activity** keeps up to 1,000 automation events on this computer. Search inputs, rules,
  reasons and IDs across all pages. Each page shows up to 50 entries. Sort by time or
  filter by rule, status, and terminal. Expand an entry to see the proposal, decision, and delivery
  timeline, available for new proposals only. Fields containing detected credentials are masked.
  CSV and JSON exports include all matching pages in the selected order. Check commands and
  identifiers before sharing a file. The default has no age limit. Choose 1, 7, 30, 90 or 365 days
  and confirm to remove expired entries immediately. **Clear all history** also removes entries
  outside the current filters. Rules, terminal output and previously exported files remain.
  The daemon blocks delivery if it cannot save the approval. **Sent** confirms delivery to the
  terminal. Check the terminal for the command result or before retrying an unconfirmed delivery.
  Multiline instructions require bracketed paste.
  If the terminal display has not responded and settled within two seconds of typing, the app
  withholds Enter. Inspect the remaining input before continuing. Clear or submit multiple lines
  manually. Values that
  look like keys, tokens, or passwords are masked, and the API key stays in the OS keychain. API
  failures are retried or reported by cause. The rule ends when AI reports completion unless
  **Continue without a send limit** is selected.
  **When quota runs out** can hand the goal and work history to an available or explicitly selected
  AI in the same directory when the CLI allowance or writer API quota is exhausted. Send counts and
  stop conditions carry over. Rules can stop on a phrase, a run count, unchanged turns, or an end
  time, and can be limited to specific AI CLIs. The daemon runs them with the window closed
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

**Project workspaces**

- Search for **Project workspaces** with Ctrl/Cmd+K. Name and save the current layout or open
  an empty project. Switching projects reloads the window.
- Tab order, splits, focus, host, session references, last working directory and scroll distance
  from the bottom persist. With more than 32 terminals, hidden views attach on demand.
- Live PTYs reconnect. After a daemon restart, ordinary shells reopen retained output. Choose
  **New shell** to start a fresh PTY without resending commands. Agent conversations follow the
  existing resume settings.
- Only terminal type, color and locale overrides are eligible for storage. Set `LANG` for the
  selected pane’s next shell. Changes made inside a running shell are not collected.
  Existing PTY journals have separate retention rules. Avoid printing secrets in the terminal.
- The local daemon keeps up to 16 layouts of 512,000 bytes each. A failed or interrupted
  save preserves the last checkpoint. For conflicting edits, save a recovery copy under
  a new name or confirm restoration. Only inactive, non-default layouts can be deleted.
  Deleting a layout leaves running PTYs and output journals intact.

**AI agent awareness**

- Detects Claude Code, Codex, OpenCode, Kimi CLI (`kimi` or `kimi-code`) and MiniMax Code (`mcode`)
  by observing processes in each pane. The pane header shows agent, session, provider,
  model and effort, and panes, tabs and the window title carry working/waiting markers
- Ended sessions offer **Resume** in place, and the recent agent sessions dialog jumps to,
  resumes or forgets a session. On relaunch, restored panes resume their conversation — at most
  three at a time, and not while host memory is critical
- Kimi Code and MiniMax Code reopen in the original working directory with `--session <ID>`.
  IYAGI identifies the conversation from Kimi Code's session lock or, on macOS and Linux, from
  the log file MiniMax Code keeps open. If no ID was recorded, run `kimi --session` or
  `mcode --session` in that directory to choose a saved conversation.
- Notification center for permission requests, questions, finished responses and finished
  managed runs, with desktop notifications while the window is hidden. Claude's questions
  and permission requests and Claude/Codex finished responses need no setup; the rest works
  through Claude/Codex hooks and an injected OpenCode plugin — your global CLI config is never edited
- **Swarm for agent terminals**: agents you start in separate terminals on one checkout are told when
  another one edits a file they read or edited. The note reaches the agent on its next tool call and the
  terminal in the notification center. Idle agents stay asleep and terminal input stays untouched.
  Agents list each other with `iyagi-termd swarm peers` and write to one peer or to
  everyone in the repository with `iyagi-termd swarm send`; each note carries the full command. An agent
  that opens a file a peer is editing is told so on that same call. File notices need the CLI's
  `PostToolUse` hook:
  - For Claude Code and Codex, choose **Apply** in the corresponding hook card in Settings, including
    when upgrading a partial installation. Start a new session and trust new Codex hooks in `/hooks`.
    When `PreToolUse` identifies edit or patch targets, a reservation held by another terminal on the
    same daemon blocks the entire call. The notification identifies the owner and file. Reads can
    continue. Review the changes before retrying. Reservations end at turn, session or terminal end,
    on daemon restart, or 15 minutes after the last reservation of each file. Check the daemon connection
    if a recognized edit cannot confirm ownership.
    A symbolic link and its target share a reservation even when creating a new file.
    If a link cannot be resolved, for example because it loops, use the target path directly.
  - Shell writes and tools without a pre-edit hook can bypass this coordination. Run
    `iyagi-termd swarm claim src/a.rs src/b.rs` before editing and proceed only on success.
    Run `iyagi-termd swarm release` at handoff to free all reservations held by this terminal.
  - Kimi Code: add `PostToolUse` and `UserPromptSubmit` to `config.toml` with the command the handoff
    dialog shows (`… hook --agent kimi`). Kimi takes its notes at the next prompt, not after a tool call
  - MiniMax Code: add `PostToolUse` to `~/.minimax/hooks.json` (with top-level `"enabled": true`) with the
    same command and `--agent mcode`
  - OpenCode: nothing to set up. The plugin Iyagi injects into its terminals reports file paths and
    adds the notes to the next tool result
  - Gemini CLI reports no file edits; it reads notes with `iyagi-termd swarm inbox`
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
- Queue drawer (`Cmd+B` / `Ctrl+B`) with a managed-run overview (counts by state, progress bar, new run), wait reasons, priority and resource changes, cancel, attach and terminate; running AI mission processes are listed there too with the time since their last output, counted in the running total, and open their board for management
- Idempotent starts — replaying a request never launches the CLI twice
- One daemon and one app instance per user and data directory. Terminals outlive the window
  and the app, but not a daemon restart. **Settings › General** shows when the running daemon is
  older than the installed one and restarts it after a confirmation

**Resource governance & monitoring**

- Admission checks in a fixed order — telemetry freshness, host pressure, 8 concurrent managed
  jobs, CPU slots, reservation budget, memory headroom — with a 64-job queue whose priorities age
- Memory pressure from the kernel's own verdict (macOS memory-status level, Linux PSI) plus a
  1 GiB available floor; CPU pressure at 85 % / 95 % used. Thresholds ship inside the daemon
  ([defaults.json](docs/implementation/defaults.json))
- Resource strip with CPU, RAM and pressure, disk, network, the AI agents in your terminals and
  the managed queue, plus 5-minute graphs with per-metric source and quality labels
- Flow-controlled output (a slow view blocks only itself) and rolling session journals
  (128 MiB per session, 2 GiB in total, 7-day retention; closed segments of sessions idle for an
  hour are stored gzip-compressed and still replay)

**AI missions (preview)**

- Hand a goal to an AI team: a Lead conversation, task list, run details, a single decisions
  panel and result acceptance. Underneath is a daemon engine with plan validation, DAG
  scheduling, isolated Git worktrees, budget gates and recovery, plus Codex, Claude Code,
  OpenCode and Kimi Code adapters
- In **New AI mission**, enter a goal and choose or create a group. If you have no saved team, **Autonomous** mode suggests signed-in CLIs for the roles they support. You can edit the assignments before starting.
- Open **Mission overview → Mission map → Groups** to monitor missions across repositories. Groups are saved locally per project. Deleting a group leaves its missions running.
- **Mission overview** opens in **3D rooms** the first time and then remembers the view you choose per project. Rooms are zoned by repository or group, with an **Attention list**, **Saved views**, **Arrange rooms** and **Group instructions** to the Leads of several teams.
- In **Team monitor**, select a role to see its tasks and their dependencies. Open **Check first** for decisions and requests for input.
- AI missions are enabled by default in release builds. A full real-model mission has passed end to end on macOS with a Codex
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

For the desktop app on Debian Bookworm, install the native packages used by the
[Linux CI build](.github/workflows/ci.yml) before running Tauri.

```sh
sudo apt-get update
sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

Clone the repository and install the frontend dependencies.

```sh
git clone https://github.com/sh2orc/iyagi-term.git
cd iyagi-term
npm ci
```

Choose one way to run the app from the repository root. Both use port 1420.

- **Browser preview** — Run `npm run dev:frontend` and open <http://localhost:1420>. This uses a mock daemon. Stop Vite with `Ctrl+C` before switching to the desktop app.
- **Desktop app with the real daemon** — Run `npm run tauri dev`. This builds and stages `iyagi-termd`, starts Vite and opens the desktop window. The app connects to the daemon and starts it if needed. Use the desktop window for [CLI setup and your first mission](docs/orchestration/USER_GUIDE.md#quick-start).

If the installed app is already using the same data directory, launching the dev app brings the existing window forward. Quit the installed app first to open the development build.

### Tests and packaging

```sh
npx playwright install chromium webkit       # once per machine, for the browser UI tests
npm run typecheck && npm run test:unit       # TS + vitest unit tests
npm run test:mission-ui                      # Playwright mission UI tests against a mock daemon
npm run test:terminal-ui                     # Terminal UI in Chromium and WebKit against a mock daemon
IYAGI_TEST_DAEMON=1 IYAGI_FIXTURE="$PWD/target/debug/term-fixture" \
  npm run test:terminal-ui                 # Optional: real daemon and PTY fixture
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build -p iyagi-termd -p term-fixture --locked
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

### Self-development loop

An agent that edits IYAGI from a terminal inside the installed app must not rebuild or restart the
daemon it runs in. `scripts/selfdev.sh` gives it a separate build and data directory.

```sh
scripts/selfdev.sh check                               # build daemon + fixture into target/selfdev, smoke the binary
scripts/selfdev.sh check -p iyagi-termd --test swarm   # the same, plus the cargo tests you name
scripts/selfdev.sh daemon                              # run that build on .data/selfdev (foreground)
scripts/selfdev.sh app                                 # desktop app + daemon on their own data directory and dev port
scripts/selfdev.sh stop                                # stop the daemon `daemon` or `app` left on that data directory
scripts/selfdev.sh lint [host|windows|linux]           # CI's clippy gate before a push, also for the other two platforms
```

The daemon keeps running after the app closes, so `daemon` and `app` first stop the one an earlier run
left on the self-development data directory; otherwise the app would attach to the old build.

`lint` runs CI's `cargo clippy … -D warnings` with the toolchain CI pins, for this machine and as a cross
check for Windows and Linux, so a mistake that only another platform compiles is found before the push. The toolchain and its targets go to `target/selfdev/lint`, not into
your rustup.

The script drops the `IYAGI_*`, `TS_RS_*` and `CARGO_*` variables a terminal inside the app inherits.
With them set, a test run writes into the live data directory or rewrites `src/generated`. It refuses
to build with less than 8 GiB of free disk, and on macOS the first run starts from a copy-on-write
clone of `target/debug`, so only this workspace compiles. The installed app keeps running the released
daemon; a change reaches it with the next app build.

`app` runs `tauri dev` from `target/selfdev` with its dev server on port 1431 (`IYAGI_SELFDEV_PORT`), so
it starts next to the installed app and next to a dev app started with `npm run tauri dev`. Like every
dev run it restages `src-tauri/binaries/iyagi-termd-<triple>` with the debug daemon. It
selects its data directory with `XDG_DATA_HOME`, and its terminals inherit that variable: a tool
that keeps its login under the XDG data directory (OpenCode) starts logged out there. Terminals of
`daemon` keep your own environment. Hooks registered in your CLI configs find the daemon that owns
their terminal through `IYAGI_DATA_DIR`, so an agent in a self-development terminal reports to that
daemon and not to the installed one.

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

**0.1.51** is the current release. **R1 — local terminal + managed execution** has shipped since
0.1.0, and each release since has refined resource governance, agent awareness and input; see
[RELEASE.md](RELEASE.md) for the history.

- **O1 — AI missions: a preview in release builds since 0.1.40.** The daemon engine,
  storage, RPC, adapters and the full mission UI are in place, and a complete real-model mission
  (plan → two builders → integration → sandboxed verification → independent review →
  acceptance) has passed on macOS. Still open: compatibility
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
