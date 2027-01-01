import { checkpointPrompt, goalBudgetValue, goalTokenCount } from "./daemon.js";
import { downloadTextFile, resourceBytes, revealListItem } from "./navigation.js";
import { highlightToolText } from "./tool-syntax.js";

export function createSessionTools({
  client, $, el, icon, button, busy, dialog, reconcile, checkpointTurns, pendingButtons, sending,
  appendToDraft, rowFeedback, showError, postHostJson, copyText, exactTokens, openGoalDetails,
  watchDialog, getCalendarFormat, selectedTitle,
}) {
  const state = client.state;
  let backgroundCommandView;

  function backgroundCommandRow(command) {
    const row = el("li", "background-command");
    const code = el("code");
    highlightToolText(code, command.command, "shell");
    const facts = el("p", "background-command-facts");
    const values = [`Process ${command.processId}`];
    if (Number.isSafeInteger(command.osPid) && command.osPid > 0)
      values.push(`PID ${command.osPid}`);
    if (Number.isFinite(command.cpuPercent) && command.cpuPercent >= 0)
      values.push(`CPU ${command.cpuPercent}%`);
    if (Number.isFinite(command.rssKb) && command.rssKb >= 0)
      values.push(`RAM ${resourceBytes(command.rssKb * 1024)}`);
    facts.textContent = values.join(" · ");
    row.append(
      icon("terminal"),
      code,
      el("bdi", "file-path", command.cwd),
      facts,
    );
    return row;
  }

  function showBackgroundCommands() {
    const threadId = state.selectedId;
    const mainId = state.mainId;
    const account = state.catalogAccount;
    const modal = $("dialog");
    const body = el("section", "background-commands");
    const status = el("p", "background-command-status");
    status.setAttribute("role", "status");
    const list = el("ul");
    list.setAttribute("aria-label", "Running commands");
    const more = button("Load more", "secondary", () => load(next));
    const refresh = button("Refresh", "secondary", () =>
      load(error ? failedCursor : null),
    );
    const close = button("Close", "secondary", () => modal.close());
    const rows = new Map();
    const cursors = new Set();
    let next = null,
      failedCursor = null,
      loading,
      error = "",
      unsupported = false;
    let loadingMessage = "";
    let completedDuringRead;

    function attached() {
      return (
        state.selectedId === threadId &&
        state.thread?.id === threadId &&
        state.mainId === mainId &&
        state.catalogAccount === account &&
        state.connection === "connected" &&
        !state.loadingThread &&
        !state.sessionUnavailable
      );
    }
    function current() {
      return modal.open && body.isConnected && attached();
    }
    function paint() {
      const count = rows.size;
      if (error) status.textContent = error;
      else if (loading) status.textContent = loadingMessage;
      else if (count) {
        const label = count === 1 && !next ? "command" : "commands";
        status.textContent = `${count}${next ? "+" : ""} running ${label}`;
      } else {
        status.textContent = next
          ? "More commands are available."
          : "No running background commands.";
      }
      status.toggleAttribute("data-error", Boolean(error));
      list.hidden = !count;
      refresh.textContent = error ? "Retry" : "Refresh";
      refresh.hidden = unsupported;
      refresh.setAttribute("aria-disabled", String(Boolean(loading)));
      more.hidden = !next || Boolean(error);
      more.setAttribute("aria-disabled", String(Boolean(loading)));
      list.setAttribute("aria-busy", String(Boolean(loading)));
    }
    function remove(item) {
      const previous = rows.get(item.id);
      if (
        previous &&
        (!item.processId || previous.processId === item.processId)
      ) {
        previous.node.remove();
        rows.delete(item.id);
        paint();
      }
    }
    async function load(cursor = null) {
      if (loading || !current()) return;
      error = "";
      loadingMessage = cursor
        ? "Loading more commands…"
        : rows.size
          ? "Refreshing background commands…"
          : "Loading background commands…";
      loading = new AbortController();
      completedDuringRead = new Map();
      paint();
      try {
        const result = await client.listBackgroundCommands(
          threadId,
          cursor,
          loading.signal,
        );
        if (!current()) return;
        if (!cursor) {
          rows.clear();
          cursors.clear();
          list.replaceChildren();
        }
        next = result.nextCursor ?? null;
        for (const row of result.data) {
          if (
            completedDuringRead.has(row.itemId) &&
            (!completedDuringRead.get(row.itemId) ||
              completedDuringRead.get(row.itemId) === row.processId)
          )
            continue;
          const node = backgroundCommandRow(row);
          const prior = rows.get(row.itemId);
          if (prior) prior.node.replaceWith(node);
          else list.append(node);
          rows.set(row.itemId, { processId: row.processId, node });
        }
        if (next && cursors.has(next)) {
          next = null;
          throw new Error("The command list changed. Refresh to start again.");
        }
        if (next) cursors.add(next);
        failedCursor = null;
      } catch (failure) {
        if (!current()) return;
        failedCursor = next ? cursor : null;
        unsupported =
          failure.code === -32601 ||
          (failure.code === -32600 &&
            failure.message.includes("unknown variant") &&
            failure.message.includes("thread/backgroundTerminals/list"));
        error = unsupported
          ? "This daemon does not support listing background commands."
          : failure.message || "Could not load background commands.";
      } finally {
        loading = null;
        completedDuringRead = null;
        if (current()) {
          const moveFocus =
            (document.activeElement === more && (!next || error)) ||
            (unsupported && document.activeElement === refresh);
          paint();
          if (moveFocus)
            (unsupported ? close : refresh).focus({ preventScroll: true });
        }
      }
    }
    function onCompletion(owner, item) {
      if (owner !== threadId || !current() || typeof item.id !== "string") return;
      completedDuringRead?.set(item.id, item.processId);
      remove(item);
    }
    if (!attached()) return;
    body.append(status, list, more);
    dialog("Background commands", body, [refresh, close], account);
    $("dialog-form").onsubmit = (event) => event.preventDefault();
    watchDialog(() => { if (!attached()) modal.close(); });
    backgroundCommandView = {
      complete: onCompletion,
      close() {
        loading?.abort();
        backgroundCommandView = null;
      },
    };
    void load();
  }

  const mcpLabels = {
    notStarted: "Not started", starting: "Starting", connected: "Connected",
    authenticationRequired: "Sign-in required", failed: "Failed", cancelled: "Cancelled",
    disabled: "Disabled", unknown: "Unknown", unsupported: "Unsupported",
    notLoggedIn: "Not logged in", bearerToken: "Bearer token", oAuth: "OAuth",
  };
  function mcpLabel(value) {
    return Object.hasOwn(mcpLabels, value) ? mcpLabels[value] : value;
  }
  function sameMcpServer(a, b) {
    return a.runtimeStatus === b.runtimeStatus && a.authStatus === b.authStatus &&
      a.discoveryFailed === b.discoveryFailed && a.tools.length === b.tools.length &&
      a.tools.every((tool, i) => tool.name === b.tools[i].name && tool.description === b.tools[i].description);
  }
  function mcpServerDetails(server, previous) {
    const node = el("details", "mcp-server");
    node.open = previous?.expanded ?? false;
    const summary = el("summary");
    summary.append(el("bdi", "mcp-server-name", server.name));
    if (server.environmentId != null)
      summary.append(el("bdi", "", `Environment ${server.environmentId}`));
    summary.append(el("span", "", mcpLabel(server.runtimeStatus) || "Status unavailable"));
    const count = el("span");
    summary.append(count);
    const auth = el("dl", "mcp-auth");
    auth.append(el("dt", "", "Authentication"), el("dd", "", mcpLabel(server.authStatus)));
    node.append(summary, auth);
    if (server.discoveryFailed) node.append(el("p", "mcp-error", "Tool discovery failed."));
    else if (!server.tools.length) node.append(el("p", "", "No tools reported."));
    const tools = el("dl", "mcp-tool-list");
    const more = button("Show more tools", "secondary", () => appendTools(true));
    node.append(tools, more);
    const batchSize = 50;
    let query, matches = [], shown = 0, openBeforeFilter = node.open;
    function appendTools(focus = false, size = batchSize) {
      const batch = matches.slice(shown, shown + size);
      const first = tools.childElementCount;
      for (const tool of batch) {
        tools.append(el("dt", "", tool.name));
        if (tool.description) tools.append(el("dd", "", tool.description));
      }
      shown += batch.length;
      more.hidden = shown >= matches.length;
      if (focus && batch.length) {
        const firstNew = tools.children[first];
        firstNew.tabIndex = -1;
        firstNew.focus();
      }
    }
    node.ontoggle = () => {
      if (node.open && !shown) appendTools();
    };
    return {
      node, server,
      view: () => ({ expanded: query ? openBeforeFilter : node.open, open: node.open, query, shown }),
      focusTarget(element) {
        if (!node.open) return summary;
        if (element.tagName === "BUTTON" && !more.hidden) return more;
        if (element.tagName === "DT") {
          const index = matches.findIndex(tool => tool.name === element.textContent);
          if (index >= 0) {
            if (index >= shown) appendTools(false, index + 1 - shown);
            const target = tools.querySelectorAll("dt")[index];
            target.tabIndex = -1;
            return target;
          }
        }
        return summary;
      },
      filter(value) {
        if (value === query) return !node.hidden;
        if (!query) openBeforeFilter = node.open;
        const serverMatch = !value || [server.name, server.environmentId].some(
          part => part?.toLocaleLowerCase().includes(value),
        );
        matches = serverMatch ? server.tools : server.tools.filter(
          tool => tool.name.toLocaleLowerCase().includes(value),
        );
        node.hidden = !serverMatch && !matches.length;
        node.open = previous?.query === value ? previous.open : (value ? !node.hidden : openBeforeFilter);
        query = value;
        const total = server.tools.length;
        const amount = matches.length === total ? String(total) : `${matches.length} of ${total}`;
        count.textContent = `${amount} ${total === 1 ? "tool" : "tools"}`;
        tools.replaceChildren();
        shown = 0;
        more.hidden = true;
        if (node.open) appendTools(false, Math.max(batchSize, previous?.shown ?? 0));
        previous = null;
        return !node.hidden;
      },
    };
  }
  function showMcpTools(id, visit) {
    const modal = $("dialog"), body = el("section", "mcp-tools");
    const filter = el("input", "answer-field");
    filter.type = "search";
    filter.placeholder = "Filter servers and tools";
    filter.setAttribute("aria-label", filter.placeholder);
    const status = el("p");
    status.setAttribute("role", "status");
    const list = el("div", "mcp-servers");
    let rows = new Map();
    const cursors = new Set();
    const controller = new AbortController();
    let next = null, loading = false, error = "", failedCursor;
    const attached = () => visit() && client.canListMcpServers;
    const current = () => modal.open && body.isConnected && attached() && !controller.signal.aborted;
    const more = button("Load more servers", "secondary", () => load(next));
    const refresh = button("Refresh", "secondary", () => load(null));
    const close = button("Close", "secondary", () => modal.close());
    function paint() {
      const term = filter.value.trim().toLocaleLowerCase();
      let visible = 0;
      for (const row of rows.values()) if (row.filter(term)) visible++;
      const partial = next !== null ? " · more servers available" : "";
      let caption = `${visible} ${visible === 1 ? "server" : "servers"}${partial}`;
      if (!visible) caption = term
        ? (next ? "No matches in the loaded servers." : "No matching servers or tools.")
        : (next ? "More servers are available." : "No MCP servers reported for this session.");
      status.textContent = error || (loading ? "Loading MCP servers…" : caption);
      status.classList.toggle("mcp-error", Boolean(error));
      more.hidden = next === null || failedCursor === null;
      more.textContent = typeof failedCursor === "string" ? "Retry" : "Load more servers";
      refresh.textContent = failedCursor === null ? "Retry" : "Refresh";
      more.setAttribute("aria-disabled", String(loading));
      refresh.setAttribute("aria-disabled", String(loading));
    }
    async function load(cursor) {
      if (loading || !current()) return;
      loading = true;
      error = "";
      failedCursor = undefined;
      paint();
      try {
        const page = await client.listMcpServers(id, cursor, controller.signal);
        if (!current()) return;
        const incoming = new Map(page.data.map(server => [
          JSON.stringify([server.name, server.environmentId]), server,
        ]));
        if (incoming.size !== page.data.length || (cursor !== null &&
            (cursors.has(page.nextCursor) || [...incoming.keys()].some(key => rows.has(key))))) {
          failedCursor = null;
          throw new Error("The MCP server list changed. Retry to reload it.");
        }
        const focused = document.activeElement;
        const focusedRow = list.contains(focused) && [...rows].find(([, row]) => row.node.contains(focused));
        const top = list.scrollTop;
        const updated = cursor === null ? new Map() : new Map(rows);
        for (const [key, server] of incoming) {
          const prior = rows.get(key);
          updated.set(key, prior && sameMcpServer(prior.server, server)
            ? prior : mcpServerDetails(server, prior?.view()));
        }
        rows = updated;
        reconcile(list, [...rows].map(([key, row]) => ({ key, version: row, build: () => row.node })));
        next = page.nextCursor;
        if (cursor === null) cursors.clear();
        if (next !== null) cursors.add(next);
        paint();
        list.scrollTop = top;
        if (focusedRow && document.activeElement !== focused) {
          const row = rows.get(focusedRow[0]);
          const target = row && !row.node.hidden ? row.focusTarget(focused) : filter;
          target.focus({ preventScroll: true });
          if (target !== filter) revealListItem(list, target);
        }
      } catch (failure) {
        if (!current()) return;
        if (failedCursor === undefined) failedCursor = cursor;
        error = failure.message || "Could not read the MCP tool inventory.";
      } finally {
        if (current()) {
          loading = false;
          const focusMore = document.activeElement === more;
          paint();
          if (focusMore && more.hidden) refresh.focus({ preventScroll: true });
        }
      }
    }
    filter.oninput = paint;
    body.append(filter, status, list, more);
    dialog("MCP tools", body, [refresh, close], state.catalogAccount, filter);
    $("dialog-form").onsubmit = event => event.preventDefault();
    watchDialog(() => { if (!attached()) modal.close(); }, () => controller.abort());
    void load(null);
  }

  function openTranscriptExport(target, name, visit) {
    const { threadId: id, turnId } = target;
    const modal = $("dialog"), body = el("div");
    const label = el("label", "", "Latest turns");
    const limit = el("input", "answer-field");
    limit.type = "number";
    limit.min = limit.step = "1";
    limit.inputMode = "numeric";
    limit.placeholder = "All turns";
    label.append(limit);
    const status = el("p");
    status.setAttribute("role", "status");
    body.append(el("bdi", "", name || id), ...(turnId ? [] : [label]), status);
    const current = () => modal.open && body.isConnected && visit();
    let controller, markdown;
    const close = button("Close", "secondary", () => modal.close());
    const prepare = button("Prepare Markdown", "primary");
    prepare.type = "submit";
    const copy = button("Copy Markdown", "secondary", () => {
      if (!current() || markdown === undefined) return;
      const file = markdown;
      modal.close();
      void copyText(file, "Markdown copied", "Copy this Markdown transcript", true, visit);
    });
    const download = button("Download Markdown", "primary", () => {
      if (!current() || markdown === undefined) return;
      const suffix = turnId ? `-turn-${turnId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96)}`
        : limit.value ? `-last-${limit.valueAsNumber}` : "";
      downloadTextFile(markdown, `codex-session-${id}${suffix}.md`);
      modal.close();
    });
    function reset() {
      controller?.abort();
      markdown = undefined;
      download.hidden = copy.hidden = true;
      prepare.hidden = false;
      prepare.textContent = "Prepare Markdown";
      prepare.disabled = !limit.validity.valid || (limit.value !== "" && !Number.isSafeInteger(limit.valueAsNumber));
      status.textContent = prepare.disabled ? "Enter a positive whole number." : "";
    }
    async function load() {
      if (!current() || prepare.disabled || prepare.hidden) return;
      const lastTurns = !turnId && limit.value ? limit.valueAsNumber : undefined;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      if (document.activeElement === prepare) close.focus({ preventScroll: true });
      prepare.disabled = true;
      status.textContent = "Preparing Markdown…";
      try {
        const response = await postHostJson("/transcript/export", { ...target, lastTurns }, signal);
        if (!response.ok) {
          const result = await response.json().catch(() => null);
          throw new Error(result?.error || `Could not export this conversation (HTTP ${response.status}).`);
        }
        if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/markdown")
          throw new Error("The host returned an unreadable transcript.");
        if (turnId && response.headers.get("X-Codex-Export-Scope") !== "turn")
          throw new Error("This host could not confirm a single-turn export.");
        const file = await response.blob();
        if (!current() || signal.aborted) return;
        if (!file.size) throw new Error("There is no saved conversation content to export.");
        markdown = file;
        copy.hidden = download.hidden = false;
        prepare.hidden = true;
        status.textContent = "Markdown is ready.";
        if (document.activeElement === close)
          download.focus({ preventScroll: true });
      } catch (error) {
        if (!current() || signal.aborted) return;
        status.textContent = error.message || "Could not export this conversation.";
        prepare.textContent = "Retry";
        prepare.disabled = false;
      }
    }
    limit.oninput = reset;
    reset();
    dialog(turnId ? "Export turn" : "Export conversation", body, [prepare, download, copy, close], state.catalogAccount, turnId ? close : prepare);
    $("dialog-form").onsubmit = (event) => { event.preventDefault(); void load(); };
    watchDialog(() => { if (!visit()) modal.close(); }, () => {
      controller?.abort();
      markdown = undefined;
    });
    if (turnId) void load();
  }

  function checkpointText(prompt) {
    return prompt.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  }

  function showCheckpointDialog(turnId, includeToolTurns = false, scope = client.checkpointScope({ includeToolTurns })) {
    if (!scope || sending.has(scope.threadId)) return;
    const turns = checkpointTurns();
    const modal = $("dialog");
    const body = el("div", "checkpoint-dialog");
    const account = state.catalogAccount;
    const cancel = button("Cancel", "secondary", () => modal.close());
    if (!turnId) {
      const field = el("select", "answer-field");
      field.id = "checkpoint-turn";
      const label = el("label", "", "Checkpoint");
      label.htmlFor = field.id;
      function fill() {
        const choice = field.value;
        field.replaceChildren();
        for (const turn of checkpointTurns().toReversed()) {
          const prompt = checkpointPrompt(turn);
          if (!prompt) continue;
          const text = checkpointText(prompt).trim().replace(/\s+/g, " ");
          const time = turn.startedAt
            ? new Date(turn.startedAt * 1000).toLocaleString()
            : "";
          field.add(
            new Option(
              [text.slice(0, 100) || "Attached input", time]
                .filter(Boolean)
                .join(" · "),
              turn.id,
            ),
          );
        }
        if (choice && [...field.options].some((o) => o.value === choice))
          field.value = choice;
      }
      const earlier = button("Load earlier turns", "secondary", () =>
        busy(earlier, () => client.loadOlderTurns()),
      );
      body.append(label, field, earlier);
      const next = button("Continue", "primary", () => {
        if (scope.valid() && field.value) showCheckpointDialog(field.value);
      });
      $("dialog-form").onsubmit = (event) => event.preventDefault();
      dialog("Choose a checkpoint", body, [cancel, next], account);
      let listed, earlierTurn, listedFormat;
      const refresh = () => {
        if (!scope.valid()) return modal.close();
        if (
          listed !== state.turns ||
          earlierTurn !== state.historyTurn ||
          listedFormat !== getCalendarFormat()
        ) {
          listed = state.turns;
          earlierTurn = state.historyTurn;
          listedFormat = getCalendarFormat();
          fill();
        }
        next.disabled = !field.value;
        if (!state.hasOlderTurns && document.activeElement === earlier)
          field.focus();
        earlier.hidden = !state.hasOlderTurns;
      };
      watchDialog(refresh);
      refresh();
      return;
    }
    const turn = turns.find((row) => row.id === turnId);
    const prompt = checkpointPrompt(turn);
    if (!turn || (!prompt && (!includeToolTurns || !["completed", "failed", "interrupted"].includes(turn.status)))) return;
    const text = prompt ? checkpointText(prompt) : "";
    const mixed = prompt?.content.some(
      (part) =>
        part.type !== "text" ||
        part.text_elements?.length ||
        part.textElements?.length,
    );
    const name = selectedTitle();
    const impactText = el("p");
    impactText.setAttribute("aria-live", "polite");
    function describeImpact(impact) {
      const later = impact?.later;
      let removed = "this turn and all later turns";
      if (later === 0) removed = "this turn";
      else if (later === 1) removed = "this turn and one later turn";
      else if (later > 1) removed = `this turn and ${later} later turns`;
      let completed = "";
      if (impact?.completed) {
        completed =
          later === 1
            ? " That later turn completed."
            : ` ${impact.completed} of those later turns completed.`;
      }
      return `Permanently remove ${removed} from “${name}”.${completed} Workspace files stay as they are.`;
    }
    impactText.textContent = describeImpact(null);
    body.append(impactText);
    body.append(
      el("blockquote", "checkpoint-quote", text.trim() || (prompt ? "Attached input" : "Turn " + turn.id)),
    );
    const restore = el("input");
    restore.type = "checkbox";
    if (text.trim()) {
      const choice = el("label", "checkpoint-restore");
      choice.append(
        restore,
        mixed
          ? "Append this prompt’s text to my draft"
          : "Append this prompt to my draft",
      );
      body.append(choice);
      if (mixed)
        body.append(
          el(
            "small",
            "",
            "Only plain text will be copied. Reattach any files or mentions you need.",
          ),
        );
    }
    const submit = el("button", "secondary danger", "Roll back session");
    submit.type = "submit";
    let pending = false;
    const ownsDialog = () =>
      modal.open && body.parentElement === $("dialog-body");
    const impactRead = new AbortController();
    $("dialog-form").onsubmit = async (event) => {
      event.preventDefault();
      if (!ownsDialog() || pending || !scope.valid() || sending.has(scope.threadId)) return;
      pending = submit.disabled = true;
      impactRead.abort();
      submit.textContent = "Rolling back…";
      cancel.textContent = "Close";
      restore.disabled = true;
      const addToDraft = restore.checked;
      try {
        const sameAccount = await scope.revert(turnId);
        if (sameAccount && addToDraft) appendToDraft(scope.threadId, text, []);
        if (ownsDialog()) modal.close();
        if (sameAccount && state.selectedId === scope.threadId) {
          rowFeedback("Session rolled back");
          $("message").focus({ preventScroll: true });
        }
      } catch (error) {
        if (ownsDialog()) {
          submit.hidden = true;
          showError(error);
          cancel.focus();
        } else if (
          state.selectedId === scope.threadId &&
          state.catalogAccount === account
        ) {
          rowFeedback(error.message);
        }
      }
    };
    dialog("Roll back session?", body, [cancel, submit], account, cancel);
    modal.addEventListener("close", () => impactRead.abort(), {
      once: true,
      signal: impactRead.signal,
    });
    scope
      .impact(turn, impactRead.signal)
      .then((impact) => {
        if (ownsDialog() && !pending && scope.valid())
          impactText.textContent = describeImpact(impact);
      })
      .catch(() => {
        // Keep the full rollback warning if the count could not be verified.
      })
      .finally(() => impactRead.abort());
    $("dialog-body").scrollTop = 0;
    watchDialog(() => {
      if (!pending && (!scope.valid() || sending.has(scope.threadId))) modal.close();
    });
  }

  function showGoalDialog(scope, action, title) {
    const creating = action === "create";
    const editingBudget = action === "editBudget";
    const editingObjective = action === "editObjective";
    const deleting = action === "delete";
    const modal = $("dialog");
    const account = state.catalogAccount;
    const body = el("div", "goal-dialog");
    const originalBudget =
      editingBudget && state.goal.tokenBudget != null
        ? String(state.goal.tokenBudget)
        : null;
    const limited = editingBudget && scope.actions.includes("resumeWithBudget");
    let input, budget, usage, loadStatus, objective;
    let objectiveDirty = false;
    if (creating || editingObjective) {
      const label = el("label", "", "Objective");
      input = el("textarea", "answer-field");
      input.id = "goal-input";
      input.dir = "auto";
      input.rows = 3;
      input.required = true;
      label.htmlFor = input.id;
      label.append(input);
      body.append(label);
      if (editingObjective) {
        input.readOnly = true;
        loadStatus = el("p", "goal-explanation", "Loading objective…");
        loadStatus.setAttribute("role", "status");
        body.append(loadStatus);
      } else {
        body.append(
          el(
            "p",
            "goal-explanation",
            "Codex will work toward this objective between turns.",
          ),
        );
      }
    } else {
      const quote = el("blockquote", "checkpoint-quote", state.goal.objective);
      quote.dir = "auto";
      body.append(quote);
      if (deleting)
        body.append(
          el(
            "p",
            "goal-explanation",
            "Deleting ends automatic work on this goal. A turn already in progress can finish.",
          ),
        );
    }
    if (creating || editingBudget) {
      const budgetLabel = el(
        "label",
        "",
        editingBudget ? "Total token budget" : "Token budget (optional)",
      );
      budget = el("input", "answer-field");
      budget.id = "goal-budget";
      budget.inputMode = "numeric";
      budget.autocomplete = "off";
      budget.spellcheck = false;
      budget.placeholder = "Session default";
      budget.value = originalBudget ?? "";
      budgetLabel.htmlFor = budget.id;
      budgetLabel.append(budget);
      body.append(budgetLabel);
      if (editingBudget) {
        usage = el("p", "goal-explanation");
        usage.id = "goal-budget-hint";
        budget.setAttribute("aria-describedby", usage.id);
        body.append(usage);
      }
    }
    const error = el("p", "dialog-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    body.append(error);
    const cancel = button("Cancel", "secondary", () => modal.close());
    const submit = el(
      "button",
      deleting ? "secondary danger" : "primary",
      editingObjective ? "Save objective" : editingBudget ? "Save budget" : title,
    );
    submit.type = "submit";
    const resume = limited ? el("button", "secondary", "Save and resume") : null;
    if (resume) resume.type = "submit";
    let pending = false,
      reading = false;
    const retry = editingObjective
      ? button("Retry", "secondary", loadObjective)
      : null;
    const ownsDialog = () => body.isConnected && modal.open;
    async function loadObjective() {
      if (reading || !scope.valid(action)) return;
      if (document.activeElement === retry) input.focus({ preventScroll: true });
      reading = true;
      input.readOnly = true;
      loadStatus.hidden = false;
      error.hidden = true;
      retry.hidden = true;
      try {
        const result = await scope.readObjective();
        if (!ownsDialog()) return;
        objective = result;
        input.value = result.objective;
      } catch (cause) {
        if (!ownsDialog()) return;
        error.textContent = cause.message;
        error.hidden = false;
      } finally {
        reading = false;
        if (ownsDialog()) {
          loadStatus.hidden = true;
          refresh();
          if (document.activeElement === document.body)
            (retry.hidden ? input : retry).focus({ preventScroll: true });
        }
      }
    }
    const refresh = () => {
      if (state.selectedId !== scope.threadId || state.catalogAccount !== account)
        return modal.close();
      const stale = !pending && !scope.valid(action);
      if (stale && error.hidden) {
        error.textContent =
          "The session’s goal changed or the connection closed. Reopen Goal to see its current state.";
        error.hidden = false;
      }
      submit.disabled = pending || stale || (creating && !input.value.trim());
      if (editingObjective) {
        submit.disabled = pending || stale || !objective || !objectiveDirty;
        input.readOnly = pending || stale || !objective;
        retry.hidden = reading || stale || Boolean(objective);
      }
      if (editingBudget) {
        const total = goalBudgetValue(budget.value);
        const used = goalTokenCount(state.goal?.tokensUsed);
        const headroom =
          total == null || used == null ? null : BigInt(total) - used;
        const invalid = total === undefined;
        budget.setAttribute("aria-invalid", String(invalid));
        let hint = "";
        if (used != null) hint = `${exactTokens.format(used)} tokens used. `;
        if (invalid) hint += "Enter a positive whole number.";
        else if (total === null)
          hint += "A blank budget uses the session default.";
        else if (headroom !== null && headroom <= 0n)
          hint += "This budget allows no further tokens.";
        else if (headroom !== null)
          hint += `${exactTokens.format(headroom)} tokens remaining.`;
        if (usage.textContent !== hint) usage.textContent = hint;
        submit.disabled ||= invalid || total === originalBudget;
        if (resume)
          resume.disabled =
            pending ||
            stale ||
            total == null ||
            (headroom != null && headroom <= 0n);
      }
    };
    $("dialog-form").onsubmit = async (event) => {
      event.preventDefault();
      const resuming = resume !== null && event.submitter === resume;
      if (
        pending ||
        !scope.valid(action) ||
        (resuming ? resume : submit).disabled
      )
        return;
      pending = submit.disabled = true;
      if (resume) resume.disabled = true;
      if (input) input.readOnly = true;
      if (budget) budget.readOnly = true;
      cancel.textContent = "Close";
      error.hidden = true;
      try {
        const confirmed = await scope.change(
          resuming ? "resumeWithBudget" : action,
          input?.value,
          budget?.value,
          objective?.revision,
        );
        if (!body.isConnected || !modal.open) return;
        modal.close();
        if (!confirmed) return;
        if (deleting) {
          rowFeedback("Goal deleted");
          $("thread-actions").focus({ preventScroll: true });
        } else {
          openGoalDetails();
          if (resuming && state.goal?.status === "budgetLimited")
            rowFeedback(
              "The goal is still budget limited. Review its usage and total budget.",
            );
        }
      } catch (cause) {
        if (!body.isConnected || !modal.open) return;
        error.textContent = cause.message;
        error.hidden = false;
        if (budget) error.scrollIntoView({ block: "nearest" });
      } finally {
        pending = false;
        if (body.isConnected && modal.open) {
          cancel.textContent = "Cancel";
          if (input) input.readOnly = false;
          if (budget) budget.readOnly = false;
          refresh();
        }
      }
    };
    dialog(
      deleting ? "Delete goal?" : title,
      body,
      [cancel, retry, submit, resume].filter(Boolean),
      account,
    );
    watchDialog(refresh);
    body.oninput = () => {
      if (editingObjective && objective) {
        const text = input.value;
        objectiveDirty = Boolean(text.trim() && text !== objective.objective);
      }
      if (scope.valid(action)) error.hidden = true;
      refresh();
    };
    if (editingObjective) void loadObjective();
    refresh();
    (input || budget || cancel).focus({ preventScroll: true });
    if (editingBudget) budget.select();
  }

  return {
    showBackgroundCommands, showMcpTools, openTranscriptExport, showCheckpointDialog, showGoalDialog,
    completeCommand: (id, item) => backgroundCommandView?.complete(id, item),
    closeCommands: () => backgroundCommandView?.close(),
  };
}
