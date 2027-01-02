// Render the validated version-one UI tree returned by a configured status-line resource.
const colors = {
  "primary": "var(--ink)",
  "surface": "var(--surface)",
  "accent": "var(--accent)",
  "black": "#24292f",
  "red": "var(--error)",
  "green": "var(--success)",
  "yellow": "var(--attention)",
  "blue": "var(--accent)",
  "magenta": "var(--agent)",
  "cyan": "var(--success)",
  "white": "#f0f6fc",
  "status-model": "var(--accent)",
  "status-path": "var(--ink)",
  "status-branch": "var(--agent)",
  "status-state": "var(--success)",
  "status-usage": "var(--accent)",
  "status-limit": "var(--attention)",
  "status-metadata": "var(--muted)",
  "status-mode": "var(--agent)",
  "status-thread": "var(--ink)",
  "status-progress": "var(--success)",
};
const icons = {
  "check": "✓",
  "x": "×",
  "error": "⊗",
  "warning": "⚠",
  "info": "ⓘ",
  "clock": "◷",
  "circle": "●",
  "empty-circle": "○",
  "circle-dashed": "◌",
  "arrow-up": "↑",
  "arrow-down": "↓",
  "arrow-left": "←",
  "arrow-right": "→",
  "timer": "◴",
  "branch": "⑂",
  "code": "‹›",
};
const tags = {
  "text": "span",
  "bold": "strong",
  "italic": "em",
  "underline": "u",
  "code": "code",
  "link": "a",
  "icon": "span",
  "badge": "span",
  "spacer": "span",
  "box": "span",
  "row": "span",
  "col": "span",
  "list-item": "li",
};
function color(value) {
  return (
    typeof value === "string" &&
    (/^#[\da-f]{6}$/i.test(value)
      ? value
      : Object.hasOwn(colors, value) && colors[value])
  );
}
export function statusLineNode(value) {
  if (typeof value === "string") return document.createTextNode(value);
  if (!value || typeof value !== "object")
    return document.createDocumentFragment();
  const type = value.type,
    props = value.props ?? {};
  const tag =
    type === "list"
      ? props.marker === "number"
        ? "ol"
        : "ul"
      : Object.hasOwn(tags, type) && tags[type];
  if (!tag) return document.createDocumentFragment();
  const node = document.createElement(tag);
  node.className = "footer-" + type;
  if (type === "icon") {
    node.textContent = icons[props.name] ?? "";
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", props.name);
    if (props.inline) node.classList.add("footer-inline-icon");
  } else if (type === "link") {
    try {
      const href = new URL(props.href);
      if (["http:", "https:"].includes(href.protocol)) {
        node.href = href.href;
        node.target = "_blank";
        node.rel = "noopener noreferrer";
      }
    } catch {}
    if (props.title) node.title = props.title;
  } else if (type === "text") {
    if (color(props.color)) node.style.color = color(props.color);
    if (props.weight) node.style.fontWeight = props.weight;
    if (props.italic) node.style.fontStyle = "italic";
    if (props.underline) node.style.textDecoration = "underline";
    if (props.preserveWhitespace) node.style.whiteSpace = "pre-wrap";
    if (props.maxLines) {
      node.classList.add("footer-clamp");
      node.style.webkitLineClamp = String(props.maxLines);
    }
  } else if (type === "row" || type === "col" || type === "box") {
    const row = type === "row" || (type === "box" && props.direction === "row");
    node.classList.add(row ? "footer-horizontal" : "footer-vertical");
    if (color(props.background))
      node.style.backgroundColor = color(props.background);
    if (props.gap !== undefined) {
      node.style.columnGap = `min(100%, ${props.gap}ch)`;
      node.style.rowGap = `min(100vh, ${props.rowGap ?? props.gap}em)`;
    }
    if (row) {
      node.style.flexWrap = props.wrap === "wrap" ? "wrap" : "nowrap";
      node.style.justifyContent =
        {
          start: "flex-start",
          center: "center",
          end: "flex-end",
          between: "space-between",
        }[props.justify] ?? "flex-start";
    }
  } else if (type === "badge") {
    node.dataset.tone = props.color || "secondary";
  } else if (type === "list") {
    if (props.marker === "none") node.classList.add("footer-unmarked");
  }
  for (const child of value.children ?? []) {
    if (child == null) continue;
    const rendered = statusLineNode(child);
    if (type === "list" && child.type !== "list-item") {
      const line = document.createElement("li");
      line.append(rendered);
      node.append(line);
    } else if (type === "list-item" && child.type === "list-item") {
      const list = document.createElement("ul");
      list.append(rendered);
      node.append(list);
    } else node.append(rendered);
  }
  return node;
}

export function statusLineSnapshot(state, context, models = []) {
  const thread = state.thread,
    usage = state.tokenUsage,
    total = usage?.total;
  const model = thread.model,
    provider = thread.modelProvider ?? "",
    info = models.find((m) => m.model === model) ?? models.find((m) => m.id === model);
  const optional = (name, value) => (value == null ? {} : { [name]: value });
  const window = (w) =>
    w && Number.isFinite(w.usedPercent)
      ? {
          used_percent: w.usedPercent,
          window_minutes: w.windowDurationMins ?? w.windowMinutes ?? null,
          resets_at: w.resetsAt ?? null,
        }
      : null;
  const rate_limits = (state.accountRateLimits ?? []).map((r) => ({
    limit_id: r.limitId,
    limit_name: r.limitName ?? null,
    primary: window(r.primary),
    secondary: window(r.secondary),
  }));
  const cached = total?.cacheReadInputTokens ?? total?.cachedInputTokens ?? 0,
    written = total?.cacheWriteInputTokens ?? 0;
  const counts =
    total &&
    [total.inputTokens, total.outputTokens, cached, written].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
    total.inputTokens >= cached + written &&
    !(total.totalTokens > 0 && !total.inputTokens && !total.outputTokens)
      ? {
          total_input_tokens: total.inputTokens,
          cache_read_input_tokens: cached,
          cache_write_input_tokens: written,
          other_input_tokens: total.inputTokens - cached - written,
          output_tokens: total.outputTokens,
        }
      : null;
  const effort = thread.reasoningEffort,
    tier = thread.serviceTier;
  const policy =
    typeof thread.approvalPolicy === "string"
      ? thread.approvalPolicy
      : thread.approvalPolicy
        ? "granular"
        : null;
  const reviewer = [
    "guardian_subagent",
    "guardian-subagent",
    "auto_review",
  ].includes(thread.approvalsReviewer)
    ? "auto-review"
    : thread.approvalsReviewer;
  const sandbox = thread.sandbox?.type,
    profile = thread.activePermissionProfile;
  const permissions = ["readOnly", "workspaceWrite"].includes(sandbox)
    ? {
        type: "managed",
        display_name:
          profile?.id ??
          (sandbox === "readOnly" ? "Read only" : "Workspace write"),
        file_system: { type: "restricted" },
        network:
          thread.sandbox.networkAccess === true ? "enabled" : "restricted",
        ...optional("profile_id", profile?.id),
      }
    : sandbox === "dangerFullAccess" && !profile
      ? { type: "disabled", display_name: "Full access" }
      : sandbox === "externalSandbox"
        ? {
            type: "external",
            display_name: profile?.id ?? "External sandbox",
            network:
              thread.sandbox.networkAccess === "enabled"
                ? "enabled"
                : "restricted",
          }
        : null;
  const last =
    state.activeTurnId &&
    state.turns?.findLast((t) => t.id === state.activeTurnId)?.items?.at(-1);
  const waiting =
    state.requests?.length ||
    thread.status?.activeFlags?.some((f) =>
      ["waitingOnApproval", "waitingOnUserInput"].includes(f),
    );
  const runState = waiting
    ? "waiting"
    : last?.type === "reasoning" && !last.completedAtMs
      ? "thinking"
      : state.activeTurnId || thread.status?.type === "active"
        ? "working"
        : "ready";
  return {
    account: { rate_limits },
    thread: {
      name: thread.name ?? null,
      agent: { state: runState },
      model: {
        display_name: info?.displayName || model || provider || "Unknown",
        provider,
        ...optional("id", model),
        ...optional("reasoning_level", effort),
        ...optional("service_tier", tier),
        ...optional("service_tier_display_name", tier),
      },
      usage: {
        context: {
          ...optional("context_window_size", context.size),
          ...optional("used_tokens", context.used),
          ...optional(
            "used_percentage",
            context.percent == null ? null : 100 - context.percent,
          ),
        },
        ...optional("total", counts),
      },
      ...(["on-request", "untrusted", "granular", "never"].includes(policy) &&
        ["user", "auto-review"].includes(reviewer) && {
          approval: { policy, reviewer },
        }),
      ...optional("permissions", permissions),
    },
  };
}

export function installStatusLine({ client, getState, getContext, active }) {
  const byId = (id) => document.getElementById(id);
  const footer = byId("provider-statusline"),
    picker = byId("statusline-picker"),
    select = byId("statusline-provider");
  const message = byId("statusline-picker-message"),
    apply = byId("statusline-apply"),
    reload = byId("statusline-refresh");
  let owner = null,
    visit = null,
    generation = 0,
    timer,
    reading = false,
    selection = null,
    lastInput = "",
    shown = "",
    error = "",
    pickerRun = 0;
  let needsRead = false,
    backoff = 1000,
    seenRevision,
    saving = false,
    models = null,
    modelProvider, modelName,
    modelListRevision;
  const key = (p) => (p ? JSON.stringify([p.server, p.tool]) : "");
  const provider = (v) => {
    if (!v) return null;
    const [server, tool] = JSON.parse(v);
    return { server, tool };
  };
  const current = (g) =>
    g === generation && visit?.() && active() && !document.hidden;
  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function schedule(ms) {
    clearTimer();
    if (owner && !document.hidden && active())
      timer = setTimeout(() => {
        timer = undefined;
        void read();
      }, ms);
  }
  function render(result) {
    selection = result?.selected ?? null;
    error = result?.error ?? "";
    const tree = result?.tree ?? null,
      signature = JSON.stringify([tree, error]);
    if (signature !== shown) {
      shown = signature;
      footer.replaceChildren();
      if (error) {
        const action = document.createElement("button");
        action.type = "button";
        action.className = "secondary";
        action.textContent = "Status line unavailable";
        action.title = error;
        action.onclick = openPicker;
        footer.append(action);
      } else if (tree != null) footer.append(statusLineNode(tree));
    }
    footer.hidden = !error && tree == null;
  }
  async function read() {
    if (!owner || !current(generation)) return;
    if (reading) {
      needsRead = true;
      return;
    }
    const g = generation,
      id = owner;
    reading = true;
    needsRead = false;
    try {
      const state = getState();
      const provider = state.thread?.modelProvider, model = state.thread?.model,
        revision = state.modelListRevision;
      if (
        selection &&
        (models === null || modelName !== model || modelProvider !== provider || modelListRevision !== revision)
      ) {
        const available = model ? await client.listModels(model).catch(() => null) : [];
        if (!current(g)) return;
        const latest = getState();
        if (latest.modelListRevision !== revision || latest.thread?.modelProvider !== provider || latest.thread?.model !== model) {
          schedule(0);
          return;
        }
        models = available;
        modelProvider = provider;
        modelName = model;
        modelListRevision = revision;
      }
      const input = statusLineSnapshot(
        state,
        getContext(state.tokenUsage),
        models ?? [],
      );
      lastInput = JSON.stringify(input);
      const data = await client.readStatusLine(id, input);
      if (!current(g)) return;
      render(data);
      backoff = error ? Math.min(30000, backoff * 2) : 1000;
      schedule(needsRead ? 0 : selection ? backoff : 30000);
    } catch (e) {
      if (!current(g)) return;
      if (selection)
        render({
          selected: selection,
          error: "The status line could not be refreshed.",
        });
      if (e.code !== -32601) {
        schedule(backoff);
        backoff = Math.min(30000, backoff * 2);
      }
    } finally {
      if (g === generation) reading = false;
    }
  }
  function sync(force = false) {
    const s = getState(),
      id = active() && s?.thread?.id;
    const changed =
      seenRevision !== undefined && s?.statusLineRevision !== seenRevision;
    seenRevision = s?.statusLineRevision;
    if (changed && !saving && id === owner) {
      generation++;
      reading = needsRead = false;
      render(null);
      force = true;
      if (picker.open) void discover();
    }
    if (!id || owner !== id || !visit?.()) {
      if (!id && owner === null) return;
      generation++;
      clearTimer();
      owner = id || null;
      visit = id ? client.sessionVisit(id) : null;
      reading = needsRead = false;
      backoff = 1000;
      models = null;
      lastInput = "";
      render(null);
      if (picker.open) {
        pickerRun++;
        picker.close();
      }
      if (owner) schedule(0);
      return;
    }
    if (document.hidden) {
      clearTimer();
      return;
    }
    if (force) {
      schedule(0);
      return;
    }
    if (selection) {
      const input = JSON.stringify(
        statusLineSnapshot(s, getContext(s.tokenUsage), models ?? []),
      );
      if (input !== lastInput) {
        lastInput = input;
        schedule(300);
      }
    }
  }
  async function discover() {
    const n = ++pickerRun,
      g = generation;
    if (!owner || !picker.open) return;
    reload.disabled = apply.disabled = select.disabled = true;
    message.textContent = "Looking for status line providers…";
    select.replaceChildren(new Option("Built-in status line", ""));
    try {
      const result = await client.listStatusLines(owner);
      if (n !== pickerRun || !current(g) || !picker.open) return;
      selection = result.selected ?? null;
      for (const p of result.providers ?? [])
        select.add(
          new Option(`${p.title} (${p.id.server} / ${p.id.tool})`, key(p.id)),
        );
      const selected = key(selection);
      if (selected && ![...select.options].some((o) => o.value === selected)) {
        const option = new Option(
          `Unavailable (${selection.server} / ${selection.tool})`,
          selected,
        );
        option.disabled = true;
        select.add(option);
      }
      select.value = selected;
      select.disabled = false;
      message.textContent = result.incomplete
        ? "Some providers could not be checked. Refresh to try again."
        : result.providers?.length
          ? error
          : "No local MCP provider advertised a status line.";
    } catch (e) {
      if (n === pickerRun && picker.open)
        message.textContent =
          e.code === -32601
            ? "This gateway does not support custom status lines."
            : e.message;
    } finally {
      if (n === pickerRun && picker.open) reload.disabled = false;
    }
  }
  function openPicker() {
    sync();
    if (!owner)
      throw new Error(
        client.canUseStatusLine
          ? "Open a connected local session to choose a status line."
          : "This daemon does not support custom status lines.",
      );
    if (!picker.open) picker.showModal();
    void discover();
  }
  select.onchange = () => {
    apply.disabled = select.disabled || select.value === key(selection);
  };
  reload.onclick = () => void discover();
  byId("statusline-cancel").onclick = () => picker.close();
  picker.onclose = () => {
    pickerRun++;
  };
  apply.onclick = async () => {
    if (apply.disabled || !visit?.()) return;
    const g = generation,
      n = ++pickerRun,
      chosen = provider(select.value);
    saving = true;
    select.disabled = apply.disabled = reload.disabled = true;
    try {
      const result = await client.selectStatusLine(owner, chosen);
      if (n !== pickerRun || g !== generation || !visit?.() || !picker.open)
        return;
      // Invalidate a read of the previous provider even when the thread is the same.
      generation++;
      reading = needsRead = false;
      render({ selected: result.selected });
      picker.close();
      schedule(0);
    } catch (e) {
      if (n === pickerRun && picker.open) {
        message.textContent = e.message;
        select.disabled = reload.disabled = false;
        select.onchange();
      }
    } finally {
      saving = false;
    }
  };
  document.addEventListener("visibilitychange", () => sync(true));
  window.addEventListener("focus", () => sync(true));
  return { sync, openPicker };
}
