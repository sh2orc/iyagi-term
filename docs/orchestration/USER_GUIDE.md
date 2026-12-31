# How AI missions work

In the app, **Settings → AI missions → How it works** and the bottom of the **New AI mission** dialog show the same basic flow.
AI missions are a preview available in every build. Operational and internal details — authentication setup, recovery and reconciliation, verification isolation, automatic integration — are in the [details document](USER_GUIDE_DETAILS.md); release evidence and remaining limitations are in [implementation status](IMPLEMENTATION_STATUS.md).

## Quick start

1. In **Mission overview**, choose **New AI mission** and enter a goal. The current terminal supplies the repository when available. In the desktop app, drop one Git folder onto **Repository**. You can also expand **Repository** to choose a folder from open local terminals or recent missions, or enter a Git path.
2. Under **AI coding CLIs on this task**, turn on the CLIs that should work and choose their models. They share the building work, and with two or more a CLI other than the planner reviews it. The first time, a CLI is on only if its sign-in or API key is confirmed and the combination is verified or you accepted its experimental use before. A combination marked **Not verified yet** starts off; turn it on and accept experimental use before you start. A CLI whose sign-in or key status is unavailable also starts off, so turn it on yourself to use it. After that the dialog opens with your last choice. To use one model or assign roles yourself, select **Saved teams · assign roles**, then **Model for the whole team** or a saved **Team**. Adjust **Reasoning effort** if the model supports it. Check permissions, then choose **Start task**. Saving a team is optional. Uncommitted changes are included by default. To approve the plan before execution, choose **Review first** and **Request plan**.
3. Follow progress in **Team monitor**. Review changes in **Result**, select **Accept this result**, then use the commands under **Bring the result in** to apply it to your branch.

In **New AI mission** or **Create team**, you can check the model and reasoning effort before entering a goal or folder. **Check Codex connections** uses saved settings. **Save and check Codex connections** saves the connections needed for your selection first. They remain saved even if the check fails. Neither action sends the goal or creates a team or mission.

The check covers primary Codex connections signed in with an OpenAI subscription. Roles sharing a connection get one check covering their combined permissions. Other CLIs and fallback connections are excluded. Launch checks the Codex connections again.

If a check stops partway through, the error shows where it stopped, which roles passed and which are still waiting. For temporary errors such as a timeout after at least one successful check, choose **Resume from failed connection** to retry that connection and check the remaining ones. Choose **Recheck all** if you switched accounts. If the first connection failed or sign-in failed, resolve the issue and choose **Check Codex connections again**.

Your goal and team name stay in place and the mission stays idle. Check again after changing models, effort, role assignments or permissions. If another window changed a connection, choose **Refresh connections** and review the updated model and effort.

In a new mission, select **View connection issue** at the top to see the affected roles and cause. **Refresh needed** takes you to the refresh button. **Review team setup** takes you to the setup notice.

If a temporary connection error interrupts launch, choose **Recheck connections only** beside the error. If some connections already passed, choose **Resume checks without starting**. This shortcut requires the same saved connections and role assignments. It keeps the goal local and the mission idle. After the check, start the mission or request a plan when ready.

After a connection failure or timeout, select **Choose another model** when available. If everyone uses one connection and effort, the shared picker opens. If only some roles share the failed connection, **Change together** applies a new model only to the listed roles. For example, replacing the builder and reviewer leaves the lead and integrator settings intact.

If no alternative works for all affected roles, the first role with an alternative gets focus. Choose **Customize by role** for individual assignments. **Undo** restores a group’s model and effort in one step. Choosing a model does not save the team or start a mission.

Keep the same Codex roles, model and effort in the open form to use the exact connection you checked. If the connection changes or disappears before you save or start, the form shows the affected roles and keeps your goal and team name. **Save team only** checks each role assignment without opening a new session. Launch checks the session again with the current permissions.

If Codex rejects a shared model before launch, choose **Change model** to return to the team picker. For an effort error, choose **Reasoning effort**. If only the builder and reviewer failed on the same connection, pick a level they both support. The lead and integrator keep their levels. Choose **Customize by role** to set different levels.

For a rejected explicit level, you can also choose **Use defaults only for unavailable effort levels**. If the default was rejected, select a specific level or another model. The changes stay in the draft. Use **Undo** to restore the group together, or review the changes and start or save when ready.

With an empty goal, choose **Fix a bug**, **Add a feature** or **Review code**. Replace the selected text with the subject of your task. Choosing an example leaves permissions unchanged and does not start the mission.

Check the goal status, working folder, model or team name and permission mode at the top. Select any item to jump to its settings. If the bottom button reads **Enter a goal** or **Choose a working folder**, it takes you to the missing field without starting the mission.

Dropping a folder or choosing one from the list checks it immediately. If it is not a Git repository or does not exist yet, choose **Set up this folder for Git** (macOS and Linux). This adds only an empty first commit and leaves the files inside unchanged. Your whole home folder cannot be used. If you start from the first terminal, which opens in your home folder, choose the suggested folder (for example `~/my-app`) or enter another path. Choose **Restore previous folder** to undo the selection. When retrying the same goal, review any permissions reset by the path change, even after restoring the folder.

Press `Cmd/Ctrl+Enter` in the goal field to submit. Expand **Tasks, acceptance criteria, groups and help** to break down the work or define what counts as done. Select a message with an arrow beside the start button to jump to the field that needs attention. **Back to mission overview** or Esc restores your search and filters.

## Continue a draft

In **Mission overview**, find the folder and goal under **Drafts**, then choose **Continue draft**. For similar goals, check the last selected team name. Choose **New AI mission** to start a separate draft in the same folder. The list stays in this window and may be lost on refresh.

For an unsent draft, choose **Discard draft** and confirm to remove just that draft. If you already sent a request, choose **Review request**. Opening it does not resend the request.

## Create a team or change models

In **Mission overview → New AI mission**, open **Compare saved teams** when you have at least two teams. Compare roles, models, effort and review settings, then select a team. Your goal and folder stay in place.

When teams share a name and CLI, check the model and effort in the team list or draft list. Hover over the team button at the top of the composer for the selected models and effort. If it shows **Per-role effort**, select the button to inspect the role settings. Skipping review removes the reviewer's model and effort from the summary unless another role also uses them.

Choose **Create team** in **Mission overview**. When one verified, signed-in model can cover the required roles, the editor suggests it for the team. Leave the name blank to use the suggestion.

Choose **Use models from a saved team** to copy its primary models and reasoning effort by role. Backup models are excluded. The new team keeps its name and review setting. If review is on and the source has no reviewer, select a reviewer model before saving. **Undo** restores the previous assignments.

Both lists offer search by name, model or role when you have four or more teams. Search for `Builder Effort high` to find teams whose builder uses high effort. This excludes teams where only the reviewer uses high or the builder uses xhigh. Press Enter to select a single match or use the up and down arrows to move through the results. Press Esc inside the list to close it without changing your selection.

When a model menu has four or more options, use **Search** beside it. The team menu applies your choice to the whole team. A role menu changes only that role. Filter by **Detected models** or **Saved connections** and narrow the results by model name or reasoning effort. Press Enter to select a single match.

If a saved Codex model has no effort menu in a new mission, choose **Check available effort levels** to open its settings in the team editor. If the CLI lists other levels but omits the saved one, choose a new level or **Use defaults only for unavailable effort levels**. The same action in team settings leaves other roles unchanged. An empty or missing list preserves the saved level.

Choose **Effort** under the search box, then select a result. Select the current model again to change only its effort.

- **Keep model settings** preserves each model’s configured effort. Typing a search such as `Codex xhigh` leaves the settings unchanged.
- **Use default effort** clears the explicit level for the selected roles. For example, search beside the Builder model to reset only the Builder.
- Choosing a level such as **xhigh** shows models that offer it. Selecting a result applies the model and effort together.

If no models match, press ↓ in the search box to review which filters you can remove and how many results each change would show. For example, if the model you want does not support xhigh, choose **Clear effort filter** to keep the model name. Assignments stay unchanged until you pick a result. Choose **Clear search and filters** to start over or press Esc to cancel.

Editing a saved team for a new task leaves the original team intact. The connection check determines whether the selected settings can run.

When you change only the effort on a saved connection, the app looks for a match with the same account, model, cost, resource limits and experimental consent. It prefers a matching name. If none of the connections match the settings, the app creates a separate connection and preserves the original.

Roles that use the same connection and effort share one installation check during team setup. Each role still has its own read or write requirements. If a connection changes while saving in Settings, choose **Review team setup** beside the affected role to focus its model selector. Review the change and save again. Your team name and other assignments stay in place.

In Settings, Quick Setup and team creation show a reuse notice when the selected model and effort match a previously approved experimental connection. If the connection changes during saving or checking, team creation stops. Review the model and effort before saving again.

If the CLI installation check times out, check the executable path and installation, then save again on the same screen. The form keeps your team name, models and saved connection. You may still need to verify model access for your account after the installation check succeeds.

In Quick Setup, if the Codex session check times out, choose **Recheck session and create team**. If the saved connection and its revision still match, the app skips the installation check and checks the session again. If the connection changed, review the model and effort before starting again.

If Codex rejects an explicit effort level, choose **Use default effort** or pick another level. If it rejects the default, pick an explicit level or switch models when no levels are available. Choose **Create team with this model** to continue.

If you cannot save a team, select the message with the arrow or press Enter in the name field to go to the setting that needs attention. When the team is ready, Enter in the name field saves it and opens the mission composer.

In compact view, select **Implement** to open just the builder’s model and reasoning effort settings where supported. Select another robot to switch roles. Choose **Done editing** or press Esc in the editor to collapse it and keep your changes. **Edit all roles** shows the entire lineup. Turning off review removes the reviewer.

- **Save team and draft mission** opens the composer with the team selected. You decide when to start.
- **Save team only** returns to the overview and leaves any existing mission draft unchanged. Choose **New AI mission with this team** beside the confirmation to use it right away.

Select a draft in the overview and choose **Continue with saved team** to keep its goal and working folder while changing teams. **Continue as is** keeps the existing assignments. Submitted missions do not offer a team change.

If the goal or folder is missing, use the link beside the team name to reach the field. Changing teams does not start the mission.

After reopening the draft in this window, you can still choose **Switch back** to return to the previous team or restore earlier model and effort edits. Your latest goal and folder stay in place. The shortcut disappears if the previous team was edited or deleted, or if the connection changed.

If a temporary Codex connection error interrupts a team save, select **Recheck connections only** beside the error. If some connections passed, choose **Resume checks without starting**. Renaming the team keeps your model and effort choices. When the check finishes, choose a save action again. **Save team and draft mission** rechecks all primary Codex subscription sessions. **Save team only** checks the assignments without opening a Codex session.

If you pressed Esc during team setup, choose **Continue team setup** to restore the name, manual model choices and review setting in the same window and connection.

Select a saved team in **New AI mission**. If it uses several models, expand the model summary. Select a role name such as **Builder · implementation** beside a model to change that role’s model and effort. Even with the same model, you can set high effort for implementation and low effort for review. Choose **Back to saved team** to see the original settings again.

If you select **Saved teams · assign roles** without a saved team, the app suggests one verified, signed-in model if it can handle the required roles. Agents using the same model can work in parallel on independent tasks. If no single model covers those roles, check the suggested assignments by role.

With a saved team selected, use **Model for the whole team** to choose a saved connection that supports all assigned roles. Select **Find another model** to see detected options or **Customize by role** to change individual assignments. When the model or effort differs from the saved team, this mission skips the team's backup models. Choose **Back to saved team** to restore the original assignments.

If a model error prevents mission creation, choose **Change model**. Pick another model in the composer, check the goal and repository, then start again. Changing the model does not retry automatically.

Before starting, check **Run settings** for review status and the parallel limit. Above two, the summary also states the limit of one model connection (two at a time). The summary also shows when network access is allowed. Expand it to change these settings.

If the mission was created but failed to start, choose **Start again** to retry the same mission. Saved settings are locked during this step. If a repository change or another issue requires recreating the mission, you can edit the inputs again.

**Use for whole team** appears when a model supports all assigned roles and has one effort level selected. This applies the model and effort to this mission only. Choose **Back to saved team** to restore the original assignments.

To switch between edited teams, open **Team** and choose a team under **Edits for this mission**. Choose from **Saved teams** for the original settings. Reopening the same mission draft in this window keeps each team’s last model and effort edits. Reloading the window or changing connections clears the list. Previous edits for changed or deleted teams are hidden.

Saving a team is optional. To reuse the setup, expand **Save as a team (optional)**. Leave the name blank to use the suggestion.

After saving a team in Settings, choose **New AI mission with this team**. If the composer is open, choose **Use this team in my draft** to keep your goal and folder while switching teams. Submitted missions retain their original team for retries. If a team disappears, select a team or model to continue.

If Codex shows a warning about unverified automation, choose the model and effort first. Select **Use experimentally** only if you accept the warning. Changing effort may require a separate connection.

If a connection changes while starting a mission, check the model and effort for the listed roles before trying again. If an effort level becomes unavailable, select **Use defaults only for unavailable effort levels**. The team keeps its models and all other effort settings.

After **Search again**, a role may be empty if the app could no longer confirm sign-in or role support for a suggested model. Check sign-in and search again, or pick a model yourself. Choose **Fill roles with missing connections** to assign verified models to the empty roles.

If your saved team has backup models, review their order for each role under **Use backup models when a rate limit is reached**. Clear the checkbox to wait for the primary model instead. The choice applies only to this mission. Tasks that have already started won’t switch automatically. Planning is the exception: if the Lead can’t finish the plan, its backup model tries once more.

You can wait for the rate limit to reset without replying. Check the expected reset time in **Team monitor**. Select **Change model** on the agent, in the **Mission overview** details, or at the agent’s desk in **AI Office**. Opening the picker does not start a run.

In AI Office, select a different model to compare it with the current assignment or the role default. For retries, the comparison uses the last failed attempt when available. Check the CLI and Effort, then choose **Assign model** or **Retry with this model**. The task keeps its role and the team keeps its default model.

If you see **Model connection disabled**, choose **Open settings** to enable and save that connection. You can also choose another model when answering a question or retrying a task. Your draft stays in place. Check the receiving model and Effort, then send or retry when ready.

When **Effort for this model** appears, use it to compare permitted connections with matching account, CLI version, cost and execution settings. The task starts only when you confirm **Retry with this model**.

If several connections share a level, choose one from the model list. Filtering the list down to one match does not select it. For example, if you have two high connections and one low connection, pick the high connection you want first. You can then compare low in the effort menu and switch back to high with your original connection selected.

Use **Show filtered effort levels** to see more choices while keeping the current model selected. If the level you need is missing, choose **Set effort for this retry** when available. Change the level and select **Check connection and review retry**. Once the connection is ready, the original task opens for comparison. The team’s original connection stays unchanged. Only **Retry with this model** starts the task.

If a Codex connection fails and the cause is unclear, choose **Check connection only**. For **Model rejected**, choose another model under **Change model**.

For **Effort rejected**, choose **Set effort for this retry**. If Codex rejected the default, specify a supported level or choose another model. If the new level is rejected, the same button takes you back to the effort field for that model.

In task details or **Open decision**, choose **Compare reasoning effort levels** to review saved levels for the same model. If Codex rejected an explicit level and a matching connection uses the default, choose **Compare default effort**. Comparing levels does not start the task. After a change of account, model or CLI version, the previous failure remains in the history and the new connection is evaluated separately.

Select **Use default effort** to clear the explicit level in this retry draft only. Compare the old and new levels, then choose **Check connection and review retry**. If you chose **Change model** in a recovery decision, the failed settings and renamed copies are ineligible. You can reuse the same connection after restoring login.

If a saved connection needs an installation check or the last check failed, choose **Check connection and review retry**. Only the selected connection is checked, even if others use the same model and effort. Once the check succeeds and the connection supports the task, the original task opens for review. Choose **Check now** to stay in settings. If the mission is pausing, wait for it to pause before allowing a new connection.

If no default connection is available, you can compare another saved effort for the same model. When several levels are available, use **Choose an effort to compare**. The shortcut can reveal filtered choices. It only lists permitted connections with matching account, CLI version, cost and execution settings. Comparing leaves the team unchanged. Select **Retry with this model** to recheck the chosen connection and request a run.

Choose **AI CLI** at the top of the model picker. If only one CLI is available, its name appears there. You can also filter by Effort when multiple levels are available. With five or more options, you can search by model or connection name. Filtering keeps the current assignment. **Effort Default** means the connection has no explicit effort setting. Results include connections that need approval.

In connection settings, choose the detected executable or a saved path for the same CLI. Choose **Enter manually…** to specify a different location. Save the change and check the installation.

If a settings change hides your selected model, choose **Clear filters and show updated model**. The picker moves focus to the updated option. Review its settings and select it again to proceed.

You can search with several terms, such as `codex high`. Connection IDs distinguish saved connections with identical names and effort levels. If other effort levels match your CLI and search terms, choose **Clear effort filter** to see them. In the search field, Enter focuses the first available option. Esc clears the query, then the filters when the query is empty. After changing the search or filters, select the model again before retrying.

When you create a single-model team in Quick setup, the app reuses or creates a team that uses only the selected connection. Existing teams keep their fallback models. If the CLI no longer offers your selected effort after a rescan, choose the default or another available level.

Changing effort checks for a matching connection and creates one if needed. Your original team keeps its settings. If a connection changed while you were editing, review the updated model and effort for the listed roles and start again. Your goal stays in the draft.

Reopening the draft in the same app session restores your model and effort choices. Save a team to reuse them after a reload. **Fill roles with missing connections** replaces unavailable assignments and fills empty roles.

In the team editor, expand the change summary to compare models and effort levels by role. **Undo** and **Redo** cover the last 10 steps. Changing several roles together counts as one step. The team name and review setting stay as they are. With a model selector or assignment button focused, use ⌘Z and ⇧⌘Z, or Ctrl+Z and Ctrl+Shift+Z on Windows and Linux. In search and team name fields, these shortcuts edit text.

When starting a task from a saved team, expand **Roles changed from the saved team** to compare saved and current settings for active roles. **Restore saved settings** resets the model and effort for just that role. Other roles using the same model and the saved team stay unchanged. The restore button is hidden if the original connection is unavailable.

Choose **Restore all** to reset the changed roles together. This option appears when two or more roles differ and all can be restored. A single **Undo** brings back the previous assignments. While review is off, the reviewer keeps their existing model and effort even if you change the shared settings or restore all active roles.

Making a new assignment after undo clears redo. Closing the editor or rescanning CLIs clears history. Restoring assignments does not restore earlier connection checks or pending consent.

If your model is missing, open **Installation and connection settings** or **Settings → AI missions → Quick setup**. Install your CLI, sign in and click **Search again**. Choose **Use experimentally** only if you understand and accept the warning.

Uncommitted changes are included by default. Clearing that option uses the current commit and requires a clean worktree. The app never commits or stashes your changes.

For OpenCode, select **Manual entry (advanced)** on its **Quick setup** card to configure and save the connection. Follow [Manual configuration](USER_GUIDE_DETAILS.md#manual-configuration) and [Saved OpenCode connections](USER_GUIDE_DETAILS.md#saved-opencode-connections).

The model list is grouped by LLM: Codex, Claude Code, GLM, MiniMax and Kimi. An LLM button on a role line assigns that LLM's first model. The app saves a model you used as a connection, but lists it only once. A connection that you named or that holds a key is listed separately.

Kimi is listed after you install the Kimi Code CLI and sign in with `kimi login`. Model names are the ones in the Kimi CLI's config (`~/.kimi-code/config.toml`). It has no verification record yet, so you must agree to **Use experimentally**. The app runs Kimi in its manual approval mode: it rejects file changes in planning and review tasks and every shell command, and approves only file edits inside the workspace in building tasks. Kimi runs some tools, such as a web fetch, without asking. So the app stops the run as soon as Kimi starts a tool other than file reading, search, editing and its to-do list (web fetch, sub-agents, MCP, scheduling and so on). Web fetch and web search pass only when the mission allows network access. The app cannot stop Kimi from reading files outside the workspace. You cannot choose a reasoning effort.

## Parallel work and orchestration

Select **Team monitor** in **AI Office** or the fleet dashboard to open **Overview**. Select a status count to jump to the next matching seat. Select a seat to see its model and task status. If a prerequisite failed, use **Check task #… first** to jump to that seat and open **Retry options**. Links to stages and conversations open directly in **Detailed view**.

In **Team monitor → Detailed view → Waiting**, check the shared path and select **View current owner** to jump to the task holding it.

Within a mission, a writer waits if its assigned files or folders overlap with another active writer’s scope. The scheduler checks again when the first run releases its slot. Waiting costs no attempts. To keep independent tasks running in parallel, specify distinct paths in the goal, such as `src/api/` for one task and `src/ui/` for another.

In **Mission overview**, select a card or a 3D room to see each active agent’s model and configured Effort, when available. Once the Lead takes over a failure, the failed task and any tasks waiting solely on that repair appear under **Waiting**. Select **View Lead repair plan** to open the task. When approval is needed, **Review repair plan** opens the proposal without applying it.

In **Team tasks**, use **Waiting** to find tasks assigned to the Lead for repair. **Done** shows successful tasks only. Failed, cancelled and superseded tasks remain in **All**. Plans awaiting approval appear under **Needs input**.

In **AI Office**, select a failed task or its Lead to see a green arrow between the desks. Use **View Lead repair plan** or **Failed task history** below the map to switch desks. The same links work in list view.

When the Lead takes over a failed required task, **Team monitor → Detailed view** lists it under **Waiting** as **Assigned to Lead for repair**. Select **View Lead repair plan** to see the plan. Open **Failed task history** on the plan card to return to the original task and its run log. When an application request arrives, select **Review repair plan** to inspect it. Opening the request does not approve it.

In **Team monitor → Detailed view → Mission workflow**, you can see why a task is waiting for a retry or a provider limit reset. The earliest known time appears first, alongside the number of other tasks running. Failures and approvals that need your attention take priority.

Choose **Manage run** to open the task without losing your search. Expand a stage to see the other waiting tasks. The scheduler checks eligibility again at the indicated time, so a task may start later.

In **Team tasks** and **Team monitor**, combine a task number, role, model, and reasoning effort in the search field. For example, `Codex high #3` finds task 3 if it uses Codex with high effort. While a retry is queued, search uses the next assignment. See **Attempt history** or **Last run** for the previous model. If the assignment fails to load, **Refresh model list** reloads it without restarting any work.

In **Team tasks**, **Team monitor**, and **AI office**, search for `src/ui/form.ts` to find tasks assigned that file or one of its parent folders. To search by folder, include the trailing slash, as in `src/ui/`.

Choose **Team monitor → Task list → Waiting for edits** to see which tasks are waiting for another edit to finish. In **Team tasks** or task details, select the task beside the overlapping path to open its run history. Select a desk in **AI office** to see orange dashed arrows from the editor to waiting desks. Use the linked task buttons to move between desks in either view.

To contact the editor, choose **Give instructions** beside the overlapping path in **Team tasks**. If the editor is waiting for an answer or approval, the button opens that request instead. Opening the composer or request never sends a message or grants approval. Use the back button above the log to return to the original task or list. Your draft stays with the editor’s task.

In **Team tasks**, the time on an instruction link shows when you sent it. Each task or editor shows unresolved delivery issues first, then the oldest queued instruction, then the most recently delivered instruction. Select the status to open that instruction’s history or recovery options. **Instruction delivered** confirms delivery. Check the task status separately for completion. To resend, review the original and the recipient before sending.

Expand **All tasks · Delivery issues** to see unresolved instructions for current runs and tasks awaiting assignment, oldest first. The list includes tasks hidden by search or filters. **Delivery failed** means the instruction was rejected. For **Delivery unconfirmed**, check the agent’s history before resending because it may have arrived. Selecting an entry opens its original text and never resends it automatically.

When you start from the team list of delivery issues, you can switch tasks in the review panel. Drafts stay with their original instructions. The list marks drafts already loaded in the app. Open an entry marked **Draft** and choose **Resume draft** to continue editing.

After an issue is resolved, the panel suggests a failed or unconfirmed follow-up first, then the oldest remaining issue. Check the task number and recipient before selecting **Review next delivery issue**. Opening a receipt from an individual task keeps the review limited to that task.

In **Detailed view → Team overview**, task numbers distinguish agents working in parallel in the same role. Select an agent marked **Execution record** to open its log. Completed tasks offer **All result changes** and **All verification** when available. These open the team's current results. Returning to the monitor brings the same task back into focus. Use **Chat** to send instructions, or open a pending question or approval request on the card.

Expand **Task list** for search, filters, CLI processes and tasks by status. If overlapping edits are waiting, expand the notice in **Team overview** and choose **View current owner**. The list opens even when a filter hides the owner. If Codex rejected a session, check the workflow header for a recorded reason from this attempt. Open the execution record for more detail.

Select an agent in **Task flow** and check the task number next to **Show seat in AI Office**. Use that button or **AI Office** in the toolbar to open the selected seat. When you view a past attempt in **Team tasks**, the toolbar opens the same record in AI Office.

In **AI Office**, enter a query such as `#7 Codex high` to preview matching tasks, models and statuses. Typing keeps the current chat recipient. Select a result, press Enter for the next match or Shift+Enter for the previous match. Press Esc in the search field to clear the query.

- In **Saved views and group filters**, combine project, team, state and group filters. Name the view to save it in this workspace. Missions share a team when their primary connections and ordered backups match for every role. Changing filters keeps the current mission open.
- Open **Seat # actions** to retry, change models or cancel when available. The **Recommended** badge uses observed subscription capacity and successful runs. It appears only when there is evidence. You choose which model to apply.
- Select a failed seat to see **↻ Retry #**. If a single failed prerequisite is holding up the task, jump to that seat from **Needs attention**. When installation failed before submission, a timeout or temporary failure can trigger up to three installation checks in total. A successful check allows one task retry. Resume a paused mission to run a queued retry.
- If the previous run may still be active, choose **Check exit** first. Open **Review changes** to check earlier effects before starting a new attempt.
- Open **Runs to check** to inspect tasks with five minutes of inactivity or results still saving a minute after exit.
- In **Manage multiple seats**, select tasks and choose a model they all support or cancel the tasks. Review the task numbers and required tasks before confirming. Changes apply one at a time. Stopping or closing the panel skips unsent requests and keeps completed changes.
- In **3D task flow**, prerequisites appear on the left and dependent tasks on the right. Orange arrows indicate waiting tasks. The bottleneck button jumps to the seat with the most direct dependants waiting. A flat view keeps the same navigation when WebGL is unavailable.

Choose **Chat** for a running agent or **Write for next run** for a waiting task. Look for **Live input available** or **Next run only** in the fleet agent list and the office run details. Sending an instruction leaves a waiting task in the queue.

Select the draft count at the top of the map to open the indicated **Instruction** or **Reply**. Instructions and answers to questions have separate drafts at the same desk. Use the same button to move to the next draft. You can read and copy instructions for finished tasks. Search for `Draft` to pick a desk directly. Check the recipient again if the run or assignment changes.

In **Team overview → Check first**, use the task number and role to open a question, approval, or recovery request. The three highest-priority items appear first. Choose **Show more** to see the rest.

When several required tasks stall in the current stage, the workflow header shows which task to open by number and title. Blocking decisions and requests for input take priority. Among failures of equal priority, start with the one holding up the most work. For example, if a failed implementation blocks integration and integration blocks review, the implementation shows two waiting tasks. Each task counts once even if several paths lead to it. Separate approvals still appear individually.

When several tasks fail at once, check the task number, attempt and failure reason in **Mission overview** details or **Check first**, then select **View retry and recovery options**. For a blocking recovery request, look for the same task number in the workflow header. Earlier attempts stay in **Team tasks → Attempt history** after their recovery requests leave the list.

**Mission overview** opens in **3D rooms** on your first visit, with a zone for each repository. Your device remembers the last view you chose for each project. Select a zone to see only its rooms. With seven or more zones you can search by name or path. Your zone search and page are restored when you return from cards. If the selection is outside the results, choose **Show selected zone**. Choose **All zones** to reset the view, **Next needing attention** to cycle through rooms that need review, or **Locate selected room** to return to the room open in the inspector.

Open **Attention list**, filter by reason, and select a team to find its room. The list includes rooms waiting for input only when live progress confirms it. A room with both a pending decision and a waiting agent counts once under decisions. Press Esc to close the list.

Choose **○ Mark reviewed** at the bottom of a room needing attention to mark it without opening its details or AI Office. Choose **✓ Reviewed** to clear the mark. Narrow rooms and the attention list use **○** and **✓**.

With the list closed, focus a room or its office entry button and press `[` or `]` to move between rooms needing attention. While **Next needing attention** is shown, the button and both keys skip rooms that are only waiting for input, so its count can be lower than the attention list’s. Starting from a review button keeps focus on the destination’s review button so you can press Space to toggle the mark. **Unreviewed only** skips marked rooms in the list and when stepping between rooms. After closing the list, use **Next unreviewed room** to continue.

Review marks and the **Unreviewed only** setting are shared across the floor and saved views during the current overview session, including visits to cards and AI Office. A room needs review again when the request or reason changes. Opening a fresh overview clears the marks and resets the filter. Marking a room leaves mission state, decisions and alert counts unchanged.

Mark a room or enable **Unreviewed only** to see unreviewed counts on zone and saved view tabs. For example, **! 3 · Unreviewed 1** means you have reviewed two of three rooms needing attention. The zone heading counts the rooms shown on the floor. Its tab also includes rooms behind **Show more**. The list buttons and saved view menu show counts before applying the search and reason filters inside the list.

**Next zone with unreviewed rooms** moves to another zone within the current view and zone search results, wrapping after the last zone. **Next unreviewed room** starts after the current room even if you just marked it. If the destination changes while you press either button, check the new destination and press again.

Choose **Create view** to name a set of rooms from different zones. In **Arrange rooms**, choose **Save selected rooms to a view**. Saving keeps the current selection. Finish arranging to open the view. A room can belong to several views without changing groups. The view name, room IDs, zoom and angle are saved per project on this device.

Use **Find views** to search by view name, room title or ID, group, or repository path. Room matches respect the overview filters. A shared room appears under each view it belongs to. Choose **Views with unreviewed alerts** to narrow the list to views that still need review.

Select **☆** beside **Edit view** or in **Find views** to move a view to the front of the tabs and lists. New pins go after the existing pins. Select **★** to unpin. Combine **Pinned views only** with **Views with unreviewed alerts** to check your frequent views first.

In **Find views → Pinned views only**, when at least two views match, drag a view name onto another result or focus its name and press Alt+↑ or Alt+↓. Use **←** or **→** to move one place and **⇤** or **⇥** to move to the first or last match across all pages. Changes save immediately.

Views hidden by the search or alert filter keep their positions. For example, if the order is A, B, C and only A and C match, moving C to the first result gives C, B, A.

Use **Undo reorder** and **Redo reorder** to step through the last 10 moves. Each button shows how many steps remain. With **Pinned views only** on, focus a result or button and use ⌘Z and ⇧⌘Z on macOS or Ctrl+Z and Ctrl+Shift+Z on Windows and Linux. In the search field these shortcuts edit text.

To skip several steps, open **Order history** and select a step to preview it. Use ↑ and ↓ to browse, Home for the newest step, or End for step 0. Step 0 shows the order just before the oldest move still in history. Select **Changed views only** to review which views will move, including any outside the current results. **Restore this order** applies the full pinned order at once and keeps later steps available for redo. Press Esc to close the preview and keep your filters.

The order preview shows up to 24 views per page. With seven or more pins, search the preview by name, position such as `#25`, or both, as in `Deploy #25`. Positions refer to the full pinned order at the selected step, even with **Changed views only** enabled. Preview searches leave the **Find views** filters and the full restore unchanged.

In the preview search field, press Enter or ↓ to focus the first result on the current page. Press Esc in the field to clear the query and return to your earlier position. In the results, ↑ and ↓ cross page boundaries. Home and End reach the first and last views. Select a name or press Enter to open that view without changing the pinned order. Reopen **Find views** to return to the comparison.

Each step remembers the last view and page you visited, separately for the full order and **Changed views only**. You can continue the comparison after visiting Cards or group instructions in the same dashboard. Closing and reopening the preview starts at the current order.

Closing the finder preserves the move history. Undo and redo restore the full original move even if you change filters. Select **Open this view** if the moved view is outside the current results. A new move after undo clears the redo steps. Changing which views are pinned or reordering them in another window clears the history.

Pins are saved per project on this device. Changing a pin in another window preserves open drafts and the default destination for rooms shared by several views.

Select a view name to open it at its saved angle and zoom, or select a room underneath to jump to it. Press Enter to open a single result or use ↓ and ↑ to navigate several results. Reopening **Find views** after a jump or returning from Cards restores your search and page. Press Esc to clear the filters, then Esc again to close the search.

In **Attention list** or **Saved rooms needing attention**, filter the rooms you want to revisit and choose **Save results to a view**. For example, select **Failed** and **Unreviewed only** to select unreviewed failures across all pages. A room in multiple saved views appears once.

Uncheck any rooms you want to exclude. Turn off **Selected only** to add other rooms. Enter a name for a new view. If you have saved views, choose **Save rooms to a view** and select an existing one under **Save to**. **Add current zone** shows how many rooms are still available to add.

When adding to an existing view, expand **Already included** to see which duplicates will be skipped. **Add rooms** keeps the original room order, filtered rooms, angle and zoom. The button is disabled if all selected rooms are already included. To remove an existing room, open **Edit view** for that view.

If another window changes saved views, saving pauses. Choose **Use latest views** to continue with your draft name and search filters. When adding rooms, the editor skips rooms removed in the other window. Expand the list of skipped rooms to check their names and IDs before continuing.

If the destination was deleted, use **Choose a destination** to pick another view. If the view you were editing changed or was deleted, choose **Copy to a new view** and enter a unique name. In each case, review the rooms and save when ready.

Saved rooms stay in the view as their status changes. New matches do not join automatically. If you started from an attention list, choose **Back to attention list** after saving to return to the original view and search position. Cancel to reopen the list immediately if the original zone and view are still available.

A saved view shows the chosen rooms that match the overview search and filters. The attention list and each zone’s instruction recipients follow the same selection. Filtered rooms appear separately in the editor and stay in the view until you deselect them. **All rooms** clears the saved view selection while keeping your search and filters. **Edit view → Delete view** keeps the rooms and groups intact.

The **!** badge on each saved view counts rooms needing attention. Open **Saved rooms needing attention** to see all such rooms that match the overview filters. A room in multiple views counts once in this list. Waiting for input includes only rooms confirmed on the current floor. Finish arranging rooms before opening the list.

Choose a view and reason, or search by mission, group, repository or ID. Press Enter in the search field to jump to a single match. The arrow shows which view will open. For a room in multiple views, the current view takes priority unless you choose another. Press Esc to clear the search and again to close the list.

Choose a room from either attention list to see its position and the total beside the filters. Use ‹ and › or the `[` and `]` keys to move between matching rooms. Moving past the last room takes you to the first. If the room you were reviewing drops out, the counter shows how many remain. Room review buttons and navigation shortcuts are unavailable while arranging rooms.

Choose **Back to attention list** to restore the original view, zone, zoom, angle and list filters on the page with the last room you visited. The current overview filters still apply. Resolved rooms drop out. The most recent return position stays available across visits to cards or AI Office. If the previous view or zone is unavailable, adjust the overview filters or choose × to end the review.

In **Arrange rooms**, select rooms across zones. Each zone shows its selected count beside a checkmark. The selection button in a zone header affects only the rooms shown there. Choose a name in the numbered list to find its room.

Click the first room, then Shift+click the last room in the same zone. Selecting the first room adds the range. Deselecting it removes the range. Use Shift+arrow keys to extend or shrink the range, or Shift+Home and Shift+End to reach the first or last visible room in the zone. Previous selections keep their order, including rooms in other zones. New rooms follow display order.

**Show more** lets you extend the range from the same starting room. Switching zones or views, reordering the floor, or editing the numbered list resets the starting point.

Drag a room name to the desired position in the numbered list. The ↑ and ↓ buttons move it one place, while ⇤ and ⇥ move it to the start or end. With a name focused, browse with ↑, ↓, Home and End, or hold Alt with those keys to move the room. Use × or Delete to deselect it. The order takes effect when you create a group or place the rooms.

With three or more rooms, choose **#** beside a room in the full list or focus its name and press F2. Enter the final position as `4` or `#4`. For example, moving the first room to position four places it just after the room currently in fourth place. Review the placement hint and choose **Move** or press Enter. Esc cancels the entry.

If you know the room to place it next to, open the **Position number** menu and choose **Before a room** or **After a room**. Search the other selected rooms by name, ID, repository, zone or selection number. For example, `Review #4` looks for “Review” in the fourth room of the full selection. Press Enter to select a single match. Check the proposed position and choose **Move**. Esc in the search box clears the query first.

If rooms from the same zone are scattered through the numbered list, clear the search and zone filter and choose **Group by zone**. Zones follow their first appearance in the list. Rooms keep their order within each zone. For example, A1, B1, A2, B2 becomes A1, A2, B1, B2. The selection keeps the same rooms and any open placement preview reflects the new order.

**Zone order** appears in the full list when rooms are grouped by zone and at least one of the zones has multiple rooms. Check the room numbers, then use ↑ or ↓ to move a zone one place or ⇤ or ⇥ to move it to the start or end. Moving B to the start gives B1, B2, A1, A2. Choose **Undo reorder** once to return the whole zone to its previous position.

With at least three zones, choose **#** next to **Zone order** or press F2 in the zone selector. Enter `3` and choose **Move** to put the zone third. With **Before a zone** or **After a zone**, search by zone name or position. Here `#3` means the third zone. Rooms keep their order within each zone.

When your selection spans several zones, use **Filter selection by zone** to choose a group (◆) or repository (▱). This separates grouped rooms from ungrouped rooms in the same repository. The floor view stays unchanged. Use **Keep only this zone** or **Remove this zone’s rooms** to change the placement targets.

If your selection includes rooms both inside and outside the current zone, choose **View rooms in other zones**. For example, choosing it in Ship shows only rooms **Outside ◆ Ship** in the numbered list. Visiting a room from this list keeps Ship as the reference zone. Press the same button again or choose **All zones** to clear the zone filter. To remove all rooms outside Ship from the placement, clear the search first and choose **Remove rooms shown**. Use **Undo selection** to restore the previous selection and filter.

With at least seven rooms or multiple zones selected, search by room name, ID, repository or zone. While searching, the zone menu shows matches out of selected rooms. For example, `1 / 3` means one of three selected rooms matches. If all matches are outside your zone filter, choose **View matches across all zones** to clear the zone filter and keep the query. Even with a zone filter, `#7` finds the seventh room in the full selection. Press Enter or ↓ to focus the first match. Choose a result to browse only matching rooms on the floor. Switching to cards and back preserves the zone filter, query and the last room you visited.

Results keep their original numbers. Choose **Show in full order** or press Esc on a result to return to that room in the full list and reorder it. Press Esc in the search field to clear the query. When the field is empty, Esc clears the zone filter. **Placement still applies to all selected rooms when you filter the list by zone or search.**

When some rooms match, use **Keep only matches** or **Remove matches** to change the selection. For example, if two of eight rooms match, keeping selects those two and removing selects the other six. The remaining rooms keep their relative order. Their numbers and the preview update immediately. The groups stay unchanged until you apply the placement.

After keeping or removing matches, you can continue searching with fewer than seven rooms. The last ten changes include both selection and order changes. Use **Undo selection** and **Redo selection** for steps that kept or removed matches. Use **Undo reorder** and **Redo reorder** for grouping by zone and manual order changes. The number after each arrow shows how many rooms will be selected. Undo restores the zone filter, query and original numbering for that step. Redo shows all remaining rooms. Switching to cards and back preserves the history.

Open **Selection history** to see the zone filter, query and room count for each step. Use ↑ and ↓ to compare steps, Home for the latest and End for step 0, just before the earliest retained change. Browsing keeps the current selection intact. Choose **Changes only** to see rooms that would be selected, deselected or reordered. For example, `#4 → #2` means the fourth room would become the second. Search by `#number` to find a room by its position after applying the step. Switch between **Use current numbers** and **Use compared selection numbers** to see which room occupies that position in each order. The query and zone filter stay in place. Removing a room can renumber the rooms after it without changing their relative order. Those rooms are excluded from the reorder count.

When the history spans multiple zones, **Rooms by zone** compares the current selection with the preview. For example, `0 → 2` means the step would select two rooms in a zone where none are currently selected. Even when the count stays the same, as in `2 → 2`, the menu shows how many rooms would change order next to the zone name. Choosing a zone narrows the comparison list and leaves the floor view unchanged.

The list remembers the last room and page for each combination of step, zone and **Changes only** setting. When you try a new combination, the list follows the last room if it is still visible. Clearing the search returns you to your earlier position. Switching to cards and back preserves the step, zone, query and list position.

**Use this selection** applies the entire step across **all zones**, even when you filter the preview. Saved groups stay unchanged.

On buttons in the numbered list and its search tools, use ⌘Z and ⇧⌘Z to undo or redo selection changes. On Windows and Linux, use Ctrl+Z and Ctrl+Shift+Z. In the search field these shortcuts edit text. Reaching either end of the selection history leaves saved groups intact.

Narrowing or reordering the selection after undo replaces the later steps. Manually selecting or deselecting rooms clears the selection history. If a previously excluded room leaves the monitor list, only steps that would bring it back are removed. After placement, use **Undo move** to reverse the group change.

Create a group to move the selected rooms together. Choosing an existing group name immediately places all selected rooms at the end in numbered order, including rooms already in that group. With seven or more groups, use **Find a destination group** to narrow the list. With rooms selected, press Enter or ↓ in the search field to focus the first result’s **Preview** button.

Choose **Preview** beside a group to compare placing rooms at the start or end. Choose **Append incoming rooms only** to keep the relative order of existing members. The preview includes changes to rooms left in other groups and counts affected rooms outside the current list. Choose **Apply placement** to save or press Esc to close the preview.

Switch between three lists in the preview.

- **Changes** compares current and proposed positions. Moving a pinned room can change floor numbers in both the source and destination groups even when saved positions stay the same. These rooms show both numbers and a **Floor number only** badge.
- **Saved order** shows the proposed destination order, including rooms that stay in place. Rooms hidden by overview filters or the saved view leave gaps in the numbering. Their names and IDs stay hidden.
- **Floor order after placement** shows rooms that will match the current filters and saved view, with pinned rooms first. Rooms moved together can appear in separate ranges.

When the placement or restore preview lists more than one route, use **All routes** to filter by the exact source and destination. For example, `Source → Ship` shows rooms moving from Source to Ship. `Within Ship` shows rooms staying in Ship. Ungrouped endpoints are listed together as **Original repository**. You can combine a route with a search. Each route remembers the last room and page you visited. **Filtering leaves the full move or restore intact.**

The selected route carries across all three placement lists. Each list button shows how many rooms on the route belong to that list before search, position filters and **Moving rooms only**. Rooms that stay in the source group but change position appear only in **Changes**. Rooms leaving the overview search still appear in **Saved order** and are excluded from **Floor order after placement**. The count beside **Apply placement** shows the full number of target rooms.

If a list search, number comparison, **Moving rooms only**, or a restore filter hides any rooms on the selected route, choose **Show all on this route**. This temporarily shows every room on the route in the current list. Dashboard filters and the saved view still apply. Choose **Return to previous filters** or press `Esc` in the list to return to the original results and the last room you visited. Changing a search or filter, switching lists, or selecting another restore step also ends the temporary view.

In **Changes**, search for `Ship #2` to find a listed room that will occupy floor position 2 in Ship. Choose **Use current numbers** to find the listed room occupying that spot now. Choose **Use projected numbers** to switch back. Each option remembers the last room you visited. Clearing the search resets the default to projected numbers.

In all three lists, **Selected #2** identifies the second room in your numbered selection. Enter `#2` and turn on **Selection numbers** to find that room even if its saved or floor number differs. Reordering zones updates the selection numbers. Turn the option off to return to the previous numbering or clear the search to restore the default for that list.

With two or more rooms selected, choose **Edit order** beside a selected room in the preview. The numbered list suspends its search and zone filter and focuses that room. After reordering, choose **Return to preview** or press Esc in the numbered list to restore the filters and return to the same room. If its new number no longer matches the preview search, choose **Restore search** to reapply the original query. Entering a new search or selecting another zone in the numbered list keeps the new filters.

With three or more rooms selected, choose **Reference** beside a room in the preview. Choose **Before / after** beside another room to open the editor with that reference selected. For example, given A, B, C, choose C as the reference and edit A. The editor suggests **After a room**. Choose **Move** to change the selection to B, C, A. Choose **Apply placement** to save it to the group.

The reference name and selection number stay visible across searches and pages. Once the placement is defined, the bar also shows the proposed saved and floor positions. Choose **Find reference room** to visit the current room. Press Esc to return with the preview search and page intact.

Open **Compare neighbours** to see the rooms immediately before and after the reference in selection, saved and projected floor order, independent of preview filters. **Unlisted** preserves a saved slot for a room outside the current dashboard. The floor places pinned rooms first and omits rooms that will leave the search after placement. Select a room in the table to visit it. PageUp and PageDown move between visible rooms in that row. Press Esc to return to the table and Esc again to collapse it.

Use the pencil button beside a movable neighbour or focus its name and press `F2` to open **Before / after** with the reference already selected. **Return to preview** restores both lists’ filters and takes you back to the edited room in the table. If the room is no longer adjacent in any row, focus returns to **Compare neighbours**.

Choose **View changes** beside **Undo reorder** or **Redo reorder** to see the rooms that would change position. The button shows the room count. For example, `#3 → #2` means the third room in the current selection would become the second. Searching this list or visiting a room leaves the placement preview filters intact. Press Esc in the search field to clear it and Esc again to close the list.

The undo and redo lists each remember their search, numbering choice, page and last visited room. Returning from Cards to Spaces reopens the list you were viewing. When a list is collapsed, its search appears below **View changes**. Press `↓` on that button to go to the last visited room. If it is unavailable, focus moves to the first result or to the search field if there are no matches. Changing the reference room or the selection history resets both lists.

**Undo reorder** and **Redo reorder** in the table change only the pending selection order. They stop at changes to the set of selected rooms and leave saved groups intact. The reference bar and table also support `Ctrl+Z` and `Ctrl+Shift+Z`. Use Command in place of Ctrl on macOS.

Choose **Clear reference** to remove it. In **Append incoming rooms only** mode, this shortcut is available between incoming rooms when at least two are moving. If the reference leaves the moving set, the preview clears it and closes any unfinished entry opened from that reference.

The preview tells you when pinning changes the relative order of selected rooms. For example, a pinned room placed after the reference room may appear before it on the floor. The preview counts rooms that appear on the opposite side of the reference room. With **Append incoming rooms only**, rooms already in the group are marked **skipped**.

Each list remembers its own search and last visited room. For example, a pinned room in saved position seven might appear first on the floor. Find it with `#7` in **Saved order** or `#1` in **Floor order after placement**. Both lists support search at any size.

Open **All positions** in either list to find rooms whose saved and projected floor numbers match or differ. For example, **↑6** means the floor number is six lower than the saved number, as in saved position seven and floor position one. Pins and hidden rooms can both affect the numbers. In **Saved order**, choose **No floor number** to see rooms that will leave the overview search results after placement.

Route counts reflect the position filter, and position counts reflect the selected route. Both reflect the list search and **Moving rooms only** setting. Each list remembers its own position filter. In the search field, each press of Esc clears one active condition, starting with the query, then the position filter, then the route. These filters leave placement targets and order unchanged.

In **Changes**, choose **Saved 7 →** or **Floor position 1 →** next to a room to open its page in the corresponding list and focus the room. Both order lists also link to each other and to **Changes →**. Only lists containing the room have a button. From the room name, press Tab to reach the desired button and Enter to follow it.

If a search, a position filter, or **Moving rooms only** hides the room in the destination list, the preview temporarily pauses those filters there. Following a link from **Show all on this route** keeps the selected route and placement targets intact. Choose **Restore search** or **Restore filters**, or press Esc on a room or in the search field to recover the filters and your position in the results. Switching lists also restores the filters. Entering a new query or choosing a new position filter replaces the paused filters.

Searching the preview or showing only moving rooms preserves both sets of numbers. On a multi-page list, choose **Go to first moving room** to jump to the first moving room in the results. A room matching only its original group name is marked **Outside search after placement** in **Saved order** and omitted from **Floor order after placement**. Clear the overview search to see those rooms again.

To insert rooms within a group, choose **Preview before/after** on a destination room card. This sets the reference room even if its group is outside the destination search results. Switch between **Before a room** and **After a room** to compare the reference room’s current and projected floor numbers. The saved order stays unchanged until you choose **Apply placement**. Press Esc to close the preview and return to the card button.

You can also choose a reference room in the group preview. The list respects overview filters and the active saved view, and excludes rooms being moved. In the reference search, `#7` means the **current** floor number shown on the card. Combine it with a room name, ID or repository path. Press Enter to choose a single match. Esc in the search field clears the query first.

Choose **Moving rooms only** to check the proposed sequence. In **Append incoming rooms only** mode this excludes existing members. If you chose a reference room, use **Reference and moving rooms only** to see where the sequence starts or ends. Saved positions and impact counts still include hidden rooms. If the reference room drops out of the results or joins the selection, choose a reference room again before applying.

Dragging a selected room onto another room in a group or choosing **Place before this room** saves the new order immediately. Pinned rooms come first. Choose **Return to repository** to remove a room from its group. Moving a room leaves the working directory and active runs unchanged.

While the overview stays open, visiting Cards or the saved view editor keeps the selection order, draft group name and destination search. An open preview also remembers the placement mode, reference room and its search, active list, moving room filter, and each list’s search and page. The preview recalculates positions from the current list when you return. Closing the overview discards the draft.

If an overview filter hides the reference room, choose it again even if you clear the filter. If a room being moved drops out or the groups change in another view, the selection clears and the preview closes.

Select a room name in the numbered list, selection history, placement preview or move history to locate it on the floor. When the list contains multiple rooms, the card shows the current position and total. With the card focused, press Page Up or Page Down or use the arrows beside the count to follow list order across pages and zones. If you filtered the list, you’ll visit only matching rooms.

When the list spans multiple zones, use the menu below the position on the room card to jump to a zone. Zones appear in order of first occurrence, with counts across all filtered pages. Even in a placement preview, rooms are grouped by their current zone. With the card focused, press `Shift + Page Up` or `Shift + Page Down` to move to the previous or next zone. The first visit takes you to the zone’s first matching room. Returning during the same visit brings you back to the last room you viewed there.

When a list mixes rooms from several zones, turn on **Zone only**. The arrows and `Page Up` and `Page Down` follow rooms in the current zone in list order. The counter shows your position within that zone. You can switch zones while this option is on. Turn it off to continue through the full results from the same room. Search results and placement targets stay unchanged.

Press Esc or choose **Back** to restore the original zone and focus the list entry for the last room you visited. **Zone only** turns off when you leave the visit. The selection order, query and comparison step stay in place. Using the keyboard arrow keys to move to another room or filtering out the current room ends list navigation.

Back in the list, when there is no paused search to restore, Esc closes selection history, the placement preview or move history. Closing a preview returns focus to the room or group button that opened it. Press Esc again to clear the selection. With no rooms selected, Esc exits arrangement mode.

**Move history** keeps the last 10 changes while the overview stays open. Browse with ↑ and ↓, jump to the latest step with Home, or press End for step 0, the layout just before the oldest retained move. Browsing leaves the layout unchanged. Select a room name to find its current location. At the current step, recently moved rooms in a group show their floor number and saved position. Automatically sorted groups show the sorting mode in place of a saved position.

Visiting Cards, the saved view editor or group instructions keeps your comparison step, search, route and restore filter. Each step remembers the last page and room you visited for that search and filter. If overview filters move the room to another page, that page opens when you return. If the room is hidden, only the remaining results appear. Closing and reopening history starts at the current layout. A group layout change in another window closes the old history.

Preview and move history lists show up to 24 rooms per page. Move history and **Changes** support search even with a single visible room. Search across pages by name, ID, repository path and current or proposed group name. When you include a `#number`, the group name is matched against the same layout as the number. Rooms hidden by overview filters stay out of search results. Clear the search to return to the previous page and room. **Searching the list leaves the full move or restore intact.**

In the search field, press Enter or ↓ to focus the first result on the current page, or Esc to clear the search. In the results, ↑ and ↓ cross page boundaries. Home and End jump to the first and last result. Press Enter on a room to locate it on the floor.

Select another step to preview groups that will be created or removed, changes to group membership and order, and how many affected rooms are outside the current list. Saved positions include filtered rooms. Floor numbers reflect the overview filters and saved view, with pinned rooms first in each group. The preview accounts for rooms that will reappear in search results. If the numbers change while you press Restore, review the preview and press the button again.

In move history, `#2` finds rooms currently in floor position 2 at the current step. At another step it finds rooms that would occupy position 2 after restoring. Choose **Use current numbers** or **Use restored numbers** to compare results while keeping the query and restore filter. Combine it with a group name, such as `Ship #2`. Numbering starts at 1 in each group. Rooms returning to their repository or leaving the overview search have no restored floor number. Selecting a room name takes you to its current location.

In the restore preview, **Moved directly** counts rooms you moved between the two steps whose locations differ. **Affected indirectly** counts other rooms whose saved locations change as a result. Saved location totals include hidden rooms.

Choose **Floor number only** to see rooms that keep their group and saved position but move on the floor. These rooms have a separate count and are searchable by restored floor number. **Unchanged** shows rooms moved at the selected step whose saved locations and floor numbers still match. When results span several pages, you can jump to the first directly moved room.

Route counts reflect the search and restore filter. Restore filter counts reflect the search and selected route. If another step has no rooms on that route, the list stays empty until you choose another route or **All routes**. In the search field, each press of Esc clears one active condition in order, starting with the query, then the route, then the restore filter.

When you search the overview by group name, the restore preview counts rooms that will leave or return to the results. **Outside search after restore** marks visible rooms that will drop out. Rooms already hidden by search are counted without showing their names.

**Restore this layout** applies the whole layout at once, including rooms outside the filtered list. Focus follows the last room you focused in the list if its location changes and it stays visible. Otherwise, directly moved rooms take priority. Your draft group name stays in place and later steps remain available for redo. If a selected room will leave the search results, the preview warns that restoring will clear the entire placement selection. Press Esc to close the history without restoring.

If overview search hides rooms you just moved or restored, choose **Clear search and find recently moved rooms**. This clears the overview search and focuses the first room it reveals. Status filters, pinned-only mode and the active saved view stay in effect. Rooms excluded by those filters stay hidden.

Use **Undo move** and **Redo move** to go back or forward one step. While arranging, use ⌘Z and ⇧⌘Z on a room on the floor or a move history button. On Windows and Linux, use Ctrl+Z and Ctrl+Shift+Z. In text fields, these shortcuts edit text. Saving a new move after undo clears the redo steps. A group change in another window clears the history to preserve the newer layout.

Use **Group instructions** to choose recipients in a zone. **Show more teams** extends the recipient list to the other teams in that zone that match the current overview filters. Newly listed teams stay unchecked. Select search results together or choose **Review recipients** to see just the selected teams and remove any you want to exclude. If the search hides any selected teams, review the recipients or clear the search before sending. Reopening the panel in the same overview restores the zone’s draft text. Choose the recipients again. Each selected Lead receives the same request and may revise the plan. Teams with drafts or pending receipts in the Lead conversation are skipped. Check the result for each team.

Choose **Stop queued sends** or switch views to stop sends that have yet to start. Check the result separately for any team already being processed. In the same overview, expand **Last group instruction** in 3D rooms to see the latest results by team. When only some teams have confirmed saves, filter the report to see skipped, unsent and uncertain results together. Use **Find room** for teams in the current zone and filters. The report keeps no copy of the instruction text.

In **Mission overview**, cards and **3D rooms** show running tasks separately from tasks awaiting input. Several approval requests for one task count as one waiting task. If another agent is still working, you’ll see the title of a running task.

Select a team and choose **Reply here** or **Review approval request**. Choose **View another request** before submitting, or **Next request** after saving an answer. Switching requests never submits a response.

When the team has at least two other requests, expand **More decision requests** to choose by role and task. Blocking requests appear first. Choose **Resume reply** to return to a draft or **Open in Team monitor** to go straight to a decision such as plan review, a budget limit or failure recovery. Press Esc inside the list to close just the list.

Expand **Task counts, run history and tokens** to see usage and progress totals.

After answering a team's last request, choose **View next team’s requests** to focus the first request from the next team awaiting input in the current list. Open the request to review and submit your response.

**Next needing attention** shows the title of the destination mission. The dashboard remembers the agent conversation and independently pinned log for up to 12 recent missions, even when you close details or switch between cards and 3D rooms. Refreshing the dashboard clears these positions. Filtering out a mission clears its position. If the run ended, choose a new recipient.

Select a failed or cancelled mission in cards or 3D rooms and choose **New mission with the same goal**. After a failure, review the previous team and model and change them if needed. If the failure points to a single task, **View failed task** opens it directly. For a completed mission, choose **Start a follow-up mission from this result**. Opening a draft does not start a run. **Back to mission overview** restores your search and selection.

If you switched teams while writing, choose **Resume reply** above the cards or 3D spaces. Each shortcut identifies another team and task in the current results and opens the original question. For the selected team, a shortcut in **Mission details** below the blocking request opens one draft. Expand the remaining requests to see any others.

Choose **Open in Team monitor** to see the full workflow. For plan approvals and failure recovery, choose **Open decision** to continue in Team monitor.

In **AI Office**, select a terminal workstation. If you have input access to its agent, choose **Chat** to see recent output and send a single line followed by Enter. Drafts stay with each agent when you switch seats. If a new agent takes over a seat, you can still read the previous draft separately. Closing the office clears drafts.

From **3D rooms**, enter a team's office, select a workstation and choose **Show this task in Team monitor** to focus its card. If a search or filter hides the card, the board temporarily shows all tasks. You can restore the previous search and filters after reviewing the task.

In **Mission overview**, select a robot to open its terminal or **Chat** to message that agent in place. Use the selector to switch agents or choose **Message multiple agents**. Each direct conversation and the group editor keep separate drafts. Use the send button, Ctrl+Enter, or ⌘+Enter on Mac.

In both the list and group chat, use **Find agent** to combine a card number (`#3` or `#03`), agent name, title, host or folder path using spaces. Use the card number shown in the list.

Group chat includes agents hidden by the list search or filters. Use ↑ and ↓ to browse group chat results and Enter to focus a card. Press Esc on the card to return to search with your terms and filter intact. Press Esc again in the search field to close the search. Your selected recipients and draft stay unchanged.

While Mission overview stays open, switching to a direct chat and back preserves your group search terms and filter. The search follows the same agent if it still matches, or moves to the next result. Select recipients again before sending a group message. Closing the group search with Esc clears the search terms and filter.

When the current agent resumes work and leaves **Needs input**, the search moves to the next waiting card, wrapping to the first at the end. Focus stays on the bubble you were reading. Press Esc to return to search, then Enter to visit the next card.

In group chat, **Needs input** counts matching agents that report waiting for input. A pause in output alone does not count. Select the button, browse with ↑ and ↓, then press Enter to focus a bubble. Switching between **Needs input** and **New output** keeps your search terms. Marking output as read leaves the **Needs input** label in place while the agent waits.

Look for **New output** in the conversation selector to find agents with unread terminal output. In group chat, the **New output** button counts matching cards with unread output. Select it to narrow the search, then press Enter to focus a bubble. This keeps paused screens paused and leaves unread markers intact. Select the button again to clear the filter and keep your search terms.

When searching with **New output** or **Needs input** active, **Clear search** shows how many additional cards match the filter outside your search. If there are no results, press ↓ or Enter to focus the button and ↑ to return to the search field. Select the button to clear only the search terms and highlight the first newly included result. Press Enter to focus its bubble. Recipients and unread markers stay unchanged.

After reviewing the latest output, select **Mark as read** on the card to clear the marker across views of that terminal session. For a paused card, select **Latest screen** first. If output changes during the click, the marker stays in place. Review the new output and try again.

With **New output** active in group chat, marking a matching card as read moves focus to the next unread bubble. At the end of the list, focus wraps to the first remaining match. Once you’ve reviewed all matches, focus returns to the search field with your query and filter intact.

In the agent list, press ↓ or Enter in the search field to focus the first card. If the filter hides every match, the same keys focus **Clear activity filter only**. Activate it to see the matches and keep your search terms. Press ↑ from a search action to return to the field. Esc clears the search and keeps the activity filter.

Open **Mission overview → Live chat** to see the last six nonempty screen lines from each terminal agent.

Select text in a bubble and choose **Quote output** to insert just the selected portion of that card’s output as a single line. Without a selection, the quote uses the card name and up to the last 600 characters visible when you press the button. Line breaks become spaces and repeated spaces within a line stay intact. For rapidly changing output, choose **Freeze** before selecting text.

The excerpt goes at the cursor in your draft. If you selected text in the draft, the excerpt goes after it and the selected text stays intact. Review excerpts for sensitive details before sharing them across hosts. If the editor and draft differ when you send, the editor contents become the updated draft and nothing is sent. Review the message and send again.

The 4 KiB UTF-8 message limit includes Enter. The editor shows the remaining bytes after a quote or when 512 bytes or fewer remain. If a quote puts you over the limit, **Undo last quote** restores the previous draft and text selection.

**Select excess text** highlights the message from the first character that exceeds the limit, leaving out trailing spaces that won't be sent. **Select hidden character** selects the first control character or the entire paste marker. Review and edit the selection yourself. Neither action changes or sends the draft.

While Mission overview stays open, the group chat and each direct chat remember the cursor position and text selection in their own draft. New terminal output leaves your edits intact. Switching chats saves the latest editor contents in the chat you leave. When you return, you can quote output at that position immediately. Each chat also remembers its last quote for undo. Editing the draft or starting a send clears that conversation’s undo history.

Select **Freeze** to hold a card’s output even when it fits without scrolling. The agent keeps running. **Screen changed** indicates new output. Select **Latest screen** or focus the bubble and press End to resume. If you paused by scrolling up, scrolling back to the bottom also resumes updates. Resume any paused recipients before sending your message.

In group chat, the summary below the cards shows how many screens are paused and how many of those have changed. It includes cards paused by scrolling up. Select a shortcut to return to your reading position while keeping the screen paused and your recipient selection intact.

With two or more screens paused, use **Previous change** and **Next change** to cycle through just the cards whose output has changed. Focus a bubble or a paused screen shortcut and press Alt+↑ or Alt+↓ to navigate from that card. A vertical line on the left of a shortcut marks the current paused screen. Navigation wraps at either end and keeps the screens paused. Press End in a bubble to see its latest output.

Select recipients and send one line to all selected terminals at once, including Enter. A confirmed direct send keeps the same agent selected while the session stays connected. Group sends require a fresh selection each time. Closing the overview clears drafts and receipts.

When you switch chats or return to the list, each chat shortcut shows how many sends are still in progress and how many need a delivery check. Select the shortcut to see results even if a filter hides the agent card. Results that need a check appear first. Opening the shortcut never resends the message.

If the same agent can receive input again while you’re reviewing its read-only draft in the list, keyboard focus moves to its delivery shortcut or **Chat** button. When a filter hides the card, you can resume from the draft shortcut. If you’re typing in search, focus stays there.

If you see **Check terminal**, inspect that terminal to see whether the message arrived. With the same draft and no recipients selected, **Go to card** focuses a writable card that needs a check, prioritizing terminals with no confirmed write of that message. If only read-only cards remain for those recipients, it focuses the first available output bubble. If the original screens are unavailable, **Check delivery** takes you to the first unconfirmed result. These actions leave recipients unselected and send nothing.

If a retry goes unconfirmed after a successful write, the result shows **Check terminal** alongside the earlier confirmation. The repeat warning also covers another view of the same agent in the same terminal session. Choose **Deselect confirmed terminals**, then send only to terminals where the message did not arrive. Receipts for unselected terminals stay visible even if you undo an edit or add trailing spaces before retrying.

The workflow at the top of **Team monitor** tracks progress from planning through acceptance. With the stages collapsed, use the button beside a warning to open a blocking review finding, failed check, or remaining acceptance condition. Expand the stage to see all items.

Each stage shows separate counts for **Running** and **Awaiting input**. If the Lead revises a plan while a Builder keeps working, both stages show activity. When all active agents are waiting for answers or approvals, **Needs input** appears beside the mission title.

The current stage shows how many tasks failed even while others are running. Expand it to see tasks awaiting input and failed tasks first.

- Choose **Answer decision** or **Review approval request** beside the task.
- Choose **View retry and recovery options** beside a failed task to decide how to proceed.
- **Chat** selects the task as the recipient and opens its saved draft. You decide when to send it.

Choose **Check review records** if the review covers a different candidate or its record could not be read. If required work remains after review, expand **Acceptance** and select a task to find its card.

In the fleet view, select a mission and choose **Chat** beside a working agent to send instructions to its task. Switching the log source keeps the same recipient. Returning from a decision or AI Office restores your pinned log and chat separately. If the run changed, open the current agent’s chat and review the task draft before sending.

Log previews use the last eight nonempty lines available for the current run. If they contain two or more issues, the preview shows the count beside the most recent one. Failed commands, declined reviews and provider retries each count, including repeated failures. When normal output resumes, the recent issue appears below it.

**AI Office** opens at your chat recipient’s seat with the task draft. If no chat is open, it follows your pinned log. Select a working agent and choose **Chat** below the map to write to it. **Go to chat** returns to the open conversation.

When a pinned run ends, its saved log stays at the same seat. You can also open earlier runs from **Attempt history** at the seat or **Task list → CLI processes → Execution record** on the team board. These logs are read-only. Choose **View current task** to check the assigned model and send instructions.

When you enter a room from the fleet view, you can continue reading the same note in either view. Choose **Reply** in the office and return to the fleet view to continue chatting with the sender. **Back to received note** takes you to the original note and draft. Closing the chat in the office also closes it in the fleet view. Your pinned log stays in place. If the note is no longer available, choose **Jump to latest** to open the newest note for that run.

With an agent chat open, choose **Team monitor** in the fleet view or **Continue chat in Team monitor** in AI Office. The same conversation and draft open in Team chat. If you select another running agent there, the fleet view opens that conversation when you return. Your pinned log stays in place. If the run changes, select the current agent before sending.

In **AI Office**, select a seat and choose **Reply here** or **Review approval request**. You can also open a request from **Needs attention** or the top of the office. When the top button says **Team monitor**, you can review the request there and return to the original chat or run record. Opening or closing a request never sends an answer or grants approval. Reopen the same request to continue writing your reply.

Turn on **Live output** to preview a seat’s question or approval summary at the top of AI Office. Expand the list to load the remaining previews. The monitors and AI Office share this setting. Turning it off keeps tasks running and lets you open requests individually.

When a run ends with a question, check the model and Effort. If the assignment changes, the request shows the original CLI and the model that will receive your reply. If you see **Model connection disabled**, open the question to re-enable the connection or choose another model.

Check the task number and title in the **Decision needed** banner before answering a question or reviewing an approval. Changing the model alone keeps the question open. Starting a new attempt removes the previous question from the list. **Previous request closed** means the reply panel closed. Choose **Open** to review the new request.

After you reply to an agent, the banner briefly shows the task number and saved decision. If another question opens, the previous reply keeps its own status line. **Queued for the next run** means the next attempt is due to receive your reply. **Delivered** confirms receipt.

When several requests are pending, choose **More decision requests** to switch tasks. Blocking requests come first, then the oldest within each priority. Each question keeps its own draft. Choose **Resume reply** to continue writing, or press Esc in the list to collapse it and keep the current question open.

The seat shows when an answer, approval or denial has been saved. **Awaiting delivery** changes to **Delivered** once receipt is confirmed. Choose **Next request** to review a blocking request first. Requests with the same priority appear in arrival order.

Search for **Reply draft** in AI Office or choose **Resume reply** on the board to return to an unfinished answer. Collapsed request lists show the number of drafts. Lists and search results keep the reply text private. Drafts stay in memory until you reload or close the window.

In **Team monitor**, select **Needs a response** even when Team chat is collapsed. Blocking requests open first, with the oldest request first at each priority. A question shared by several agents counts once. Opening a request never sends a reply or grants approval.

In **Team tasks**, expand **Replies awaiting delivery** below the search field. Queued replies appear oldest first. While an answer waits for the next run, you can see the assigned model, Effort and reason for waiting when available. Choose **Open task** to check progress. Once a run is assigned to receive the answer, choose its attempt number to open the log. Confirmed deliveries leave the list.

Choose **View decision blocking new runs** even when filters hide the waiting tasks. For **Waiting for edits**, choose **Edit owner** beside the overlapping path to see which task is editing it. On narrow screens, returning to the list keeps your filters and focuses the same owner. If the edit has finished, focus returns to **Open task** for that reply.

In **Replies awaiting delivery**, choose **Give instructions** beside the editor to open the composer. When the editor needs a response, the same spot shows **Answer decision** or **Review approval request**. Choose **Resume reply** to continue a draft. If the assignment has changed, review it before sending. Opening a request or composer never sends a message or grants approval.

Failed and unconfirmed deliveries appear first in the same list under **Check reply delivery**. They stay available after the banner clears, even when filters hide the task. Choose the attempt number to open the log of the run that requested approval or the later run designated to receive the answer. On narrow screens, choose **Team tasks** again to return to the list. If the link cannot be verified, the log stays unavailable. Replies are never resent automatically. Check the log before sending again.

You can also open the log from **Mission overview → Mission details → Check reply delivery**. Here, press **Esc** in the log to return to the reply, then again to return to mission details. Focus returns to the selected entry if the issue is still open. **Check reply delivery** is also available in **Team monitor** and **AI Office**.

Review decisions that affect the whole team in **Team monitor**. You can also choose **Team monitor** from a seat’s request to open it there. Choose **Return to seat in AI Office** to go back.

In Team monitor, choose **Continue chat in AI Office** to reopen the same seat and conversation. If the run changed, only the seat opens. Open the new chat and check your draft before sending.

Choose **Answer decision** or **Review approval request** beside an agent to open its request. Blocking requests come first. Expand **More decision requests** in the chat to open any remaining request. Turn logs on to preview short questions and approval requests. The request list at the top of the fleet view shows who asked, which CLI they used and when.

Each seat shows instruction delivery beneath the name. Use **Seats to check** above the map to cycle through seats with delivery issues. The map counts seats. Each seat counts instructions that need review. In the seat details, choose **Check delivery** or, if logs are hidden, **View instruction**. Moving between seats never resends a message.

Each agent shows the delivery status of your latest instruction and a count of any earlier instructions still queued. In chat, choose **Your last instruction** to read earlier instructions. **Delivered** means the instruction reached the agent. Check the task result to see whether the work is complete.

Earlier failed or unconfirmed instructions stay under **Check delivery** even after a later message arrives. With logs hidden, choose **View instruction** on the agent card or in chat. Only the selected instruction opens. Other notes and run logs stay hidden. Check whether the agent already received the instruction before resending to avoid duplicate work. Press Esc to return to your regular draft.

In the fleet inspector, select **Team notes** on another agent’s card to preview notes for its current run. Your chat recipient, draft and pinned log stay in place. If live output is off, enable **Show received notes in this chat**. Press **Esc** to return to the card or choose **Reply** to open the sender’s composer.

When new notes arrive, **Read next** shows the next recipient. Select it to open one note at a time, oldest first. Notes for your current chat recipient stay in that chat. If live output is off, the count stays the same until you reveal the note in the preview. Press **Esc** to return to **Read next** while more notes are waiting.

When you open **AI Office** from the fleet inspector and return to the same mission, each agent keeps its reading position and new note count. You can switch seats or close chat and reopen that run’s notes where you left off. A retry starts a separate inbox. If live output is off, reveal the notes again after switching views.

The count initially includes arrivals since you opened the inspector. Once you view a note, the count tracks arrivals since the newest note you’ve seen. In both the fleet and AI Office, use **Older** and **Newer** to browse one note at a time. Incoming notes leave your place intact. Choose **New AI notes** above the note to jump to the latest one.

In AI Office, **Read next** previews other agents’ new notes in arrival order while keeping your selected seat and draft in place. If a note fails to load, it stays in the count. Choose **Refresh** in the preview to try again. For a delivered note, a purple arrow points from sender to recipient while both runs are active. Press **Esc** to close the preview or choose **Reply** to open the sender’s composer.

To move between seats with notes, choose **View notes** above the map. The button counts seats. Each ✉ shows the note count for that seat. **+2** means two new notes have arrived.

If the sender is still on the same run, choose **Reply** to open that agent’s chat. Use Send or the send shortcut when ready.

For example, while writing to the API agent, you can preview a note the UI agent received and reply to the reviewer who sent it. Choose **Resume draft · API** to continue writing your original message. If there’s no draft, the button reads **Back to previous chat**. Choose **Back to received note · UI** to revisit the note first. You can still return to your API draft from there while the original run is active.

In **Team monitor**, select a robot to see its run log. Choose **Chat** or its speech bubble to write instructions. A question or approval opens the corresponding decision. Use the separate instruction button below it to send a message. Choose **Collapse chat** or press Esc while typing to keep your draft and return to the card. Delivery confirms receipt. Check the result to see what changed.

In **Team overview**, expand **Waiting for overlapping edits**. Select a title to open the waiting task or **View current owner** to open a task editing those files. You can message either task. Choose **← Team overview** on the card or **Collapse chat** to return to the same row. If the wait has ended, you return to the task that was waiting.

A waiting task counts once, even when several tasks or files are involved. Each owner shows one overlapping path. Choose **2 more paths**, for example, to see the other files and folders. Press Esc in the list to collapse just the paths. Owners and their paths disappear when their runs finish.

Search for a filename such as `form.ts` in Team tasks, the Team monitor task list or AI Office. Results include tasks assigned to the parent folder that are waiting for edits to that file. Add a task number to narrow the search, as in `form.ts #3`. In AI Office you can expand overlapping paths from either end of the connection before switching seats.

When a task is waiting for both an edit and an approval, review the owner's request beside the path. **View decision blocking new runs** shows the oldest blocking request without a visible shortcut, including its type and the task number when it applies to one task. You can still open the request here if search hides the owner. If the button remains after the files are released, resolve the decision before new runs can start.

Use **Task flow** to move between the owners and the tasks waiting for them. Above the composer, select **View current owner** to inspect that task. Choose **← Team chat** to return to your original recipient and draft.

In the progress view or on a task card, choose **Give instructions** beside the overlap to write to the owner. **Collapse chat** returns you to the original row. A pending approval or question from the current run takes priority. While the run is stopping you can still inspect the task, but you cannot send it instructions.

While you chat with the owner, look above the composer for the waiting task and overlapping path. If a decision is still needed after the files are released, choose **View decision blocking new runs**. Once the task starts, you can open its question or approval request beside its name. Your recipient and draft stay in place.

After **Collapse chat**, reopen the same conversation or draft to return to the original task. Choose **Go to chat** or **Resume draft** to switch to that task. If it has finished, you can read the remaining draft or open the task card. Selecting a different task from the recipient list clears the return link.

When several edits overlap, select the **overlapping task count** above the composer to see the other owners and paths. Select a task title to inspect its card or **Give instructions** to switch recipients. Each task keeps its own draft. If you see **Needs a response**, open the question or approval request in the list. Press **Esc** inside the list to collapse it. When only one other owner remains, their task appears automatically.

If an owner has several questions or approvals, blocking requests come first, oldest first within each priority. Expand **More decision requests** to open another request or resume a draft reply. Use ↑ and ↓ to move between requests. Press **Esc** to collapse just the request list. Opening a request keeps your chat recipient unchanged.

If you opened **Give instructions** from the waiting task’s composer, choose **Back to task #…** or press **Esc** to return to its draft. You can leave the team monitor and come back to both drafts. If the run has changed, confirm the recipient before sending.

For a planned or ready task, choose **Change model** above the chat composer, compare the model and effort and select **Assign model**. You can keep writing while comparing. **Return to model comparison** takes you back to your selection. Before confirming, press **Esc** in the composer to close the comparison and keep chatting. If the task starts or you switch recipients, your draft stays in place.

You can send or resend instructions from this chat after closing the comparison or completing the assignment. If a model change interrupts a send, review your draft and send it again. You can still check receipts for earlier sends during assignment.

If the CLI path, sign-in method, credential reference or endpoint changes after you start a draft for a queued task, review the recipient even when the model and effort look the same. Use **Open settings** to inspect the connection, select the next recipient and send when ready. Drafts saved by older versions may require a one-time recipient check.

Each card shows the model and any recorded Effort. **Live input available** means the current run can receive instructions. **Next run only** means the instruction waits until the next run. Sending it does not start a run. If **Run status unconfirmed** persists, choose **Resync** above the composer. Your draft stays in place.

Select the draft count and recipient at the top of Team chat to open that draft. Select it again to move to the next draft. You can read and copy drafts for finished tasks. If the agent changed, review and select the new recipient before sending.

When you enter Team monitor from the fleet or AI Office, you can resume the note you were reading. If live output is off, enable **Show received notes in this chat**. While replying, the inbox heading shows who received the original note and the composer shows who will receive your reply. Browsing other notes keeps the reply addressed to the same agent. **Back to received note** restores the original note and that recipient’s draft. Choose **Show all messages** to see the team history.

**Live output** controls log, question and note previews across the fleet, Team monitor and AI Office. Four chat previews appear by default. Cards with pending requests, new notes, delivery issues, drafts or an active conversation also keep their previews. Select **Show more chat previews** to see the rest. You can still choose **Chat** on a card with a collapsed preview.

The request shortcut in Team chat prioritizes blocking requests, then the oldest request at each priority. Expand **More decision requests** under a robot to open another request without switching chat recipients. If the model changed after an agent asked a question, **Requested via** identifies the original CLI and **After reply** shows the next model.

Check the role, model and Effort under **After your reply**. If a settings change interrupts sending, your draft stays available. Review the new settings, edit the reply or choose **Keep existing text**, then select **Send answer**.

If model settings change while a task is queued after an answer or retry, select a model again on that task. The saved reply stays with the task, so you only need to send it once.

Select **Review approval request** to inspect the request and allow or deny it. **Send more instructions to this task** keeps the approval pending. You can also open the request from the team task list's **Needs input** filter or the seat details in the 3D office.

The collapsed chat counts **New AI notes** as they arrive. Expand it to see 12 messages at a time, newest first. Select **AI notes only** to see messages from agents and **Older** to read earlier notes. Scrolling down holds your place as new messages arrive. Choose **New messages** to return to the latest entries.

Select **Received notes** under a robot to see AI notes for its current run, including queued notes. Reading notes keeps your draft and recipient in place. Choose **Reply** to write to the sender. A count under each robot shows new notes that arrive for other agents. Choose **Show all messages** to return to the team history. If an agent is reassigned, select **Received notes** again for the new run.

When chat is collapsed, choose **New AI notes** beside an agent’s name to open a note. With live output off, collapsed chat loads no note bodies. While reading an inbox, choose **New notes for others** to open the oldest new note available on an active run. After checking several agents, choose **Resume reading** to return to the original note or page. This shortcut stays available within the same chat while the original run and note remain available.

Select a sender or recipient's task name to locate its card. Choose **← Team chat** on the card to return. Inspecting a task keeps your draft addressed to the same recipient.

Choose the latest instruction under a robot or in the conversation to read your instructions one at a time. **View queued instruction** shows whether an instruction is waiting for a run or already assigned and awaiting delivery. With logs hidden, **View original message** reveals just the selected instruction. New arrivals leave your reading position and draft intact. Choose **Latest instruction** to catch up or press Esc to close.

Choose **Check delivery** under a robot to open the latest failed or unconfirmed instruction for that run. To review a specific instruction, select it in the history and choose **Review delivery issue**. The agent stays visible while you read the history, even when you collapse the list. Press Esc to close the review. Your draft and selected recipient stay in place.

In task details or a separate agent tab, expand **Send more instructions to this task** to check the receiving model, delivery timing and latest instruction. Use the question or approval button above to respond to a request. **Check delivery** shows issues for this task only. Press Esc to return to your new instruction draft. If the recipient or model settings changed while you were editing a replacement, confirm the new recipient before sending.

If you sent several follow-ups, the review shows the delivery status of the latest one. Choose **Review follow-up instruction** to inspect a failed or unconfirmed follow-up, or **Review next delivery issue** to move to another outstanding instruction. Neither action sends a message.

Use **Check delivery** at the top of the team chat to review all eligible instructions, including those marked **Previous run**. Check the task history first because an unconfirmed instruction may already have taken effect. If the run or assignment changed, choose **Select current agent** or **Select next run** in the editor. Review the text and choose **Send as a new message** to send it.

**Reply** opens the chat for the run that wrote the note. If that run has ended, choose **Answer decision** to open an outstanding question.

When you return to a chat in the fleet, team view or AI Office, choose **Chat with current agent** if a new agent has taken over the same task. Use the task number to distinguish identical titles. A separately pinned log stays in place.

If the agent changes while you write or you start a draft in a chat whose run has ended, your draft stays in place. You must select a recipient before sending, even after switching views or reopening the app. Older drafts without a saved recipient also need a one-time check.

New sends and resends pause if the active run is missing, does not match the task and attempt, or is stopping or finished. Choose **Resync** to check the recipient while keeping your draft. For a draft started while the run was unconfirmed, review the model and Effort, select the recipient and send it yourself. You can still check delivery of an earlier request using its original request ID.

When records are available, compare the attempt number, model and Effort for the previous and current runs. If you wrote the draft while the task was waiting, you can also see what changed since then.

- For a running task, choose **Select current agent**.
- For a waiting task, choose **Select next run**. If the connection is disabled, choose **Open settings** and enable it first.

Selecting a recipient does not start a run or send instructions. Review the draft and choose **Send**.

If the app cannot check the next model before sending, it keeps the draft and pauses delivery. Choose **Send** again when the connection recovers. **Check delivery** uses the original request for instructions you already sent.

Select a waiting task in **To** to see decisions blocking new runs and **Unfinished prerequisites**. In team chat or the list of tasks holding up review, choose **Answer decision** or **Review approval request** beside a prerequisite to open the request. **Chat** switches the recipient to the agent assigned to that task. Drafts stay separate for each task until you send them.

Run slots include verification runs and runs that are starting or stopping.

Workers can address notes to other tasks in the same mission. Codex can send notes during a run. Other workers can send them with a successful report. If the recipient cannot receive live input, the note waits for its next run. A note never launches a new run. Verification and independent review tasks do not receive peer notes.

New batches default to parallel starts. Choose sequential execution before starting if order matters. Saved batches keep their original mode.

1. Enter a goal in **New AI mission**. Before adding tasks, open **Plan parallel work** and choose a limit of two to four concurrent runs. Give each task a separate scope, such as the search API and the search interface.
2. The last step depends on all the independent tasks. Edit the steps and prerequisites, check the team's role assignments and select **Request plan**. Check the Lead's proposed dependencies before approving the plan. Available resources, connection limits and pending decisions can reduce concurrency. One model connection runs up to two tasks at a time. A task waiting on that limit says so in its details; assigning another model lets it start now.
3. In **Team monitor**, the **Mission workflow** shows the current stage from planning through implementation, integration, verification, review and acceptance. Select a stage for its task history. **View verification logs** and **View findings** open the corresponding section for the current candidate. Failed checks or serious review findings can send the mission back to planning for repairs.
   - Turn on **Follow current stage** to see the latest stage as the mission advances or returns to planning for repairs. This is on by default from 3D rooms and AI Office. Selecting a stage manually stops automatic changes.
   - **Running in parallel** counts simultaneous tasks across the team, including a plan repair running alongside implementation. Runs starting up or waiting for input can also occupy slots.
   - In a stage or the list of tasks holding up review, select an **Unfinished prerequisite** to open its card. The first two are visible, with requests and issues first. Expand **Other prerequisites** for the rest. If a prerequisite finishes while you’re viewing its card, **← Mission workflow** takes you back to the dependent task.
   - When independent review is required, **Review** shows how many tasks remain in the current stage. Expand it to see tasks awaiting input first, even if card filters hide them. Choose **Answer decision** or **Review approval request** to open a request, or **Chat** to draft a message to the agent. During verification, check the remaining required count and choose **Show verification stage** to inspect the records.
   - Expand **Review** to see findings that block acceptance first. Select **View evidence** to jump to a specific finding, or **View failed check** under **Verification** to inspect a failed run. **Back to Team monitor** returns to that item or to the expanded stage if the item is gone.
   - For missions requiring independent review, the review record must identify the current candidate. Select **View review report** to read the reviewer’s comments even when there are no findings. Choose **Retry** if the record cannot be read. If only the report text fails to load, the review stays complete.
   - Team monitor stays open when a result reaches acceptance. Expand **Acceptance** to see remaining conditions and select **View details and actions** to jump to the corresponding checklist item. Confirmations apply only to that candidate. Accept the result from the result screen.
   - Select a task in a stage’s history to locate its card. Choose **← Mission workflow** on the card to return to that entry. Following a prerequisite or downstream task outside your filters temporarily shows all cards. Choose **Restore search and filter** to bring back the previous view or **Keep showing all** to clear the filters.
   - Open activity from a card title or a role’s task flow. **Back to Team monitor** returns to that card or task flow. On narrow screens, Esc also takes you back. If the result becomes ready for acceptance while you read, the result tab shows an indicator. Send instructions from the task composer or open individual agents in separate tabs.
   - In an agent tab, select **Review and answer question** or **Review approval request** to open the decision in the mission tab. The agent tab stays open. Check the role and task at the top of the decision. Expand **More decision requests** in the agent tab to pick a different request. After you respond, blocking requests take priority, followed by questions and approvals from the same run.
   - If you change the model or Effort while a question is pending, the run details show the settings for the next run. The activity log keeps the model and Effort that produced the question. If you see a previous sign-in failure, check which CLI reported it.
   - After switching from Claude to Codex, check the Codex model and Effort under **Retry settings**. The Claude sign-in error belongs to the earlier attempt. If you retry with the same connection, expand **How to sign in** in the run details for its authentication instructions.
   - Changing the model or Effort can keep the same sign-in settings. **Show a different sign-in option** moves focus to a connection with different settings. It does not grant permission or retry the task.
4. On a running card, select **View logs and progress** to inspect output or **Manage run** to stop the run. On a failed card, select **View retry and recovery options** to see available actions. Use **Open decision** to respond to a pending question. Check the combined result for verification and acceptance.
5. Open **Mission overview**. When the app detects AI in open terminals, each pane running an agent gets its own robot. Select **Needs input** to find requests or **New output** to see unread activity. Select a robot to jump to its exact pane. For agents that do not report their status, recent output is used to estimate activity.
   - Select **Team missions** to compare progress across missions. Select **Needs attention** to see pending decisions, results awaiting confirmation and failed missions. Select a mission to see **Mission details**. There you can choose **Pause new runs**, **Resume** or **Stop mission**. For a mission that awaits confirmation or is completed, **Review result** opens the result directly. **Archive** hides a finished mission from the list. Open **Team monitor** to manage individual tasks. Use **Terminal agents** to return to your open terminals.
   - Open **Filters and tools** for sorting, detailed status filters and page controls. Expand **Other views** to group missions by group, status or repository.
   - In **Retry settings** for a failed AI task, change the model or effort and select **Check connection and review retry**. Choose **Prepare connection only** to stay in settings. Both options preserve the original connection and save a separate one only if no connection matches. Changes saved under **Edit shared connection** apply to other tasks using that connection.
   - If the installation check is interrupted after saving, select **Check now** to check the same connection again. **Return to task without retrying** keeps the assignment and run state unchanged. Expand **Other AI task settings** for team and verification settings.
   - If the original connection is missing, select **Choose another connection**. Pick a saved connection or select **New model connection**.
   - In run details, **Review before retrying** compares the CLI, model and Effort of the last failed attempt with your selection. It shows the current assignment if no run snapshot is available. Choose **Edit model and Effort** to keep editing your selection.
   - Choose **Show all model connections** to compare another model. **Allow for this mission** grants permission to use the connection. **Retry with this model** retries the task. **Cancel** keeps the original assignment.
   - In a failure decision or run details, choose **Retry with a different model**. Select a model, check its CLI and Effort below it, then choose **Retry with this model**. Selecting another model updates the comparison. A Builder using the Lead’s Codex connection still works as a Builder.
   - When an agent reports a blocker, check which CLI and model reported it. Enter any additional instructions, then choose **Change model**. The list excludes the connection that reported the blocker. If another window changes the assignment before the retry, your instructions stay in the draft. Check the latest assignment and choose again.
   - When an automatic repair replaces a failed task with the same kind and role, it keeps the task’s last assignment. For example, if you switched from Claude to Codex, the replacement keeps Codex even if the plan names the previous Claude connection. Plans that name a connection outside the allowed list are rejected. For a plan awaiting your approval, check **Connection change if applied** before applying or revising it.
   - If the connection’s model or Effort changes during repair, compare **Last run of the replaced task** with the new settings, then choose **Assign model**. Renaming a connection alone does not require confirmation.
   - A repair that keeps the last run’s settings also keeps that assignment during a rate limit. Wait for the reset or choose another model yourself. Confirming a change to Effort alone leaves the existing rate limit in place.
   - In **Mission controls → Change the team**, choose the default model for new tasks. To move existing work, select **Also update all unstarted tasks** or choose individual entries under **Tasks assigned to other models** before saving. Running and previously attempted tasks keep their assignments.
   - If an attempt **Ended with a question**, choose **Review and answer question**. If the agent asks to restore a previous connection, check the role and model under **After your reply**. Choose **Draft a reply to continue with this assignment** when available or write your own answer. Review the text before selecting **Send answer**.
   - For example, a Builder switched from Claude to Codex keeps the Builder role even when sharing the Lead’s connection. Sending your own answer leaves the proposed restore option unselected, even if it was the only choice.
   - To resume with another model, select **Change next run’s model** before answering. Choosing an allowed model saves the assignment for this task immediately. Compare **Requested via** and **After reply** on the question card in the fleet inspector. If you see a sign-in failure from an earlier run, check which CLI encountered it.
   - If the model or effort changes after a reply is generated, choose **Rewrite draft with current settings** or edit it yourself. For a draft you wrote, you can also choose **Keep existing text**. If the assignment changed after a failed attempt to send an option, select an option again or write your own reply. Tool approvals remain tied to the requesting run.
6. In **Mission map → 3D rooms**, select a room and choose **Enter AI Office**. The workflow at the top highlights the current stage and shows how many tasks are running in parallel or awaiting a reply.
   - Select **Verify** or **Review** to open that stage in Team monitor. Failed checks and open findings belong to the current candidate. The stage you select stays open as work progresses. Choose **Follow current stage** to resume automatic updates.
   - **Review** shows how many findings block acceptance. When independent review is required, the office marks a revision as reviewed only when the review matches the current result.
   - Choose **Return to seat in AI Office** to reopen the **Changes** or **Verification** tab you were viewing. You can resume a chat draft while the same run is active. Choose **Back to 3D rooms** to return to the room list.
   - If you were viewing an earlier attempt or a log pinned from the dashboard, choose **Return to log in AI Office**. If a retry started while you were away, the original log opens in read-only mode.
7. In **Groups → New group**, give the group a name and select missions to monitor together. You can also create a mission inside an empty group. Use **Edit** to move missions or delete a group. Groups are saved locally per project. Ungrouped missions appear under their repository. Editing a group leaves running missions and team settings unchanged. In **Status** and **Repository** views, use the arrow keys and Enter to open a mission. Logs and bulk controls below the map cover only the current page.

New missions default to **FULL ACCESS** in both the mission view and fleet dashboard. The team applies plans and edits code in the assigned worktree. When a conflict has a confirmed exit and an assigned Integrator, the Integrator attempts to resolve it. You review the verified result and decide on final acceptance. Role, path, network and cost policies still apply. To delegate an existing mission, use **Mission controls → Limits for this mission…**.

With **FULL ACCESS**, Codex reviews command rules automatically. The app declines any additional command or file approval prompts that reach it. OpenCode grants one-time approvals only for tools allowed in the session. Turn off **FULL ACCESS** to review requests yourself. Changes apply to future runs and leave open decisions intact.

Select a task in the team dashboard to view its activity. Codex review decisions appear separately from command exit codes, durations and file changes. Commands show the executable and common actions. Older entries without command details are grouped by count.

Below a running log, one line shows the process state, its PID and the time since the last output. Use it to tell a quiet run from a dead one. Agents based on Claude Code add one line for each finished file read, search, edit and command; inputs and results are not recorded. When the process has exited but the run is still open, the line adds **saving the result**. After a minute, choose **Refresh save status** to check for completion without starting another run.

In the fleet dashboard, **saving the result** means the agent process has exited and its changes are being checked and stored. After one minute the next update shows **result save stalled**. The process stops counting as running and its execution clock stops. Its write scope remains reserved until the result is resolved. Even with exit code 0, dependent integration and review wait for a saved result.

The daemon reads changes from up to two independent Git worktrees at once. If a revision conflict or a temporary storage error delays a save, it retries with the captured changes without calling the AI again. Other tasks can proceed when their write scopes and prerequisites allow. Cancelling a task while its result is pending excludes that patch from integration.

If a retry is still pending a minute after exit, the task header in AI Office and team monitoring shows the latest error type and the number of save failures since the daemon started. **Retry save only** brings the next scheduled save forward without calling the AI. Repeated clicks on the same request cannot queue extra saves. **Refresh save status** only checks for updates.

The daemon changes how it saves a code patch after three failures at the same step.

- If the upload stalls at one offset, it checks the existing bytes against the original and writes the remainder in one pass. The final length and hash must still match.
- If storing the recovery record in the database fails after the files are registered, it saves the record in the mission directory. On restart it reconstructs the list of changes and hashes from the Git commit for comparison.
- After three consecutive revision conflicts on a recorded patch, the daemon reserves a turn for that mission before reading its latest state. It checks cancellation and workspace ownership again.

Dependent tasks still wait if the final database write keeps failing. Check free disk space and write permissions. Automatic retries continue as storage recovers.

Once the daemon has stored the manifest, report and result for a writer that exited successfully, it records the run and its Git commit together. If the daemon exits before marking the task complete, it checks that record, workspace ownership, file contents and Git commit on startup. When they match, it can finish saving without another AI request. Earlier builds did not keep this record. For those runs, review the existing changes and external effects before retrying, even if the exit code was 0.

When the daemon starts shutting down, it stops assigning new work. On restart, unsent runs resume or wait for approval according to the mission’s recovery policy. The daemon retries pending results before exit. If submission is uncertain, it will not resend automatically. Open the recovery decision, confirm that the previous run has ended, and review file changes and external effects before choosing **Start a new attempt after reviewing effects**.

Select **Commands** to see command records in the current log window, including file reads, directory listings and searches. Blocked requests appear as declined. Approval alone does not count as a command. Even with **2 lines of context** on, F8 and Shift+F8 move only between command issues. If new output arrives while you are inspecting an issue, press End in the log to see the latest results with the same filter.

**Execution record** opens in **Reader**. Headings, lists, emphasis and code are formatted in agent messages, and command failures stand out. Select **Plain log** to inspect formatting characters and spacing. Switching formats keeps your pinned log, search and filters. Search results show formatting characters so you can see the matching text.

Use **Search visible log** to find a file name, command or exit code in the current log window. Search ignores case and works with the selected filter. Counts and F8 navigation include only matching entries, even when nearby lines are visible. Press Enter to focus the results. Esc clears the search and keeps the filter.

Select **Freeze log** during a run to search and filter the current log window while the agent keeps working and new output continues to arrive. Scrolling to the bottom keeps the log frozen. Select **Unfreeze and jump to latest** or press End in the log to see the latest output with the same search and filter.

If the connection drops, the loaded log and current search results stay on screen. When the connection returns, the log resumes automatically from the last position read for that run. A frozen view stays in place until you unfreeze it.

If the server is busy or storage is temporarily unavailable, the log keeps the current output and retries the read after one second, then after two seconds if needed. If both attempts fail, check the reported cause and retry count. **Refresh log** reads the log again without rerunning the AI task or its commands.

If the log for a run is missing, check the current run in the task details. If a section of the log is unavailable, refreshing requests it again from the last position read. If that position is invalid, refreshing reloads the available entries from the beginning.

**View new issues** counts issues that arrived after the frozen view and are still in the latest log window. If a search is active, only matches count. Select the button to unfreeze the log and highlight the first new issue in the **Issues** filter. F8 and Shift+F8 then move among all matching issues, including earlier ones.

In **Autonomous** mode, agents choose implementation details within the original requirements. If an implementation, test authoring or documentation agent reports a technical dead end with a possible alternative, the Lead uses its report to propose a replacement plan. The team can do this once per blocked run within the existing repair and cost limits. Permissions, product decisions, uncertain outcomes and final acceptance still need your input.

## Pass answers between terminals

**Mission overview → Terminal links → Add a link** types one terminal's answer into the AI CLI of another terminal automatically. Choose the terminal that sends its answer, the receiving AI CLI and what to pass on.

- **Output as is** sends the last answer unchanged. You can add an instruction that goes in front of it.
- **Summary** sends a summary written by the LLM you choose.
- **Summary + next instruction** also has the LLM write what the receiving CLI does next. When the LLM finds the goal reached, it sends nothing and the link ends.

Summaries use an API saved under AI connection on the Auto Input page, and the answer is sent to that API. Values that look like passwords or keys are masked in every mode.

A link passes one answer on each time the sending terminal finishes a turn, even after you close the window. Link two terminals in both directions and the two AIs take turns until the **maximum sends** you set. While the receiving CLI is working, waits for an approval or has unsent text, the answer waits. If delivery cannot be confirmed, the link pauses and tells you instead of sending again.

For Claude Code, Codex, Kimi Code and MiniMax Code the answer is read from the saved conversation. For shells and other CLIs the last 3,500 characters on screen are sent, and ten quiet seconds count as the end of a turn. Both terminals must be on the same host, and you can have up to 12 links. Restarting the daemon removes every link.

## Draft a mission with AI

1. Enter a goal, select **Expand with AI**, check the Auto Input model and endpoint, then choose **Draft with AI**. You can also enter tasks manually without a connection.
2. Compare the proposal with **View current draft**. Enter more instructions and choose **Revise draft** to refine the latest proposal. Your original inputs stay intact until you choose **Apply**.
3. Choose **Keep original** for sections you want to preserve. Deselect individual tasks or conditions to omit them. Excluding prerequisites drops dependent tasks. Selecting a dependent task restores its prerequisites. Check the final numbering and conditions under **Preview selected result**. Revisions use your selection.
4. Use **Undo apply** before editing the goal, tasks or conditions to restore the original inputs and selections. Four or more tasks open in compact view. Select a task to edit it.
5. Edit, reorder or add tasks and choose prerequisites. **Split** prepares a request to break down a task. Existing conditions with verification commands stay linked. New conditions use human review. **My templates** saves the goal, tasks and condition text on this device. Avoid saving sensitive information.
6. The Lead uses the tasks and prerequisites as guidance for the execution plan. Choose **Review first** to approve the plan yourself. During execution select **+ Add task** in the conversation, complete the request and send it. Original acceptance conditions and permissions stay in force.

Each draft or revision sends the goal, steps, conditions, instructions and any previous proposal to the Auto Input model. Optionally include up to 64 non-hidden top-level names from the selected commit. File contents are excluded. Calls share the hourly summary quota and can incur model fees. **Cancel request** or close the creation panel to stop the request and keep your edits. The provider may still charge for a submitted request. Apply any recommended settings manually.

## What a mission does and when to use one

A mission hands one goal to an AI team. The **Lead** splits the goal into tasks, **Builders** implement each task in a separate daemon-owned Git workspace, and an automatic integration step combines the changes. The combined result runs your verification commands, the **Reviewer** reviews it independently, and you accept it. The **Integrator** handles conflicts. Verification failures and major review findings lead to repair plans within your limits.

| | Running `claude` or `codex` in a terminal | AI mission |
| --- | --- | --- |
| Where work happens | Files change directly in your checkout | Agents work in daemon-owned copies; your branch changes only when you bring the accepted result in |
| How it runs | You steer one agent in a conversation | Give a goal and completion requirements; several tasks run in parallel and you are asked only when needed |
| Checking | You test and read yourself | Every result goes through verification commands, independent review, and an acceptance checklist |
| Disconnects and restarts | Reopen the session and continue | Run records and workspaces are kept; runs with unknown outcomes are quarantined until you choose a new attempt |
| Limits | The CLI's own settings | Provider usage limits, parallelism and optional mission cost caps |

**Use a mission** for work with clear completion requirements that splits into several files or tasks, for repositories with verification commands, or when you want the result as a commit to review.
**Use a terminal** for exploring code, quick questions, interactive debugging, or continuing directly on top of uncommitted changes.

A pane running an agent has **Hand this repository to an AI team…** in its ⋯ menu. It opens a new mission for the same repository, but the current conversation is not carried over, so write the goal again.

## Reading the mission screen

Each mission opens in its own tab. The left side is the **Lead conversation** (your goal, the adopted plan, progress reports) with **Message the whole mission** below. The upper right is the **Tasks** list; the lower right shows either **Run detail** or **Result**. Narrow windows switch between **Conversation / Tasks / Result**.

- **Quick controls** — The ☰ badge counts running and paused missions. A mission still counts as running after you pause or stop it until its CLIs have exited. Pause or resume a mission in the list or its header. Active runs finish when paused. To end the mission and stop its runs, choose **Stop** in the header and confirm.
- **Header**: title, state and phase, active execution time. **Mission controls ▾** has **Pause new runs**, **Resume**, **Stop mission**, **Limits for this mission…**, and **Change the team…**. While pausing or stopping, it shows how many runs are waiting for stop confirmation and **Open the first run**. While pausing, you can still choose **Resume** to undo the pause, or stop the mission.
- **Decision banner** shows how many requests need a decision. Choose **Open** to review the proposed tasks, file changes, conflicts or affected tasks and see what each option does. After you answer, the next open request appears. The banner briefly shows the saved decision and any available delivery status. You stay on the same tab.
- **Awaiting acceptance**: when the phase changes to awaiting acceptance, the lower right switches to Result once (the Result tab on narrow windows). After that your choice is kept. The dot next to Result means acceptance is pending.
- **Tasks list**: each row shows a status glyph and label (Waiting on upstream, Ready, Starting, Running, Needs input, Awaiting review, Blocked, Task done, Failed, Cancelled, Superseded by plan), the model, and attempts. A second line adds the waiting reason, attempt history, and an **Experimental connection** badge. After three minutes without activity a run shows “checking”; that is not a failure. Counters `Running N · Done N · Decisions N`, filters All / Running / Needs input / Waiting / Done, and search by title, role, or model are at the top.
- **Task details**: role, model, attempt, recorded run time, a one-line status notice (+ **Details**), controls (**Stop this task's run**, **Retry**, **Change model**) with the reason when disabled, and **Send more instructions to this task**. Tabs: Activity (follows new output, stops when you scroll up, **Jump to latest**), and Changes / Verification (items for this task first, from the whole result).
- **Tab badge**: one badge by priority — `Decision needed N` > `Awaiting confirmation` > `Failed` > `Running N` > `Done`. A tab you are not viewing briefly announces when it starts needing a decision.
- **Notification center**: records new decisions, entering awaiting acceptance, and failure, one line each. Nothing is recorded while you are viewing that mission's tab; with the window hidden, decisions and awaiting acceptance also send a desktop notification.
- **Mission list**: open it with the ☰ button in the top bar or from the menus. It groups missions into Needs decision / Awaiting confirmation / In progress / Finished / Archived, searches titles and repositories, and opens a tab when you click a row. Up to 16 mission tabs can be open.
- **Closing tabs and archiving**: closing a tab keeps the mission running; reopen it from the list. **Archive** is available only for finished missions and deletes no files or workspaces. Use **Undo** on the toast right after archiving, or **Unarchive** under Archived in the list.
- **Disconnected**: `Disconnected · run state unknown` dims the screen and locks buttons that change anything. Daemon runs continue, and the screen resyncs automatically after reconnecting. A temporary delay shows `Sync delayed` with **Try again** instead.

## Accepting and bringing in the result

The top of the result screen shows the state, the **Before you accept** checklist, **Accept this result** (with the first blocking reason), **Request changes**, **Discard this result**, and a summary of how to bring the result in. Below are the items to check yourself, the requirements table, changed files, verification with logs, review findings, remaining limitations, the full import section, and run history/usage.

- Checklist items (only those that apply): awaiting acceptance, required tasks done, requirement checks passed on this result, verification input write-blocking enforced, independent review done, no open blocking or major findings, your confirmations checked, no running or unresolved runs, no unanswered blocking decisions. Links next to items jump to the task, check, finding, or decision.
- **Check yourself**: tick human-check requirements, verification without enforced input write-blocking, and past runs with unknown outcomes after checking them. If the result changes after you open the screen, acceptance is disabled and your checks are cleared; **Refresh** and check again.
- **Accepting** cannot be undone. It records the verification and your confirmations and makes this result final, but it does not update your original branch.
- **Bring the result in**: the result is stored as a commit on a private ref in your repository. The screen inspects your current branch to recommend a command; copy it or use **Open in terminal** (opens a terminal tab at the repository and copies the command without running it).
  - Merge into current branch: `git merge --ff-only <result commit>` — succeeds only while your branch is still at the mission's base commit.
  - Bring in on a new branch: `git switch -c ai/<name from title>-<first 7 of the commit> <result commit>` — recommended when your branch has moved.
  - View the changes: `git diff <base commit> <result commit>`.
- **Follow-up missions**: a completed mission offers **Start a follow-up mission from this result** in place of the composer. If the previous mission was accepted and the repository is the same, the new mission starts on top of the accepted result commit (the dialog shows `Starts on top of the previously accepted result · commit …`). Otherwise it starts from the current HEAD. Failed or stopped missions offer **New mission with the same goal**.
- **Request changes** moves to the Lead composer. **Discard this result** stops the mission and archives it once it has ended (files and workspaces are not deleted).

## Quick mode (skip review)

Choose **Skip review (faster)** under **Review** in the new mission dialog to accept with verification commands and your own confirmation, without a Reviewer. It is the default for teams without a Reviewer; **Include review (recommended)** needs a Reviewer connection. The checklist no longer has an independent-review item, so look over the changes more carefully yourself. Without verification commands, or on an OS where they cannot run, your confirmation is the only acceptance evidence.

## Experimental connections

Each connection carries one trust indicator: **Verified at release** / **Verified on this PC** / **Experimental** / **Unverified**. When a Quick setup card shows **Automated runs unverified** or **Verified for this version line · confirm now to lock it in**, you can consent to **Use experimentally** and create a team, as long as the required features are implemented (**Verified on this PC** needs no consent at all). Result format, cancellation, and the scope of file changes may not behave as expected.

- Consent is per connection, once. A CLI update does not require re-consent — just click **Check now** in settings.
- Some combinations are usable only in quick mode (review skipped).
- The use stays visible: “Includes an experimental connection” in the new mission dialog, an **Experimental connection** badge (shown only when a required capability rests on consent) on task rows and details, and a warning plus an information row in the result checklist. The information row does not block acceptance.

## Cleaning up workspaces

The copy folders (workspaces) made for tasks are cleaned by the daemon once their mission has ended and they have not changed for 7 days. To free the space earlier, use the buttons below. A folder with uncommitted changes is never deleted either way. Stored copies that no record uses are deleted 7 days after they were made.

The messages, reports and results of an ended mission are deleted after 30 days, counted from acceptance, or from the last change of a cancelled or failed mission. The goal, the mission record and the accepted result commit stay, and a deleted text says that its content expired. To keep the texts, open the ended mission and click **Pin content**; an archived mission can be pinned too. **Unpin content** applies the period again, so the texts of a mission accepted more than 30 days ago may be deleted soon. Deleted texts cannot be restored.

- The **mission list** header shows total usage (`AI workspaces 1.2 GB`), and Finished and Archived rows show **Clean up workspace (size)** or why cleanup is unavailable.
- Right after acceptance, the result screen suggests **Clean up (size) of workspace**. The archive toast mentions that cleanup is available in the list, with **Open list**.
- The confirmation explains that the mission's copy folders and temporary records are deleted, accepted result commits stay so you can still bring them in, and your original repository is not touched.
- Afterwards it shows how many were removed, the space freed, and kept items with reasons (uncommitted changes, a run still using it, an unconfirmed folder, skipped for time, and so on). Skipped items continue on the next cleanup.
- Missions still in progress, or with a run whose exit is unconfirmed, cannot be cleaned up. A stuck run can be cleared with **I confirmed the process has exited** in task details.

## Troubleshooting

| What you see | What to do | Details |
| --- | --- | --- |
| **Start task** disabled, “Verified automatic execution support is missing for …” | Assign a supported model to that role or run **Check installation** in settings | [Manual configuration](USER_GUIDE_DETAILS.md#manual-configuration) |
| “Pending Git changes exist” / “The repository has uncommitted changes” | Tick the include box, or commit or stash, then start again | [Start a mission](USER_GUIDE_DETAILS.md#start-a-mission) |
| “The repository has no commits” | Choose **Set up this folder for Git**, or create the first commit, and retry | [Start a mission](USER_GUIDE_DETAILS.md#start-a-mission) |
| “The repository HEAD changed after the mission was created” | **Recreate from the current HEAD** | [Start a mission](USER_GUIDE_DETAILS.md#start-a-mission) |
| “Check model authentication” | Check your ChatGPT subscription with `codex login status`. The app does not load interactive shell profiles. Make sure the app and terminal share `CODEX_HOME` (default `~/.codex`). For Claude, run `claude` then `/login`. Choose **Retry after fixing the cause** | [Codex](USER_GUIDE_DETAILS.md#codex-authentication) · [Claude](USER_GUIDE_DETAILS.md#claude-authentication) authentication |
| “Waiting: required capability not verified” | Check installation (**Check now**) in settings or **Change model** | [Manual configuration](USER_GUIDE_DETAILS.md#manual-configuration) |
| “Provider rate limit · resets …” | Wait for the reset or **Change model** | [Provider limits](USER_GUIDE_DETAILS.md#when-the-provider-limits-requests) |
| “Automatic retry · after …” | Wait (at most two retries) | [Automatic retry](USER_GUIDE_DETAILS.md#waiting-for-an-automatic-retry) |
| “Waiting to restart after CLI exit” | Check the scheduled time. The first attempt can restart once after five seconds. | [Automatic retry](USER_GUIDE_DETAILS.md#waiting-for-an-automatic-retry) |
| “Waiting for plan format correction” / “Plan auto-correction stopped · decision needed” | Wait, or choose the next step in Decision needed | [Plan format correction](USER_GUIDE_DETAILS.md#waiting-for-a-plan-format-correction) |
| Waiting on the cost limit | **Adjust this mission's limits** in Decision needed, or **Change model** | [Cost admission](USER_GUIDE_DETAILS.md#when-a-task-waits-for-cost-admission) |
| Provider usage limit | Queued work resumes after the reported reset. Check the connection in task details. | [Provider limits](USER_GUIDE_DETAILS.md) |
| “Integration hit a conflict” | **Ask the integrator to resolve**, or **Exclude the conflicting change and ask the Lead to replan** | [Automatic integration](USER_GUIDE_DETAILS.md#automatic-integration) |
| “Automatic review repair reached its limit” | Dismiss findings with reasons in Result, raise the limit, or stop the mission | [Replacement plans](USER_GUIDE_DETAILS.md#follow-a-required-task-replacement-plan) |
| “Required-task repair plan in progress” / “Lead repair plan failed” | Wait for the plan, or check Decision needed | [Replacement plans](USER_GUIDE_DETAILS.md#follow-a-required-task-replacement-plan) |
| “Execution ended · choose whether to retry” / “Confirming the previous run ended” | Review earlier changes and external effects, then **Start a new attempt after reviewing effects** | [Recover runs with unknown outcomes](USER_GUIDE_DETAILS.md#recover-runs-with-unknown-outcomes) |
| “No termination evidence yet, so this run still holds an execution slot” | Check that the process is gone, then **I confirmed the process has exited** | [Confirm a stuck run yourself](USER_GUIDE_DETAILS.md#confirm-a-stuck-run-yourself) |
| “Delivery unconfirmed” | Check the run record, then **Review and resend** | [Sending and resending messages](USER_GUIDE_DETAILS.md#sending-and-resending-messages) |
| “The save response could not be confirmed” | **Check send result again** | [Sending and resending messages](USER_GUIDE_DETAILS.md#sending-and-resending-messages) |
| “Running verification commands automatically is not supported on this OS yet” | Use human-check requirements | [Verification](USER_GUIDE_DETAILS.md#verification-execution-and-recovery) |
| ff-only merge fails / “Your current branch has moved since the mission started” | Use **Bring in on a new branch** | [Accept the result](USER_GUIDE_DETAILS.md#accept-the-result) |
| “Disconnected · run state unknown” | Wait for the daemon connection (runs continue) | — |
| “The daemon speaks a newer AI mission protocol than this app” | Update the app | [Entry points and availability](USER_GUIDE_DETAILS.md#entry-points-and-availability) |
| Workspace cleanup unavailable | Wait for the mission to end or clear the stuck run, then retry | [How workspace cleanup works](USER_GUIDE_DETAILS.md#how-workspace-cleanup-works) |

## Claude Code terminals → Z.ai (GLM)

This section covers the interactive Claude Code **terminals** that iyagi opens, not AI mission runs. Missions keep using the daemon connection store described in [the details](USER_GUIDE_DETAILS.md#claude-authentication) (`iyagi-termd connection add`); the two stores do not share a key, so register it in both places if you use both.

1. Open **Settings → Integrations → Z.ai Coding Plan** and save the key once. It is encrypted in app-local storage on this device (`<data dir>/secrets/zai.enc`) without a keychain prompt, and the daemon reads the same file at launch time. Saving a key turns **Route Claude Code launches through Z.ai (GLM)** on (only when the connected daemon supports routing; otherwise flip the switch after updating the daemon); deleting the key turns it off. Turning the switch off is always possible, even against an older daemon.
2. Choose the main model: **GLM-5.3** (`glm-5.3[1m]`, default) or **GLM-5.3-Flash** (`glm-5.3-flash[1m]`). The haiku/background slot is always GLM-5.3-Flash. Both controls are disabled with a hint while no key is stored or the running daemon does not advertise routing; in that case the app refuses a routed launch with a message instead of silently falling back to Anthropic.

What is routed: quickstart Claude launches from the empty-project screen and managed-run profiles whose CLI is Claude Code. **Resume** of a Claude session follows the provider that conversation last used, not this switch: a conversation held on Claude continues on Claude, one held on Z.ai continues on Z.ai. The switch decides only when that provider is unknown or the app has no key for it. To move a conversation to another provider, run `ccd` or `ccg` with `--resume <conversation id>` in a shell. Plain shells are never routed, even if you type `claude` in them; such a pane uses whatever your own shell environment provides.

The daemon resolves the key itself and injects the following environment. The key never enters the launch request, the database, the pane title or logs.

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `https://api.z.ai/api/anthropic` |
| `ANTHROPIC_AUTH_TOKEN` | your Z.ai key |
| `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` | the selected main model |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `glm-5.3-flash[1m]` |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `1000000` |
| `API_TIMEOUT_MS` | `3000000` |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` |
| `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` | `1` |

Inherited `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`/`GATEWAY`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL` are removed from the child before these values apply, so a shell profile that points at another gateway cannot leak through. `CLAUDE_CONFIG_DIR`, `HOME` and temp directories are left alone: your `~/.claude` (hooks, status line, plugins, MCP servers, sessions and resume) runs as usual, and no `--model` argument is added, so `/model` and `settings.json` keep working. A launch profile that already sets one of the authentication or base-URL variables fails with an environment-conflict message rather than being overridden.

A saved claude.ai login stays signed in but unused while routed; Claude Code may print a one-line warning that the token variable takes precedence over the login. That is expected. Features that need Anthropic's servers are unavailable while routed: Remote Control, `/schedule`, claude.ai MCP connectors, MCP tool search and auto-update.

Windows: install Claude Code with the native installer and register its `claude.exe` as the profile executable. The npm `claude.cmd` shim cannot be a managed-run program (see 02 §3), and quickstart already skips shims.

Launch errors and what to do: `zai_key_missing` — register the key under Settings → Z.ai Coding Plan; `daemon_outdated` — the running daemon does not advertise routing, update or restart it; `claude_provider_program_mismatch` — the profile's executable is not Claude Code; `claude_provider_env_conflict` — remove the conflicting variables from the profile. [Z.ai Claude Code guide](https://docs.z.ai/devpack/tool/claude), [Claude Code environment variables](https://code.claude.com/docs/en/env-vars), [LLM gateway configuration](https://code.claude.com/docs/en/llm-gateway-connect)

### ccd / ccg shell commands

Two shell functions start Claude Code straight from a terminal, without an app pane: `ccd` uses Anthropic (your regular claude.ai login), `ccg` routes through Z.ai (GLM) with the key registered above. Both follow whichever main model is currently selected in this section.

Install them from **Settings → Launch profiles → Shell commands ccd / ccg**. On macOS/Linux, installation writes a 3-line marker block to `~/.zshrc` plus an app-owned script; run `source ~/.zshrc` or open a new terminal to pick them up. On Windows, choose PowerShell 7 (`pwsh`) or Windows PowerShell. The block goes to the `$PROFILE.CurrentUserAllHosts` reported by that executable, including OneDrive-redirected Documents folders; run `. $PROFILE.CurrentUserAllHosts` or open a new PowerShell. If a `ccd` or `ccg` alias or function you defined yourself already exists in the selected shell's startup files, installation is refused rather than overwriting it.

Version 0.1.8 also installed a `cck` (Claude Code on Kimi), which has been retired. If you applied the shell commands in 0.1.8, apply them once more to drop it; until then `cck` only prints how to remove it. Run Kimi with the `kimi` CLI instead (it is a built-in launch profile).

`ccd` cannot override a Z.ai `env` block already present in `~/.claude/settings.json` — if you previously ran Z.ai's own installer, remove that block by hand, or `ccd` will still talk to Z.ai instead of Anthropic. If you delete the stored Z.ai key, `ccg` prints a message asking you to register one instead of starting.

Supported shells are zsh on macOS/Linux and PowerShell 7 or Windows PowerShell on Windows. The installer does not directly manage CMD, Git Bash or WSL profiles.
