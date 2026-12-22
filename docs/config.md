# Configuration

For basic configuration instructions, see [this documentation](https://developers.openai.com/codex/config-basic).

For advanced configuration instructions, see [this documentation](https://developers.openai.com/codex/config-advanced).

For a full configuration reference, see [this documentation](https://developers.openai.com/codex/config-reference).

## Terminal footer

Open `/statusline` to choose and reorder footer items, or set `tui.status_line` in `~/.codex/config.toml`. Codex and CCX use the same ordered list. The footer wraps to fit the terminal width and available height. Set the list to `[]` to hide the built-in footer.

```toml
[tui]
status_line = ["model-with-reasoning", "git-branch", "current-dir", "thread-name", "context-used"]
```

If you previously configured `tui.status_line_rows`, you can put the items you want in `tui.status_line` in display order. CCX Web still reads existing row groups for custom MCP status line providers.

## Model selection

In `/model`, choose a model and, when offered, a reasoning effort. On the final choice, **Enter** applies the selection to this session. Press **d** to apply it and save the same model and effort as the default for new sessions. Both actions work in Plan mode. The separate `plan_mode_reasoning_effort` setting still controls the default effort when entering Plan mode.

Cloud conversations and Luna Reserve support session changes only. Inline `/model` commands and model presets also apply to the current session.

## Status header

Set `tui.status_header` in `~/.codex/multiline.config.toml` to pin items above the conversation. CCX also reads its answer-navigation and session-tab key bindings from this file. An explicit profile or user config path uses the selected configuration. Keep shared settings such as presets and model defaults in `config.toml`.

```toml
[tui]
status_header = [
  "model-with-reasoning",
  "context-used",
  "current-dir",
  "git-branch",
  "five-hour-limit",
  "weekly-limit",
]
```

Fullscreen mode keeps the header at the top of chat view while the transcript scrolls. Selection views, including `/agents`, hide it. Inline mode places it above the live output. The header yields its row when the composer needs the space.

The header uses a purple tint across the full row: deep purple on dark terminals and light lavender on light terminals, preserving the item colors. Labels are adjusted for contrast where needed. It accepts the same item identifiers as the footer, with `context-used` shown as `ctx 42% ▰▰▱▱▱`. Each filled block represents 20% used. The meter turns yellow at 80% and bold red at 95% when status colors are enabled; it stays on the same row. You can edit the footer independently using `/statusline`. Unavailable items are omitted and long headers are truncated with an ellipsis.

Remove `status_header` or set it to `[]` to hide it. Restart the TUI after editing the file. The setting stays local to this fork's TUI; it requires no daemon changes and uses the same session data as the official client.

## Message appearance

Answers and partial answers have a teal `▌` along the left edge. Progress messages use a small `·` and softer text; expanded thinking summaries use an italic `∴`. Tool calls retain their action labels and success/error colors.

This styling applies automatically to live output and restored history, with no extra rows or configuration. Messages without phase metadata keep their original appearance. Raw output and copied Markdown retain the source text.

In fullscreen chat and the **Ctrl+T** transcript:

* **Alt+K / Alt+J:** jump to the previous or next teal answer. A streamed answer counts as one message. Previous-answer navigation loads older history when needed.
* **Alt+A:** toggle between the normal view and prompts plus answers. The filtered view also keeps proposed plans and questions. It hides progress, reasoning, and tool output, including from transcript search and selection.

Filtering changes only the view. Drafts, saved history, and approval controls stay available. Older messages without phase metadata remain visible because their role cannot be determined reliably. The footer shows “Answers only” while filtering is enabled.

Remap these keys with `previous_answer`, `next_answer`, and `toggle_answers_only` under `[tui.keymap.global]` in `~/.codex/multiline.config.toml`, or use `/keymap`. Existing custom bindings take precedence over these defaults. Native terminal scrollback is unchanged; use **Ctrl+T** when running inline.

## Session tabs

Pin a task with **Alt+P** to show session tabs below the status header in fullscreen chat. Tabs use the same pinned tasks as the agent command center and remain hidden in that view. The current task appears alongside pinned tasks, even when it is not pinned.

* **Alt+H / Alt+L:** switch to the previous or next tab. Alt+PageUp / Alt+PageDown remain aliases.
* **Alt+backtick:** return to the last viewed session.
* **Alt+P** or the star button: pin or unpin the current task.
* Click a tab to open it. Overflow arrows reveal other tabs.

The badges show `▶` for working, `!` for needs input, `○` for ready, and `·` for inactive. An additional `*` marks unread activity. Switching uses the existing session attachment path and preserves each task's draft.

Remap the shortcuts with `session_tab_previous`, `session_tab_next`, `session_tab_last`, and `toggle_session_pin` under `[tui.keymap.chat]` in `~/.codex/multiline.config.toml`, or use `/keymap`.

## Diff side panel

`/diff` opens a read-only Changes panel beside fullscreen chat. It includes tracked and untracked changes and uses the existing workspace command runner.

While visible, the panel refreshes about every two seconds, including edits made outside Codex. Refreshes keep the current diff, scroll position, and keyboard focus. Automatic refreshes run one at a time. Run `/diff` again for an immediate refresh. A failed refresh keeps the last successful diff and shows an error while retrying. Hiding the panel stops further refreshes.

Click the conversation to keep typing, or click the panel to use the usual pager shortcuts. The mouse wheel scrolls the panel. Press **q** or **Ctrl+C** while the panel has focus, or click **×**, to close it. Closing the diff leaves side conversations intact.

On narrow terminals, the focused panel fills the screen. Inline mode keeps the existing full-screen diff pager. Delayed results cannot replace a newer request or reopen a hidden panel.

## Lifecycle hooks

Admins can set top-level `allow_managed_hooks_only = true` in
`requirements.toml` to ignore user, project, and session hook configs while
still allowing managed hooks from requirements and managed config layers. This
setting is only supported in `requirements.toml`; putting it in `config.toml`
does not enable managed-hooks-only mode.
