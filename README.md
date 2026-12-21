<p align="center"><strong>Codex CLI</strong> is a coding agent from OpenAI that runs locally on your computer.
<p align="center">
  <img src="https://github.com/openai/codex/blob/main/.github/codex-cli-splash.png" alt="Codex CLI splash" width="80%" />
</p>
</br>
If you want Codex in your code editor (VS Code, Cursor, Windsurf), <a href="https://developers.openai.com/codex/ide">install in your IDE.</a>
</br>If you want the desktop app experience, run <code>codex app</code> or visit <a href="https://chatgpt.com/codex?app-landing-page=true">the Codex App page</a>.
</br>If you are looking for the <em>cloud-based agent</em> from OpenAI, <strong>Codex Web</strong>, go to <a href="https://chatgpt.com/codex">chatgpt.com/codex</a>.</p>

---

## Quickstart

### Installing and running Codex CLI

Run the following on Mac or Linux to install Codex CLI:

```shell
curl -fsSL https://chatgpt.com/codex/install.sh | sh
```

Run the following on Windows to install Codex CLI:

```shell
powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
```

The standalone installers download from `https://releases.openai.com/codex` by default and fall back to GitHub Releases if a metadata or asset download is unavailable. To force GitHub Releases, set `CODEX_INSTALLER_USE_RELEASES_OPENAI_COM` to `false` (`0` and `no` are also accepted):

```shell
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_INSTALLER_USE_RELEASES_OPENAI_COM=false sh
```

```powershell
$env:CODEX_INSTALLER_USE_RELEASES_OPENAI_COM='false'; irm https://chatgpt.com/codex/install.ps1 | iex
```

Codex CLI can also be installed via the following package managers:

```shell
# Install using npm
npm install -g @openai/codex
```

```shell
# Install using Homebrew
brew install --cask codex
```

Then simply run `codex` to get started.

<details>
<summary>You can also go to the <a href="https://github.com/openai/codex/releases/latest">latest GitHub Release</a> and download the appropriate binary for your platform.</summary>

Each GitHub Release contains many executables, but in practice, you likely want one of these:

- macOS
  - Apple Silicon/arm64: `codex-aarch64-apple-darwin.tar.gz`
  - x86_64 (older Mac hardware): `codex-x86_64-apple-darwin.tar.gz`
- Linux
  - x86_64: `codex-x86_64-unknown-linux-musl.tar.gz`
  - arm64: `codex-aarch64-unknown-linux-musl.tar.gz`

Each archive contains a single entry with the platform baked into the name (e.g., `codex-x86_64-unknown-linux-musl`), so you likely want to rename it to `codex` after extracting it.

</details>

### Browser command center in this fork

Run `ccx agents --web` and open the private URL printed in the terminal. From a source checkout, run `cargo run -p codex-cli --bin codex -- agents --web` in `codex-rs`. If the shared daemon is stopped, start it with `codex app-server daemon start`.

Press **Ctrl+backtick** to toggle the docked workspace terminal. You can also use the terminal icon beside the installation name, choose **Session actions → Terminal** in the main console or a session pop-out, or enter `/terminal`. By default, shells start in the directory where you launched the console and use the daemon’s configured sandbox. Press **Ctrl+Shift+backtick**, choose **+**, or enter `/terminal new` to start a fresh shell. The shortcut also works while the panel is hidden. Use the selector to return to an earlier shell and its scrollback. Terminal buttons that move focus into a shell activate when you release Enter. Holding Enter to run `/terminal`, Escape to close Find, or an arrow key to select a shell preserves its unfinished command. Keys pressed in the focused shell repeat normally.

Enter `/terminal switch` to find any shell in this tab, including standalone and retained closed terminals. When two or more shells are open or retained, **Search terminals** also appears in the dock. Search by name or program, or enter `#2` for terminal 2. Choose **All states** to filter the results to **Running** or **Closed** shells. The list updates when a shell starts or exits, including while you read its retained output. Use the arrow keys and **Enter**, or tap a result. You can also start with a query, such as `/terminal switch build`.

In the terminal switcher, choose **Read output** and tap a result to read its retained text while your current shell and Find stay in place. With the search field focused, **Shift+Enter** reads the highlighted result directly. Closing the reader returns to the same search. You can also enter `/terminal read` or `/terminal read report` from the composer.

When the docked toolbar is too narrow to show all its controls, choose **Terminal actions** (•••) to open the terminal selector and labeled actions. Press **Escape** or choose **Close terminal actions** to return to the toolbar.

Choose **New terminal here** in a saved session’s row menu to start a fresh shell in its recorded working directory. From an open conversation, use **Session actions → New terminal here** or `/terminal here`. A newly created session can open its terminal in the folder you chose before you send the first message. In a side conversation, this uses the main session’s directory. Use the terminal selector to return to earlier shells and their unfinished commands. Splitting a lone session terminal starts its companion in the same session directory.

When a shell exits or disconnects, choose **Relaunch** beside its status or in the controls on short touch screens. The fresh shell uses the same saved session’s recorded directory, or the console’s launch directory for an ordinary terminal. It takes the closed shell’s place in a split. The terminal selector keeps the closed shell and its output.

Choose **Open session** in a session terminal to read its saved conversation. In a split, select the pane you want first. The terminal stays in the dock with its input and output available. This also works from a closed shell. If the conversation is already loaded, you can return to it while disconnected. On short phones, the conversation icon in Find opens the session while you have a match selected.

Choose the terminal icon on a saved session’s row to return to the shell you last used for that session in this tab. A small square on the icon means that only closed terminals remain. You can also choose **Show session terminal** from the row menu or **Session actions**, or enter `/terminal session` in the composer. The shell keeps its current command and scrollback. If exactly one pane in a split belongs to the session, a hidden shell returns to that pane. Otherwise it returns to the focused pane. Restoring a collapsed pair uses the same layout. If all of that session’s terminals have exited, the action shows the last one you used so you can read its output or relaunch it.

Choose **Split** or enter `/terminal split` to see two terminals together. Split reuses another terminal, preferring the newest running shell. With only one terminal, it starts a second shell. Wide panels show the shells side by side. Narrow panels stack them. The terminal selector lists the pair in pane order under **Split panes**, followed by **Other terminals**. Click a pane or use the terminal selector to direct typing, Find, Copy, and the touch keys to that shell. Drag the divider between panes or focus it and use the arrow keys to adjust their sizes. Side-by-side and stacked layouts remember their divider positions independently while the console is open.

Choose **New split**, press **Ctrl+Shift+5** in the terminal, or enter `/terminal split new` to start a fresh shell beside the focused one. The new shell uses the saved session’s recorded directory, or the console’s launch directory for a standalone terminal. In a split, the focused shell keeps its pane and you can return to the previous companion in the terminal selector.

Choose **Swap panes**, press **Enter** on the divider between the terminals, or enter `/terminal swap` to reverse their order. Each shell keeps its size, and the active shell keeps its Find match and unfinished input. In single-pane view, **Swap saved split panes** updates the order used when the split returns.

Choose **Split** again or enter `/terminal single` to work in the focused shell alone. **Split** or `/terminal split` restores the pair in its original order and keeps focus on the shell you were using. Choose either terminal under **Saved split** to switch between them while keeping a single pane visible. Selecting a third terminal or starting a shell in single-pane view replaces only the focused slot. Closing a paired terminal leaves its companion open. On short screens, swipe the conversation above the dock to reach the composer controls.

Drag the separator above the terminal to resize it, or focus the separator and use the arrow keys. Opening the terminal from a session row or group heading keeps it in view as you resize the panel. Tap **Hide terminal panel** or press **Ctrl+backtick** to return to the last control you used in the session list or conversation. If the session row you used disappears, focus returns to the next remaining row in the original list order, or the previous row at the end. A folded row returns focus to its group heading. An empty list returns focus to its active filter. The search box and composer keep their text selection when you switch back from the shell.

Choose **Maximize terminal panel** or enter `/terminal maximize` in the composer to fill the console window with the active shell or split pair. **Restore terminal panel** brings back the dock at your chosen height. With the height separator focused, press **Enter** to maximize and **Enter** again to restore. Choosing a session in the switcher restores the dock. Hiding a maximized terminal keeps the dock height for the next time you open it.

While reading scrollback, choose **Latest** to return to the newest output. In a split, each pane has its own button beside its name, shown as a down arrow in narrow panes. You can catch up on one shell while typing in the other. In single-pane view, **Latest** stays in the toolbar. On short screens where Find replaces the toolbar, it appears beside the Find controls. Swipe the search buttons or use Tab to reach more actions. The search field, match count and Close button stay in view. Enter `/terminal latest` in the composer to open the active shell at its newest output.

Select output in the active terminal and choose **Add to draft** to put it after the current prompt as a Markdown code block. On narrow or short touch docks, **Add terminal selection** appears above the message field. This also works with a Find match or a closed shell. Adding output from a maximized terminal restores the dock and focuses the draft for editing. Choose **Undo added output** to restore the prompt and its previous text selection. **Redo added output** puts the block back. Ctrl+Z or ⌘Z and the standard redo shortcuts work while this is the latest edit in the same conversation.

Hiding the panel keeps its shells and scrollback. Closing a terminal, reloading the page, or losing its connection ends that shell. On Linux, the console uses the system `script` utility when available for foreground job control inside the sandbox. On touch screens, swipe down over shell output to read earlier lines and swipe up to return to the latest output. Double-tap to select a word or triple-tap to select the whole line, including text that wraps across rows. Choose **Copy terminal selection** to copy it or **Find in terminal** to search for it. With the terminal focused, **Ctrl+Shift+C** also copies the selection. Use the key row for Esc, Tab, arrows, or Ctrl+C. Tap **Ctrl** to apply it to the next character.

Choose **Paste** in the terminal toolbar or the phone’s key row to send clipboard text to the focused shell. Pasting uses the terminal application’s paste mode and clears the on-screen Ctrl key. When clipboard access is unavailable, paste into the field labeled with the shell’s name and choose **Paste**.

Choose **Read output** to open the focused terminal’s retained text. Use **Select lines**, then tap the first and last lines in either order and choose **Copy selection**. With a keyboard, move the caret and press Enter at each end. You can also select individual characters or use **Copy all**. To save a UTF-8 text file, choose **Download**, then **All output** or **Selection**. Wrapped rows form a single line. The text stays in place as the shell prints more output. Reopen it to read the latest text. This also works with closed terminals. To jump by line number, choose **Select lines** or press **Ctrl+G** or **Command+G**. Enter a line in **From** and choose **Go** to select it. Add a **Through** line to select the full range in either direction. The numbers count retained logical lines, including blank lines.

When the shell reports command boundaries with OSC 133, use **Select command** in the output reader to select a command and its output together. **Failed commands** appear first. Each command shows its reported exit code, or **No exit status** if the shell had not reported one when you opened the reader. **Copy selection** and **Download → Selection** use the selected command and its captured output.

When a shell rings while you are working elsewhere, a dot appears on the terminal icon and on its saved session’s terminal shortcut. The terminal switcher marks that shell with **Bell**. Choose **Next bell** in the terminal controls or conversation header to visit the oldest unread bell in this tab. The marked session shortcut visits the oldest one for that session. To inspect it while keeping the current split and unfinished command in place, choose **Read ringing terminal output** from the session row menu. The reader selects the line that rang while it remains in scrollback. If that line has left scrollback, the reader opens at the end of the retained output. Repeated bells from one shell share an indicator. Viewing the marked line in the focused shell or reading its bell clears it.

The folder control shows the shell’s **Starting folder** until it receives a local directory report on the normal terminal screen. It then shows the **Reported folder**. Choose the path to see and copy the full paths. In the session list, choose the folder icon beside a terminal to inspect its folders, even after the shell exits. Your current pane and Find stay in place. **Terminal folders** in a saved session’s row menu opens the most recently used running shell with folder information, or a retained closed shell. The folder details follow that shell as new reports arrive. A remote or invalid report returns the display to the starting folder. **Copy working directory** in the session menu uses the saved conversation directory.

Choose **Find** in the output reader, or press **Ctrl+F** or **Command+F**, to search the retained snapshot. A selected single-line phrase fills the search box. Search is literal and case-insensitive by default. Choose **Match case** (**Aa**) in either the output reader or the live terminal Find bar to match the exact capitalization. In the output reader, **Whole words** finds `port` in `port.rs` and skips `report` and `port_name`. Each Find bar keeps its own settings until you close it. Use the previous and next buttons, **Enter** and **Shift+Enter**, or **F3** and **Shift+F3** to cycle through matches. The counter shows the logical line, and the excerpt highlights the matching text while you type. Clear the search to return to your original selection. **Escape** closes Find and keeps the selected result ready to copy, add to a draft, or open as a file. The live terminal pane keeps its own Find query.

Choose **Download → Matching lines** to save the full lines found by the current search. The file keeps their original order and includes each line once even when it has several matches.

From a saved session’s row menu, choose **Read terminal output** to read its most recently used running shell in this tab. If all its shells have exited, the reader opens the last one with retained output. You can read and copy the text while another terminal or split stays in place.

When a conversation draft is open, select text in the output reader and choose **Add to draft**. The button shows the destination conversation. The selection is appended as a code block and the composer receives focus. Use **Undo added output** to restore the draft and its previous selection.

In the terminal pane, Ctrl+click a file path (Command+click on macOS) to open it at the printed line. You can also select a path and choose **Open file** in the terminal toolbar. On touchscreens, triple-tap a line containing a file location to select it. For a path with spaces, select its full name or click its quoted path. Terminal programs that track the mouse keep their own clicks.

Select a local path such as `src/main.rs:12` in the reader and choose **Open file** to preview it at the cited line. Absolute paths open directly. For a relative path, the reader shows an editable folder. The suggested folder comes from the last local shell directory report before the selected text, or from the terminal’s starting directory. The reader remembers your correction for that selection until you close it. Close the file preview to return to the selected output.

Select a session to see its history, follow the live reply, or send a message. A TUI attached to the same daemon and thread sees the same submitted conversation. Pin a row to keep it at the top across all groupings. Press Ctrl+K or ⌘K to switch sessions. In the composer, type `/` for commands or `$` for skills. Among matching commands, the picker prioritizes the ones you use most. It remembers the last 50 command names in this tab. While a turn is running, **Steer** sends input to that turn and **Queue** saves a follow-up in the daemon. Choose **Edit** on a queued follow-up to correct its plain text while keeping its order, attachments, and the current composer draft. Text with structured spans stays read-only. **Remove** still appends a queued message and its attachments to that session’s draft.

If another native client edits the same message after the browser checks it, the last save wins. If Codex cannot confirm your edit, check the queue before trying again.

The session list keeps its first fully visible session in place after a refresh or reconnect. If you searched saved titles, the console restores the result pages you opened. If a session has left the list, a neighboring session can take its place. Scrolling or typing takes over immediately. After a host-requested page replacement, recovery depends on the browser identifying the tab it replaced.

When you return to a saved conversation from the session list, Find a session, or browser Back, this tab remembers where you were reading. Scroll down to continue with the following turns. For long histories, **Continue to saved position** loads another batch of earlier turns. **Latest** takes you to the newest reply.

Choose **New session** to use the launch directory, type a path, pick a recent directory, or choose **Browse folders** to see directories on the session host. Open a folder to see its children. Use the up arrow to visit its parent, or choose the current path above the filter to jump directly to any parent folder, including the filesystem root. Returning to a parent you already browsed restores its filter and scroll position and focuses the folder you left if it is still listed. **Launch directory** returns to the starting location. **Use this directory** fills the working-directory field. The same picker is available when continuing a session in another directory and when filtering the session list. To start another session in the same checkout, open a row’s **•••** menu and choose **New session here…**. Under **Advanced options**, choose **Reasoning summaries** to override the configured default for that session. Supported models accept **Auto**, **Concise**, **Detailed**, or **None**.

In **Browse folders**, press **Down Arrow** from the filter to focus the first match. **Page Down** and **Page Up** move focus one screen of folders. **Home** and **End** jump to the first and last matching folders. Large listings also have **First** and **Last** buttons. Press **Enter** to open the focused folder.

Press **Enter** in **Filter folders** to open the only match or a folder whose name matches the text. The picker prefers the exact spelling. Case and equivalent Unicode spellings also match, so `STRASSE` finds `Straße`. If several names match and the typed spelling does not identify one, Enter focuses a matching row so you can choose. **Use this directory** confirms the current folder.

Use the **Back** and **Forward** arrows in **Choose a directory** to revisit folders with their filter and scroll position. **Alt+Left** and **Alt+Right** do the same. Each visit reads the folder again from the session host. The up arrow goes to the current folder’s filesystem parent. Closing the picker clears its history.

Choose **Go to…** in the folder picker to enter an absolute path or a path relative to the displayed folder. **Ctrl+Shift+G** or **Command+Shift+G** opens the same field. **Go** checks the path on the session host and opens the folder. Canceling or correcting an unavailable path keeps the previous listing. Choose **Use this directory** when you are ready to fill the working-directory field.

When choosing a recent directory, press **Down** from the input to focus the first match. **Home** and **End** move to the first and last matches. **Page Up** and **Page Down** move through a long list a screen at a time. Press **Enter** to choose the focused path.

To keep a conversation when changing directories, open an idle primary session and choose **Session actions → Continue in another directory…**, or enter `/cd` followed by a path. Choose **Review directory** to see the resolved path and the permissions Codex will use there. If the destination needs a trust decision, **Trust directory** shows the resulting permissions before you choose **Create session**.

The new session opens in the same tab with its own working directory and a copy of the saved conversation. An empty source starts a fresh session. Your original session, its draft, and other tabs stay where they were. If the connection drops during creation, reopen **Continue in another directory…** in the source session to check the request.

You can write your next reply while the daemon confirms a submission, including a prompt sent with `/plan`, `/review`, `/side`, or `/btw`. A rejected message returns to its original draft. If the connection drops before confirmation, check the conversation or queue, then open **Unconfirmed drafts** to restore or dismiss the message. After a reload, the recovery entry names any images to reattach. If the browser cannot save a recovery copy, the original prompt stays in the editor and shows **Sending…** until the request finishes.

If the connection drops while removing a queued message, the browser checks that session’s queue when you reopen it or reconnect. A message still in the queue stays there. If it has disappeared, **Add to draft** lets you recover the captured message for editing. If the queue is unavailable, you can copy the text or retry the check.

Opening a session loads its latest turn first. You can reply or steer as soon as the daemon confirms the attachment while earlier turns fill in above it. Bookmark the conversation URL to open it directly.

Choose **Failed** in the session list to see sessions whose latest turn failed, including those currently showing **Error**. Search for text shown under **Failure reason** in the list or in **Find a session**. Starting a retry removes the previous failure from the filter and search results.

Spawned agents appear under the session that created them. Choose the agent count below a session to expand its branch. The summary counts direct children that need input or approval, failed, were interrupted, stopped, or became unavailable. Expanded rows show the affected agent’s outcome alongside its session status. You can search the session list for **Interrupted** to find those agents. Each branch starts collapsed, including nested agents. Directory, color and status filters keep matching parents folded or expanded as you left them. If only a child matches, its parent opens to show it. From a session row, press **Right Arrow** to expand its branch and again to focus its first child. **Left Arrow** collapses an open branch or moves from a child to its parent’s agent count. Searching for an agent reveals the matching branch. For inactive read-only agents with older saved histories, the browser receives the prompt, replies and turn status for its catalog preview. Opening the conversation loads its tool output.

When a filter shows part of an agent family, its completion count still covers all known direct children. The branch also shows how many children appear in the results, including children with a matching descendant. Issue counts cover those children.

When an agent’s background terminal rings, its ancestor branches show how many agents have unread terminal bells. The tree stays folded. Expand the marked branches and choose the ringing terminal on the agent’s row to read it. The count covers agents you can reach through that branch in the current view.

Choose the terminal icon beside an agent count to open the oldest unread bell in that branch. The icon’s label names the agent. You can read the shell’s output with the branch folded, including after the shell has exited.

If two visible shortcuts have the same label, their tooltips and accessible names include the parent sessions’ working directories. A session ID distinguishes parents that share a directory or have no recorded directory.

If a text search matches a parent session alone, expand **Browse child agents** under its row to see its family. Nested branches start collapsed. The query and match count stay in place, and directory, color and status filters still apply.

Choose **Group sessions → Collapse agent branches** to fold the agent families in the current view. This also folds nested branches you opened earlier, including those beneath a closed parent. Your search, filters and catalog group headings stay in place.

From a session row or an agent branch, press **Shift+Left** to fold the list and focus its top-level session. When the toolbar has scrolled offscreen, **Fold agents** beside **Filters** folds the branches and keeps a nearby family in view.

The session list shows **Last active**. Hover over a time to see the exact local date and time. **New session** lists recent directories by the last activity in each one.

With its search field empty, **Find a session** stays in sync with the session list across windows. A session stays selected when it moves or changes name. If you archive it, the picker selects the next session from the previous order, or the preceding one at the end.

In the picker, **Page Down** and **Page Up** move the highlight one visible page through the loaded results. Press **Enter** to choose the highlighted result.

If the session list fails to load, choose **Retry loading sessions** in the picker to retry the same page. You can still browse previously loaded sessions while the daemon reconnects.

When a managed web update is waiting, each tab shows what is keeping it connected. A running turn can still receive approvals. If a dialog is open, finish your work and close it. The tab requests another update check when its work settles. Each open tab confirms its work is ready before the web server restarts.

In a popped-out conversation or saved side chat, open **Session actions** (•••) and choose **Preferences**. A dot on **Preferences**, or on **Session actions** in a popped-out window, means a different web console version is available. Choose **Reload for update** when you’re ready. Reload keeps saved message drafts. If a message is still sending or an unsaved answer or attachment would be lost, the console explains what to do before reloading.

If the host restarts while you’re editing Preferences, the same tab can reopen your edits after verifying your account. If you already chose **Save**, the editor checks the host’s settings before offering another save. When the account check fails, **Retry account check** lets you return to your edits under the original account. If the browser could not identify the original account, **Discard edits** lets you start again.

After a brief disconnect, the console can restore an unfinished answer when it verifies the same account and question. **Review saved answers** lets you copy an answer that needs manual re-entry.

If the host needs to reload a tab to reconnect, **Review unsaved work** lets you copy an unfinished answer or save an image that exists only in that tab. Choose **Keep this tab open** to return to it later, or **Discard and reconnect** when you have what you need. If delivery was unconfirmed, check the conversation before sending the message again.

If the session host reports that it cannot list a shared pinned section, the catalog still opens. With a confirmed ChatGPT account and workspace, choose **Pin on this device** to keep a session in this browser. The browser stores the ordered session IDs for that installation, account, and workspace. When shared pinning becomes available, shared pins appear first and device pins keep their own order. Use **Unpin on this device** to remove a device-only pin.

Drag a filled pin up or down to reorder **Pinned**. Release at the line above or below another pinned session. You can also focus the pin and press **Alt+Up** or **Alt+Down**, or choose **Move up in Pinned** or **Move down in Pinned** from the row’s **•••** menu. To move farther in one step, choose **Move to top of Pinned** or **Move to bottom of Pinned** from the row menu. Choose **Move before session…** to find a destination by name, directory, or ID. The numbers show its position in the full pinned list. These destinations use the full pinned list even when a filter hides other sessions. A click or tap on the pin still unpins it. The shared daemon saves the order.

Use `/side` or its alias `/btw` to ask a question with the main conversation as background. For example, `/btw What does the retry limit count?` sends the question to the side chat while the main turn continues. The side transcript begins with its own messages. **Back to main** returns to your original conversation and draft. Reopening the same temporary side chat in this tab also restores your reading position while the connection stays open.

Select **Side chats** in the conversation header to start a chat or reopen one. With multiple saved side chats, filter by name, the first prompt shown for an unnamed chat, or an ID. Matching names show their IDs. Press **Enter** to open a sole match. An accent-colored button with a dot means this session has side conversations you can reopen. Bare `/side` reopens an existing side when available. **Ctrl+/** switches between a side and its parent. When the daemon supports saved side chats for the parent, you can reopen them after a reload or from a TUI using the same daemon. For parents that support only temporary chats, an inline question reuses the current temporary chat, which lasts for this browser connection.

To archive a saved side conversation, right-click its name in **Side chats** or use its **⋯** button, then choose **Archive** and confirm the chat’s name. **Shift+F10** opens the same menu from the keyboard. The chat leaves the list, and browser tabs viewing it return to the parent. Temporary side chats last for the connection and have no archive entry.

Expand **Queued** and use the arrows beside a follow-up to move it earlier or later. If a temporary side is busy, a queued follow-up runs there after its active turn finishes, even if you switch to the main thread. If the connection closes before delivery is confirmed, **Unconfirmed side drafts** lets you review the message and put it in a side composer to send yourself.

Open a session row’s **⋯** menu and choose **Copy working directory** to copy its full path. Choose **Filter to this directory** to see other sessions in the same checkout. Your search, status, and color filters still apply. A session you found by saved title or ID stays visible, even when it is older than the directory’s first page. To choose another directory, use the folder button beside the search field. Pick a recent directory or enter its full path and choose **Filter**. In this picker and **New session**, turn on **Full paths** to read long directory names before choosing one. On supported hosts the directory filter finds older sessions before you load them in the main list. The filter picker puts the last eight directories you used with matching sessions first in this tab. Clearing the filter keeps those choices. After a reload or reconnect, the picker restores directories it can verify for the current account. Status counts, **Decision inbox**, and **New session** use the selected directory. Select the path below the search field to show all directories. The activity buttons in the top bar cover every directory.

When Codex records a Git branch, the session list and **Find a session** show it so you can distinguish sessions with the same title and working directory. You can also search for the branch name. Open a session row’s **⋯** menu and choose **Copy Git branch** to copy its full recorded name. You can also find it in **Session status → Details → Recorded Git branch**.

Choose **Find sessions on this branch** in the row’s menu to browse sessions with that exact recorded branch across directories. Type a phrase to search saved messages, or choose **Archived** to browse the archive on the same branch.

Choose **Group sessions → By Git branch** to see sessions with the same recorded branch name across directories. Pinned sessions stay at the top. Sessions without a recorded branch appear together at the end.

When the list has multiple groups, choose **Jump to group…** in **Group sessions**, or use **Groups** beside **Filters** while scrolled down. With focus in the list, **Alt+G** opens the same picker. Type part of a name or directory and choose a group to focus its heading. Jumping keeps your filters, selection, and expanded groups in place. Choose **Group sessions → Collapse all groups** or **Expand all groups** to change every displayed group, including Pinned.

In the session list, click a group heading to collapse or expand it. Its count shows how many loaded sessions match your filter. Searching opens matching groups so you can find a session in a collapsed group. Clearing the search restores your layout. Reloading this tab also restores its directory, status filter, search, grouping and collapsed groups. A fresh tab opens the full session list.

Choose **Group sessions → Newest created** to browse by start time. Pinned sessions keep their order, and the time column shows when each session was created. **By recency** restores last-activity order.

Choose **By day** to group loaded sessions by the local date they were last active. Pinned sessions stay at the top. Use **Jump to group…** and enter a date or **Yesterday** to go straight to that day.

To reuse a combination of status, color, and working directory, choose **Saved views** beside **Sessions**, enter a name, and choose **Save view**. On a narrow screen, look for the bookmark icon. Use **Filter saved views** to find a view by name, status, color, or working directory. With a saved view focused, press `/` to filter and **Enter** to apply the first match. Choose a saved name to apply its filters and clear the search box. Your grouping stays in place. When you reopen the picker, it scrolls to the matching view before moving keyboard focus there. If several names match, it prefers the one you last applied in this tab. A saved **Drafts** view also remembers **With attachments**. Choose the pencil beside a saved view, or focus its name and press **F2**, to rename it without applying its filters. The trash button removes a saved view.

Views are available across browsers connected to the same Codex home. ChatGPT logins have separate views for each user and workspace. API-key logins share the home’s API-key views. External providers use the provider identity reported by the daemon.

Choose **Preview session** in a row’s **⋯** menu, or press **P** with the row focused, to read the list’s latest prompt and reply excerpts without opening the conversation or marking it as read. The preview shows the session’s current status and last activity time. Activity before today includes the local date. If the working directory is too long to fit, select its shortened name to see the full path or copy it. In the **Drafts** list, **Unsent draft** shows this tab’s full draft text and attachment names above the latest sent exchange. When you search another session list, the preview shows matching draft text and matching attachment names. Choose **Mark as read** or **Mark as unread** to change its read state. In the Unread list, marking a session as read advances to the next remaining preview. An ellipsis at the end of a prompt or reply marks a shortened excerpt. **Previous** and **Next** browse the sessions visible when you opened the preview, and the position below **Session preview** shows where you are. Choose **Open session** to read the full conversation. To keep browsing the preview, choose **Open in new tab** beside **Close**, or Ctrl-click, ⌘-click, or middle-click **Open session**.

With a session row or group heading focused, **Page Up** and **Page Down** move through the list one screen at a time. From the last loaded entry, press **Down** or **Page Down** to focus **Load more** or **Retry** when available. Press **Enter** to activate it, or **Up** to return to the list. Press **Left Arrow** on a session to focus its group heading, then press it again to collapse the group. **Right Arrow** expands a group or moves to its first session. **End** focuses the last visible entry. **Home** takes you back to the filters. From a session row, **Shift+Home** or **Shift+End** selects a range through the first or last session in the expanded groups. Hold **⌘** or **Ctrl** as well to add that range to your selection.

Choose **By color** to group sessions by their assigned color. Pinned sessions keep their order at the top. Sessions without a color appear together at the end. Search and status filters work within this view.

Choose **By project** to see sessions under their project names, even when two projects share a directory. You can search loaded sessions by project name in the list or in **Find a session**, including pinned sessions. Sessions without a project or an available name show their directory.

Choose **Browse project sessions** from a session’s **⋯** menu or the search button beside a project heading. The picker shows that project’s sessions across working directories. Search saved titles and previews using their original capitalization. Choose **Load more sessions** for older results or press **Enter** to open the highlighted session.

To start a session in that project, choose **+ New session** in the picker. The form shows the destination project. Enter a working directory or leave it blank to use the launch directory.

Press `/` to search the list. Choose **Clear search** in the search box or press **Escape** to clear the text and keep your current filters. Matching text is highlighted, including matches later in the latest prompt or reply. Search loaded sessions in the list or in **Find a session** by Git branch, model, provider, or visible status, such as **Approval** or **Needs input**. A label beside the highlight shows which field matched. Press **Enter** to open the first visible match, or use the arrow keys to choose one. If every match is in a collapsed group, **Arrow Down** focuses the first matching group and **Arrow Up** focuses the last. Press **Enter** in the search box to expand the first group and focus its first match. **Search all sessions** carries the same query into saved conversations. In **Find a session**, matching titles come first, followed by matches in other fields and conversation text. Within each group, the most recently active session comes first. Select **Relevance** to switch to **Created**, then **Last active**. Choose **More matches** to include and rank the next page. Returning to the list restores focus to the session row when it is still visible.

After archiving from the session list, choose **Undo archive** to restore the sessions Codex confirmed and keep reading your current conversation. If some archives fail, you can undo the successful ones directly from the results dialog. This action is available in the same tab and connection until you dismiss it or start another archive. Restoring a session also restores its spawned sessions, including children archived earlier.

Open **Find a session → Archived** to search archived sessions by title, directory, Git branch, model, or provider. You can also paste a full session ID. Archived results show the local date and time they were last active. Select **Last active** to sort by **Created** and show creation times. **Search more archived sessions** checks the next pages in that order.

Choose **Preview** beside a session to read its saved prompts and replies while it stays archived. The most recent turns appear first. **Load older turns** adds the preceding conversation. Choose **Export conversation** to copy or download the full saved history as Markdown and keep your place in the archive. Choose **Restore and open** to resume that session, or **Close** or **Escape** to return to the same result. When searching session details, use the arrow keys to highlight a session and Tab to reach **Preview**. Selecting the session itself or pressing Enter in the search field restores and opens it.

To find a conversation by something you or Codex wrote, enter a phrase and choose **Search saved messages**. Each matching session shows a message excerpt. Click a result or select it with the arrow keys and press Enter to open its first matching passage. Use **Previous match** and **Next match** to read other occurrences while the session stays archived. If a passage changes or a later page fails to load, choose **Search again** to rerun the same query from the first match. **Browse turns** opens the newest turns, and **Back to matches** returns to the selected passage. Older daemons open the newest turns directly. In the result list, **More matches** searches the next page of sessions. Choose **Restore** to reopen a session, or **Session details** to return to title and directory matches for the same phrase.

When a loaded session matches only on text in its latest prompt or reply, **Find a session** shows the passage above the directory and labels it **Latest prompt** or **Latest reply**. Choose **Find matches** beside the result to search that conversation with the same words. While offline, you can search the loaded turns of the conversation already open.

When a saved conversation matches, **Find a session** highlights the matching words in the excerpt. Hover over the highlight to read the full excerpt. Choose **Find matches** to see the matching messages. If the words may appear only in a Markdown link destination, choose **Check messages**. The finder checks before switching conversations. A miss keeps your current conversation, draft, and selected result in place. If the server needs to open the session to check, the action reads **Open and search**.

Paste a full session ID and choose **Find by ID** to find an older session. Your filters still apply. The session marked **Exact ID** appears first. In the session switcher, conversations that mention the ID appear below it. Older daemons support ID matching for sessions already loaded in the list.

Paste a link from **Copy session link** into the list and choose **Find linked session** or **Find linked side chat**. The result shows the destination and, for a side chat, its parent session. Open the result with a click, tap, or **Enter**. Middle-click the result to open it in a new tab after the host verifies the link. Paste a list from **Copy session links** or **Copy links as Markdown** and choose **Find linked sessions** to pick a conversation. The session switcher accepts the same links. Paste a recorded diff link from **Copy link** or **Pop out**, find its session, and choose **Open recorded diff**. The diff opens in a new tab with its file and selected lines.

**Search titles** finds older sessions across working directories by saved title or preview. Select a directory to narrow the search. Use the same capitalization as the saved text. Choose **More title matches** above the results or **Load more title matches** below them to load the next page and focus its first new match. Press **Enter** to open it. If the host finds no saved titles or does not support title search, **Load more sessions** checks the next ordinary page against the same query. Typing searches locally. With no visible matches, **Enter** opens full-text search from the default list or searches titles in the selected directory. In **Drafts**, only the search button sends your query to the daemon.

With a directory selected, choose **Search messages** to find text in its saved prompts and replies. The dialog shows the directory and an excerpt from each matching conversation. Choose a result to open it, or **Find matches** to jump to the text in that conversation.

In the session finder, choose **Dates** and select **Last updated** or **Created**. The start date includes the selected UTC day. The end date stops at the start of that day. Switching the date field keeps the selected dates. You can browse the filtered list, search its messages, or switch to **Archived** with the same dates. **Clear dates** removes both bounds.

Choose **Archived** in that dialog to search the same directory’s archived conversations. Select a message match to preview it, or choose **Session details** to browse by title and other saved fields. Turn **Archived** off to search active conversations again.

Choose **Terminals** in the session list, or under **More** on a phone, to find sessions with a shell or retained terminal output in this tab. Each session appears once. The filter looks up older owners and respects your directory, color and search filters. A **+** beside the count means older sessions may also match. Use a row’s terminal icon to return to its shell. A saved **Terminals** view uses the terminals in the tab where you open it.

If a session owns several shells, choose its terminal count to list them. Choose a name to show that exact shell or **Read** to open its retained output. Press **Escape** inside the expanded list to fold it. Other session views offer **Browse session terminals** in the row menu. When searching for a terminal name, matching shells stay visible and you can expand the others. Use the pencil beside a shell, or press **F2** while one of its actions has focus, to rename it directly, including after it exits. When a session has one shell, choose **Rename terminal** in its row menu. Clear the field and save to return to the current program title or default name. Renaming leaves the active split, Find query and shell input in place.

Choose **Show both terminals in a split** to see its two shells together. If it owns three or more, use **Choose terminals for a split** and select the first and second panes by terminal number and name. These actions also appear in the session’s row menu and include retained closed terminals. An included active shell keeps its Find match. When opening a different pair, the first running shell receives focus.

With **Terminals** selected, type a terminal name or program title in the session search. Enter `#2` to find terminal 2 and its owning session. Press **Enter** to show that shell or **Shift+Enter** to read its output while keeping your current pane in place. Each matching shell appears under its conversation, including closed shells. Choose its name to show that shell, or choose **Read** to inspect its output while keeping the current split, Find query and unfinished command in place. A renamed shell also matches its current program title. Terminal names are matched locally in the tab that owns them.

Choose **Ringing** in the session list, or under **More** on a phone, to see sessions with unread terminal bells. Each session lists the names of its ringing shells. Choose a name to jump to that bell, or **Read** to inspect the marked line and keep your split in place. The session’s terminal shortcut visits its oldest unread bell. Reading one mark leaves the others in the list. You can narrow the results by terminal name or program title, or enter an exact terminal number such as `#2` to find its unread bell. A saved **Ringing** view uses the unread bells in the tab where you open it.

Choose **Unread** to see sessions with unread results across all statuses, including pinned sessions. On a narrow phone, choose **More → Unread**. Choose **Find older unread** to page through saved read receipts until more unread sessions appear. **Find more unread** continues from the same place. Reading a result in the browser or TUI updates the count.

In the mobile session list, a dot shows the connection is healthy when **Connected** would crowd the header. If the connection drops, the header spells out **Reconnecting**. On narrow phones, the session title gets its own line. On desktop and mobile, **More** contains the status filters and counts that do not fit in the row. In the session switcher, **Open here** marks the current conversation and **Previous session** returns to the last conversation you opened in this tab.

Idle and saved sessions show **Last turn failed** above the last interaction when their most recent turn failed. **Preview session** shows the failure reason when available. Open the conversation to read a longer message in full.

Sessions waiting for you have a tinted row and a solid status badge. **Needs input** marks an unanswered question, including one Codex asked while continuing its work. **Approval** marks a decision about a command, file change, or permission. The **Needs you** filter brings these sessions together.

An amber diamond on the main console’s terminal tab icon means that a loaded session needs attention. Session, diff, and file pop-outs keep the plain terminal icon.

Choose **Needs you → Decision inbox** to review requests across the loaded sessions. Questions and approvals appear under **Decisions**. Errors have their own section. Select a session to open its current request. If several requests are pending, use **Pending decisions** to choose a question or approval by name. **Next decision** moves only when you choose it. Closing the inbox returns to the catalog or conversation you were using. Generic MCP requests that ask you to visit a website show the server's message and the HTTPS destination. Open the link, finish on the site, and choose **Mark complete**, or choose **Decline** or **Cancel**. Opening the page sends no decision.

Choose **Check older sessions** in Needs you or the decision inbox to look for unanswered questions in saved sessions. The check follows your directory and color filters. In the inbox opened from the top-bar activity count, **Check older sessions** covers all directories. The count updates as recorded decisions are found. **Stop checking** pauses the search. **Continue checking** or **Retry check** resumes it.

Enter `/mcp` or choose **Session actions → MCP tools** to inspect the servers reported for the open session. Expand a server to see its authentication status, tool names and descriptions. Filter the loaded pages by server, environment, or tool name. **Load more servers** reads the next page, and **Refresh** checks the inventory again.

When an MCP server asks for form input, the conversation and decision inbox show the server name, required fields, and available choices. When several requests are pending, the picker shows the environment beside each server that supplies one. Enter numbers directly, including long integer IDs, then choose **Submit**. **Decline** and **Cancel** discard the form values.

While the inbox is open, you can leave a partially answered question or form to review another session. Returning to the pending request restores your edits. A question with several pages also remembers your place. A secret answer must be entered again when you return. Closing the inbox or disconnecting clears these temporary answers.

When Codex proposes a settings change, the form shows the current and proposed values. Edit the reasoning effort or subagent limit offered by the session, choose **Apply for this session** or **Keep current settings**, and select **Submit**. **Apply and save as defaults** is available when the daemon can save preferences.

A dot beside a session title means the daemon has an unread result. Viewing the end of the latest result in a focused conversation marks it read for the browser and TUI. From the session list, choose **Mark as read** to clear the dot or **Mark as unread** to flag a conversation to revisit. These actions are available when the daemon supplies a read receipt for the session. The **Unread** filter reflects changes from other windows and the TUI.

Choose **Open at first unread** from a session’s menu to resume at the first unread turn. Inside a conversation, choose **Session actions (…) → Turn outline** to jump between loaded turns. While offline or in a temporary side conversation, open **Search this conversation → Turn outline** to browse its loaded history. Use **Search this conversation** to find your prompts and Codex replies and jump to a match. Reopen search to return to that occurrence, or type to replace the selected query. If the conversation changed, search starts again with the same words and author. On supported daemons, search includes earlier saved turns in both paginated and legacy sessions. Opening a match takes you to its occurrence, including when several attempts share a turn ID. If a saved excerpt changes before you open it, choose **Search again** to refresh the same words and author. If a later page fails to load, you can still open earlier matches or choose **Retry more matches** to request that page again. While offline, in a temporary conversation, or on a daemon without saved-message search, you can search the turns already loaded.

In **Turn outline**, choose an **Outcome** to show failed, interrupted, completed or in-progress turns. Use **Find earlier turns** to continue through older history. You can combine the outcome with prompt text or a displayed date. Opening a result and returning to the outline restores the outcome and search text.

Messages and the turn outline show the local date beside the time for any day other than today. Dates outside the current year include the year. You can search the outline by the date or time shown.

While a turn is active, the line above the composer shows **Working**, **Waiting for approval**, or **Waiting for your input**. The session list, conversation header and footer share a bright **Working** badge. Its dot pulses slowly, or stays steady when your device requests reduced motion. When recent tool activity is available, the catalog row names the current operation and shows how long the turn has been running. A waiting question or approval takes precedence. In a parent conversation, expand the child-agent count to see individual names and outcomes. In the main window, select a child’s name to open its session.

In the desktop split view, drag the divider to resize the session list. Releasing it saves the width on the host. Double-click the divider to restore the automatic width. With the divider focused, use the left and right arrow keys to resize or Enter to reset. Press Escape to cancel a drag.

Choose **Maximize conversation** in the desktop conversation toolbar to hide the session list and context panel. **Restore conversation layout** brings them back at the previous list width. Your draft and reading position stay in the open conversation.

When the app server reports a response wait, the open conversation, its session row, and the session finder show **Waiting for a response**. The session stays in **Working**. In the main console, choose **Session actions → Working sessions** to browse active sessions while keeping the conversation attached. Search for **response** to find its waiting row. Returning to the full session list detaches from the turn, and the row follows the daemon’s general activity status.

On a wide desktop, **Working** and **Needs you** open a searchable list of the matching loaded sessions. The counts and results update as sessions change state. **Find a session** searches across sessions. To find a child agent, enter its reported path, such as `/root/research`, or an outcome such as **Completed**, **Interrupted**, or **Stopped**. The finder shows the agent’s path and parent session even when several agents share a title. If the parent has no available title or several parents in the results share a title, the finder shows the parent session ID. The result highlights the match and keeps the agent’s current session status visible. To hide the activity counts, turn off **Session activity** under **Preferences → Header → Desktop**.

When the conversation has room, the side panel shows the current turn’s reported plan and the files from the most recent loaded turn with edits. Select a filename to preview its current contents or the diff button next to it to review that turn’s edits. The **Files** shortcut beside the draft inserts a workspace path at the cursor. In a writable main session, the adjacent model button opens the model and effort picker.

On desktop, select **Pop out** in the conversation header to open that session in its own browser window. Messages, approvals, and diffs stay in sync with the shared daemon. The pop-out stays on that session when you switch conversations in the main window or reload it. Each window keeps its own unsent draft.

Choose **Fork through this turn** beside a completed turn to start a new session that includes its answer. To revisit the conversation a saved fork came from, open the fork in the main window and choose **Session actions → Open source session**. Browser Back returns to the fork and its draft.

If the provider reports `conversation_blocked`, choose **Review history and recover…** on the failed turn, or **Review history** in the error notice. You can also open **Session actions → Review recovery points…** after dismissing the error. Type to filter the loaded prompts, replies, tool activity or turn IDs. **Search earlier turns** reads saved history until it finds more matching turns or reaches the beginning. **Stop search** pauses the search. Search again with the same text to continue. With the field empty, **Load earlier turns** adds one page to the conversation. **Reported here** marks the turn that received the error. The provider may supply a field or an explanation. Choose the first turn to exclude. You can scroll through its contents with the recovery actions in view. Enter in the search field keeps the review open. **Fork before this turn** opens a new session with the earlier history. **Roll back before this turn…** asks for confirmation before removing that turn and everything after it from the original session. Workspace files keep their current contents.

Choose **Find child agents** in a saved session’s row menu or **Session actions** to see the agents it started, including agents from older turns. Open a result to read its conversation, or choose **Load more child agents** for another page.

When a spawned agent’s row records its parent, choose **Open parent session** from the row menu. The console checks the current account’s session list before opening the parent. From the agent’s conversation, choose **Session actions → Open parent session**. Read-only agents also have an **Open parent** button beside the composer. Browser Back returns to the agent or list you were reading.

Choose the chain-link button in a turn recap to **Copy link to this turn**. For a running turn, look beside its opening prompt. Opening the link takes you to that exchange in its main session or saved side conversation. When you follow a link within the same conversation, browser Back returns to the message you were reading, even after you resize the window or rotate your phone. You can also paste the link in **Search sessions** or **Find a session**.

To rewind an idle saved conversation, open its **⋯** menu and choose **Roll back session…**, or use the history icon on a turn’s opening prompt. Pick the first prompt you want to remove and confirm. The same session keeps all earlier turns. Workspace files keep their current contents. To edit the removed prompt, choose **Append this prompt to my draft** before confirming. This copies the prompt text into the composer for you to review and send.

The session list marks unsent replies with **Draft**. Select **Drafts** (under **More** when space is limited) to see the first line of each unsent reply and the name of its first attachment. A **+N** beside the filename counts additional attachments. In **Recent**, the drafts you edited most recently in this tab appear directly below pinned sessions. Choose **With attachments** to list only drafts that have files, then search within those results by filename or draft text. Press Enter on a draft row or a matching search result in **Drafts** to continue typing at the end of your saved reply. On a phone, open the row’s **⋯** menu and tap **Edit draft**. On supported hosts, the list checks older sessions by ID. A **+** beside the draft count means older sessions may contain more matches. **Search sessions** matches the text and attachment names of unsent drafts in loaded sessions. Typing draft text or a filename filters this tab locally. The side chat picker marks drafts beside their conversation names. After removing an attachment, choose **Undo removal** in that draft to put it back in its original position. Cmd+Z or Ctrl+Z also works immediately after removal. Reloading the tab restores draft text and attachments that fit in tab storage. Larger images stay available while the tab is open. After a reload, choose **Reattach** beside a missing image to replace it, or remove it before sending.

Open **Preferences → Theme** to preview a theme. **GitHub** is the default for new installs. **Aurora** pairs violet, cyan, and rose accents with a cool ivory canvas in light mode and deep indigo in dark mode. **Codex TUI** gives the transcript a monospace face and marks replies with a thin teal line. **GitHub Dimmed** uses a softer dark background, **GitHub High Contrast** emphasizes text and borders, and **Catppuccin** pairs Latte with Mocha. **Bright** and **Classic** keep the original green palettes.

Three more themes use Aurora’s message highlights. **Ember** pairs coral prompts with sky-blue replies on sandstone or dark umber. **Lagoon** pairs mango prompts with turquoise replies on seafoam or deep ocean blue. **Velvet** pairs lilac prompts with gold replies on blush or dark plum.

Choose **Nord** for cool grays and frost blue, **Solarized** for warm paper in light mode and deep blue in dark mode, or **Tokyo Night** for its Day and Night colors.

Each theme follows your device’s light or dark mode unless you choose **Light** or **Dark** under **Color scheme**. **Save** applies your choices to every connected browser and stores them in `$CODEX_HOME/agents-web-preferences.json`. **Cancel** discards the preview.

The header shows the percentage remaining in each 5-hour or weekly Codex limit that the daemon reports. Select the percentages to see the reset times in your local time zone. Under **Preferences → Header**, choose which limits and session details to show on **Desktop** and **Mobile**. Both layouts are saved on the host.

When the provider reports spending, select **Spend** in the session list or conversation header to see the exact amount used, the cap, and the reset time. An uncapped account shows **Unlimited**. The console shows **Cap reached** when the provider reports it. You can hide **Account spend** separately on desktop and mobile. The figures are also available in **Session status → Overview**.

On Linux, **Host resources** shows CPU use, RAM use, network receive and send rates, and space used on each selected disk volume. The header charts cover the past minute. Select them, or tap the activity icon on a phone, for the full three-minute history and each volume’s read and write rates. Rates are shown in bytes per second. A dash or a break in a chart means the reading was unavailable.

Choose **Host resources → Top processes** to rank up to 20 processes by CPU use, resident memory, network activity, or disk I/O across volumes. Filter by process name or PID before ranking. On a wide screen, select a metric’s column heading to rank by it. On a phone, use **Rank by** to change the displayed metric. CPU use of 100% represents one logical core. Network rates measure TCP traffic attributable to a process across samples. **≥** marks a lower bound when its connections change. A dash means the rate is unavailable. The process table samples on demand about every three seconds. Choose **Pause updates** to hold the current rankings and sample time while you copy a PID. **Resume updates** requests a fresh sample with the same rank and filter. Select a process name to see CPU, resident memory, TCP and disk readings from that sample while keeping your current ranking.

Choose mounts in **Preferences → Header → Disk volumes**. A new installation starts with `/`. You can show or hide **Host resources** separately on desktop and mobile. Both use the same volume selection. The web service samples host counters every three seconds, including while browsers are closed. A tab requests readings while its resource header, detailed charts, or disk settings are visible. History starts fresh when the service restarts.

Set **Preferences → Header → Installation name** to identify a host in the header and at the start of each browser tab title. For example, a session named **Parser** on the **Workshop** installation appears as **Workshop · Parser**. Clear the field to restore the default titles.

Select text in a session or diff and right-click the selection. **Copy raw text** copies the visible words. **Copy Markdown** keeps formatting such as emphasis, link destinations, lists, and code fences. Set **Preferences → Default copy format** to choose what Cmd+C or Ctrl+C copies. The default is raw text. Text selected in an editable field copies literally. Use the copy icon next to a prompt, reply, or plan to copy its displayed text in that same format.

Choose **Copy** on a code or diff block to copy its contents. If the browser cannot write to the clipboard, it selects that block’s text in a dialog for manual copying.

To save a conversation, choose **Session actions → Export conversation** or enter `/export`. Leave **Latest turns** blank for the full conversation or enter a count for the most recent turns. Choose **Prepare Markdown**, then **Copy Markdown** or **Download Markdown**. The export keeps the selected turns in chronological order and labels image attachments. Full downloads use `codex-session-<thread ID>.md`, and limited downloads add `-last-<count>` before the extension. Choose **Export this turn** in a turn recap or archived preview to copy or download just that exchange as Markdown.

From a shell, run `ccx sessions` to list the 25 most recently updated saved sessions. Use `--search TEXT` to filter by title, `--archived` to browse archived sessions, and `--limit N` or `--all` to change how many rows you get. `--json` writes an array of session IDs, names, previews, creation and update times, working directories and sources. The `createdAt` and `updatedAt` fields are in Unix seconds.

Use `ccx sessions --source exec --source app-server` to find sessions from either source. Choose `cli` or `vscode` for one client, or `interactive` for CLI, VS Code, Atlas and ChatGPT sessions. Source filters also work with archived sessions, title searches and message searches.

Use `ccx sessions --git-branch feature/notes` to find sessions recorded on that exact branch. Branch names are case-sensitive. Combine it with `--cwd` to restrict the search to one working directory.

The terminal table displays sessions as pages arrive. If a later page fails, the rows already shown stay on screen and the command exits with an error. If the daemon switches to an older session-list format during a search, the table checks the rows already shown before continuing. A changed result asks you to run the list again.

Use `ccx sessions --ids` to print one session UUID per line. It uses the same listing order, filters and limit as the table. Add `--all` to print every matching UUID. An empty result writes nothing. If a later page fails, the lines already printed stay on stdout and the command exits with an error.

For scripts, `ccx sessions --all --jsonl` writes one JSON object per match as pages arrive. An empty result writes nothing. If a later page fails, the command exits with an error and the lines already written stay on stdout.

Add `--count` to `ccx sessions`, `ccx turns`, or `ccx find` to print the number of matches after the search finishes. For example, `ccx turns "Session name" --status failed --since 1h --count` counts failed attempts started in the last hour. A session search counts each matching session once. A conversation search counts each matching occurrence. An empty result prints `0`. An explicit `--limit` caps the count.

Run `ccx sessions --archived --oldest-first --limit 5` to list the five least recently updated archived sessions. Use `--sort created` to order by creation time. For example, `ccx sessions --sort created --oldest-first --limit 5` lists the five earliest sessions. Both sort orders work with title and message searches. The `--since` and `--before` options always filter the last update. Older servers that expose only whole seconds can order same-second results from different sources differently. Older catalogs with mixed second and millisecond storage can misorder or skip results when paging.

Run `ccx turns "Session name"` to list the 25 newest turn IDs, their status, start time in UTC, and duration in milliseconds. For example, `ccx turns "Session name" --status failed --limit 5` lists the five most recent failures. Use `--oldest-first` to reverse the order, `--all` for the full list, or repeat `--status` to include several outcomes. `--json` and `--jsonl` include both start and completion times in Unix seconds. Unknown times are null. Archived sessions and `--remote` work the same way as in `ccx export`.

To see why attempts ended, run `ccx turns "Session name" --status failed --status interrupted --show-errors`. The **ERROR** column shows each attempt’s recorded message on one line. With `--json` or `--jsonl`, `errorMessage` preserves the original text and is null when no message is available.

Use `ccx turns "Session name" --since 2025-04-01 --before 2025-04-02` to list turns started on April 1 UTC. Each bound also accepts an RFC 3339 timestamp with an offset. The start is inclusive and the end is exclusive. Turns with unknown start times appear only when you omit both bounds.

For a rolling window, use `ccx turns "Session name" --since 1h30m --before 15m` to list turns started between 90 and 15 minutes ago. Both bounds use one clock reading from the machine running the CLI, including with `--remote`. Use `now` or combine whole seconds (`s`), minutes (`m`), hours (`h`), 24-hour days (`d`), and seven-day weeks (`w`).

Use `ccx turns "Session name" --min-duration 1m30s` to list turns with a recorded duration of at least 90 seconds. Combine whole numbers with `ms`, `s`, `m`, `h`, `d`, or `w`, or use `--min-duration-ms 90000`. Use `--max-duration 2s` or `--max-duration-ms 2000` to find turns lasting at most two seconds. Both bounds include the exact duration and can be combined. Either bound excludes turns with unknown duration. To select only recorded zero-length turns, set both bounds to zero.

In a terminal, the first column numbers the matching turns. Run `ccx turns "Session name" --status failed --export 2 > turn.md` to save the second most recent failed turn as Markdown. Use the same filters and sort order as your list. Each saved attempt counts separately, even when several share a turn ID. Export uses the current list, so new turns or status changes can shift the numbers.

Run `ccx export "Session name" > conversation.md` to save the same Markdown. Add `--last-turns 3` to export the three most recent saved turns in chronological order. Use `--turn TURN_ID` to export one specific turn. A copied turn link contains its ID in `focusTurn`. You can use a session UUID or an exact name, including for archived sessions. Use the UUID when several sessions share a name. Both `ccx sessions` and `ccx export` accept `--remote` to read from the selected server.

To find a session by something you wrote or the assistant said, use `ccx sessions --contains "retry limit"`. Each matching session appears once with an excerpt in the **MATCH** column. Add `--archived` to search the archive, or `--json` to get the original excerpt in the `snippet` field alongside the usual session metadata.

To search within one saved conversation, run `ccx find "Session name" "retry limit"`. Each occurrence appears in conversation order with its turn ID, item ID, author and an excerpt. Add `--role user` or `--role assistant` to narrow the search. Use `--newest-first` to see the most recent matches first, including the last matching passage within a message. For example, `ccx find "Session name" "retry limit" --role assistant --newest-first --limit 1` shows the latest matching reply. Older daemons scan the whole conversation before returning newest-first results. The default is 25 occurrences. Use `--limit N` or `--all` to change it. For scripts, `--json` and `--jsonl` preserve the original excerpt and its UTF-16 match offsets.

In a terminal, the first column numbers matches starting at 1. Terminals with color enabled show the matched text in bold. Run `ccx find "Session name" "retry limit" --role assistant --export 2 > turn.md` to save the turn containing the second matching assistant excerpt. Each occurrence counts, even when several appear in one turn. You can select a match beyond the first 25. Use the same search text, author filter and sort order to export a match you saw in the list.

Use `ccx sessions --cwd .` to list sessions saved in your current directory. The filter matches the directory itself and works with title and message searches. For example, `ccx sessions --cwd . --contains "retry limit"` searches saved conversations in that directory. With `--remote`, use a directory on the selected server.

To list sessions created on April 1 UTC, run `ccx sessions --created-since 2025-04-01 --created-before 2025-04-02`. These bounds use the same date, timestamp, and lookback syntax as update bounds. To find older sessions with recent activity, combine them as in `ccx sessions --created-before 2025-04-01 --since 1h`.

To find sessions updated during a UTC day, run `ccx sessions --since 2025-04-01 --before 2025-04-02`. Dates start at midnight UTC. Both options also accept timestamps with an offset, such as `2025-04-01T09:00:00-04:00`, or lookbacks, such as `ccx sessions --since 1h`. The range includes its start and excludes its end. You can use either bound alone or combine it with a directory, title, or message search.

The current tool opens as it runs. Commands show highlighted shell input and live output. The running command’s output follows its newest line. Scroll up to read earlier lines and scroll back to the bottom to resume following. When the call ends, its details fold into a row with the outcome. Open or close a row yourself to keep that choice while updates arrive. Reasoning summaries, commands and file changes stay in conversation order. Consecutive activities share a summary with counts by kind, any failures and the latest activity.

In an expanded command, choose **Copy command output** to copy its current output in your preferred format. When a line extends beyond the pane, choose **Wrap lines** beside Copy to read it without horizontal scrolling. Wrapping applies to that command and preserves the original text when you copy it. From the keyboard, Tab into the output and press **⌘A** on macOS or **Ctrl+A** on Windows and Linux, then use your usual copy shortcut.

When a pre-tool check prevents execution, its activity row shows **Tool blocked** and the reported reason. Open the row to read the check’s feedback and diagnostics. **Check failed** means the check itself failed. A check with no reported turn appears under the session. The tab keeps recent checks it observes while connected. Reloading clears them because the daemon omits hook runs from saved turn history.

A finished turn shows a recap above its final reply when it has recorded activity or elapsed time. Select the changed-file count to review that turn or the failure count to open the failed call. Select it again to jump to the next failure. Commands the daemon identifies as reads, directory listings or searches show the file, directory or query in their summaries. Expand a command to see the original shell input and output.

Each agent question appears in a **Question** box. Under **Your answer**, select a choice or type your own, then choose **Submit answer**. Use **Next** and **Back** to review multi-question requests before submitting them together. Asynchronous questions can be answered individually. An answer steers the turn that asked or starts a follow-up when the session is idle.

In the transcript, **Answer** shows the recorded response beneath its question. **Submitted answer** shows what this tab sent when the daemon has supplied only a status. Secret responses stay hidden. A tab that sees only the request close shows **Status** with **Resolved**.

To let Codex make routine decisions for a task, open the conversation’s **Session actions** menu and turn on **Auto-answer questions**. When Codex offers choices, the web service picks the option marked **Recommended**, or the first usable option. For an open-ended preference it asks Codex to use its judgment within your existing instructions. The mode also tells Codex to make routine decisions without pausing to ask. Approvals, secrets, and external verification still use their normal prompts.

You can turn it on during a task or arm an idle session for its next task. It runs on the host while the web service is running, including after you close the tab. Work can continue across turns for an active goal. When the task finishes, is interrupted, or fails, auto-answer turns off. Select **Turn off** above the composer to end it sooner. Each writable saved session, including a saved side chat, has its own setting.

Permission cards show the requested command, files, or access and label the available decisions, such as **Allow once**, **Allow for this turn**, or **Deny**. If declining also stops the turn, the button says **Deny and stop turn**.

Under **Preferences → Text sizes**, choose a size from 11 to 24 px for **Prompts**, **Replies**, and **Other text** independently on **Desktop** and **Mobile**. Other text includes session lists, tool activity, and controls. The preview updates as you edit. **Theme default** restores that one size to the theme’s original setting. **Save** applies your choices to the host’s connected browsers. Diff and file previews have their own font size.

Under **Preferences → Activity groups**, choose **Expanded** or **Collapsed** separately for **Desktop** and **Mobile**. You can edit both choices from either device. They are saved on the host. Desktop starts expanded and mobile starts collapsed. With **Collapsed** selected, a running tool opens its group automatically. Select **Keep the current group collapsed** to leave the summary visible as output arrives. You can still open or close any group by hand.

Under **Preferences → Conversation**, enable **Pin turn prompt while scrolling** for Desktop or Mobile. The one-line bar shows the prompt for the visible turn nearest the composer. When only one turn is visible, the bar appears after its prompt scrolls out of view. Select the bar to return to the original prompt.

Click a host file or directory link to open a full-window preview. Choose **Copy path** beside the name to copy the full path. If clipboard access is unavailable, the preview selects the path for manual copying. In assistant replies and plans, ranges such as `src/main.rs:12–18` and `src/main.rs#L12-L18` open both endpoints and the lines between them. Relative links in a session resolve from its working directory. Links in a Markdown file resolve from that file’s directory. Code opens with syntax highlighting. For Markdown, switch between **Preview** and **Source**. A link to a line or range opens the source there. The toolbar shows which lines are highlighted. Choose **Go to line** (the **#** button on a phone) to jump within the file. Enter a line (`12`), a line and column (`12:5`), or a range (`12–18` or `12:5–18:2`). The preview counts columns from one, one Unicode code point per column, and includes the last column in a range. Tools that measure bytes or screen columns can point to a different character on lines with tabs or non-ASCII text. An image preview shows its pixel dimensions. For a large screenshot, choose **Actual size** (**1:1** on a phone) to inspect the original pixels. Scroll to see the rest, then choose **Fit to screen**. Choose **Show image** beside a local Markdown image to expand it in place. Right-click a link and choose **Download**, or use the download button in the preview on a phone. Files download with their original bytes. Directories download as `.tar` archives containing regular files and subdirectories. Archives skip symbolic links and special files.

An open preview refreshes when an editor saves a file, including when it renames a replacement over the original. An open folder also refreshes when its entries change. The viewer keeps your reading position, line wrapping, and Markdown mode. If a file read loses its connection or the host is busy, you can keep reading the last preview and choose **Retry** to check for changes. If the daemon disconnects, the tab marks the last preview offline. You can keep reading and searching a preview from your verified account. When the daemon returns, the tab verifies the account before refreshing. If the file is removed, the preview shows that it is unavailable and can recover when the file returns. The web service stops watching when you close the preview. Older daemons still support opening and retrying a preview.

Choose **Find in file** or press **Ctrl+F** or **⌘F** to search the displayed text. Select **Match case** to match the capitalization you typed. Select **Whole words** to find `port` in `port.rs` and skip `report` and `port_name`. For Markdown, **Preview** searches the rendered text and **Source** searches the markup. Use **Enter** and **Shift+Enter** to move between matches. **Esc** closes Find.

Adding or removing text at either end of a query keeps your place. If the edited query or a search option excludes the current match, Find moves to the next one and wraps at the end. Clear the query or enter an unrelated term to start at the top.

A count marked **in preview** covers the loaded excerpt of a larger file. Choose **Search more** to extend your search from the initial 128 KiB to the largest preview the host supports, up to 1 MiB. If the initial excerpt had no matches, the viewer jumps to the first one it finds. **Show more** doubles the excerpt one step at a time. Opening a source link or using **Go to line** loads a larger excerpt when the requested line, column, or range extends past the preview. A copied preview link retains its size. **Download file** saves the complete original.

Choose **Show end** to read the latest lines of a large text file. **Show more** includes earlier text from the same ending, up to 1 MiB. New lines stay in view while you are at the bottom. If you scroll up, the viewer keeps your place while the passage remains in the excerpt. A copied end link opens the file’s current ending. **Show beginning** returns to the front of the file.

To jump within a large text file, choose **Go to…** (**#** on a phone), then **File position**. Enter a byte number starting at `1`, or enter a percentage such as `50%` or `12.5%`. The viewer shows the section’s byte range. If the position falls inside a multibyte character, the section starts at the next complete character. **100%** or the final byte opens the live end.

Use **Next section** and **Previous section** to keep reading. With the file contents focused, press **Page Down** at the bottom to read the next section or **Page Up** at the top to read the last lines of the previous section. **Copy preview link** reopens the section, so an edit earlier in the file can change which text appears there. Find searches the displayed section.

JSON files open in **Formatted** view. Indentation makes nested values easier to read while preserving field order, duplicate keys, numeric literals, and string escapes. JSON Lines files (`.jsonl` and `.ndjson`) display complete records, including when you open the end of a file. A partial ending of a Markdown, CSV, TSV or JSON document opens in **Source**. From the beginning of the file, switch to **Source** to select physical lines or copy a link to them. A line link opens the original source. Invalid or oversized formatted output falls back to Source.

CSV and TSV files open in **Table** view. Choose **Go to…** or press **Ctrl+G** or **⌘G**, enter a cell such as `B12` or `AA2`, and press Enter. The first record is row 1, including any header. Quoted fields keep embedded delimiters and line breaks within the same cell. **Copy link** and **Pop out** open the highlighted cell, and Back returns to the previous location. The viewer can read up to 1 MiB to reach a cell. When a table exceeds 10,000 fields, it shows the first complete records that fit. Choose **Source** to read, search or link to the original text, or **Download file** to save the full original.

In **Table** view, **Find in file** shows the cell address beside the match count. Use **Copy link** to share the matched cell or **Pop out** to open it in another window. Closing Find restores the previous link target. To share any cell containing text, select text within it and choose **Copy preview link**. This also works while Find highlights a different cell.

Directory previews list folders first and show up to 200 entries per page. Choose **Next page** or **Previous page** to browse larger folders. Enter part of a name in **Filter folder names** and press **Enter** to search the entire folder. Choose **Files**, **Folders**, or **Symbolic links** in **Entry type** to narrow the listing. Changing the type also applies the name you entered. **Copy link** and **Pop out** keep both filters and the current page. **Clear filter** restores the full listing. Use **Find in folder** or **Find on this page** to search the displayed names. **Enter** and **Shift+Enter** move between matches.

In a rendered Markdown preview, choose **Go to…** (**#** on a phone) to jump to a heading. In **Filter headings**, enter words or parts of words from the title and its parent sections in any order. Use **Up** or **Down** in the filter to choose a match, then press **Enter** to jump. You can also pick a heading from the list and choose **Go**. Editing the filter keeps the selected heading when it still matches. The list includes headings written with `#` and titles underlined with `=` or `-`. Nested headings show their parent sections so you can distinguish repeated names. If a linked heading is missing or cut off in the current excerpt, the preview reads up to 1 MiB to find it. The browser’s Back button returns to the previous preview location. Press **Ctrl+G** or **⌘G** to enter a source line or range directly.

Use the diff button beside a changed file to see its recorded edits. Choose **Full diff** in the conversation header or type `/diff` to see every recorded change, grouped by file in turn order. You can start reading while older changes load. The viewer keeps your place and any selected lines. Choose **Pop out** to open the same review in a separate window. In the original tab, **Close** or the browser’s Back button returns you to the conversation.

On a Unix host, choose **View diff** beside a link to a Git worktree, or **View worktree diff** inside its directory preview. You can also choose a checkout by branch and path under **Full diff → Source**. **Branch changes** compares the checkout’s current files with the displayed Git merge base, including committed edits and pending changes. **Uncommitted changes** compares the current files with that checkout’s HEAD. Both include new, unignored files. Choose **Refresh Git diff** to pick up later edits. On a phone, the source, comparison, and refresh controls are under **Diff options**.

Choose **Staged changes** to review what the next commit would contain. **Unstaged and untracked** compares the index with files on disk and includes eligible new files. If you stage an edit and then undo it on disk, these two comparisons show opposite changes, even when **Uncommitted changes** is empty. Working-file comparisons account for Git’s built-in line-ending, encoding and `$Id$` conversions. A warning identifies files shown as raw bytes when the checkout specifies an external filter.

In a comparison against files on disk, select an added or context line and choose **Open in file** to read it in a new tab. The preview verifies the selected lines against the current file. Staged changes refer to index contents and support line selection, feedback, and full-patch download.

File previews recognize UTF-16 byte-order marks. **Open in file** also reads a worktree file using its declared UTF-16 byte order or ISO-8859-1 encoding. The preview shows the encoding beside the file size. **Download file** saves the original bytes.

With eight or more registered checkouts, **Source** opens a searchable list. Type parts of a branch name or path in any order. For example, `STRASSE` matches `Straße`. Tap a checkout or use the arrow keys and Enter. Editing the search keeps the highlighted checkout if it still matches. **Current** marks the checkout you are reviewing.

In **Preferences → Diff and file previews**, set **Wrap lines** and **Font size** separately for Desktop and Mobile. New installations start at 14 px with wrapping off on desktop and 12 px with wrapping on on mobile. A previously saved wrap choice applies to both devices until you change it. In a diff or file preview, the **Wrap lines** button at the top overrides the default until you close that viewer. In a text file or Markdown code block, switching wrapping keeps your place in the passage. The button also works in a popped-out window.

Use **Find in changes** or press **Ctrl+F** or **⌘F** to search the loaded patches across files. **Match case** checks capitalization. **Whole words** skips matches inside longer identifiers. With a file selected, choose **Current file only** to search its patches. Selecting another file moves that search to the new file. Choose **Added lines** or **Removed lines** to search one side of an edit. **Changed lines** searches both. **All lines** includes context and patch headers. The match count tells you when a filter skips raw patches. In the search field, **Enter** and **Shift+Enter** move between matches. Choose **One match per file** to visit the first match in each loaded file. On a phone, open **Diff options** to find this control.

When you extend or shorten the query, Find keeps the highlighted occurrence if it remains among the first 1,000 results. If that edit or a search option excludes the occurrence, Find continues to the next match in patch order and wraps at the end. It remembers your place through edits with no matches. **One match per file** keeps the selected file while it appears in the results. Clear the query or enter an unrelated term to start at the first result.

With a diff open, press `/` to filter the changed files by path. Type parts of a path in any order. For example, `cache src` matches `src/store/cache.js`. When the diff records a rename, you can search by any of the file’s recorded paths and open it under its latest name. In the filter, **Enter** opens the first match. Use **Down** to focus the first match or **Up** to focus the last. In the list, **Up** and **Down** move between files, **Home** and **End** jump to either end, and **Enter** opens the focused file. On a phone, tap the file count to search or switch files. **Diff options** contains the layout and **Pop out**. Tap a line to reveal **Ask Codex about this**. Escape dismisses an open menu first, then the diff.

**Auto layout** shows edits side by side in wide windows and as a unified patch in narrow ones. Toggle **Wrap lines** to change how long lines fit while keeping your place in the patch. The host saves your choice of diff layout. Press **N** and **P** to jump between hunks. The file list groups **Remaining** and **Viewed** files and can be filtered by path. Choose **Mark viewed & next** below a patch to mark the file and open the next remaining match. **Viewed** in a file heading marks or reopens just that file. Returning to a diff in this tab restores **Viewed** for files with the same identifiable patch and comparison base. Files with only a binary or omitted-content notice need another look. After a reload, the console checks the same ChatGPT account and workspace, or the same credential provider on this installation. Session, turn, and worktree comparisons keep separate progress. A new edit returns the file to **Remaining**. Addition and deletion counts cover the recorded patches, including repeated edits to the same file. An asterisk indicates a partial count. Binary, oversized, and unrecognized patches appear as raw text.

Select lines within a patch and choose **Ask Codex about this** to append the excerpt to the session draft. It includes the recorded file path, turn, and available before/after line numbers. You can add a question or select more lines before sending. In a detached diff window, the draft opens in that window's session.

In a diff with several files, **Collapse all files** shows just the file headings. **Expand all files** reopens their patches. Both keep your **Viewed** marks. On a phone, open **Diff options** to find these actions.

Press **F2** on a focused session row to rename it. Right-click a session row, press Shift+F10 on a focused row, or use its **•••** button for quick actions. In the menu, type the first letters of an action to focus it. Press the same initial again to cycle through matches. Enter or Space activates the focused action. Choose **Open in new tab** or middle-click the session row to open that conversation and keep your place in the list. A middle-click opens only the row you clicked, even when several sessions are selected. Choose **Copy session link** to reopen a saved session or side conversation through the same installation. Links opened on a direct loopback server need a tab authorized with that server’s launch URL. On touchscreens, a short swipe reveals buttons. Swipe right to copy the session ID, or farther to pin or unpin. Swipe left to rename, or farther to open the archive confirmation. The row shows what releasing will do. Drag back toward the starting point to cancel.

Right-click a session row or open its **•••** menu, then select a colored rectangle. The conversation’s **•••** menu has the same swatches. Choose **None** to clear a color, or select several rows first to color them together. In **Preferences → Session colors**, choose **Marker** for a square beside the title or **Row background** to tint the full list row. The host saves both the assigned colors and the display preference.

Use **Filter by session color** beside the session search box to pick one swatch. **No color** shows sessions without an assigned color on the pages you have loaded. **Load more sessions** checks the next page. You can save **No color** in a named view on hosts that support it. Older hosts remember this choice in the tab on reload. For a specific swatch or **Any color**, the list looks up older matching assignments in the current account. **Any color** includes every assigned color. Older daemons apply the filter as you page through history. **All sessions** clears the color filter and keeps your other filters. While any filter or search is active, **Clear filters** in the Sessions heading returns to the full list and keeps your grouping and drafts. Reloading the tab restores your choice.

Open a session’s **•••** menu to read a saved name that is cut off in the list. For a long name, scroll the name or press **Page Down** and **Page Up** while the first action has focus.

On a foldable touch screen, open a session and use **Sessions + Chat**, **Chat + Diff**, or **Chat only** to switch layouts. A wide open device starts with the session list beside the conversation. Rotating to portrait starts with Chat only. Each orientation remembers your last choice in that tab. Your draft, selected session and reading position stay with the conversation. On a browser that does not report a fold, choose **Preferences → Foldable layout on this device** to enable the switch when the viewport has room.

To select several sessions, **⌘-click** on macOS or **Ctrl-click** on Windows and Linux. **Shift-click** selects a range in the current list order. Hold ⌘ or Ctrl with Shift to add another range. On a phone, tap **Select sessions**, then tap rows or **Select all**. When older pages are available, **Select loaded** selects the matching rows in expanded groups on the pages you’ve loaded. Loading another page preserves your selection. The selection count and **Actions** stay visible as you scroll. Choose **Preview selected sessions** to page through the checked sessions’ latest prompt and reply excerpts in list order. With two saved sessions checked, choose **Actions → Show existing terminals** to bring their shells together. Each session uses its last active running shell in this tab, or its last closed terminal if only scrollback remains. **Open missing terminal in split** starts just the missing shell in its recorded directory. Both actions keep the current shell focused when it belongs to the pair. Otherwise the first pane gets focus. **Open split terminals** starts two fresh shells and focuses the first. The panes follow the list order at the time you opened Actions. Use **Actions** or a selected row’s **•••** menu to mark sessions as read or unread, pin, unpin, or archive them. Choose **Copy session links** to copy one link per line in list order. **Copy links as Markdown** uses saved session names as labels and adds an ID for duplicate or unnamed sessions. Read actions use the read state shown when you opened the menu. A new result stays unread. On desktop, choose **Open in tmux** to open them in one existing tmux session. The archive confirmation lists the selected sessions and includes any sessions they spawned. **Retry failed** repeats only unsuccessful actions.

To select a continuous range on touch, check its first and last sessions, then choose **Actions → Select range**. The menu shows how many loaded sessions the range includes. With a row focused, **Shift+Page Down** and **Shift+Page Up** extend the selection one screen at a time.

After a disconnect, **Actions** waits while the console checks the account. Previously checked sessions stay selected when the host verifies the same user and workspace. On browsers that identify the original tab’s history entry, refreshing the tab, choosing **Reload for update**, or reconnecting through a host-requested reload restores checks for matching rows on the restored pages. Rows in collapsed groups stay unchecked. If the account changes or the host reports only a provider, select sessions again on the new connection.

On desktop, **Open in tmux** lists the existing tmux sessions on the host running the web server. Choose a destination to focus the window and pane showing that Codex thread. If the thread is not open there, `ccx` resumes it in a new window in the chosen tmux session, using the same daemon as the browser.

The conversation header shows the selected model, reasoning effort, and estimated context remaining. Select it or use `/status` to open the live report. **Overview** shows exact token counts, context size, and any available 5-hour and weekly account limits. **Details** shows the session, directory, permission settings, and the builds of the connected daemon and web server. Stamped builds include their Git commit. Use the copy button beside a field for its value or **Copy report** for both tabs as plain text. If the browser denies clipboard access, the report selects the requested text for manual copying. The remaining context percentage uses the same 12,000-token baseline as the TUI.

Choose **Session actions (…) → Background commands** or enter `/ps` to see commands still running in the open conversation, including after a turn has finished. Each entry shows the command, its working directory and its process ID. Completed commands leave the list. Choose **Refresh** to find commands started since you opened it.

In a writable session, choose **Session actions (…) → Create goal** and enter an objective. You can set a **Token budget** in whole tokens or leave it blank to use the session default. Expand the **Goal** row to see its status, token use, budget when available, and elapsed time. **Pause goal** stops automatic continuation after the current turn. **Resume goal** continues work toward the same objective. **Delete goal** asks you to confirm the objective before removing it. Type `/goal ` to see the actions available for the current goal. Tap a suggestion or press **Tab** to complete it, then submit the draft to run the command. Use `/goal` for goal details or creation.

Choose **Goal → Edit budget** to change an existing goal’s total allowance. The form shows how many tokens the goal has already used and how many the new total leaves. **Save budget** updates the allowance. If a goal has exhausted its budget, enter a total above its usage and choose **Save and resume** to continue the same goal. You can clear the field and save to restore the session default.

On a phone, the session title and rename pencil share the top bar. Tap **Details** to see the full title, working directory, model, effort, context usage and **Permissions**. Tap it again to give the space back to the conversation. An amber open padlock on the closed **Details** button means Full Access is enabled. On desktop these details are visible in the header.

Use **Permissions** to see or change the session’s permission mode. The shared daemon supplies the available profiles and enforces any restrictions. Choosing **Full Access** asks for confirmation. Changes apply to subsequent turns and appear in other clients attached to the session.

On Linux, idle sessions show their next scheduled wake in the browser’s local time. The server reads the next activation from systemd user timers. It recognizes services that run `ccx queue --thread UUID --resume` or `ccx exec resume UUID`, including the `codex` equivalents. A service that wraps the command can identify its target with `Environment=CODEX_WAKE_THREAD_ID=UUID`. Use `Environment=CODEX_CHECK_THREAD_ID=UUID` for a timer that checks a condition before deciding whether to wake the session. Those timers show **Checks at**.

Keep the private URL to yourself. It grants access to your sessions and the workspace terminal until the web server exits.

The server listens on `127.0.0.1:8765`. Use `--port PORT` to choose another port, or `--port 0` to pick a free one. To use a browser on another device, forward the port over SSH and open the printed URL on that device.

```shell
ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 your-devbox
```

### Using Codex with your ChatGPT plan

Run `codex` and select **Sign in with ChatGPT**. We recommend signing into your ChatGPT account to use Codex as part of your Plus, Pro, Business, Edu, or Enterprise plan. [Learn more about what's included in your ChatGPT plan](https://help.openai.com/en/articles/11369540-codex-in-chatgpt).

You can also use Codex with an API key, but this requires [additional setup](https://developers.openai.com/codex/auth#sign-in-with-an-api-key).

## Docs

- [**Codex Documentation**](https://developers.openai.com/codex)
- [**Contributing**](./docs/contributing.md)
- [**Installing & building**](./docs/install.md)
- [**Open source fund**](./docs/open-source-fund.md)

This repository is licensed under the [Apache-2.0 License](LICENSE).
