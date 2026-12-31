# Release notes

Installers are published as [GitHub Releases](https://github.com/sh2orc/iyagi-term/releases),
one per version (tag `v<version>`), and the latest is linked from the [README](README.md#download)
with its SHA-256. How releases are built, signed, notarized and published:
[releases/README.md](releases/README.md). Korean summaries: [RELEASE_KR.md](RELEASE_KR.md).

## 0.1.51 — 2026-12-31

- **Use several AI CLIs on one mission.** Pick the AI coding CLIs when you create a mission: they share the building work, and another CLI reviews when one is available. A running mission shows which CLIs are working and which have a free seat, and you can add another CLI. A CLI that is not signed in gets a **Sign in to …** button.
- **Decide automatically** (off by default, per mission) answers decisions for you while the app is open: it applies plans, allows command requests, and retries or replans failed tasks. Cost limits and stopping always stay with you.
- **Terminal links** in Mission overview pass the answer of one terminal to the AI CLI in another: as is, summarized by an AI connection, or with a next instruction. Values that look like secrets are masked, and paired devices cannot create or control links.
- **Mission overview** can start drafts, pause, resume, stop and archive missions, with undo for archiving. Rooms and cards keep their place while states change. It also keeps working with many saved missions: from roughly 28 missions on, the list could come back empty.
- **Conflicts between tasks are caught.** Results of two tasks that changed the same file are joined for the task that needs both, and conflicts without markers (binary files, a file deleted on one side) are no longer passed on unnoticed.
- **Runs recover better.** If saving a finished run's result fails, the daemon retries without calling the AI again, and **Retry save only** does it by hand. A CLI that exits without a final result is restarted once when that is safe, and a failed planning CLI hands over once to the team's backup CLI.
- **Ended missions expire.** The messages and results of a mission that ended more than 30 days ago are deleted; its goal and result commit stay. **Pin content** keeps them.
- **Auto Input:** after a daemon restart, **Resume** or **Restart all** continues the rules that ended, in the terminals you reopened. Rules no longer cut into text that is still being written.
- **Terminals:** when a broadcast does not reach a pane, only that pane is held until you press **Resume input**. Slow mission requests no longer hold up typing or resizing. Quitting from the Dock or logging out on macOS saves the last layout and drafts first, and quitting warns about an unsaved Auto Input draft.
- **Setup:** register a mission API key in the app (kept in the system credential store), prepare a folder for Git from the new-mission screen, and use CLIs installed through asdf. Up to 8 managed jobs run at once instead of 2 when CPU and memory allow.

**Before you update:** this version moves the database to schema 17, which 0.1.50 and older cannot open. To be able to go back, quit the app, stop the daemon and copy `~/.local/share/Iyagi/data` first. The first cleanup of missions that ended more than 30 days ago runs about 30 seconds after the new daemon starts, and 0.1.50 cannot pin them, so copy that folder too if you need their messages.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals. Do this before adding several CLIs to a mission: the 0.1.50 daemon ignores the extra CLIs without saying so.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  31,953,709 bytes
- SHA-256  `7b16015063256cd505620804c558177e555bc045361e0c297225287e78b24fcd`

## 0.1.50 — 2026-12-22

- **Pick AI mission models by LLM.** Model menus are grouped by LLM (Codex, Claude Code, GLM, MiniMax, Kimi) and list each model once. GLM and MiniMax connections are no longer labelled "Claude Code". **Search models** filters by model, CLI, connection or effort. A draft team can be compared with its saved team, with **Restore saved settings**, **Undo** and **Redo**.
- **Kimi Code can work as a mission agent (experimental).** It needs the Kimi CLI and `kimi login`. Shell commands are refused, edits stay inside the workspace, and effort cannot be chosen.
- **Codex connection checks.** **Check Codex connections** tests sign-in, model, effort and permissions without starting a task (subscription sign-ins only). A failed Codex task shows the specific reason, with **Check connection only** and **Check session and retry**.
- **Running missions are easier to follow.** Tasks that would edit the same paths wait for each other (**Waiting for edits**) without using up attempts, and you can jump to the task that holds the files or give it instructions. Under a running log, one line shows the process state, the PID and the time since the last output. Agents based on Claude Code log one line per finished read, search, edit or command, never the contents. Task details say when a task waits because two runs already use the same model connection. Team lists show instructions that could not be sent and replies that still wait for delivery.
- **Mission overview opens in 3D rooms** on the first visit and then remembers your choice per project. Rooms are zoned by repository or group. **Attention list** and **Mark reviewed** track what you have checked, **Saved views** keep named sets of rooms, **Arrange rooms** moves several rooms with a preview, undo and **Move history**, and **Group instructions** sends one request to the Leads of several teams.
- **Swarm: file reservations for Claude Code and Codex.** An edit reserves its files, and an edit from another terminal to the same file is refused with a notice that names the owner and the file. Reading stays possible. Reservations end when the turn, session or terminal ends, or 15 minutes after the last reservation. `iyagi-termd swarm claim <files>` and `iyagi-termd swarm release` do the same by hand for shell writes. The "recently edited" warning now covers the last 15 minutes instead of 2 hours.
- **Less disk use, faster CLI detection.** Journal segments of sessions idle for an hour are compressed with gzip (about 6.6× smaller in our measurement) and still replay. Workspaces of ended missions are removed after 7 idle days. Detecting installed CLIs on Apple Silicon takes about 1 second instead of 2–3.
- **Queue drawer** has an overview of managed runs, lists running AI mission processes with the time since their last output, and lets you change the priority of queued runs. A managed run without a window shows why it failed.
- **Security.** **Input history** in Settings › Hosts shows how much input this computer and each paired device sent in the last 30 days: counts and bytes, never the text. Auto Input masks more secrets in text it sends to an AI (values of names ending in `key` or `pass`, Slack and Discord webhook addresses, `.netrc` passwords).
- **Resuming a Claude Code session always starts with every permission allowed** (`--dangerously-skip-permissions`, no sandbox), whatever the autonomy and sandbox settings say.
- Fixes: a finished mission run could stay "running" for hours; the usage badge no longer pushes the buttons out of a narrow pane header.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals. Then choose **Apply** on the Claude and Codex hook cards in Settings, start new agent sessions, and trust the new Codex hook in `/hooks`. Until the daemon is restarted, file reservations stay off and edits work as before.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  31,511,810 bytes
- SHA-256  `91d7b551a61183221c74c312a4b90e7239cc6c585363f1812d76f3a2359da202`

## 0.1.49 — 2026-12-21

- **Claude Code and Codex now run inside their own sandbox when full autonomy is on (macOS default).** They still work without approval prompts, but file writes stay in the working folder and the internet is blocked. Codex also blocks local ports; Claude cannot read SSH credentials. If a task needs package installs or `git fetch`, turn on **Allow network access inside the Codex sandbox**, or turn off **Keep Claude in its sandbox** / **Keep Codex in its sandbox** in Settings. The `ccd`, `ccg` and `ccm` shell functions use the same sandbox once you apply them again in Settings; set `IYAGI_NO_SANDBOX=1` for the old behavior. A Claude profile that brings its own `--settings` is not sandboxed and asks for permission instead. Windows and Linux keep the previous behavior.
- **Swarm for agent terminals.** Agents you start in separate terminals on one checkout are told when another one edits a file they read or edited, and can write to each other with `iyagi-termd swarm peers` and `iyagi-termd swarm send`. Nothing is typed into a terminal and idle agents are not woken. Claude Code and Codex need one click on **Apply** on their hook cards in Settings (Codex also asks you to trust the hook in `/hooks`); Kimi Code and MiniMax Code need a config entry; OpenCode needs nothing. Setup per CLI is in the [README](https://github.com/sh2orc/iyagi-term#readme).
- **Tool deny rules for Claude Code.** With the hook applied, calls that reach credential stores or the Keychain, `sudo`, disk wipes, shutdown, `rm -rf /` and downloads piped into a shell are refused even when permission checks are off. The rules match text, so a harmless command that mentions a path such as `.ssh/` can be refused too.
- **Starting an AI mission is simpler.** Mission overview lists your **Drafts** and has **Create team**. The composer shows goal, folder, model and permissions at the top, offers example goals, accepts a Git folder dropped onto **Repository**, and keeps your edits per team. Compare saved teams side by side, copy models from one team to another, and click a role to change only its model and effort. Saving a team is optional.
- **Quick setup** shows one provider at a time behind a row of provider tabs and remembers the last one you used.
- **Mission overview** links straight to the failed task, moves to the next team's request after you answer, and brings you back to a reply you left unfinished in another team.
- **Auto Input** no longer answers the same approval menu every 3 seconds forever: it waits 10, 30 and then 60 seconds between answers and notifies you once when the menu does not go away. An AI-written rule that targets every terminal is always saved in protected mode, and more commands that discard work or run inline code (`git restore .`, `git branch -D`, `python -c`) need your confirmation.
- **Security:** plain `http://` AI addresses are accepted only for this computer, paired devices can no longer create or change Auto Input rules, and journals, logs and the database are readable only by your account. The daemon also counts terminal input per minute by source (this computer or a paired device), never the text, and deletes the counts after 30 days.
- MiniMax panes (mcode and ccm) are tinted yellow and Kimi panes teal. Colors you chose yourself stay.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals. Then open the Claude and Codex hook cards in Settings and choose **Apply** once to get the new hooks.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  31,232,886 bytes
- SHA-256  `a71bea8a1e97258bd5650676ad343f97d7349b56f4c120f7d485add584b32bde`

## 0.1.48 — 2026-12-21

- **Choose the model and effort for a whole AI mission team at once.** New AI mission and Quick setup offer **Use for whole team**, a **Reasoning effort** level, a per-role view and **Undo**. A model or effort level that is no longer available is flagged, and one click returns only those roles to their defaults.
- **Change a task's model after a failure or a rate limit** from Team monitor, Mission overview or AI Office. Compare the new model with the current one, then choose **Retry with this model**. Search by name and effort (`codex high`), filter by CLI and effort, and see why a connection is unavailable. Your drafts stay in place, and a mission can turn off automatic backup models when a rate limit is reached.
- **Lead repairs are visible.** When the Lead takes over a failed required task, that task and the tasks waiting only on it appear under **Waiting**, with **View Lead repair plan** and **Review repair plan**.
- **AI Office and Team monitor:** seat search (`#7 Codex high`), replying or reviewing an approval request in place, separate instruction and answer drafts at one desk, a **Live output** switch, and task numbers that tell apart parallel agents in the same role. Mission overview now counts running tasks and tasks waiting for input separately.
- **Terminal GPU rendering is steadier.** Reattaching a pane no longer clears the glyph cache that every terminal shares, shader objects are released after linking so pooled GPU contexts stop piling up, and a pane that stays on the basic renderer shows one notice pointing to Settings → Terminal.
- **Auto Input** waits for a CLI that freezes for several seconds (seen with mcode) instead of leaving typed text without Enter, closes a paste it opened when a write fails midway, keeps a provider pause when a reply arrives after you leave the page, and the notification list keeps showing whether a rule failed, paused or ended after the toast is gone.
- Queued workloads that only observe can change their reservation and CPU slots from the queue drawer before they start.
- Smaller fixes: scheduled commands with control characters are rejected in the dialog instead of being skipped when they run; the memory cap field has − / + buttons (0.01 GiB steps); network rates below 1 B/s show correctly in the status strip; spinner-only title changes no longer rebuild Mission overview and AI Office; Tab reaches buttons in Settings, the layout editor and the mission pages on macOS; terminals running Gemini CLI show their model.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  31,132,488 bytes
- SHA-256  `3945ab59b14ccd83fb29eb554c69b856bfd870e556b994daf0d14370de5384cc`

## 0.1.47 — 2026-12-21

- **Work with the AIs as one team** (early): see each agent's recent output as speech bubbles, send one instruction to several agents, and follow their messages and delivery state in Team monitor. Codex can message teammates while running; other runtimes receive messages on their next run. New task batches run in parallel by default. Communication between real CLIs has not been verified yet.
- **Changing a task's model** now holds: the run is told which role and connection it has, and an earlier provider's sign-in error is no longer passed on as a requirement. Changing the model keeps the task's role and leaves team defaults alone.
- **Live conversation** in Mission overview and **Talk** in AI Office: read each terminal AI's recent output, quote it into a draft, pin the screen, and send one line to one AI or several, with unread and waiting filters.
- A failed Auto Input shows the cause in your language and keeps the model's reason for holding or declining.
- The 3D space and team views no longer use Three.js, long run logs search and scroll faster, and office seats stay reachable by keyboard.
- A run that stops to ask a question is shown as **Ended with a question** with a button to answer it. You can write your own answer, or draft a reply that keeps the current assignment.
- Fixed a dependency failure mark that stayed on a task after its predecessor was retried.
- **Mission overview** is simpler: All, Needs attention and Running are up front; other views, filters and run tools are folded away.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  30,982,705 bytes
- SHA-256  `cf2df8bdedaf496a35864d5534d7150b2026eaa6c7d541901705611fa4cb3f24`

## 0.1.46 — 2026-12-20

- **Team monitor** shows the whole flow from plan to acceptance. Open each stage's records, follow the current stage, and jump from a verification or review finding to the run behind it and back.
- Mission dashboard output shows the latest line, marks problems and keeps the most recent issue visible.
- Run records show Codex's automatic review results and each command's exit code, duration and changed files. With FULL ACCESS, further approval requests that reach the app after that review are declined.
- Auto Input types a long generated plan as it is instead of asking the model to shorten it or failing.
- Clicking a toast copies its text.
- Lower CPU use in the daemon: PTY output that arrives in small pieces is merged into fewer records, and agent logs and journals are no longer re-read from the start.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  30,907,455 bytes
- SHA-256  `de58f36485b46dedab14b34919525960d14ad01f407ade7188569689863a5bf3`

## 0.1.45 — 2026-12-20

- **New AI missions start with FULL ACCESS.** Agents apply plans and change code in their workspaces without asking. You still accept the final result, and network, cost, role and path limits still apply. Existing missions are unchanged. Choose **Review the plan first** to approve the plan yourself.
- Missions are no longer stopped by active time, start or attempt counts. Provider usage limits, parallel runs and cost caps still apply.
- **Mission overview** adds a dashboard with per-mission cards, search and filters, pinning, batch actions, a 3D spaces view, live output and progress.
- Fixed screens that showed raw translation keys instead of text (mission list, managed-run profile editor, quick setup, mobile home).
- Lower CPU and disk use in the daemon: less copying on the terminal output path and fewer periodic scans.
- FULL ACCESS Auto Input only answers an approval menu that is currently on screen, not one that already scrolled by.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  30,884,669 bytes
- SHA-256  `87293dd370ef4f76db4d011621c90541b77a66557a34bf5e1c2de85d7e4d984c`

## 0.1.44 — 2026-12-18

- **Mission overview** now groups missions across repositories. Each ring shows running missions and those needing attention. Select a mission to open **Team monitor**.
- The wider **New AI mission** workspace lets you create a group or add a mission to an existing group. Groups are saved locally per project. Deleting a group leaves its missions running.
- With no saved team, **Autonomous** mode suggests signed-in CLIs for the roles they support. When a technical approach fails, the team can request an alternative plan within the existing limits. You still control permission changes and final acceptance.
- Improved detection of Codex sign-ins made in a terminal so the app can clear a stale login prompt.

After updating, save your terminal work and restart the daemon in **Settings → General**. Restarting closes open terminals.
On Linux, some mission controls or keyboard focus indicators can still fall outside small windows.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  32,072,379 bytes
- SHA-256  `7655f00239cca8fc989b67806b831bec946528b7241a3114d4eced2ce742165b`

## 0.1.43 — 2026-12-18

- Assign different AI CLIs to planning, implementation, review and conflict resolution in **New AI mission**. Start directly or save your choices as a reusable team.
- Choose **Distribute CLIs** to set up roles automatically. **Fill empty roles** keeps your manual selections. You can undo the last change.
- Missions now open in **Team monitor**. Select a role to see its model, tasks and dependencies. **Check first** brings pending decisions and requests for input together.
- The **Start task** button now shows why it is disabled and links screen readers to the affected roles.

On Linux, some mission controls or keyboard focus indicators can still fall outside small windows.

The Apple Silicon DMG is signed with Developer ID, notarized by Apple and stapled. Windows installers remain on [0.1.41](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.41).

- Size  32,071,354 bytes
- SHA-256  `b449854cbe6a8f0e7081af700065cb731407740f1a31f815a57321f10a9a6fd6`

## 0.1.42 — 2026-12-18

- Improved terminal and automation workflows, including feedback after reopening the automation screen.
- Improved the layout and accessibility of the workspace toolbar, terminal overview, and mission setup on smaller screens.
- Updated automated checks for current keyboard navigation, accessible names, and browser recovery behavior.

Known issue: some mission screens can leave keyboard focus or controls out of view on Linux at small window sizes.

The macOS Apple Silicon DMG is Developer ID signed, notarized and stapled. SHA-256: `10d8416d0e3f3dd37adda76ce97edb1ed32aec55131acdeb70b5cabc27afdc14`; size: 32,064,609 bytes. Windows remains on 0.1.41.

## 0.1.41 — 2026-12-15

A layout fix for split terminals on top of 0.1.40.

- **Split panes share the window again.** In 0.1.40 a split could size itself to its content, so one
  side of a split could take more than its share of the window. Panes now fill their slot by the
  divider ratio, whatever the terminal output's width.
- Minimum pane sizes come from the split tree: each slot reserves room for the panes nested inside
  it, and a maximized pane needs only its own minimum. When the window is smaller than the layout
  needs, the split area scrolls instead of squeezing panes.
- The daemon's code did not change, so restarting it is optional. Settings › General may still mark it as
  outdated because the version number changed; a restart ends the open terminals.
- The macOS DMG is signed with Developer ID, notarized and stapled. The Windows x64 installers are
  built from the unmodified `v0.1.41` tag, are not code-signed, and have not been tested; Windows
  moves from 0.1.29 to 0.1.41, so it also gets everything in 0.1.30–0.1.40.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.41_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.41/IYAGI.Term_0.1.41_aarch64.dmg) | 30 MB (31,369,367 bytes) | `108f39f0c88047231e35b807c7447871234cbb7553e0dd6e2ce57be342115e99` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.41_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.41/IYAGI.Term_0.1.41_x64-setup.exe) | 19 MB (19,694,329 bytes) | `b82ada18d781a81505b3635ecef6e9e5ad9362a14779e7d0fb5aef87cde4ea96` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.41_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.41/IYAGI.Term_0.1.41_x64_en-US.msi) | 27 MB (27,963,392 bytes) | `e0b7451bc259817df036a52df1e55c16807308d28568726718a89204127f9954` |

## 0.1.40 — 2026-12-15

Switching a terminal to **Kimi** now opens an interactive Kimi tab, auto input no longer types twice when a
write only partly reached the terminal, and **AI missions** are available as a preview in release builds.

### Handoff

- **Kimi opens interactively.** *Continue with another AI* → Kimi opens Kimi beside the current terminal, closes
  the original pane and sends the previous task once Kimi's chat input is ready. If IYAGI cannot confirm that the task arrived, it
  does not send it again; **Send previous task** and **Discard** let you finish by hand. Scheduled switches
  still run the task once with `--prompt`.
- When an Auto Input rule drives the terminal, the handoff dialog says that the rule stays on the old terminal
  and offers **Schedule the rule's quota switch**, which carries the rule over to the new AI.
- A switch that needs a login says so and offers to check the quota again.

### Auto input

- A write that may have partly reached the terminal is no longer resent, and no Enter is added to it, so a
  slow or blocked terminal does not get the same input twice.
- An empty AI reply types nothing and says why, instead of sending an empty line.
- Line review: when a new proposal arrives while you are editing, your edits stay visible next to it and you
  choose **Apply new proposal** or keep them for copying. A request whose goal changed while it was being
  submitted is not sent.
- Commit suggestions can show a new AI message to apply, the model list can be refreshed (the previous list
  stays selectable when a refresh returns nothing), and rule history shows the run priority.

### Missions

- **AI missions in release builds.** Settings › AI work no longer reports *unsupported* in the installed app;
  missions are served as a preview. `IYAGI_MISSION_PROTOCOL=0` turns them off.
- A verification command that the repository cannot run is marked and can be cleared before starting.
- Finding evidence and dismissal reasons can be reloaded, unarchiving confirms its result, the task list
  offers *Clear search and filters*, and the mission list can be used from the keyboard alone.

### Terminals and app

- Terminal search finds words that the shell wrote in several pieces on one line, including after line-editor
  backspaces. Journal search says when it hit its limit.
- The exit reason shows when output recording stopped because the disk was full or the journal reached its
  limit.
- Closing a terminal keeps the pane open when the close cannot be confirmed. Broadcast input does not send file
  paths to panes on another host, and the mobile view refuses pasted hidden control characters.
- Settings: a failed save offers **Retry save**, restarting the daemon tells you how many terminals it ends,
  and API keys shorter than 8 characters are refused.
- Agent sessions can be filtered, the move-to-tab list jumps by first letter (Korean initial consonants too),
  layout groups can be reordered from the keyboard, repeated toasts show a count, profiles can be restored to
  the defaults, and the host diagnostic report can be copied.
- Clearer messages for a slow home-folder check at startup, a page that failed to load, the project limit, and
  saving a layout while a terminal is still starting.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The changes
  above, AI missions included, need the new daemon; until then Settings › AI work still reports
  *unsupported*. Restarting ends open terminals; agent conversations can be resumed from each pane.
- AI missions are a preview: compatibility with other CLI, OS and sign-in combinations and Windows native
  recovery are still open ([implementation status](docs/orchestration/IMPLEMENTATION_STATUS.md)).
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.40; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.40_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.40/IYAGI.Term_0.1.40_aarch64.dmg) | 30 MB (31,378,290 bytes) | `317b9598bf7eb5903ec78ad6e0e91459507f26d054bf487a04dd7a3145ec1875` |

## 0.1.39 — 2026-12-15

**FULL ACCESS** rules no longer have an AI call limit, auto input can keep several AI connections, and a
text rule can send only to the terminals that have not received it yet. Read the first point if you use
FULL ACCESS: it changes what a rule may cost.

**Changed: no AI call limit under FULL ACCESS.** A FULL ACCESS rule no longer stops after 64 AI calls.
Retries and fallback calls keep costing money until the rule stops or one of its stop conditions is met.
A rejected request (address, model, credit) is retried after five minutes instead of stopping the rule, and
an exhausted quota waits for the reset time the provider reports. FULL ACCESS rules for all terminals that
had stopped on the 64-call budget resume when the new daemon starts; rules you paused yourself stay paused.
Rules with FULL ACCESS off keep the 64-call budget.

### Auto input

- **Several AI connections.** Save more than one API address, each with its own key and an optional name,
  and pick the one in use. Switching applies at once to every AI rule without its own address and checks
  the connection. Keys stay in the daemon, one slot per connection.
- **FULL ACCESS commits on its own.** Under FULL ACCESS, *Commit locally in Git after completed milestones*
  is on by default and needs no approval. A file that also holds other changes is skipped and the rule
  keeps going instead of waiting for a review. Nothing is pushed. With FULL ACCESS off, commit suggestions
  work as before.
- **Send only to terminals that have not received it.** When a text rule has already reached some of its
  terminals, **Send now** warns that the others would get the text twice and offers **Send to unreceived
  terminals only**. A terminal whose earlier send is still queued is left out instead of the whole request
  being refused.
- **After a daemon restart,** a rule aimed at chosen terminals ends. Once you resume those terminals,
  **Edit** on the rule has the resumed terminals selected in their place; save to restart it.
- When several terminals of one rule report the same event within five seconds, you get one toast and one
  notification instead of one per terminal.
- **Pause for review** and **Retry this terminal only** no longer fail when the rule changed in the
  meantime, and a double click or a held key no longer confirms the delete, send-to-unreceived or AI-clear prompt by accident.
- The rule search also finds condition text and terminal names.

### Missions

- A task whose connection has an invalid resource policy (CPU slots, reserved memory) waits with a message
  that says how to fix it: re-save the connection in Settings › AI work and the task resumes by itself.
- Requests of lower priority are no longer starved by a steady stream of gateway and urgent requests in
  the shared resource ledger.

### Terminals and app

- Terminal search (Cmd+F / Ctrl+Shift+F) finds as you type; Enter goes to the next match.
- **MiniMax Code** panes get their own background tint, and tinted panes are tinted down to the bottom edge
  (no band in the theme color under the last line).
- Keyboard: a pane's ⋯ menu returns focus to where you were when it closes, Tab reaches every button on
  the Auto Input page in the macOS app (WebKit skipped them), and clearing the target selection keeps focus
  in the list.
- Tab close buttons are named after the tab, project names longer than 128 bytes are refused with a
  message, and a draft whose terminal was closed is copied for you to paste.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The changes
  above need the new daemon. Restarting ends open terminals; agent conversations can be resumed from each
  pane, and rules aimed at chosen terminals have to be re-saved as described above.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.39; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.39_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.39/IYAGI.Term_0.1.39_aarch64.dmg) | 30 MB (31,338,748 bytes) | `a4e53c31d01dd892ab581238d7c9f67f1be674192f79c099252e09703352b2b3` |

## 0.1.38 — 2026-12-15

A small fix on top of [0.1.37](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.37): auto input works
with newer OpenAI models again. If you skipped 0.1.37, read its notes too, because it changes the default
for AI commits in **FULL ACCESS** rules.

- **GPT-5 and later, and the o-series (o1, o3, o4).** Since 0.1.36 auto input limits the length of each AI
  answer with `max_tokens`. OpenAI's newer models refuse that setting, so the connection check failed and
  rules using them stopped. Auto input now sends `max_completion_tokens` to these models, with the same
  limit of 4,096. Every other model still gets `max_tokens`.
- The choice follows the model name, with or without a prefix such as `openai/`. A model under a custom name
  (a deployment alias, for example) still gets `max_tokens`.

The automatic tests check the request that is sent; it has not been tried with a real OpenAI model.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. This fix
  needs the new daemon. Restarting ends open terminals; agent conversations can be resumed from each pane.
- If a rule had stopped because of this, press **Resume** on it after the restart.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.38; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.38_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.38/IYAGI.Term_0.1.38_aarch64.dmg) | 30 MB (31,307,702 bytes) | `2102f29ad90b8aa8669a25cf310b552fba63d3d921c0c5bff2e53a60b485355a` |

## 0.1.37 — 2026-12-15

Auto input keeps going when this Mac is busy, and you can review an AI draft right in its terminal. The
default for AI commits also changes, so read the next line if you use **FULL ACCESS**.

**Changed default: AI commits without asking.** In a **FULL ACCESS** rule with commit suggestions on, the
option that lets AI commit locally without your approval is now on by default. It is on in new rules, and
it turns on when you edit and save a rule made in 0.1.36 or earlier, even one where you had left it off.
Rules you do not edit stay as they are. To keep approving commits yourself, turn the option off in the rule
before saving; from this version on that choice is remembered. Nothing is ever pushed.

### Auto input

- **No more stops on "local resources busy".** When several terminals are ready at once, they take turns
  for AI drafting, the longest wait first. Waiting for local capacity no longer counts as an AI failure.
- **FULL ACCESS continues without new output.** With continuous work on, it asks the AI again 60 seconds
  after the AI found no next step; before, it waited for new terminal output. These calls count toward
  the rule's 64 AI calls.
- **FULL ACCESS answers more approvals.** When the AI tool reports an approval request but its menu is not
  recognized on screen, the rule presses Enter, which accepts whatever is selected.
- **Mixed changes are not committed.** If a file also holds changes from another terminal, commit or
  session that the rule can detect, the AI commit is blocked and the rule says why. Edits it cannot tell
  apart can still be included.
- **Review in the terminal.** A draft waiting for approval shows in its pane. Open it there to read it, edit
  it line by line, approve or reject it, with the keyboard too.
- The top-bar button shows AI failures, the time of the next retry and how few AI calls are left.
- If a reviewed draft was blocked before anything was typed, approving it again now sends it. Before, it
  stayed blocked.
- **Kimi:** text and Enter sent together no longer stay unsent in its input box.
- A rejected `max_tokens` is named as the cause; other rejections no longer suggest changing the model.
- The rule form has a summary with shortcuts to each setting, the list has a **Needs attention** filter, and
  a goal that was saved only as `[redacted]` is pointed out.

### Terminals and app

- **MiniMax Code (mcode)** reports when it works or waits for a permission, an answer or a sign-in. The tab
  marker shows it and you get a notification.
- A history replay that does not finish within 2 minutes ends with a **retry** choice instead of staying on
  "replaying".
- A command palette button is in the top bar, and the palette finds Korean folder names created by macOS.
- Links inside Markdown emphasis such as `**https://…**` open without the trailing marks.
- Changed shortcuts are written the same way everywhere, and several screen-reader and keyboard-focus gaps
  are closed.

The automatic tests cover these changes; auto input has not been tried with a real model in this build.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The auto
  input changes need the new daemon. Restarting ends open terminals; agent conversations can be resumed
  from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.37; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.37_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.37/IYAGI.Term_0.1.37_aarch64.dmg) | 30 MB (31,304,267 bytes) | `ef7a4a62cfa0e6cd9c30f306d6e01531fce40650675bca33070d65ab7f5cfc6e` |

## 0.1.36 — 2026-12-14

**FULL ACCESS** rules now always type and press Enter by themselves, every AI-written rule gets a limit
of 64 AI calls until you resume it, and a fix keeps more terminal output when the disk is full.

### Auto input

- **FULL ACCESS never stops for a draft.** It types and presses Enter without review, including in rules
  saved as insert-only, and keeps working in the chosen terminal while you look at another tab. If you
  change the input line while the AI is writing, it drops that answer and writes a new one once your
  input settles. Esc, Ctrl+C and a change of input ownership still stop it.
- **64 AI calls per rule, also for rules you already have.** All terminals of a rule share them, and
  retries and fallback models count. When they run out the rule pauses; **Resume** starts again with 64.
  Each rule shows **AI calls left**. Until now a rule could call the AI without a limit.
- **AI answers are limited to 4,096 tokens** (`max_tokens`). A model or service that does not accept
  `max_tokens` stops the rule, and the screen says why; choose a model that accepts it. Some newer
  OpenAI models are known to refuse it.
- Jumping to the next item that needs approval, review or recovery works with the keyboard and finds
  rules further down a long list.

### AI missions

- **Role instructions** shows the text each role was given when the mission started, with its file, base
  commit and blob ID.
- **Unconfirmed saves** lists the messages whose save was never confirmed and takes you to each one.

### Fixes

- **Output lost when saving failed.** While the disk was full, or the space for session records was used
  up, each failed retry dropped a piece of terminal output. It is now kept for the next retry, up to a
  limit; beyond that the oldest output still goes first. The fault had been there since 0.1.0.
- Opening a terminal could fail at random when several opened at once; it is now tried again.
- A reviewed draft sent again after a lost answer is never typed twice, however much was typed since.
- GPU checks no longer leave processes behind when they hang or when the daemon stops.

The automatic tests cover these changes; auto input has not been tried with a real model.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The auto
  input changes and the fixes need the new daemon. Restarting ends open terminals; agent conversations
  can be resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.36; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.36_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.36/IYAGI.Term_0.1.36_aarch64.dmg) | 30 MB (31,279,435 bytes) | `d2a30709954228ce29308c1aab5138ae3cdde76b28673e26cc268892433db0df` |

## 0.1.35 — 2026-12-14

Auto input can suggest a Git commit when a piece of work is finished. You review the changes and
approve a local commit in the app, and nothing is ever pushed.

### Commit suggestions

- **Suggest Git commits after completed milestones** is on for new rules whose text is written by AI.
  Rules you already have stay as they are; turn it on by editing them. The rule keeps running while a
  suggestion waits.
- **You choose and approve.** **Review changes** in the terminal's results shows the diff. Pick up to
  24 files at a time, edit the message and approve. Files that were already changed or staged when the
  rule prepared its first instruction are left out.
- **A preview is valid for two minutes** and must be reviewed again if the branch or the selected
  changes move on.
- **Let AI approve local commits,** off by default and only with **FULL ACCESS**. The AI then picks the
  files and the message and commits without asking. A commit made this way is marked **AI approved**.
- **Whole files are committed,** so edits made to the same file by another terminal or person can end up
  in the commit. Separate Git worktrees avoid this.
- The diff is not sent to the AI. Files that look sensitive, links, binary files and large files are
  left out. In a repository with Git hooks or commit signing, commit with your Git client instead.
- The automatic tests cover this; it has not been tried with a real model.

### Also changed

- When the same terminal is open in several views, its output is prepared once instead of once for each
  view.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. Commit
  suggestions need the new daemon. Restarting ends open terminals; agent conversations can be resumed
  from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.35; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.35_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.35/IYAGI.Term_0.1.35_aarch64.dmg) | 30 MB (31,277,441 bytes) | `a5941ebe1de5488676697c5d1ff1995d5fa3580c03af00ad695cfbe6af256974` |

## 0.1.34 — 2026-12-14

Switching a terminal to another AI can now hand over a short summary of the work, auto input rules
get a run order and an optional **FULL ACCESS** mode, and a round of security and reliability fixes
went into the daemon.

### Switching to another AI

- **Work summary.** If an AI connection is saved in Auto input, that model reads the recent output and
  writes **completed work** and **next steps** for the next agent, along with the log itself. The
  recent output goes to the service you connected, with detected secrets masked. Without a connection,
  or if no summary arrives within 12 seconds, only the log is handed over, as before.
- **Continue with another AI** is in the right-click menu of every AI terminal, not only after a usage
  limit. When a limit is reported, it moves near the top.
- Not yet tried with a real model.

### Auto input

- **FULL ACCESS, off by default.** A rule with it on does not wait for anyone: it sends AI-written
  text without approval, answers approval menus of the AI CLI by itself, and skips the password-prompt
  and sensitive-input checks. **Secrets can be typed into the terminal, and the CLI can run whatever it
  asked to run.** Turn it on per rule; a setting makes it the default for new rules only.
- **Run priority.** When several rules match the same terminal, lower numbers run first.
- **Sort and filter rules** by order, name, creation time or status, and move through the list with the
  arrow keys. Long lists stay fast.
- **A refused draft says why,** for example an approval menu is open or the line has unsent text,
  instead of always saying that the terminal changed.
- **Send now** retries once with the latest rule after a conflict, and waits while another rule is
  writing. If creating a rule fails, IYAGI checks whether it was saved before you retry.

### App

- The command palette shows the shortcut of each command, including ones you changed.
- Tabs can be moved through with the arrow keys, `Home` and `End`.
- Scrolling no longer redraws the whole pane header on every step.

### Security and reliability

- **The app no longer starts a daemon found in the current folder.** Starting IYAGI inside an untrusted
  checkout could run the `target/debug/iyagi-termd` it contained.
- **File-change approvals are tied to what was shown.** If Codex changes the request before you answer,
  **Allow** is sent as a refusal.
- **Runs that finish immediately are recorded correctly.** They could stay "running" in the history for
  good. Entries that are already wrong are not repaired.
- **New terminals open when the saved-output limit is full** of active or pinned output. They keep a
  shorter history until there is room.
- A connection whose other side stops reading for 120 seconds is closed, display copies of AI work are
  deleted after a day, and a process that reuses an old process ID is no longer taken for your shell.
- The app framework moved from Tauri 2.11 to 2.12.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. Most
  changes above need the new daemon. Restarting ends open terminals; agent conversations can be
  resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.34; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.34_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.34/IYAGI.Term_0.1.34_aarch64.dmg) | 30 MB (31,190,358 bytes) | `0aad338107fe5941c1d0c6fa273b4a83261c6730e500d5439d61a9fb5d41d6f8` |

## 0.1.33 — 2026-12-14

Auto input can ask before it types: a rule can now wait for your approval of the exact text. The
command palette saves and runs your own commands, layouts can be kept as named projects, and another
computer can be paired with an invitation code or a QR image.

### Auto input

- **Protected mode, off by default.** Turn it on in the rule editor. The rule then waits at password
  prompts and unsent input, and text written by an AI is sent only after you approve it. You can
  accept, edit or reject it line by line. Some commands that delete, overwrite or deploy ask for a
  second confirmation; no warning does not mean a command is safe. **Rules you already have keep
  typing directly until you turn it on.**
- **Review before sending.** This trigger shows what the AI would receive (the goal and, if you add
  them, recent output and project files, with detected secrets masked) and an estimated cost. Nothing
  is sent to the AI until you approve.
- **AI configuration versions.** Save, compare, approve and publish a new goal, model or address, go
  back to an earlier version, or try one on one to three terminals first.
- **Better instructions.** The AI sees what was already tried, is asked once to replace a vague or
  repeated instruction, and waits when it has no concrete next step.
- **Pause all automation** stops every rule at once, stays on after a daemon restart, and is also in
  the phone layout.
- **Recent activity** keeps up to 1,000 events with search, filters, CSV and JSON export and a
  retention period. New pages show provider status, proposal quality and diagnostics.

### Command palette

- **`Cmd+K` (macOS) or `Ctrl+K` opens it**; `Cmd/Ctrl+Shift+P` still works. One search covers app
  commands, open tabs, saved commands and recent runs.
- **Save your own one-line commands,** with variables such as `cd {{folder}} && git status`. You see
  the target and the full command before it is sent, and it goes only to an idle shell.

### Projects, other computers and agents

- **Project workspaces** save tabs, splits, folders and scroll position under a name (up to 16).
  Switching reloads the window and reconnects the terminals that are still running.
- **Pair with an invitation.** The host shows a code and a QR image valid for five minutes; paste or
  open it on the other device and check the address and host ID. **Check connection** shows the
  response time and both channels. A host without a screen can use `iyagi-termd remote pair --qr`.
  Still not tried between real computers.
- **Kimi Code and MiniMax Code (`mcode`) conversations can be resumed,** like Claude Code and Codex.
  MiniMax Code is now detected in a pane. Conversations that ended before this update have no
  recorded ID; open those with `kimi --session` or `mcode --session`. The automatic tests cover this;
  it has not been tried with the real CLIs.

### Upgrading

- **`Cmd+K` no longer clears the screen.** That is `Cmd+Shift+K` now (`Ctrl+Shift+K` on Windows and
  Linux, as before). In a shell on Windows or Linux, `Ctrl+K` now opens the palette instead of
  deleting to the end of the line. Both can be changed under Settings › Shortcuts.
- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The
  new features need the new daemon. Restarting ends open terminals; agent conversations can be
  resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.33; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.33_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.33/IYAGI.Term_0.1.33_aarch64.dmg) | 30 MB (31,044,291 bytes) | `a1edfd15ce0fdb11dd699db76b392c9c4fafbc0bf46c2ecdb76100e494894915` |

## 0.1.32 — 2026-12-13

AI-written auto input stops when the terminal changes under it, shows what it is doing and can be
turned into a draft at any time. On macOS 26 the terminal screen no longer keeps GPU memory it has
stopped using.

### Auto input with AI-written text

- **The AI's answer is typed only into the terminal state it was written for.** If you type, press
  Esc or Ctrl+C, another program comes to the front, input control moves, or the terminal restarts
  while the AI is writing, the answer is not sent. The terminal pauses with the reason, and **Enter**
  has the same checks as the text. 0.1.31 typed regardless. Rules with fixed text or steps still type
  while you are typing.
- **You can see it working.** The pane shows **AI writing**, the Auto input page has a bar with
  **Draft only** and **Stop**, and a finished input says whether Enter was pressed.
- **Draft only** turns auto input off and keeps the answer as a draft. **Review draft** lets you
  edit it and insert one line at the cursor, without Enter. Lines that match a list of risky
  commands (deleting, overwriting, publishing and similar) ask for a second confirmation; a line
  without a warning is not proof that it is safe.
- **Stop and Pause all work right away,** also while **Send now** is still waiting for an answer,
  and they cancel the request to the AI.
- **Fewer double sends.** A run is accepted once, even after a lost reply or a daemon restart. Two
  rules, or two windows, cannot write to the same terminal at once. After a lost reply,
  **Check status without resending** shows what happened.
- **Saving a rule while its AI is writing** stops that request and asks, for each terminal, whether
  to write again with the new goal. Edits made in two windows no longer overwrite each other.

### All auto input rules

- **A rule no longer types on top of its own leftover.** When its text was typed but Enter was not
  sent, it waits until you press Enter or clear the line. With **Press Enter after typing** off, the
  rule used to add another copy at every interval.
- **Recent activity:** copy a result with keys, tokens and passwords masked, rerun an AI rule in just
  the terminal that failed, and open a rule without losing an unsaved draft.

### Terminal

- **Less GPU memory on macOS 26.** The glyph textures never gave their memory back, and the app had
  been seen at 8.9 GB. In our measurement, six panes with colourful output now peak at 866 MB.
- **A build that is only waiting no longer shows as running in a terminal you just opened.** That
  could delay the automatic start of an agent.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs. The
  new checks run in the daemon, so until then rules behave as in 0.1.31. Restarting ends open
  terminals; agent conversations can be resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.32; Windows stays on 0.1.29.

| Platform | File | Size | SHA-256 |
|---|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.32_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.32/IYAGI.Term_0.1.32_aarch64.dmg) | 27 MB (28,611,669 bytes) | `c1f6a58360c8171607da2e1d1b6d980e70e5c640f3cb6d31ee4875db4345d8bf` |

## 0.1.31 — 2026-12-12

Auto Input rules type into the terminal and press Enter again. 0.1.30 only showed a draft for you
to send; a rule now runs unattended, without asking first.

### Auto input

- **Rules type and submit by themselves.** When a rule's turn comes, its text goes into the chosen
  terminal, followed by Enter when **Press Enter after typing** is on. This covers repeated text,
  steps in order and text an AI writes. No draft notice appears and nothing waits for approval.
- **A rule no longer holds back for what is on the screen.** It also types while you are typing,
  when a half-typed line is in the input, while the AI CLI is working, and while an approval menu or
  a password prompt is showing. Enter on an approval menu picks the highlighted choice, and a
  half-typed line is sent together with the rule's text. Pause the rule for
  terminals where that matters.
- **What still stops a rule:** with **Only while an AI CLI runs** it waits while that CLI is not
  running, and sends nothing to one that is exiting, suspended or in the background. The resource
  guard, the stop phrase, the run count, the unchanged-turn limit and the end time work as before.
- **Not closed:** the program in front can still change in the moment between the last check and the
  write, so a shell can receive text meant for an AI CLI that has just exited.
- **Draft now** is **Send now** again: it types and submits once without waiting for the trigger.
- One-time scheduled sends are unchanged: they are shell commands, typed only while the shell takes
  the input. After a network outage the app still only tells you that the connection is back.

### Upgrading

- **Rules you already have start typing once the new daemon runs.** Pause the ones that should not
  run unattended before you restart it.
- **Restart the daemon after updating:** Settings › General offers it while the older one runs. Until
  then rules keep behaving as that daemon does (0.1.30 drafts), although the app already says they
  type. Restarting ends open terminals; agent conversations can be resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.31; Windows stays on 0.1.29.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.31_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.31/IYAGI.Term_0.1.31_aarch64.dmg) | `a63056f6b55d9e4c739ef6383319d0efa201753e8e93992d67581052306c7749` |

## 0.1.30 — 2026-12-12

Auto Input no longer types into terminals: a rule shows its text as a draft and you send it.
Terminals on other computers can sit next to local ones, an AI summary panel reports on the
terminals you choose, and Claude Code can run on a MiniMax M Plan.

### Auto input

- **Rules draft instead of typing.** When a rule's turn comes, its text arrives in a notice with
  **Copy draft**, and you send it in the terminal yourself. Between any check and the write the
  program in front can change: an AI CLI exits, and the shell runs the text. Nothing can close
  that gap, so no rule types any more. **A rule that used to run unattended now waits for you.**
  There is one draft per terminal at a time; once you send something there, the rule waits for its
  next turn.
- **The other automatic keystrokes are gone too.** After a network outage the app tells you the
  connection is back instead of sending `continue`, and a terminal held by an old quota message
  offers **Go to terminal** instead of sending Enter.
- **A one-time scheduled send is a shell command.** It is typed only while the shell itself takes
  the input, and skipped with a notice while an AI CLI, an editor, `ssh` or another program is in
  front.
- A draft that may delete data or deploy asks for a review before it can be copied. A draft the
  terminal has moved past is marked as out of date, and **Regenerate with latest context** writes
  a new one. A single terminal whose draft failed can be retried on its own.
- The rule list has a search and **Pause all**, and long texts show their size limit while you type.

### Terminals on other computers (new)

- **Settings › Hosts connects this app to the IYAGI daemon on another computer.** Its terminals
  open, show and take input here, in the same tabs and splits as local ones, and each pane names
  its host. On the other computer choose **Enable remote access** and **Create pairing code** (on
  a machine without a screen: `iyagi-termd remote enable` and `iyagi-termd remote pair`), then add
  it here with its EndpointId, address and code.
- **Off by default, and only for paired devices.** The daemon listens on a Tailscale or loopback
  address only, the connection is encrypted with both sides identified by key, a code works once
  within five minutes, and a device can be revoked on the host.
- One device types in a terminal at a time; the others read along and can **Take input control**.
- A new terminal opens on the host you choose. **Choose by available resources** picks one by free
  CPU, memory, journal disk and, if you ask for it, an NVIDIA GPU, and says why when nothing fits.
- Pasting an image works in a remote pane; dragging files into it does not.
- **Not yet tried between real computers.** This was tested over loopback on one Mac and with
  simulated hosts; a second Mac, a Linux server and a phone are still open. This release has no
  Linux download and no phone app.

### AI summaries (new)

- **AI summary** in the pane menu opens a panel with a status and up to three lines for each
  terminal you turn on. It uses the AI connection saved for Auto Input and is off by default;
  periodic summaries have an interval and an hourly call limit. Values that look like keys, tokens
  or passwords are masked before anything is sent.
- A suggested reply is a draft you can edit. **Send draft** writes it only if the terminal printed
  nothing after your review.

### Claude Code on other providers

- **MiniMax M Plan.** Settings › Integrations › MiniMax keeps the subscription key in the app's
  encrypted store, shows the 5-hour and weekly usage in the status bar, and can route Claude Code
  launches to MiniMax. `ccm` joins `ccd` and `ccg` once you apply the shell commands again under
  Settings › Launch profiles. Only keys of the global service (api.minimax.io) work.
- **A resumed conversation stays on the provider it last used.** Reopening used to follow the
  routing switch, so a Claude conversation could continue on GLM without saying so.

### Agents and notifications

- **Claude Code's questions and permission requests are announced without hooks:** in the
  notification center, on the tab, as a count on the Dock icon, and on the desktop while the window
  is hidden. `Cmd+Shift+J` (`Ctrl+Shift+J`) goes to the terminal that has waited longest.
- **Agent CLIs installed with npm now start when the app was opened from Finder** or the daemon by
  the login item. Their `node` was not on the PATH there, so the launch ended with exit code 127.
- **The status strip names running builds and tests** (cargo, rustc, xcodebuild, Vitest, Jest, tsc).
  Agents the app reopens by itself at startup wait up to two minutes for them; **Start now** skips
  the wait, and whatever you start yourself goes ahead.
- **Resume all** reopens every ended agent conversation, a few at a time.

### Terminal

- New shortcuts: `Cmd+T` opens a tab, `Cmd+1`–`9` go to a tab by number, `Cmd+Shift+Enter`
  maximizes a pane and `Cmd+K` clears the screen. On Windows and Linux these are `Ctrl+Shift` with
  `T`, `Enter` and `K`, without the tab numbers.
- Find has **Match case** and **Regular expression**. **New output ↓** appears when something is
  printed while you are scrolled up, and tabs mark output you have not seen.
- Settings › Terminal adds **Copy on select** and, on macOS, **Use Option as Meta key**. Both are
  off by default.
- **Waiting input is never sent late.** If a terminal ends, reconnects or is taken over while your
  input is still waiting, it is dropped and the app says so.
- The active tab stays in view when tabs grow or the bar gets narrower, and a long default shell
  name no longer pushes the toolbar buttons off the window.
- Searching saved output matches the text as it looked on screen, and a link shows the address it
  opens.

### Interface

- Keyboard focus is visible on every control and stays there while it saves or reloads, the dialogs
  fit the smallest window, and the app follows the system's increased-contrast setting.
- NET in the status strip counts physical interfaces only. VPN tunnels and virtual-machine bridges
  used to be added on top.

### Upgrading

- **Restart the daemon after updating:** Settings › General offers it while the older one runs.
  Until then that daemon keeps working as before: Auto Input rules still type, and remote hosts,
  summaries, MiniMax routing and the build display are not available. Restarting ends open
  terminals; agent conversations can be resumed from each pane.
- If you route Claude Code to Z.ai: the app learns a conversation's provider while it runs. One
  that has not run since the update still follows the routing switch when you resume it.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- There are no Windows installers for 0.1.30; Windows stays on 0.1.29.
- Building from source now needs Rust 1.91.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.30_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.30/IYAGI.Term_0.1.30_aarch64.dmg) | `58c41bd940321073854331dadd4f8c3ec17793fa62f4a1c05d7c2fdf2383e948` |

## 0.1.29 — 2026-12-08

A quota switch can fire before the CLI is fully out of allowance, Kimi can be a switch target
without its hooks, and the handoff model and effort pickers show real model lists.

### Auto input

- **A switch threshold replaces the all-or-nothing limit.** **Switch when the remaining quota
  is at or below (%)** (default 5) sits next to the handoff model settings and is saved right
  away; every handoff shares it, and each reservation keeps the value it was made with. When
  any account window (5-hour, weekly, monthly) of the source CLI drops to the threshold, the
  daemon stops composing further instructions for that terminal and switches to the other AI
  while the screen is quiet. Before, the switch waited for 100 %, so a CLI stuck retrying an
  exhausted provider kept the rule firing at it.
- **Kimi can be a rule's switch source without its hooks.** An Auto Input rule may reserve a
  switch for a Kimi terminal that has not connected the session hooks: the daemon reads Kimi's
  subscription quota like the status strip does (once a minute), and a Kimi terminal that
  shows no output, typing or daemon input for 10 seconds counts as finished. Claude and Codex
  keep reporting their own limits; their switches fire at the threshold as reported. OpenCode
  still needs its hooks first, and the "no coding CLI found" message says so.
- The switch handoff carries the same goal excerpt, recent work and handoff model as a manual
  "Continue with another AI".
- **Editing a rule no longer resets its progress.** Renaming it or changing its targets keeps
  the send counts, in-flight sends and switch reservations; only newly added terminals start
  fresh. A switch can now also be scheduled for terminals the rule gained while editing, and
  re-saving when everything is already reserved succeeds quietly instead of failing.
- **A failed switch is announced.** The notification bell gains an "AI auto switch" entry
  ("source → target switch failed") with a toast, and a finished switch stays in the queue
  drawer as "the target AI terminal is ready" with **Show target terminal** and **Done** until
  it is cleared.
- "Send now" overrides the quota hold, and switch reservations are only made for rules where
  the AI writes the next instruction — the reservation needs a goal to pass on.
- **Kimi's on-screen limit error holds the rule.** Without its hooks Kimi can only report a
  hard limit inside the terminal ("[provider.api_error] You've reached your … usage limit").
  The watcher reads that message, keeps it across footer redraws, and Auto Input stops
  writing to that terminal and marks the rule **held: CLI quota** until a person submits or
  cancels. Before, the rule kept sending prompts at a CLI that could not run them.

### Terminal

- Link detection no longer points one line below a link and measures links correctly in lines
  with Korean and other wide characters.
- A large paste appears in the terminal only once the CLI actually accepted it; image pastes
  are size-checked before being read, the hint is in MiB, and an image just under the limit is
  accepted again (a base64 padding bug rejected it).
- If copying the memory diagnostics fails, a dialog with selectable text opens instead.
- "Don't ask again" on the quit confirmation is saved only after the quit succeeded; a failed
  quit says so and reverts the setting.
- The command palette skips disabled commands, Enter on empty results no longer closes it, and
  keyboard selection keeps the list scrolled. Settings search jumps straight to a single
  result with Enter.
- The system theme follows OS appearance changes live, and re-launching the app through a
  symlink or alias activates the running app instead of starting a second one.
- Search results offer "copy excerpt"; results in closed sessions open as plain text.

### Missions and monitoring

- The model reassignment picker shows loading, failure (with retry) and empty states; an
  approval whose content cannot be read is refused; result review filters by change type with
  counts; the mission list is keyboard-selectable; cost-limit errors show under their field;
  the team editor detects conflicting edits; the activity log pauses while the window is
  hidden.
- Subscription usage windows show the time left until each window resets.

### Handoff model pickers

- **The model and effort fields are real pickers.** Claude Code, Codex and Z.ai offer their
  known model lists, OpenCode and Kimi load the installed CLI's catalog, and **Type it in…**
  accepts any model id when a list is unavailable. The effort list follows the chosen model.
  The defaults moved out of Settings › Integrations into the places that use them: the rule's
  handoff section and the handoff dialog (saved on the spot, shared by every switch).

### Upgrading

- The picker changes are in the app. The threshold switch and the hookless-Kimi reservation
  come from the daemon and apply after a restart: when Settings › General offers a restart for
  the older daemon, press **Restart**. Restarting ends open terminals; agent conversations can
  be resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- The Windows installers carry the 0.1.26–0.1.28 changes; the 0.1.29 app changes above are
  macOS-only until Windows catches up. They are not code-signed yet.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.29_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_aarch64.dmg) | `2d583449046cd7500b6fc2b61779dce74365216a3eb03589c4c787b2b2a81e8c` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.29_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64-setup.exe) | `fafc8e0c2c2fc396d9a79dc3c11f0c5bd4b7b5a6b55ad5abe260fb6c0c12b692` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.29_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.29/IYAGI.Term_0.1.29_x64_en-US.msi) | `a7d0d72614ac8dff1f1b494ca6defd9d0c8a0c47ea8b22ee4eec21ce9541a52a` |

## 0.1.28 — 2026-12-07

Split panes can be switched from the keyboard, Auto Input can hand a task to another AI when quota
runs out, and a full disk or a keychain refusal is now shown in the app instead of only in the
daemon log.

### Terminal

- **Move between split panes from the keyboard.** macOS `Cmd+←` `→` `↑` `↓`, Windows/Linux
  `Ctrl+Shift+←` `→` `↑` `↓` move the focus to the nearest pane in that direction; at an edge it
  stays where it is. `Option`/`Alt`+arrows are left to the terminal as Meta, which is why
  iTerm2's and VS Code's `Cmd+Option+arrows` are not used. The combos can be changed under
  Settings › Shortcuts, and the menu bar has the same four commands. In text fields `Cmd`+arrows
  still move the caret.
- **Claude Code's title spinner no longer rewrites saved state every second.** Claude Code now
  animates the terminal title with `◐`/`◑`. Every frame changed the saved workspace and workload
  titles, so both were written to local storage about once a second per working pane (about
  120 MiB an hour of WebKit storage log on one machine). A spinner frame no longer counts as a
  change; only a real title change is saved, and the pane header and status strip no longer
  redraw on every frame.
- The split divider no longer moves when `Cmd`/`Ctrl`+arrow is pressed while it has focus.

### Auto input

- **Hand the task to another AI when quota runs out.** A new rule has **When quota runs out**:
  **Switch to an available AI automatically**, or a chosen CLI. Creating the rule schedules one
  switch for each running target AI terminal; an existing rule has **Schedule automatic
  handoff**, and **Choose an AI to take over at the limit** sets the model and effort per
  terminal. When the CLI uses up its allowance or the writer API reports an exhausted quota, the
  daemon checks the selected CLI's subscription and passes it the goal and the recent work in
  the same directory, once. The rule keeps its send count and stop conditions. If the writer API
  ran out, the new CLI works from the goal and auto input resumes once the API connection is
  restored.
- **Keychain errors say what happened.** Saving, reading or removing the API key failed with one
  message, "the OS credential store is unavailable", whatever the cause, and the cause was
  discarded. The message now says which step failed, why (keychain locked, access refused — for
  example a key saved by another build —, no keychain, key missing) and what to do, with the OS
  status code, which is also written to the daemon log.
- **AI connection** button on a rule paused by a key or connection problem: it opens the rule
  with the saved connection and the cursor in the key field. Saving restarts the rules that
  paused on a connection problem.
- Every Auto Input change that adds a notification-center item also shows a desktop
  notification, so a rule paused on a bad key or ended at its end time is not silent while the
  window is hidden.

### Disk and storage

- **The status strip warns when disk space is low.** Below 2 GiB free (the daemon's own floor),
  the disk segment shows "· disk space low" with an explanation. Before, the only cue was the
  80 %-used highlight, which stays on for most large disks.
- **Failed writes reach the notification center.** When terminal history cannot be written to
  disk ("Terminal history is not being saved") or the resource ledger cannot be saved ("The
  resource ledger is not being saved"), one notice per episode appears with the reason. Before,
  both were only in the daemon log. Saving resumes on its own once space is back.

### Notifications

- Opening a notice whose terminal is closed says "That terminal is closed" and marks the notice
  read, instead of doing nothing.

### Upgrading

- The terminal, status strip and notification changes are in the app and apply once 0.1.28 is
  installed. Quota handoff, the keychain messages and the storage notices come from the daemon
  and apply after a restart: when Settings › General offers a restart for the older daemon,
  press **Restart**. Restarting ends open terminals; agent conversations can be resumed from
  each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- Windows installers for 0.1.28 have not been built yet; Windows stays on 0.1.25.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.28_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.28/IYAGI.Term_0.1.28_aarch64.dmg) | `9bd9abe57e3c3d893768d47db08b423b0f27c34087ae6667cd429b95b95eaf2b` |

## 0.1.27 — 2026-12-07

Terminals no longer turn into a red "Could not attach to the session" overlay after a short
connection problem. They reattach on their own. Paste during replay is kept, and Auto Input shows
what a request is doing.

### Terminal

- **A short connection problem no longer leaves terminals failed.** When an attach or the recovery
  after a reconnect timed out, every pane showed "Could not attach to the session" and stayed that
  way until you pressed Retry. A pane now stays on "Replaying history…" and reattaches by itself
  after 1, 2, 4 … seconds (15 seconds at most between tries). The overlay appears only when the
  session is gone, or after about a minute of failures, and the pane keeps trying after that.
- **Recovery that stops halfway is run again.** If the app reconnected but the snapshot or policy
  call after it timed out, the next check repeats the recovery. Before, the connection looked
  healthy and nothing retried.
- A replay that stalls or loops reattaches with a new view after a pause instead of ending in the
  failure overlay.
- **Paste during attach or replay is kept** and sent once the terminal is live, in typing order,
  like typed keys. Whether it is wrapped as a bracketed paste is decided when it is sent, from the
  shell mode at that moment.
- Input dropped because the hold (65,536 characters) is full is reported, and so is a paste into
  a terminal whose session has ended. The replay badge shows "input held" while something is held.

### Daemon

- **A busy request no longer closes the connection.** While the daemon handled one request, events
  for that connection waited in a queue of 128. Past that, the daemon closed the connection, and
  every pane on it failed. The daemon now takes frames off the queue while a request runs and
  writes them after that request's answer.
- `session.flow_blocked` keeps only the newest state per view, so a view that crosses its credit
  line repeatedly cannot fill the queue.
- The Auto Input, schedule and agent-session lists are answered off the connection's request loop,
  so a slow list does not hold attach and input behind it.
- Closing a connection because its queue is full is now logged (`control queue full`).

### Auto input

- Rule buttons and the once-schedule cancel ignore a second click while a request is in flight,
  so "Send now" cannot send twice.
- A failed request stays on the rule card or in the once list until the next attempt succeeds.
- A history row opens its terminal and its rule for editing, and a rule card's full text opens by
  keyboard and touch.
- The rule list says loading or failed, with a retry, instead of "no rules".

### Upgrading

- The terminal fixes are in the app and apply once 0.1.27 is installed. The daemon fixes apply
  after a restart: when Settings › General offers a restart for the 0.1.26 daemon, press
  **Restart**. Restarting ends open terminals; agent conversations can be resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- Windows installers for 0.1.27 have not been built yet; Windows stays on 0.1.25.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.27_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.27/IYAGI.Term_0.1.27_aarch64.dmg) | `45d3b74a2d1be197393a9b9a2955b1cf49a3c67f75366529107f6c5a017886d7` |

## 0.1.26 — 2026-12-07

Opening Auto Input no longer drops the app's connection to the daemon, and keys typed while a
terminal is catching up are kept.

### Auto input

- **Opening Auto Input no longer disconnects the app.** The rule list sent up to 1,000 recent
  changes in one answer. Past the 64 KiB message limit, the daemon closed the whole connection, so
  the AI connection box showed "Could not do that: rpc timed out", and attach and input on the same
  connection failed with it. The list now sends the newest changes that fit. All 1,000 are still
  stored on this computer.
- After the app reconnects to the daemon, it reads the rule list again, so an error from a request
  that failed during the disconnect goes away.

### Daemon

- A response too large for one message now fails only that call (`INVALID_STATE`, logged) instead
  of closing the connection.

### Terminal

- **Keys typed while a terminal catches up are kept.** Input typed during attach or replay used to
  be dropped. It is now held (up to 65,536 characters) and sent in order once the terminal is live.
  The terminal's automatic replies to replayed output and input from the mouse wheel or clicks are
  not held. Held input is discarded if the session has ended.

### Upgrading

- The connection fix is in the daemon. When Settings › General offers a restart for the 0.1.25
  daemon, press **Restart**. Restarting ends open terminals; agent conversations can be resumed
  from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- Windows installers for 0.1.26 have not been built yet; Windows stays on 0.1.25.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.26_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.26/IYAGI.Term_0.1.26_aarch64.dmg) | `d24334219cb8bb8588bce1dcf79cdd74860b3ea7eca565689d038894d8ec6887` |

## 0.1.25 — 2026-12-07

Typing goes back to the terminal after you use a menu, dialog or panel. A slow call no longer makes
sessions time out, and the login item, Auto Input and Settings get fixes.

### Keyboard focus

- **Focus returns to the terminal.** After a split, a tab switch, closing a pane or a dialog, or
  finishing a tab rename, the pane you are looking at takes input again. Before, focus stayed on
  the page body and keys reached no shell. The same applies after you pick a tab, create a terminal
  from the shell picker or close the tab menu.
- **Toolbar and status-bar buttons keep the terminal focused.** Broadcast, language, notification
  bell, resource strip, agent queue, subscription usage and the shell picker toggle no longer take
  focus on a mouse click. When their panel closes, focus goes back to the terminal, or to the
  button if you opened the panel with the keyboard.
- **Dialogs take focus and close with Esc.** A dialog moves focus inside when it opens, so Esc and
  Enter no longer go to the shell behind it. Esc closes every dialog except the quit confirmation,
  and Esc that cancels Hangul composition is left to the input method.
- **The focused pane follows keyboard focus.** Moving into a pane with Tab makes it the focused
  pane, so Cmd+W, paste and zoom act on that pane.
- Native menu **New Tab** returns to the terminal page first. Mission tabs no longer open a rename
  field, which had blocked window shortcuts while it was open.

### Daemon

- **One slow call no longer times out a session.** The AI writer's connection calls (get, save,
  clear, test, model list), session search and the workload process list now run off the
  connection's request loop. Before, one of them waiting on an unreachable AI address (up to 20 s)
  held attach, input and resize on the same connection past the client's 5 s limit, which showed
  "Could not connect to the session (BUSY): rpc timed out". A call that holds the loop for a second
  or more is logged.

### Login item (macOS)

- Registration takes a lock on the LaunchAgents directory, so two app processes with different
  data directories cannot write a torn login plist.
- When macOS 13 or later still needs background activity approval in System Settings, the row says
  so. The status refreshes when the window regains focus. A missing daemon binary shows
  "needs repair" instead of an error.

### Auto input

- A half-written rule stays when you leave the page and is there when you return (in memory only).
  Cancel discards it. Create and Save ignore a second click while a request is in flight.
- In the AI connection box, Enter saves the connection instead of creating a rule. A key typed for
  another server cannot be saved for this one until **Load models** sends it here.

### Settings

- **Reset to defaults** resets only what it says: language, theme, terminal and resource settings.
  Integrations (CLI autonomy, gateway kill switch), shortcuts, trackpad gestures and AI work
  settings are kept.
- Clearing a custom terminal font gives open terminals the default font right away; before, they
  kept the old font until restart.
- Shortcuts: Alt combinations are refused when recording, because the terminal uses them as Meta.
  A shortcut moved to a new combination no longer also fires on its old default, and custom
  shortcuts other than zoom no longer repeat while the keys are held.

### Notifications

- An Auto Input notification whose terminal is gone opens the Auto Input page.

### Upgrading

- The request loop fix is in the daemon. When Settings › General offers a restart for the 0.1.24
  daemon, press **Restart**. Restarting ends open terminals; agent conversations can be resumed
  from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- The Windows installers were built on a Windows machine from the unmodified `v0.1.25` tag. They
  are not code-signed, so SmartScreen may warn; check the hash first and use one installer, not
  both. The memory resource guard does not act on Windows yet, and the installers and the app
  window have not been tested.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.25_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_aarch64.dmg) | `e3db8011dd7276d4db9643f9e66de3f3702a2cf4f9fbdaf89b1db295574ccc39` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.25_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64-setup.exe) | `acf2d6fd373a00407933ee726ec347a4c199f068bf19e82cee98fa2c0f22ae6a` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.25_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.25/IYAGI.Term_0.1.25_x64_en-US.msi) | `0b860db9e6f33962b0c8d467a02e624f87148a1bca1175147e9ea6e80b009be5` |

## 0.1.24 — 2026-12-06

Terminals can hand their work to another agent, the terminal header shows the git branch, and the
mission, monitor and settings screens get a round of fixes and additions.

### Terminal

- **Handoff to another agent.** A terminal session can be handed to Claude, Codex, OpenCode or Kimi
  with a context excerpt from its journal. The daemon runs one-shot handoffs and reads the excerpt
  at firing time; automatic handoff can continue a session when its usage limit is reached.
- **Git branch in the header.** The terminal header shows the current branch, refreshed on a
  slow poll so the header does not re-render on every tick.
- **Command palette and search.** Palette and search dialogs, a layout roster and a move-target
  dialog for moving tabs between layouts.
- **Shell picker and split view.** Shell choice is in its own picker; split containers and the
  terminal context menu were reworked.

### Missions and workloads

- Decision panel, result review and manifest file list reworked; model reassignment has its own
  picker.
- Managed runs get a run profile, and the queue drawer's relief actions are clearer.

### Monitor and settings

- Resource strip and graph drawer redrawn; headroom and graph ring calculations are shared.
- Settings gain Shortcuts and Terminal panels; the schema and i18n strings are updated.
- Subscription panels show quota gauges.

### Startup

- Startup loading state is shown while the daemon comes up, and model requests are handled more
  carefully when the model list is not ready yet.

## 0.1.23 — 2026-12-05

Auto input keeps going on its own: Codex turns are seen without hooks, text sent to Codex really
submits, and a rule no longer stops for a half-typed line or because the AI writer wanted you to
look.

### Auto input

- **Codex turns end without hooks.** Codex keeps no status file, so "when the response finishes"
  only saw a Codex turn end through its Stop hook, which has to be registered and then trusted
  inside Codex; without it the rule waited forever. The daemon now reads the turn records Codex
  writes to its session log (`task_started`, `task_complete`), so a Codex pane reports working and
  idle like Claude: the rule sends when the turn ends, other triggers hold while Codex works, and
  the title marker follows it.
- **Text sent to Codex submits.** When Codex was busy as a text and its Enter arrived, it read both
  at once and took the Enter for a pasted newline: the text stayed in the input with an empty line
  under it, and the rule then held on "half-typed input". Text for Codex is now sent as a bracketed
  paste, so the Enter after it always submits. Claude Code submits either way and is unchanged.
- **A half-typed line no longer holds a rule.** When text is left on the input line (your draft, or
  a send whose Enter did not go through), the rule clears the line and sends. It still waits while
  you are typing, and Claude Code offers Ctrl-Y to bring the cleared text back.
- **The AI writer does not pause for you.** It no longer answers HOLD. Where you would step in, it
  decides: it answers the agent's question with the option that best serves the goal, works around
  a missing key, takes the safest way past a risky step (no force-push or deploy the goal does not
  ask for) and changes approach after repeated failures. A model that still answers HOLD is asked
  once more and otherwise tried again later; a refusal or a content-filter stop is retried later
  too. It still ends the terminal when the goal is met (DONE).
- **AI writer failures are sorted by what fixes them.** A rejected key (401/403) or request (model,
  address, credit) pauses the terminal with the reason and resumes by itself once you save a fixed
  connection; a rate limit waits as long as the API asks, and the list shows until when; dropped
  connections and server errors are retried twice within the call.
- **Secrets are masked before they leave.** Values in the terminal output that look like keys,
  tokens or passwords (private key blocks, `sk-…`, `ghp_…`, `AKIA…`, JWTs, `Bearer` values,
  `PASSWORD=…`, passwords in URLs, the saved API key) are masked before the output goes to the AI
  API. An instruction cut off at the model's output limit is not typed, and a reply with only
  reasoning says so.
- **Page layout.** The form shares the window with the rule list instead of a fixed 520 px column
  and the Create/Save row stays at the bottom of the form, so Create is reachable without
  scrolling, also in AI mode. A reason that blocks Create shows next to the button, and in narrow
  windows the form no longer overlaps the rule list.

### Upgrading

- The auto input changes are in the daemon. When Settings › General offers a restart for the
  0.1.22 daemon, press **Restart**. Restarting ends open terminals; agent conversations can be
  resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- macOS only. Windows installers for 0.1.23 have not been built yet; Windows stays on
  [0.1.20](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.20).

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.23_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.23/IYAGI.Term_0.1.23_aarch64.dmg) | `3bd645ae60756ec3c5e0660ad79dc4466509d690be8f05e964649cbb0b8f5bcd` |

## 0.1.22 — 2026-12-05

Auto input no longer stalls when Claude leaves a shell running in the background, the rule list
says why a rule is still waiting, and a few fixes to 0.1.21's auto input.

### Auto input

- **"When the response finishes" no longer waits on a background shell.** When Claude Code ends
  its turn while a shell it started in the background (a dev server, a watcher) is still running,
  it reports `shell` instead of `idle`. The daemon took that as "still working", so the rule never
  sent, and other triggers stayed on hold, for as long as that shell lived. It now counts as
  waiting at the prompt.
- **The rule list says why it is waiting.** While a "when the response finishes" rule waits and
  the AI CLI still reports that it is working, the list shows "the AI CLI is working" instead of
  only "watching". This is the case when Claude prints an interim report while its background
  agents are still running: it picks up again by itself when they finish, so the rule waits.
- **Typing after an automatic resume pauses again.** A terminal that resumed on its own after your
  input went quiet now pauses again as soon as you type there, instead of only after the rule's
  next send. A Resume pressed by hand keeps the old behavior.
- **A typed API key stays with its server.** A key you typed is sent automatically only to the
  server you typed it for: picking another preset no longer sends it there (Load models still
  does), and the previous server's model list is cleared when the server changes.
- **Page fixes.** Step cards keep their padding and border, the one-time schedule heading gets its
  spacing back, Korean help text wraps by word, recent history rows are drawn only while that
  section is open, and the list stops refreshing in the background while the window is hidden.

### Terminal

- **Lighter title updates on replay.** Spinner titles (OSC 0/2) are stored once per parse slice
  for each pane, so replaying a journal full of spinner frames no longer wakes every subscriber
  for each frame. The live spinner animates as before.

### Upgrading

- The auto input changes are in the daemon. When Settings › General offers a restart for the
  0.1.21 daemon, press **Restart**. Restarting ends open terminals; agent conversations can be
  resumed from each pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- macOS only. Windows installers for 0.1.22 have not been built yet; Windows stays on
  [0.1.20](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.20).

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.22_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.22/IYAGI.Term_0.1.22_aarch64.dmg) | `569e9c40fbf751db5309fce682e91d55f762978cfc3a805ce511f8d01c0a3867` |

## 0.1.21 — 2026-12-05

Auto input gets two conveniences: the AI connection lists the models you can pick, and a terminal
paused because you typed in it picks up again once you stop typing.

### Auto input

- **Pick the model from a list.** On the Auto Input page, enter the API address and key and the
  connection loads the models that address offers (its OpenAI-compatible `/models`) into a
  dropdown. Local servers such as Ollama and LM Studio load as soon as you choose them. The list is
  fetched by the daemon; a saved key is only sent to the server it was saved for. When the list
  cannot be loaded, the reason is shown and you can type the model id as before.
- **Paused terminals resume on their own.** A terminal that paused because you typed in it after a
  send now resumes once you have not typed there for a while — 2 minutes by default, set per rule
  (30 seconds to 30 minutes, or never). Each new keystroke restarts the wait, and the rule list
  shows when the terminal will resume. The usual safety checks still apply after it resumes, and a
  pause where the AI asked for you still waits for **Resume**. Existing rules get the 2-minute
  default; choose “Don't resume” in the rule to keep the old behavior.

### Upgrading

- Both changes are in the daemon. When Settings › General offers a restart for the 0.1.20 daemon,
  press **Restart**. Restarting ends open terminals; agent conversations can be resumed from each
  pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- macOS only. Windows installers for 0.1.21 have not been built yet; Windows stays on
  [0.1.20](https://github.com/sh2orc/iyagi-term/releases/tag/v0.1.20).

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.21_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.21/IYAGI.Term_0.1.21_aarch64.dmg) | `e855742dd6482d3323c493ca270f6c7b80f4afc790648b3e98146d43128b60dd` |

## 0.1.20 — 2026-12-05

Fixes for the terminal display after sleep and for scheduled commands, plus auto input's history
moves into the app's database and the rule form gets clearer.

### Fixes

- **Glyphs no longer blank or garble after sleep or a hidden window.** The WebGL renderer now
  re-uploads the glyphs on screen when the Mac wakes, when the displays wake, and when a window
  that was hidden for more than 30 seconds comes back. macOS and WebKit can reclaim GPU memory
  without a context-loss event, and the terminal kept showing the glyphs it had lost.
- **Fewer WebGL contexts per page.** Renderers that are closed are kept for the next pane, so
  switching between tabs with several panes no longer makes WebKit drop the context of a live
  terminal.
- **Scheduled commands list in pages.** `schedule.list` returns up to 50 rows per page with a
  cursor, so a long list no longer exceeds the response budget. A cursor from the unfiltered list
  cannot be reused with a session filter.
- **Scheduled and auto-continue writes use the automation safety checks.** They are not typed into
  an approval menu, a password prompt or half-typed input, and they wait while you type.
- **`ccd` and `ccg` on Windows** can be installed into both PowerShell 7 and Windows PowerShell
  profiles, using the same consent as the zsh setup. The profile path comes from each shell's
  own `$PROFILE`, so OneDrive-redirected profiles work.

### Auto input

- **History is stored locally.** The last 1,000 auto input events are kept in the app database
  instead of daemon memory, so they survive a daemon restart.
- **Clearer rule form.** The form is split into guided steps, with an AI introduction and
  advanced settings kept out of the way.
- **Clearer spawn errors.** A missing CLI program is reported separately from a spawn failure
  caused by a resource limit.

### Upgrading

- The fixes are in the daemon. When Settings › General offers a restart for the 0.1.19 daemon,
  press **Restart**. Restarting ends open terminals; agent conversations can be resumed from each
  pane.
- The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
- The Windows installers were built on a Windows machine from the unmodified `v0.1.20` tag. They
  are not code-signed, so SmartScreen may warn; check the hash first and use one installer, not
  both. The memory resource guard does not act on Windows yet, and the installers and the app
  window have not been tested.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.20_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.20/IYAGI.Term_0.1.20_aarch64.dmg) | `9d5cc7545291563760578733e970a5a89eb7a397847ac07c6338ba0428378c2a` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.20_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.20/IYAGI.Term_0.1.20_x64-setup.exe) | `d6649858489d60737e84c8c1d1548b5a3c1a2c1f8f5a38a4bfee544984235f53` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.20_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.20/IYAGI.Term_0.1.20_x64_en-US.msi) | `6addc32eae800ae8eed553fb52dac2b49d7bae39d59273cbfbec49ca74cf99f0` |

## 0.1.19 — 2026-12-04

Auto input can now let an AI write what it types: give a rule a goal and an OpenAI-compatible API,
and each time the rule fires the AI reads the terminal and writes the next instruction.

### New

- **“AI writes it.”** A third way to choose what a rule sends, next to “Same text each time” and
  “Steps in order”. Write a goal and connect an OpenAI-compatible chat completions API (address,
  model and key — OpenAI, OpenRouter, Ollama, LM Studio and the like). Each time the rule's
  condition is met, the daemon sends the goal, the terminal's recent output (up to about 12,000
  characters) and the last five instructions it wrote to that API, then types the instruction it
  returns. The AI can instead answer that the goal is met, which ends that terminal, or that you
  should look — a question only you can answer, an approval menu, a risky or irreversible step,
  the same failure again — which pauses that terminal, tells you why and raises a desktop
  notification. Resume the rule to go on.
- **The same safety checks.** Nothing is typed while an approval or selection menu, a password
  prompt or half-typed input is on screen, while you type, or while the AI CLI works; max runs,
  the stop phrase, the end time and the unchanged-turn limit apply as before. A reply is dropped
  when the terminal moved while the AI was writing, and an instruction containing the rule's
  stop or trigger phrase is not sent, since its echo would end or retrigger the rule. Switching a
  rule to “AI writes it” limits it to terminals running an AI CLI and suggests at most 20 runs.
- **One connection, key in the keychain.** The connection is set up once on the Auto Input page
  and shared by every AI-written rule; “Save and test” calls it right away. The key is stored in
  the OS keychain and never shown again, and a local server can be used without one. The key
  goes only to the server it was entered for: changing the address to another server without
  entering a key removes it, and redirects are reported instead of followed. When a call fails
  (a wrong key, an unreachable server), the cause appears in the rule's list, its history and
  the notification, and the rule tries again after a growing pause.
- **Privacy.** The goal and the terminal's recent output — including anything shown in that
  terminal — are sent to the API you configure.

### Improvements

- A running rule with a paused terminal (you typed in it, or the AI asked for you) now offers
  **Resume** next to Pause.
- Failure and pause notices carry their cause, such as the API's own error message.

### Upgrading

- The feature is in the daemon and the app. When Settings › General offers a restart for the
  0.1.19 daemon, press **Restart**. Restarting ends open terminals; agent conversations can be
  resumed from each pane.
- From 0.1.14, also follow “Upgrading from 0.1.14” under 0.1.16 below.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.19_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.19/IYAGI.Term_0.1.19_aarch64.dmg) | `4576072d525beef5c7cc66a5429b7b40112bad15d44f9615ab790ea367fcabdd` |

The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
Windows installers for 0.1.19 have not been built yet; the latest Windows build is 0.1.18.

## 0.1.18 — 2026-12-04

A fix for auto input's “when the response ends” trigger in Claude Code: in a session that had
not saved a conversation yet — just started, or right after `/clear` — it did not fire after the
first response.

### Fixes

- **“When the response ends” works from a new Claude Code session.** IYAGI read Claude Code's
  working/idle status only once the session had saved a conversation, so a session that was just
  started or cleared with `/clear` showed no turn signal and missed the end of its first
  response. The status is now read from the start; only the conversation ID used for resuming
  still waits until the conversation is saved.
- **No text typed into an empty session.** A rule created while a brand-new session sits at its
  prompt waits for the first response to end instead of typing right away: there is nothing to
  continue yet. A session that already has a conversation and is waiting at the prompt still gets
  the text right away.
- A new Claude Code session's working/idle indicator in the pane now follows Claude Code's own
  status instead of guessing from output, and under memory pressure the resource guard counts its
  first response as work in progress, freezing idle terminals before it.

### Upgrading

- The fix is in the daemon. When Settings › General offers a restart for the 0.1.18 daemon, press
  **Restart**. Restarting ends open terminals; agent conversations can be resumed from each pane.
- From 0.1.14, also follow “Upgrading from 0.1.14” under 0.1.16 below.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.18_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.18/IYAGI.Term_0.1.18_aarch64.dmg) | `eda0b4cfc02b98fc40bed9bba761b5ebe65627b9c235a2089fba14e7dbadb390` |
| Windows · x64 (setup) | [`IYAGI.Term_0.1.18_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.18/IYAGI.Term_0.1.18_x64-setup.exe) | `cc18f81f5f4eaafd7214440453849bc772511bf0bfbad531d15b0e0fab4f554d` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.18_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.18/IYAGI.Term_0.1.18_x64_en-US.msi) | `8928477bc6e2d9bfe6976f3e5075a74293ee14606f38686dd8e520d4223ad585` |

The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
The Windows installers (added 2026-12-04) were built from the unmodified `v0.1.18` tag. They are
not code-signed, so SmartScreen may warn; check the hash first and use one installer, not both.
The memory resource guard does not act on Windows yet, and the installers and the app window have
not been tested.

## 0.1.17 — 2026-12-04

A fix for scheduled sends into AI CLIs: a command scheduled into Claude Code or Codex was typed
but not submitted, and the next automatic send typed below it.

### Fixes

- **Scheduled sends submit in AI CLIs.** A scheduled command, and `continue` from the network auto
  continue, was typed together with its Enter in one go. Claude Code and Codex take that as a
  paste and put the Enter in as a new line, so the command sat in the prompt unsent. Every
  automatic send (auto input, scheduled sends, auto continue) now types the text, waits until the
  terminal has shown it and gone quiet (at most two seconds), then presses Enter on its own.
- **No more text piling up in the prompt.** If you start typing in that terminal before the Enter
  goes out, the Enter is not sent, so your own typing is never submitted with it; the send is
  recorded as typed but not submitted. When a prompt sent to an idle Claude Code never starts a
  response, auto input in that terminal holds with “a half-typed line is waiting” until you press
  Enter, Ctrl-C or Ctrl-U there, instead of typing again below it. Commands that start with `/`,
  such as `/clear`, are exempt.

### Upgrading

- The fix is in the daemon. When Settings › General offers a restart for the 0.1.17 daemon, press
  **Restart**. Restarting ends open terminals; agent conversations can be resumed from each pane.
- From 0.1.14, also follow “Upgrading from 0.1.14” under 0.1.16 below.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.17_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.17/IYAGI.Term_0.1.17_aarch64.dmg) | `27ff6ac4bdd853e2c5af3cc77b37461ca7e1dcd8bea65f28ad0e0c7433cbbf7f` |

The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
Windows installers for 0.1.17 have not been built yet; the 0.1.15 ones remain on that release.

## 0.1.16 — 2026-12-03

Auto input: rules that type a text and press Enter in chosen terminals when an AI CLI finishes
its response, on an interval, after output goes quiet or when a phrase appears, and that hold
instead of sending when the terminal is not ready for it. One-off timed sends moved onto the same
page. This is the first macOS build since 0.1.14; 0.1.15 shipped only Windows installers.

### Auto input

- **A page for rules.** Open it from the top-bar button, the menu bar, a pane's right-click menu
  or the command palette. A rule types a text, or a list of steps, into the chosen terminals (or
  all of them) and presses Enter when a response finishes, every N minutes, after output has
  been quiet for N minutes, or when a phrase appears. It can be limited to panes running an AI
  CLI.
- **“When a response finishes”** follows Claude Code's own session status, and a `Stop` signal
  from the OpenCode plugin and the Codex hook. Turn-end signals from another program, such as a
  Codex run started by Claude Code or a CLI inside a tmux server started from the pane, are not
  credited to the pane.
- **Holds instead of guessing.** It does not send, and tells you why, while the AI CLI waits for
  your answer, a permission request is pending (hooks), or an approval or selection menu, a
  password prompt or half-typed input is on screen. It waits while you type and while Claude Code
  is still working. If a response ends right after a send (usage limit, error, nothing left to
  do), it backs off from 30 seconds upward; when Claude Code reports its usage limit used up, it
  sends after the reset.
- **Steps in order.** A list such as plan → implement → test is sent one step per turn. A step
  that could not be written is retried shortly instead of skipped.
- **Ways to stop.** A stop phrase, a maximum number of runs, an unchanged-turn limit (that many
  turns in a row without a new commit or changed file in the AI CLI's Git repository; only file
  names, sizes and modification times are checked, never contents, and the repository's filter
  commands are never run) and an end time such as 7 AM. A rule whose end time passed while the
  computer slept ends as soon as it wakes.
- **Send now** sends once from a running rule without waiting for its condition. The same safety
  checks apply, and a blocked send shows the reason.
- **Recent activity** lists what each rule sent, held or skipped, with the text or step it sent,
  and can be filtered to one rule.
- **Runs in the daemon.** Rules keep running with the window closed and are restored when the
  daemon starts again.

### One-off timed sends

- **On the same page.** The schedule dialog is gone: a send at a set time is created and
  cancelled on the Auto input page, which the pane menu and the command palette now open.
- **Same safety checks.** A scheduled send is skipped, with the reason, when an approval menu, a
  password prompt or half-typed input is on screen or the AI CLI waits for an answer. While you
  type, or right after another send, it waits two seconds and tries again. Auto continue uses the
  same check, so two senders never type into one prompt at once.

### Upgrading from 0.1.14

- Auto input runs in the daemon. When Settings › General offers a restart for the 0.1.16 daemon,
  press **Restart**. Restarting ends open terminals; agent conversations can be resumed from each
  pane. On first start the daemon adds a table for rules to its database; nothing else in it
  changes.
- **Codex:** Settings › Integrations shows the Codex hook as partly applied. Apply it again to add
  `Stop`, which “When a response finishes” needs for Codex.
- **OpenCode:** panes started after the restart load the updated plugin by themselves.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.16_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.16/IYAGI.Term_0.1.16_aarch64.dmg) | `05737d77a1363424304bc8ea2e2848d54c104dac7a24ed7f8dfa1bd85e6ec014` |

The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.
Windows installers for 0.1.16 have not been built yet; the 0.1.15 ones remain on that release.

## 0.1.14 — 2026-11-24

GLM-5.4 can be picked as the Z.ai main model, and any other Z.ai model id can be typed in, so a
new GLM model no longer has to wait for an app release.

### Z.ai Coding Plan

- **GLM-5.4 preset.** Settings › Integrations › Z.ai Coding Plan › Main model now offers
  `glm-5.4[1m]` next to `glm-5.3[1m]` and `glm-5.3-flash[1m]`. The default stays
  `glm-5.3[1m]`.
- **Custom model ids.** The same menu has a **Custom…** entry with a text field: type a Z.ai
  model id and press Enter or **Apply**. Any id that starts with lowercase `glm` and uses only
  lowercase letters, digits and `. - _ [ ]` (up to 64 characters) is accepted; uppercase input is
  lowercased. Until a valid id is applied, the previous model stays in effect. Whether the model
  exists is up to Z.ai: an unknown id fails on Claude Code's first request.
- **Same rule everywhere.** Panes launched from iyagi, `ccg` (`iyagi-termd claude-exec
  --main-model`) and the generated launch-profile script check the id the same way instead of
  matching a fixed list. Quotes, spaces and other shell characters are rejected, so the id is safe
  to write into the script.
- **1M compaction only for 1M models.** `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000` is now set only
  when the main model ends in `[1m]`, as mission runs already did. A model typed without the suffix
  keeps Claude Code's own compaction point instead of compacting too late. The haiku/background
  slot stays fixed to `glm-5.3-flash[1m]`.

### Upgrading from 0.1.13

- `ccg` runs the daemon copy the app refreshes at launch, so it accepts the new ids once 0.1.14
  has started. To change its model, pick it in Settings › Integrations › Z.ai Coding Plan, then
  re-apply Settings › Launch profiles › ccd / ccg so the script carries the new `--main-model`.
- Claude panes launched from the app are checked by the running daemon. When Settings › General
  offers a restart for the 0.1.14 daemon, press **Restart** before using a custom id there.
  Restarting ends open terminals; agent conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.14_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.14/IYAGI.Term_0.1.14_aarch64.dmg) | `79a733f1432cc9b1b8d83f73dbe880f7f4e8830abd5cf53158745d3e940b41e2` |

The macOS DMG is signed with Developer ID and notarized; the ticket is stapled to the DMG.

### 0.1.15 — Windows only (2026-12-02)

| File | SHA-256 |
|---|---|
| [`IYAGI.Term_0.1.15_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.15/IYAGI.Term_0.1.15_x64-setup.exe) | `de904eebc0148b8b295dbca386fd83c8cbadd70c4e3fca8230bb7364dbb9b17e` |
| [`IYAGI.Term_0.1.15_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.15/IYAGI.Term_0.1.15_x64_en-US.msi) | `e7b09f3fdd015582deccfe5485df71dd7cc9318915f451ebc804fa3cbbe8c475` |

No feature changes and no macOS DMG. Unsigned, untested installers; the memory resource guard does
not act on Windows. Details: the v0.1.15 release notes.

### Windows installers for 0.1.14 (added 2026-12-02)

| Platform | File | SHA-256 |
|---|---|---|
| Windows · x64 (setup) | [`IYAGI.Term_0.1.14_x64-setup.exe`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.14/IYAGI.Term_0.1.14_x64-setup.exe) | `ec19be2f6ace0b987eafc0538e1f45a455db6ac30881ed68510c7fd21c10b66b` |
| Windows · x64 (MSI) | [`IYAGI.Term_0.1.14_x64_en-US.msi`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.14/IYAGI.Term_0.1.14_x64_en-US.msi) | `1867d71489277609ecee61ab84ae7e72e5fb3b2b7c22900467a2df1ff67ba1de` |

- **Not code-signed.** SmartScreen may warn; check the hash first. Use one installer, not both.
- **Requirements.** The daemon needs the Microsoft Visual C++ 2015–2022 Redistributable (x64);
  the app uses the WebView2 runtime.
- **Source.** Built from the `v0.1.14` source plus a compile fix for Windows-only code (a missing
  `Duration` import in the named-pipe client; a field name and an argument type in the Hangul-key
  fallback). The fix is on `main`, not in the tag.
- **Testing.** The daemon end-to-end smoke test (debug build), the `iyagi-app` unit tests and the
  frontend tests passed. One `term-client` test fails on Windows because it treats `/tmp/Iyagi`
  as an absolute path. The installers and the app window have not been tested.

## 0.1.13 — 2026-11-15

A tab now holds up to 10 panes instead of 8, and regrouping lays ten panes out as two rows of
five.

### Layout

- **10 panes per tab.** Splitting (`Cmd+D` / `Cmd+Shift+D`), moving a pane to another tab,
  dropping a pane or a running terminal onto a tab and merging tabs now stop at 10 panes per tab
  instead of 8. The limit message shows the new count, and the menu bar's split and new-terminal
  items turn off only when a tab has 10.
- **Two rows of five.** Regrouping by project (layout editor, `Cmd+Shift+G`) lays each tab out
  in two rows, now with up to five per row instead of four: 9 panes become 5 over 4 and 10 become
  5 over 5. Groups larger than 10 are split across tabs of up to 10. Splitting by hand still
  divides the focused pane, as before.
- **Renderers.** The number of live terminal renderers stays capped at 12. With ten panes on
  screen, fewer hidden panes keep theirs, so returning to a tab after switching through several
  others may rebuild its renderer once, as already happened for older tabs.

### Upgrading from 0.1.12

The pane limit lives in the app, so this change needs no daemon restart. Settings › General may
still offer one because the daemon's version changed; it can wait until a convenient time.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.13_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.13/IYAGI.Term_0.1.13_aarch64.dmg) | `569bc8a1aa5a9a118851a5699131e289de4001320ed2c1a187054071e40efaa6` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.12 — 2026-11-14

The Kimi Code CLI is recognized when it runs as `kimi-code`, and the window title now names the
agent of the focused pane together with its model and effort.

### Agent awareness

- **`kimi-code` is detected.** The daemon recognized the Kimi CLI only by the `kimi` binary, so
  panes running the Kimi Code CLI under its `kimi-code` binary (for example
  `~/.kimi-code/bin/kimi-code`) showed no agent at all. Both names are detected now: such panes
  get the same agent badge with provider, model and effort and the same working/waiting markers
  as `kimi` panes.
- **Kimi in the status bar.** The status bar's agent count lists Kimi in a fixed place after
  OpenCode (`Claude Code 1 · Z.ai 1 · Codex 1 · Kimi Code 2`) instead of sorting it by name
  after the others.
- **The window title names the agent.** The title used to append only the model and effort of
  the focused pane's agent. It now starts with the agent's name, with the provider when the
  agent reports one: `Kimi Code · K3.1 Pro · high`, `Codex · gpt-5.6-sol · high`, and
  `Z.ai · glm-5.3` for Claude Code running on GLM.

### Upgrading from 0.1.11

Agent detection runs in the daemon: when Settings › General offers a restart for the 0.1.12
daemon, press **Restart** so `kimi-code` panes are recognized. Restarting ends open terminals;
agent conversations can be resumed from each pane. The window title and the status bar order
change with the app itself.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.12_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.12/IYAGI.Term_0.1.12_aarch64.dmg) | `99184e5b2b733a6f98fbaa0596f98b8ef4f09340799dd561149110aa8e0dffb8` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.11 — 2026-11-10

IYAGI Term now trusts the certificates in the macOS keychain as well as its bundled roots, so
its own connections work behind corporate TLS inspection (ePrism and similar) whose CA is
installed on the Mac.

### Networking

- **Keychain certificates are trusted.** The app and the daemon checked HTTPS servers only
  against the Mozilla roots bundled into the binaries and ignored the keychain. Behind a
  TLS-inspection proxy, which re-signs every site with a company CA, all of their own
  connections failed: the Kimi and Z.ai usage gauges, the Kimi login refresh, the gateway's
  upstream calls for Z.ai-routed Claude Code terminals, and the network check that
  auto-continue makes before resuming (it then reported the network as down). Both sets are
  trusted together now. If the keychain cannot be read, the bundled roots still apply, so
  nothing that connected before stops connecting.
- **`SSL_CERT_FILE` / `SSL_CERT_DIR`.** When the app is started with either variable set,
  that bundle or directory is read instead of the keychain, still on top of the bundled roots.
- **Not covered yet: CLIs inside terminals.** Claude Code, Codex, `kimi` and other tools
  running in a pane connect on their own and use their own trust settings. Behind TLS
  inspection they still need the company CA in their environment, for example
  `NODE_EXTRA_CA_CERTS` for Node-based CLIs.

### Upgrading from 0.1.10

Certificates are read when a connection client is created. After installing a new company CA,
restart the app. The gateway and the network check run in the daemon: when Settings › General
offers a restart for the 0.1.11 daemon, press **Restart**. Restarting ends open terminals;
agent conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.11_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.11/IYAGI.Term_0.1.11_aarch64.dmg) | `9ae2d97d389c76a390da8f1e89f0f2343e9f2d223d0b239a1e5ec154681b91da` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.10 — 2026-11-10

The Kimi usage gauge keeps reading from the `kimi` CLI login after its short-lived access token
expires. IYAGI Term now refreshes the login itself, under the same lock the CLI uses, instead
of waiting for the CLI to run again.

### Kimi

- **The CLI login no longer goes stale.** 0.1.9 used the `kimi` CLI's access token only while
  it was valid (about 15 minutes after the CLI last refreshed it) and never refreshed it. Now
  an expired token, or one the usage endpoint rejects, is refreshed through the CLI's own OAuth
  endpoint for the account's region (`auth.kimi.ai` or `auth.kimi.com`).
- **Shared with the CLI, not competing with it.** The refresh holds the CLI's
  `oauth/<slot>.lock`, so the app and a running `kimi` never rotate the refresh token at the
  same time; if the CLI has already refreshed, its new token is used as is. The rotated
  credentials are written back to the CLI's credential file atomically and readable only by
  you (`0600`), so the CLI keeps working with them.
- **When the login cannot be refreshed.** If the refresh is refused, for example because the
  login was revoked, the gauge suggests running `/login` in `kimi` again or storing a
  membership key, and the last reading stays on screen with the time it was taken. A
  membership key stored in Settings › Integrations › Kimi is still used when the login is not.
- **Wording.** The credential-store error now says the store could not be read or written,
  since the app also writes the CLI's credential file.

### Upgrading from 0.1.9

The usage gauge runs in the app, so this fix needs no daemon restart. Settings › General may
still offer one because the daemon's version changed; it can wait until a convenient time.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.10_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.10/IYAGI.Term_0.1.10_aarch64.dmg) | `815027080f4054e76f302bbd59479c52320922efe0a66ea058063135790e2086` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.9 — 2026-11-09

Kimi now follows the membership alone. The usage gauge reads the quota from the `kimi` CLI
login or a membership key in the account's own region. Pay-as-you-go Open Platform support
and the `cck` launcher are gone, and the Kimi CLI becomes a built-in launch profile.

### Kimi

- **Usage that actually reads.** 0.1.8 asked only the mainland China endpoint
  (`api.kimi.com`) and sent the key without the `Bearer` scheme, so most accounts saw no
  quota. The gauge now uses the `kimi` CLI login while its access token is still valid. That
  use is read-only: the app never refreshes the token, because refreshing rotates the CLI's
  refresh token. Otherwise it uses the membership key stored in Settings › Integrations ›
  Kimi, tried against the global (`api.kimi.ai`) and mainland deployments; whichever accepts
  the key is asked first from then on. When the login token has lapsed and no key is stored,
  the last reading stays on screen with the time it was taken.
- **Clearer failures.** A key that neither deployment accepts is reported as such, with a hint
  that it may be an Open Platform key saved where a membership key goes. An expired login
  suggests running `kimi` or storing a membership key.
- **Open Platform removed.** Kimi Open Platform is billed per use, unlike the membership.
  Its key slot, the platform choice and the balance row are gone, and an Open Platform key
  stored by 0.1.8 is deleted the first time the app refreshes usage.
- **`cck` removed.** Launch profiles install `ccd` and `ccg` again, as before 0.1.8. Run Kimi
  with the `kimi` CLI instead.

### Launch profiles

- **Kimi CLI is a built-in profile.** Next to codex, claude and opencode there is now a `kimi`
  profile. It is filled in automatically when the CLI is found, including its own install
  directory `~/.kimi-code/bin`. Existing installs receive it once. It is skipped if you already
  have a Kimi CLI profile or a profile labelled `kimi`.

### Upgrading from 0.1.8

If you applied the shell commands in 0.1.8, Settings › Launch profiles now shows them as out of
date. Apply them once more to drop `cck`; until then, `cck` only prints how to remove it.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.9_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.9/IYAGI.Term_0.1.9_aarch64.dmg) | `30ed93ab6c4db550db589ed7fbb87fb5ce57361bdba170096fc2e5ea0720f140` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.8 — 2026-11-09

Kimi joins the providers IYAGI Term knows about: the Kimi CLI is detected like the other
agents, Kimi Code membership quota and Open Platform balance appear in the usage popover, and
a third shell command, `cck`, starts Claude Code against the Kimi platform and model you pick.

### Kimi integration

- **Two platforms, two key slots.** Settings › Integrations › Kimi stores a Kimi Code
  membership key and a Kimi Open Platform key in separate encrypted slots (`term-secrets`,
  like the Z.ai key). The two platforms do not accept each other's keys, so replacing or
  deleting one never touches the other.
- **`cck` starts Claude Code on Kimi.** Launch profiles now install `ccd`, `ccg` and `cck`.
  `cck` uses the platform and main model selected in the Kimi card: Kimi Code offers
  `k3[1m]`, `k3.1-pro[1m]` and `k3.1-pro` (256K); Open Platform offers `kimi-k3[1m]` and
  `kimi-k3.1-pro[1m]`. Context limits and every task tier follow the selected model, and
  inherited provider keys, backend switches and model overrides are cleared before launch.
  The key is read from the encrypted store at launch and never written to a shell file. If the
  selected platform has no key, `cck` says so instead of starting. Re-apply the launch profile
  after changing the platform or model.
- **Usage and balance.** The status bar's usage popover shows Kimi Code's 5-hour, weekly and
  monthly allowance and the Open Platform's available balance (cash and voucher).
- **Kimi CLI awareness.** The daemon detects the `kimi` CLI in any pane by its process, like
  Claude Code, Codex and OpenCode. The pane header shows its model, effort and — new for every
  agent that supports several backends — the provider it is actually using (Kimi Code, Kimi
  Open Platform or a custom provider), read from `config.toml` or an inline `--config`.

### Upgrading from 0.1.7

`cck` works as soon as the app has started once (it refreshes the daemon copy the shell
command runs). Detecting the Kimi CLI and showing providers in pane headers need the 0.1.8
daemon: Settings › General will say a newer daemon is installed — press **Restart**.
Restarting ends open terminals; agent conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.8_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.8/IYAGI.Term_0.1.8_aarch64.dmg) | `e346f546092c4bc4a506d429776a63177f28b1c3b90fe4a1f8038797785becb1` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.7 — 2026-11-07

A small renderer release: long sessions in the WebGL renderer no longer pick up stray glyph
fragments after the glyph atlas is cleared, and a frame that cannot settle on a stable atlas
hands the pane to the DOM renderer instead of painting stale coordinates.

### Terminal

- **Clearing the glyph atlas clears every page.** The vendored WebGL addon decided that the
  atlas was already empty by looking only at the first page's write cursor. After a page merge
  that cursor can sit at the origin while other pages still hold glyphs, so a clear could be
  skipped and those glyphs later drawn from stale page numbers — fragments of other glyphs in
  long, colourful TUI sessions. Every page is now checked, and each page's glyph list and
  usage are reset together with its cursor.
- **Invisible cells restore the canvas state.** Rasterizing an invisible cell returned before
  restoring the 2D context state it had saved, so the save stack grew with every such cell.
  That path now restores it too.
- **An unstable frame falls back instead of painting stale coordinates.** When the atlas page
  layout keeps changing while one frame is built and the retry limit (32) is reached, the
  renderer used to draw anyway with coordinates that could point at the wrong page. It now
  retires that renderer through the existing context-loss path: the pane switches to the DOM
  renderer and WebGL is recreated shortly after.

### Tests

- Daemon integration tests no longer fail where the platform or a slow runner, not the code,
  is the cause: the Codex account-validation test waits (up to 5 s) for the run to finish
  before asserting; relief specs skip on hosts without scheduling-yield support; mission e2e
  scenarios that reach verification acceptance run only on macOS, where verification isolation
  exists; and the shell input-completion fixture stays alive with `echo`.

### Upgrading from 0.1.6

The daemon is unchanged apart from its version number. Settings › General will say a newer
daemon is installed; restarting it is optional. Restarting ends open terminals; agent
conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.7_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.7/IYAGI.Term_0.1.7_aarch64.dmg) | `6d333024f5a6d772394d743c012fa720742f57e77fe76f1405a175dee0df8243` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.6 — 2026-10-28

A small interface release: the tab bar keeps the group you switched to in view, and mission
test suites no longer paint Linux CI red where the platform simply does not support them.

### Terminal

- **The tab bar reveals the group you swipe to.** A two-finger swipe can land on a group whose
  tab sits outside the visible part of the tab bar — the bar used to stay put, so repeated
  swipes in one direction ended on an active group you could not see. The bar now scrolls the
  minimum needed to bring it in (6 px of breathing room), measured in the bar's own content
  coordinates so the reveal lands exactly where intended. A group that is already visible is
  never nudged — a position you pushed with the trackpad is left alone — and changes that
  happen while the workbench is hidden (settings, layout editor) can no longer reset it.

### Tests

- The mission verification/integration exec suites now compile only on macOS, where the
  sandbox-exec isolation they exercise exists. On Linux CI they used to show as failures — a
  platform boundary, not a regression. Their shared `ExecSupervisor` fixture moved to
  `exec_supervisor.rs` so every OS can still use it.

### Upgrading from 0.1.5

The daemon is unchanged apart from its version number. Settings › General will say a newer
daemon is installed; restarting it is optional. Restarting ends open terminals; agent
conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.6_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.6/IYAGI.Term_0.1.6_aarch64.dmg) | `1ae3f0fa2efe29f7ab45fabe2fb3e16a2715011c676802b562088c38dde1e413` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.5 — 2026-10-27

Terminals, agents and the daemon itself become a governed resource: memory pressure freezes
work in stages and revives it automatically, CPU monopolists are made to yield, and process
accounting is native and cheap. Also: crisp glyphs on fractional-DPR displays (Windows
125 %/150 %), quota reset times that match provider dashboards, and CI jobs that can no longer
hang for a day.

### Resource governance

- **Memory pressure freezes work in stages.** When available memory runs low the daemon
  freezes terminal workloads step by step — heaviest contributors with recent growth first —
  and starts them again on its own as headroom returns (one every three seconds, with room for
  what they had resident). The pane you are watching is frozen last and revived first.
- **CPU monopolists yield.** A workload that sustains more than 80 % of a core group on an
  otherwise busy host is demoted until it drops under half of that for 30 seconds; a repeat
  monopolist waits twice as long each time.
- **Host-sized guard defaults.** Admission limits no longer assume a server: CPU slots are
  logical cores ÷ 2 and the managed memory budget is a quarter of RAM (clamped to 2–8 GiB).
- **Native process accounting.** Process enumeration and per-process metering moved off
  sysinfo's expensive macOS path (which read every process's argv and env twice per sweep and
  spent more than half the daemon's CPU in kernel time). Memory now counts per-pid footprint —
  the number Activity Monitor shows — instead of summing shared pages twice.
- **Cheaper terminal plumbing.** Progress fsyncs are gone, the PTY pump turns only while a view
  exists, the global journal budget yields fair shares under pressure, and logs are kept for
  two weeks. Under memory pressure the WebGL renderer is reclaimed and snapshot re-requests
  back off.
- **Agent starts queue up.** Restores, "open again" and resume-all start at most three agents
  at a time (one under pressure), 1.5 s apart.

### Terminal

- **Crisp glyphs on fractional DPI.** On Windows scaling of 125 %/150 % the glyph atlas baked
  fonts at fractional pixel sizes (13 px × 1.25 = 16.25 px) with no integer hinting, and the
  CSS canvas size was rounded away from the cell-multiple backing store — together, text
  looked faintly smeared. The atlas now bakes at integer device pixels and the CSS size is the
  exact quotient, so every glyph quad lands on whole pixels. Integer-DPR screens (macOS
  retina) render exactly as before.

### Usage

- **Quota reset times match provider dashboards**, rounded up to the minute.

### Upgrading from 0.1.4

The daemon changes substantially in this release — restart it after upgrading (Settings ›
General shows when a newer daemon is installed). Restarting ends open terminals; agent
conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.5_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.5/IYAGI.Term_0.1.5_aarch64.dmg) | `b719fd230848cb689d059e15cb5ff13d4aae8b5dcf9a2367f06b1eac0b449cc1` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.4 — 2026-10-16

A maintenance release: held letter keys repeat on macOS.

### Input

- **Held letter keys repeat on macOS.** Holding a letter key moved the cursor once and stopped —
  `h`/`j`/`k`/`l` in vim, for example — while the arrow keys kept repeating. Terminal input goes
  through the web view's hidden text field, so macOS treated a held letter as the start of its
  press-and-hold accent menu instead of repeating it. The app now turns press and hold off for
  itself at launch, so held keys repeat at the system key-repeat rate. Nothing is written to your
  preferences, and an explicit `ApplePressAndHoldEnabled` setting — for the app
  (`defaults write ai.iyagi.term …`) or global — still takes precedence.

### Upgrading from 0.1.3

The daemon is unchanged apart from its version number. Settings › General will say a newer
daemon is installed; restarting it is optional. Restarting ends open terminals; agent
conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.4_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.4/IYAGI.Term_0.1.4_aarch64.dmg) | `ea644c56831fb3f6d99fc77d3b33af1fefecba3f9e3312692870a5878b93c4b1` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.3 — 2026-10-13

Model traffic becomes a governed resource: a token usage observatory with a kill switch and an
API key pool for Z.ai-routed Claude Code terminals. Also CJK-wide `Shift+Space`, project-named
regrouping, a WebGL renderer fix — and releases move to GitHub Releases.

### Model gateway (Z.ai routing)

- **Token usage observatory.** Settings › Integrations has a "Token usage observatory" card.
  When it is on, newly started Z.ai-routed Claude Code terminals send their model requests
  through a loopback gateway inside the daemon (`127.0.0.1`, ephemeral port). The gateway keeps
  a per-session token ledger (input, output, cache read/write, requests, failures) and passes
  everything else through unchanged. Each terminal gets a one-time gateway token; the real API
  key never reaches the terminal and is re-read by the daemon for every request. Request and
  response bodies are never stored. Off by default.
- **Kill switch.** One button refuses every request that goes through the gateway (HTTP 403)
  until you lift it. It covers only terminals wrapped by the gateway — ones started before the
  observatory was turned on keep their direct connection.
- **API key pool.** Register several Z.ai keys in the "API key pool" card. The gateway binds a
  key to each session (keys never change mid-conversation) and rotates across sessions
  round-robin or fill-first. A key that hits a rate limit (429/402) rests for a cooldown while
  the same request is retried once on the next key, before any response bytes stream; a key
  that fails authentication (401/403) is quarantined until you register it again. Keys are
  stored encrypted like the single Z.ai key (`term-secrets`, AES-256-GCM).
- The gateway policy (on/off, blocked, pool strategy) is saved with your preferences and
  re-applied whenever the app attaches to the daemon, so it survives daemon restarts.

### Input

- **`Shift+Space` for every CJK input source.** The forced input-source toggle used to need a
  Korean input source; with only Chinese or Japanese enabled it stayed a plain space. It now
  toggles the enabled Korean, Chinese or Japanese input source against Latin, and the balloon
  shows 한/중/일 or A. The Korean-only hold and jamo restoration stay limited to Korean input.

### Terminal

- **Regroup names tabs after their project.** Regrouping by repository names every project
  tab after its folder, appending `-2`, `-3`… when two projects share a name. Tabs you renamed
  yourself keep their names.
- **WebGL atlas fix actually ships.** A repository-only fix to the vendored WebGL addon had
  been missing from the committed bundle, so every resize threw away and redrew the glyph
  atlas. The bundle is rebuilt, reproducible, and CI now fails when it drifts from source.
- **No renderer flapping.** A renderer that loses its GPU context right after creation no
  longer resets the retry budget, so a GPU that keeps losing contexts stops looping between
  WebGL and DOM (each switch had resized the PTY and redrawn TUIs). The budget is refunded only
  after a renderer survives 60 s.

### Build & CI

- The Linux cgroup backend and the daemon compile on Linux again, and the CI gates for
  Linux, macOS and Windows (rustfmt and clippy toolchains, daemon sidecar staging) were fixed so
  they can run to completion.

### Distribution

- Installers are now **GitHub Release assets** instead of files committed under `releases/`.
  Earlier DMGs (0.1.0 – 0.1.2) are attached to their own releases with unchanged hashes.

### Upgrading from 0.1.x

The gateway needs the 0.1.3 daemon. After installing, open Settings › General; if the daemon
row says a newer version is installed, press **Restart**. Restarting ends open terminals; agent
conversations can be resumed from each pane.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.3_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.3/IYAGI.Term_0.1.3_aarch64.dmg) | `fd80ffcf14cd470b919e26cc42fe5f3f321dedf155b01eb5d873ae193da6d8f3` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.2 — 2026-10-11

A maintenance release: a way to replace a daemon left over from an older version, and a Korean
IME fix.

### Daemon

- **Daemon restart button.** Settings › General has a "Background run manager (daemon)" row. It
  says whether the running daemon is older than the installed one and restarts it after a
  confirmation. The daemon outlives the app, so updating or relaunching the app could leave the
  old daemon running — for example a 0.1.0 daemon that kept refusing new terminals with "host
  memory pressure is CRITICAL; retry shortly" under thresholds that 0.1.1 had already removed.
  Removing the outdated-daemon banner in 0.1.1 had left no UI path to replace it, because the
  launch-time refresh only renews the daemon binary copy and never the running process.
  Restarting ends open terminals; agent conversations can be resumed from each pane.

### Korean input

- **No NBSP from native composition.** Text that xterm's own composition helper commits late
  (deferred commits, keyCode 229 textarea diffs) is now normalized like the fallback path, so a
  non-breaking space from the hidden textarea no longer reaches the shell as part of a command.
  Clipboard paste and terminal responses keep their original text.

### Upgrading from 0.1.0 or 0.1.1

After installing, open Settings › General. If the daemon row says a newer version is installed,
press **Restart** to switch to the 0.1.2 daemon. Relaunching the app alone does not replace a
daemon that is still running.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.2_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.2/IYAGI.Term_0.1.2_aarch64.dmg) | `c4087d3768e1709bda58aa9b024c4d47e9aaca71fef0768d189b50dc4b31a096` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.1 — 2026-10-10

A resource-governance release: CPU contention is now shared rather than frozen, memory
crises are judged by the kernel instead of a fixed ratio, and everything the guard freezes
for memory comes back on its own once the host recovers.

### Resource guard & pressure

- **CPU hogs yield instead of freezing.** Going over the per-terminal CPU limit is no longer
  a reason to suspend: builds and tests are supposed to use CPU, and freezing also cut the
  agent's API calls. A terminal that stays over the limit (6 cores for 20 s by default) drops
  to a lower scheduling tier, regardless of host pressure, and is restored once the overage
  ends. Focused, protected and manually handled terminals are never yielded.
- **Memory is the only freeze reason, and only under pressure.** The per-terminal memory limit
  (4 GiB) suspends a tree only while the host is not NORMAL — freezing one big workload on a
  healthy host gains nothing, and SIGSTOP does not shrink RSS anyway.
- **Faster memory decision.** The memory limit uses its own 5 s sustain window (the CPU window
  stays 20 s), so a test run that eats gigabytes in seconds is caught before swap is.
- **Automatic resume after a memory crisis.** When host memory returns to NORMAL, workloads
  suspended for memory come back one every 3 s, newest freeze first. Manual suspensions stay
  untouched.
- **Protect is honored by the guard.** Terminals you protected from pressure relief are now
  also excluded from the guard's automatic suspensions (both the per-terminal limit and the
  critical-pressure victim pick).
- **Kernel memory-pressure signal.** The daemon reads the kernel's own crisis verdict every
  tick — macOS `kern.memorystatus_vm_pressure_level` (critical only; the routine warn level is
  ignored) and Linux PSI (`some avg10 > 20` or `full avg10 > 5`) — and goes CRITICAL
  immediately while the kernel reports one.
- **No more false CRITICAL on large-RAM hosts.** The "< 10 % available" rule is gone; it
  rejected new sessions with more than 1 GiB still free while macOS was comfortably
  compressing. Memory is now CRITICAL below 1 GiB available or on the kernel signal, WARNING
  below 12 %, and recovers at max(10 %, host reserve) for 10 s.
- **Installed daemons use the documented thresholds.** `defaults.json` is embedded in the
  binary; 0.1.0 read it from the build machine's path and fell back to drifted values on
  every other machine.

### Sessions & workspace

- **Agent conversations resume on relaunch, paced.** Restored panes whose agent conversation
  had ended resume it in place — at most three at a time, and waiting (up to 30 s) while host
  memory is CRITICAL — without holding up the rest of the restore. Duplicate panes that point
  at the same conversation keep the Resume button instead.
- **Closing a tab's last pane closes the tab**; freshly created empty tabs stay.
- **Single instance per data directory.** Launching the app again brings the running window to
  the front instead of racing it for the daemon.

### Interface

- The resource strip shows the AI agents detected in your terminals per kind, with how many
  are working or waiting for you; managed-run counts appear only when there are any.
- The "outdated daemon" banner is gone — it kept shifting the layout, and the daemon copy is
  refreshed on launch anyway.

### Upgrading from 0.1.0

Terminals you keep running in the background stay attached to the daemon that started them.
To pick up the new resource governance right away, quit IYAGI Term and choose **not** to keep
terminals running before installing 0.1.1. The old daemon exits on its own after five minutes
with no terminals and no app connected; the next launch starts the 0.1.1 daemon, and ended
agent conversations can be resumed from the pane or the recent sessions dialog.

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.1_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.1/IYAGI.Term_0.1.1_aarch64.dmg) | `aed7aab63a89d203f215edb01a44bf6321494807453a7daea531534647535186` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.

## 0.1.0 — 2026-10-09

First public release: **R1 — local terminal + managed execution.**

- Terminal workbench: tabs and nested splits (8 per tab), tab regrouping and the layout editor,
  command palette, rebindable shortcuts, macOS menu bar, terminal context menu, safe
  clipboard and links, workspace restore with history replay
- Execution-manager daemon (`iyagi-termd`) that owns the PTYs, so terminals outlive the window
  and the app
- Admission control with an aging priority queue, OS-level process groups, resource guard and
  pressure relief, per-tree resource attribution and 5-minute graphs
- AI agent awareness for Claude Code, Codex and OpenCode — header metadata, working/waiting
  markers, resume, notification center and subscription usage gauges; optional Z.ai (GLM)
  routing for Claude Code terminals
- Korean IME bridge for macOS WKWebView × xterm 6, `Shift+Space` 한/영 toggle, bundled Korean
  coding font
- AI missions engine and UI behind a development-build gate (off in release builds)

| Platform | File | SHA-256 |
|---|---|---|
| macOS · Apple Silicon | [`IYAGI.Term_0.1.0_aarch64.dmg`](https://github.com/sh2orc/iyagi-term/releases/download/v0.1.0/IYAGI.Term_0.1.0_aarch64.dmg) | `352c1f365887a05128cbe164b091e967fa665491bba5db2cdd4c1ba5c081d72e` |

Signed with Developer ID and notarized; the ticket is stapled to the DMG.
