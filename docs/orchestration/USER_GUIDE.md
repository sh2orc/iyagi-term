# How AI missions work

In the app, **Settings → AI missions → How it works** and the bottom of the **New AI mission** dialog show the same basic flow.
AI missions are a preview available in every build. Operational and internal details — authentication setup, recovery and reconciliation, verification isolation, automatic integration — are in the [details document](USER_GUIDE_DETAILS.md); release evidence and remaining limitations are in [implementation status](IMPLEMENTATION_STATUS.md).

## Quick start

1. In **Mission overview**, choose **New AI mission** and enter a goal. The current terminal supplies the repository when available. In the desktop app, drop one Git folder onto **Repository**. You can also expand **Repository** to choose a folder from open local terminals or recent missions, or enter a Git path.
2. Choose **Model for the whole team** or select a saved **Team**. Adjust **Reasoning effort** if the model supports it. Check permissions, then choose **Start task**. Saving a team is optional. Uncommitted changes are included by default. To approve the plan before execution, choose **Review first** and **Request plan**.
3. Follow progress in **Team monitor**. Review changes in **Result**, select **Accept this result**, then use the commands under **Bring the result in** to apply it to your branch.

With an empty goal, choose **Fix a bug**, **Add a feature** or **Review code**. Replace the selected text with the subject of your task. Choosing an example leaves permissions unchanged and does not start the mission.

Check the goal status, working folder, model or team name and permission mode at the top. Select any item to jump to its settings. If the bottom button reads **Enter a goal** or **Choose a working folder**, it takes you to the missing field without starting the mission.

Dropping a folder or choosing one from the list checks it immediately. Choose **Restore previous folder** to undo the selection. When retrying the same goal, review any permissions reset by the path change, even after restoring the folder.

Press `Cmd/Ctrl+Enter` in the goal field to submit. Expand **Tasks, acceptance criteria, groups and help** to break down the work or define what counts as done. Select a message with an arrow beside the start button to jump to the field that needs attention. **Back to mission overview** or Esc restores your search and filters.

## Continue a draft

In **Mission overview**, find the folder and goal under **Drafts**, then choose **Continue draft**. Choose **New AI mission** to start a separate draft in the same folder. The list stays in this window and may be lost on refresh.

For an unsent draft, choose **Discard draft** and confirm to remove just that draft. If you already sent a request, choose **Review request**. Opening it does not resend the request.

## Create a team or change models

In **Mission overview → New AI mission**, open **Compare saved teams** when you have at least two teams. Compare roles, models, effort and review settings, then select a team. Your goal and folder stay in place.

Choose **Create team** in **Mission overview**. When one verified, signed-in model can cover the required roles, the editor suggests it for the team. Leave the name blank to use the suggestion.

Choose **Use models from a saved team** to copy its primary models and reasoning effort by role. Backup models are excluded. The new team keeps its name and review setting. If review is on and the source has no reviewer, select a reviewer model before saving. **Undo** restores the previous assignments.

Both lists offer search by name, model or role when you have four or more teams. Press Enter to select a single match or use the up and down arrows to move through the results. Press Esc inside the list to close it without changing your selection.

In compact view, select **Implement** to open just the builder’s model and reasoning effort settings where supported. Select another robot to switch roles. Choose **Done editing** or press Esc in the editor to collapse it and keep your changes. **Edit all roles** shows the entire lineup. Turning off review removes the reviewer.

- **Save team and draft mission** opens the composer with the team selected. You decide when to start.
- **Save team only** returns to the overview and leaves any existing mission draft unchanged. Choose **New AI mission with this team** beside the confirmation to use it right away.

If you pressed Esc during team setup, choose **Continue team setup** to restore the name, manual model choices and review setting in the same window and connection.

Select a saved team in **New AI mission**. If it uses several models, expand the model summary. Select a role name such as **Builder · implementation** beside a model to change that role’s model and effort. Even with the same model, you can set high effort for implementation and low effort for review. Choose **Back to saved team** to see the original settings again.

To use one model for all roles, choose **Change model and effort or create a team**, then **Model for the whole team**. Choose **Undo** to restore your previous settings.

If a model error prevents mission creation, choose **Change model**. Pick another model in the composer, check the goal and repository, then start again. Changing the model does not retry automatically.

Before starting, check **Run settings** for review status and the parallel limit. The summary also shows when network access is allowed. Expand it to change these settings.

If the mission was created but failed to start, choose **Start again** to retry the same mission. Saved settings are locked during this step. If a repository change or another issue requires recreating the mission, you can edit the inputs again.

**Use for whole team** appears when a model supports all assigned roles and has one effort level selected. This applies the model and effort to this mission only. Choose **Back to saved team** to restore the original assignments.

To switch between edited teams, open **Team** and choose a team under **Edits for this mission**. Choose from **Saved teams** for the original settings. Reopening the same mission draft in this window keeps each team’s last model and effort edits. Reloading the window or changing connections clears the list. Previous edits for changed or deleted teams are hidden.

Saving a team is optional. To reuse the setup, expand **Save as a team (optional)**. Leave the name blank to use the suggestion.

After saving a team in Settings, choose **New AI mission with this team**. If the composer is open, choose **Use this team in my draft** to keep your goal and folder while switching teams. Submitted missions retain their original team for retries. If a team disappears, select a team or model to continue.

If Codex shows a warning about unverified automation, choose the model and effort first. Select **Use experimentally** only if you accept the warning. Changing effort may require a separate connection.

If a connection changes while starting a mission, check the model and effort for the listed roles before trying again. If an effort level becomes unavailable, select **Use defaults only for unavailable effort levels**. The team keeps its models and all other effort settings.

After **Search again**, a role may be empty if the app could no longer confirm sign-in or role support for a suggested model. Check sign-in and search again, or pick a model yourself. Choose **Fill roles with missing connections** to assign verified models to the empty roles.

If your saved team has backup models, review their order for each role under **Use backup models when a rate limit is reached**. Clear the checkbox to wait for the primary model instead. The choice applies only to this mission. Tasks that have already started won’t switch automatically.

You can wait for the rate limit to reset without replying. Check the expected reset time in **Team monitor**. Select **Change model** on the agent, in the **Mission overview** details, or at the agent’s desk in **AI Office**. Opening the picker does not start a run.

In AI Office, select a different model to compare it with the current assignment or the role default. For retries, the comparison uses the last failed attempt when available. Check the CLI and Effort, then choose **Assign model** or **Retry with this model**. The task keeps its role and the team keeps its default model.

If you see **Model connection disabled**, choose **Open settings** to enable and save that connection. You can also choose another model when answering a question or retrying a task. Your draft stays in place. Check the receiving model and Effort, then send or retry when ready.

When **Effort for this model** appears, use it to change the level without searching again. It lists permitted connections in the current results with matching account, cost and execution settings. If several connections share a level, choose one from the model list. The task starts only when you confirm **Retry with this model**.

The model picker shows a search field when it has five or more options. When multiple CLIs or effort levels are available, use the filters to narrow the list. For example, choose **Codex** and **Effort high** to match both settings regardless of the connection name. **Effort Default** means the connection has no explicit effort setting. Results include connections that need approval.

If a settings change hides your selected model, choose **Clear filters and show updated model**. The picker moves focus to the updated option. Review its settings and select it again to proceed.

You can search with several terms, such as `codex high`. Connection IDs distinguish saved connections with identical names and effort levels. If other effort levels match your CLI and search terms, choose **Clear effort filter** to see them. In the search field, Enter focuses the first available option. Esc clears the query, then the filters when the query is empty. After changing the search or filters, select the model again before retrying.

When you create a single-model team in Quick setup, the app reuses or creates a team that uses only the selected connection. Existing teams keep their fallback models. If the CLI no longer offers your selected effort after a rescan, choose the default or another available level.

Changing effort checks for a matching connection and creates one if needed. Your original team keeps its settings. If a connection changed while you were editing, review the updated model and effort for the listed roles and start again. Your goal stays in the draft.

Reopening the draft in the same app session restores your model and effort choices. Save a team to reuse them after a reload. **Fill roles with missing connections** replaces unavailable assignments and fills empty roles. **Undo** restores the previous models and effort levels.

If your model is missing, open **Installation and connection settings** or **Settings → AI missions → Quick setup**. Install your CLI, sign in and click **Search again**. Choose **Use experimentally** only if you understand and accept the warning.

Uncommitted changes are included by default. Clearing that option uses the current commit and requires a clean worktree. The app never commits or stashes your changes.

For OpenCode, select **Manual entry (advanced)** on its **Quick setup** card to configure and save the connection. Follow [Manual configuration](USER_GUIDE_DETAILS.md#manual-configuration) and [Saved OpenCode connections](USER_GUIDE_DETAILS.md#saved-opencode-connections).

The model list is grouped by LLM: Codex, Claude Code, GLM, MiniMax and Kimi. An LLM button on a role line assigns that LLM's first model. The app saves a model you used as a connection, but lists it only once. A connection that you named or that holds a key is listed separately.

Kimi is listed after you install the Kimi Code CLI and sign in with `kimi login`. Model names are the ones in the Kimi CLI's config (`~/.kimi-code/config.toml`). It has no verification record yet, so you must agree to **Use experimentally**. The app runs Kimi in its manual approval mode: it rejects file changes in planning and review tasks and every shell command, and approves only file edits inside the workspace in building tasks. Kimi runs some tools, such as a web fetch, without asking. So the app stops the run as soon as Kimi starts a tool other than file reading, search, editing and its to-do list (web fetch, sub-agents, MCP, scheduling and so on). Web fetch and web search pass only when the mission allows network access. The app cannot stop Kimi from reading files outside the workspace. You cannot choose a reasoning effort.

## Parallel work and orchestration

In **Mission overview**, select a card or a 3D room to see each active agent’s model and configured Effort, when available. Once the Lead takes over a failure, the failed task and any tasks waiting solely on that repair appear under **Waiting**. Select **View Lead repair plan** to open the task. When approval is needed, **Review repair plan** opens the proposal without applying it.

In **Team tasks**, use **Waiting** to find tasks assigned to the Lead for repair. **Done** shows successful tasks only. Failed, cancelled and superseded tasks remain in **All**. Plans awaiting approval appear under **Needs input**.

In **AI Office**, select a failed task or its Lead to see a green arrow between the desks. Use **View Lead repair plan** or **Failed task history** below the map to switch desks. The same links work in list view.

When the Lead takes over a failed required task, **Team monitor** lists it under **Waiting** as **Assigned to Lead for repair**. Select **View Lead repair plan** to see the plan. Open **Failed task history** on the plan card to return to the original task and its run log. When an application request arrives, select **Review repair plan** to inspect it. Opening the request does not approve it.

In **Team monitor → Mission workflow**, you can see why a task is waiting for a retry or a provider limit reset. The earliest known time appears first, alongside the number of other tasks running. Failures and approvals that need your attention take priority.

Choose **Manage run** to open the task without losing your search. Expand a stage to see the other waiting tasks. The scheduler checks eligibility again at the indicated time, so a task may start later.

In **Team tasks** and **Team monitor**, combine a task number, role, model, and reasoning effort in the search field. For example, `Codex high #3` finds task 3 if it uses Codex with high effort. While a retry is queued, search uses the next assignment. See **Attempt history** or **Last run** for the previous model. If the assignment fails to load, **Refresh model list** reloads it without restarting any work.

In **Team monitor → Team overview**, task numbers distinguish agents working in parallel in the same role. Choose **Chat** on a card to write to that agent, or open a pending question or approval request directly from the card. Choose **Show in team** in the conversation to find the agent again. If you open a card in the task list, **← Team overview** restores your search and returns you to the agent.

Select an agent in **Task flow** and check the task number next to **Show seat in AI Office**. Use that button or **AI Office** in the toolbar to open the selected seat. When you view a past attempt in **Team tasks**, the toolbar opens the same record in AI Office.

In **AI Office**, enter a query such as `#7 Codex high` to preview matching tasks, models and statuses. Typing keeps the current chat recipient. Select a result, press Enter for the next match or Shift+Enter for the previous match. Press Esc in the search field to clear the query.

Choose **Chat** for a running agent or **Write for next run** for a waiting task. Look for **Live input available** or **Next run only** in the fleet agent list and the office run details. Sending an instruction leaves a waiting task in the queue.

Select the draft count at the top of the map to open the indicated **Instruction** or **Reply**. Instructions and answers to questions have separate drafts at the same desk. Use the same button to move to the next draft. You can read and copy instructions for finished tasks. Search for `Draft` to pick a desk directly. Check the recipient again if the run or assignment changes.

In **Team overview → Check first**, use the task number and role to open a question, approval, or recovery request. The three highest-priority items appear first. Choose **Show more** to see the rest. A failed task shows how many downstream tasks are waiting. Separate requests on those tasks still appear individually.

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

When a pinned run ends, its saved log stays at the same seat. You can also open earlier runs from **Attempt history** at the seat or **CLI processes → Execution record** on the team board. These logs are read-only. Choose **View current task** to check the assigned model and send instructions.

When you enter a room from the fleet view, you can continue reading the same note in either view. Choose **Reply** in the office and return to the fleet view to continue chatting with the sender. **Back to received note** takes you to the original note and draft. Closing the chat in the office also closes it in the fleet view. Your pinned log stays in place. If the note is no longer available, choose **Jump to latest** to open the newest note for that run.

With an agent chat open, choose **Team monitor** in the fleet view or **Continue chat in Team monitor** in AI Office. The same conversation and draft open in Team chat. If you select another running agent there, the fleet view opens that conversation when you return. Your pinned log stays in place. If the run changes, select the current agent before sending.

In **AI Office**, select a seat and choose **Reply here** or **Review approval request**. You can also open a request from **Needs attention** or the top of the office. When the top button says **Team monitor**, you can review the request there and return to the original chat or run record. Opening or closing a request never sends an answer or grants approval. Reopen the same request to continue writing your reply.

Turn on **Live output** to preview a seat’s question or approval summary at the top of AI Office. Expand the list to load the remaining previews. The monitors and AI Office share this setting. Turning it off keeps tasks running and lets you open requests individually.

When a run ends with a question, check the model and Effort. If the assignment changes, the request shows the original CLI and the model that will receive your reply. If you see **Model connection disabled**, open the question to re-enable the connection or choose another model.

The seat shows when an answer, approval or denial has been saved. **Awaiting delivery** changes to **Delivered** once receipt is confirmed. Choose **Next request** to review a blocking request first. Requests with the same priority appear in arrival order.

Search for **Reply draft** in AI Office or choose **Resume reply** on the board to return to an unfinished answer. Collapsed request lists show the number of drafts. Lists and search results keep the reply text private. Drafts stay in memory until you reload or close the window.

In **Team monitor**, select **Needs a response** even when Team chat is collapsed. Blocking requests open first, with the oldest request first at each priority. A question shared by several agents counts once. Opening a request never sends a reply or grants approval.

A saved reply can still be rejected or have unconfirmed delivery. Open **Mission overview → Mission details → Check reply delivery**, select the entry, then choose the attempt number. This opens the log of the run that requested approval or the later run designated to receive the answer. If that link cannot be verified, the log stays unavailable. Replies are never resent automatically. Check the log before sending again.

Press **Esc** in the log to return to the reply, then again to return to mission details. Focus returns to the selected entry if the issue is still open. **Check reply delivery** is also available in **Team monitor** and **AI Office**.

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

In **Team monitor → Team chat**, select a working robot to message its task or contact Lead about the whole mission. Bubbles show run logs. Delivery confirms receipt. Check the result to see what changed.

Each card shows the model and any recorded Effort. **Live input available** means the current run can receive instructions. **Next run only** means the instruction waits until the next run. Sending it does not start a run. If **Run status unconfirmed** persists, choose **Resync** above the composer. Your draft stays in place.

Select the draft count and recipient at the top of Team chat to open that draft. Select it again to move to the next draft. You can read and copy drafts for finished tasks. If the agent changed, review and select the new recipient before sending.

When you enter Team monitor from the fleet or AI Office, you can resume the note you were reading. If live output is off, enable **Show received notes in this chat**. While replying, the inbox heading shows who received the original note and the composer shows who will receive your reply. Browsing other notes keeps the reply addressed to the same agent. **Back to received note** restores the original note and that recipient’s draft. Choose **Show all messages** to see the team history.

**Team chat** shows four agents by default. Agents with pending questions or approvals, new notes, delivery issues, drafts or an active conversation stay visible even when there are more than four. **Needs a response** counts each request once. Choose **Show more agents** to expand the list or **Resume draft** to keep writing to an agent.

Team chat puts robots with blocking requests first, then sorts requests of equal priority from oldest to newest. Expand **More decision requests** under a robot to open another request without switching chat recipients. If the model changed after an agent asked a question, **Requested via** identifies the original CLI and **After reply** shows the next model.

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
2. The last step depends on all the independent tasks. Edit the steps and prerequisites, check the team's role assignments and select **Request plan**. Check the Lead's proposed dependencies before approving the plan. Available resources, connection limits and pending decisions can reduce concurrency.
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
   - Select **Team missions** to compare progress across missions. Select **Needs attention** to see pending decisions, results awaiting confirmation and failed missions. Select a mission to see **Mission details**, then open **Team monitor** to manage runs. Use **Terminal agents** to return to your open terminals.
   - Open **Filters and tools** for sorting, detailed status filters and page controls. Expand **Other views** to group missions by group, status or repository.
   - Open **Retry settings** for a failed AI task and pick a saved connection. If you change the model or Effort, select **Prepare and check connection**. The original connection stays unchanged. A separate one is saved only if no connection matches. Changes saved under **Edit shared connection** apply to other tasks using that connection.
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

Select **Commands** to see command records in the current log window, including file reads, directory listings and searches. Blocked requests appear as declined. Approval alone does not count as a command. Even with **2 lines of context** on, F8 and Shift+F8 move only between command issues. If new output arrives while you are inspecting an issue, press End in the log to see the latest results with the same filter.

Use **Search visible log** to find a file name, command or exit code in the current log window. Search ignores case and works with the selected filter. Counts and F8 navigation include only matching entries, even when nearby lines are visible. Press Enter to focus the results. Esc clears the search and keeps the filter.

Select **Freeze log** during a run to search and filter the current log window while the agent keeps working and new output continues to arrive. Scrolling to the bottom keeps the log frozen. Select **Unfreeze and jump to latest** or press End in the log to see the latest output with the same search and filter.

If the connection drops, the loaded log and current search results stay on screen. When the connection returns, the log resumes automatically from the last position read for that run. A frozen view stays in place until you unfreeze it.

If the server is busy or storage is temporarily unavailable, the log keeps the current output and retries the read after one second, then after two seconds if needed. If both attempts fail, check the reported cause and retry count. **Refresh log** reads the log again without rerunning the AI task or its commands.

If the log for a run is missing, check the current run in the task details. If a section of the log is unavailable, refreshing requests it again from the last position read. If that position is invalid, refreshing reloads the available entries from the beginning.

**View new issues** counts issues that arrived after the frozen view and are still in the latest log window. If a search is active, only matches count. Select the button to unfreeze the log and highlight the first new issue in the **Issues** filter. F8 and Shift+F8 then move among all matching issues, including earlier ones.

In **Autonomous** mode, agents choose implementation details within the original requirements. If an implementation, test authoring or documentation agent reports a technical dead end with a possible alternative, the Lead uses its report to propose a replacement plan. The team can do this once per blocked run within the existing repair and cost limits. Permissions, product decisions, uncertain outcomes and final acceptance still need your input.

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

- **Quick controls** — The ☰ badge counts running and paused missions. Pause or resume a mission in the list or its header. Active runs finish when paused. To end the mission and stop its runs, choose **Stop** in the header and confirm.
- **Header**: title, state and phase, active execution time. **Mission controls ▾** has **Pause new runs**, **Resume**, **Stop mission**, **Limits for this mission…**, and **Change the team…**. While pausing or stopping, it shows how many runs are waiting for stop confirmation and **Open the first run**.
- **Decision banner**: `Decision needed N: …` with **Open**. The decision panel shows a one-line situation, the material to decide on (proposed tasks, file changes, conflicting files, affected tasks), option buttons with what each one does, and **Details**. After you answer, it moves to the next open decision and briefly shows “Answer saved”. Decisions never force a tab switch.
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

The copy folders (workspaces) made for tasks are not deleted automatically when a mission ends. They are cleaned only when you click.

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
| “The repository has no commits” | Create the first commit and retry | [Start a mission](USER_GUIDE_DETAILS.md#start-a-mission) |
| “The repository HEAD changed after the mission was created” | **Recreate from the current HEAD** | [Start a mission](USER_GUIDE_DETAILS.md#start-a-mission) |
| “Check model authentication” | Check your ChatGPT subscription with `codex login status`. The app does not load interactive shell profiles. Make sure the app and terminal share `CODEX_HOME` (default `~/.codex`). For Claude, run `claude` then `/login`. Choose **Retry after fixing the cause** | [Codex](USER_GUIDE_DETAILS.md#codex-authentication) · [Claude](USER_GUIDE_DETAILS.md#claude-authentication) authentication |
| “Waiting: required capability not verified” | Check installation (**Check now**) in settings or **Change model** | [Manual configuration](USER_GUIDE_DETAILS.md#manual-configuration) |
| “Provider rate limit · resets …” | Wait for the reset or **Change model** | [Provider limits](USER_GUIDE_DETAILS.md#when-the-provider-limits-requests) |
| “Automatic retry · after …” | Wait (at most two retries) | [Automatic retry](USER_GUIDE_DETAILS.md#waiting-for-an-automatic-retry) |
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
