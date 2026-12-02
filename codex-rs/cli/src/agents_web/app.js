import { createAgentClient } from "./daemon.js";
import { installNavigator } from "./navigation.js";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#${name}`);
  svg.append(use);
  return svg;
}
function button(text, cls, click) {
  const node = el("button", cls, text);
  node.type = "button";
  node.onclick = click;
  return node;
}
const pendingButtons = new WeakSet();
function busy(button, action) {
  if (button.disabled || pendingButtons.has(button)) return;
  pendingButtons.add(button);
  button.disabled = true;
  Promise.resolve()
    .then(action)
    .catch(showError)
    .finally(() => {
      pendingButtons.delete(button);
      button.disabled = false;
      schedule();
    });
}
function showError(error) {
  const text = error?.message || String(error);
  if ($("dialog").open) {
    let message = $("dialog-body").querySelector("[role=alert]");
    if (!message) {
      message = el("p", "dialog-error");
      message.setAttribute("role", "alert");
      $("dialog-body").append(message);
    }
    message.textContent = text;
  } else {
    $("notice").querySelector("span").textContent = text;
    $("notice").hidden = false;
  }
}
$("notice").querySelector("button").onclick = () => {
  $("notice").hidden = true;
};

// Session storage is scoped to this tab and origin. A copied launch link opens a second client.
function launchToken() {
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (token !== null)
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
  try {
    if (token !== null) sessionStorage.setItem("codex-web-token", token);
    return token || sessionStorage.getItem("codex-web-token");
  } catch {
    return token;
  }
}
const token = launchToken();
const socketUrl = new URL("/rpc", location.href);
socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const client = createAgentClient({
  pinnedSectionId: document.querySelector('meta[name="codex-pinned-section"]')
    .content,
  connect: () =>
    new WebSocket(socketUrl, ["codex-web", `codex-token.${token}`]),
  onChange(next) {
    state = next;
    schedule();
  },
});
let state = null;
let frame = 0;
function schedule() {
  if (!frame)
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
}

function threadTitle(thread) {
  return (
    thread?.name ||
    thread?.preview?.trim() ||
    thread?.agentNickname ||
    "Untitled session"
  );
}
function status(thread) {
  switch (thread?.status?.type) {
    case "active": {
      const flags = thread.status.activeFlags || [];
      if (flags.includes("waitingOnApproval")) return ["approval", "Approval"];
      if (flags.includes("waitingOnUserInput")) return ["input", "Needs input"];
      return ["working", "Working"];
    }
    case "idle":
      return ["idle", "Idle"];
    case "notLoaded":
      return ["saved", "Saved"];
    case "systemError":
      return ["error", "Error"];
    default:
      return ["unknown", "Unknown"];
  }
}
function pill(thread) {
  const [key, label] = status(thread);
  const node = el("span", "pill", label);
  node.dataset.status = key;
  return node;
}
function shortTime(seconds) {
  if (!seconds) return "";
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - seconds) / 60));
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  const date = new Date(seconds * 1000);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
  });
}
function timeElement(seconds, cls, text) {
  const time = el("time", cls, text);
  if (seconds) {
    const date = new Date(seconds * 1000);
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
  }
  return time;
}
const drafts = new Map();
let filter = "all";
let selected;
let previousTurns;
let previousRequests;
let previousFirst;
let lastError;
const sending = new Set();
let restoreId = new URL(location.href).searchParams.get("thread");
const finePointer = matchMedia("(hover: hover) and (pointer: fine)");
function updateUrl(id, replace = false) {
  const url = new URL(location.href);
  if (id) url.searchParams.set("thread", id);
  else url.searchParams.delete("thread");
  if (url.href !== location.href)
    history[replace ? "replaceState" : "pushState"]({}, "", url);
}
function openThread(id, push = true) {
  if (push) updateUrl(id);
  return client.openThread(id).catch(showError);
}
installNavigator({ client, openThread, threadTitle, pill });
window.addEventListener("popstate", () => {
  $("dialog").close();
  openThread(new URL(location.href).searchParams.get("thread"), false);
});
$("back").onclick = () => openThread(null);
$("refresh").onclick = (event) =>
  busy(event.currentTarget, () => client.refresh());
$("more-sessions").onclick = (event) =>
  busy(event.currentTarget, () => client.loadMoreThreads());
$("older").onclick = (event) =>
  busy(event.currentTarget, () => client.loadOlderTurns());
$("query").oninput = schedule;
$("grouping").onchange = schedule;
$("filters").onclick = (event) => {
  const target = event.target.closest("button[data-filter]");
  if (target) {
    filter = target.dataset.filter;
    schedule();
  }
};
document.addEventListener("keydown", (event) => {
  if (
    event.key === "/" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.target.closest(
      "input,textarea,select,[contenteditable=true],dialog",
    ) &&
    $("catalog").offsetWidth
  ) {
    event.preventDefault();
    $("query").focus();
  }
});

// Preserve focus, expanded tool output and unanswered forms across daemon updates.
const renderedLists = new WeakMap();
function reconcile(container, entries) {
  const existing = renderedLists.get(container) || new Map();
  const remaining = new Map();
  let next = container.firstElementChild;
  for (const { key, version, build } of entries) {
    let record = existing.get(key);
    const sameVersion =
      record &&
      (record.version === version ||
        (Array.isArray(version) &&
          Array.isArray(record.version) &&
          version.length === record.version.length &&
          version.every((item, i) => record.version[i] === item)));
    if (!sameVersion) {
      const node = build();
      if (record) {
        const hadFocus = record.node.contains(document.activeElement);
        if (record.node.open && node.tagName === "DETAILS") node.open = true;
        if (next === record.node) next = node;
        record.node.replaceWith(node);
        if (hadFocus)
          (node.querySelector("button,summary,input,textarea") || node).focus({
            preventScroll: true,
          });
      }
      record = { version, node };
    }
    if (record.node !== next) container.insertBefore(record.node, next);
    next = record.node.nextElementSibling;
    remaining.set(key, record);
  }
  for (const [key, record] of existing)
    if (!remaining.has(key)) record.node.remove();
  renderedLists.set(container, remaining);
}
function sessionRow(thread, elapsed) {
  const li = el("li", "session-entry");
  const row = button("", "session-row", () => openThread(thread.id));
  row.dataset.threadId = thread.id;
  if (thread.id === state.selectedId) row.setAttribute("aria-current", "true");
  const identity = el("span", "identity");
  const labels = el("span", "row-labels");
  const title = el("span", "row-title", threadTitle(thread));
  title.title = title.textContent;
  if (thread.isPinned)
    title.prepend(icon("pin"), el("span", "sr-only", "Pinned. "));
  const project = el("span", "row-project");
  project.title = thread.cwd || thread.id;
  project.append(el("bdi", "", project.title));
  labels.append(title, project);
  identity.append(labels);
  const snippet = el("span", "snippet");
  for (const [label, text] of [
    ["You", thread.latestPrompt],
    ["Codex", thread.lastMessage],
  ]) {
    if (!text) continue;
    const line = el(
      "span",
      `snippet-line ${label === "You" ? "user" : "agent"}`,
    );
    const firstParagraph = text.trim().split(/\n\s*\n/, 1)[0];
    line.append(
      el("b", "", label),
      firstParagraph.replace(/(\*\*|`)(.*?)\1/g, "$2"),
    );
    line.title = text;
    snippet.append(line);
  }
  if (!snippet.childNodes.length)
    snippet.append(el("span", "snippet-line", "—"));
  row.append(
    identity,
    snippet,
    timeElement(thread.updatedAt, "row-time", elapsed),
    pill(thread),
  );
  const pin = button("", "row-pin", (event) =>
    busy(event.currentTarget, () => client.setPinned(!thread.isPinned, thread.id)),
  );
  const action = thread.isPinned ? "Unpin" : "Pin";
  pin.setAttribute("aria-label", `${action} ${threadTitle(thread)}`);
  pin.setAttribute("aria-pressed", String(Boolean(thread.isPinned)));
  pin.title = `${action} session`;
  pin.append(icon("pin"));
  li.append(row, pin);
  return li;
}
function statusGroup(key) {
  return ["approval", "input", "error"].includes(key) ? "attention" : key;
}
const groupNames = {
  attention: "Needs you",
  working: "Working",
  idle: "Ready",
  saved: "Inactive",
  unknown: "Unknown",
};
function catalogEntries(visible, grouping) {
  const groups = new Map();
  for (const { thread, row } of visible) {
    let label, key;
    if (thread.isPinned) {
      key = "pinned";
      label = "Pinned";
    } else if (grouping === "recent") {
      key = "recent";
      label = "Recent";
    } else if (grouping === "status") {
      key = statusGroup(status(thread)[0]);
      label = groupNames[key];
    } else if (grouping === "model") {
      label = thread.model || "Unknown model";
      key = `model/${label}`;
    } else {
      label = thread.cwd || "Unknown directory";
      key =
        grouping === "project" && thread.projectId
          ? `project/${thread.projectId}`
          : `directory/${label}`;
    }
    if (!groups.has(key)) groups.set(key, { label, rows: [] });
    groups.get(key).rows.push(row);
  }
  if (grouping === "recent" && !groups.has("pinned"))
    return groups.get("recent")?.rows ?? [];
  const order = Object.keys(groupNames);
  return [...groups]
    .sort(([a, left], [b, right]) => {
      if (a === "pinned" || b === "pinned") return a === "pinned" ? -1 : 1;
      if (grouping === "status") return order.indexOf(a) - order.indexOf(b);
      return left.label.localeCompare(right.label);
    })
    .flatMap(([key, { label, rows }]) => [
      {
        key: `group/${key}`,
        version: label,
        build: () => {
          const heading = el("li", "group-row");
          heading.append(el("h2", "", label));
          return heading;
        },
      },
      ...rows,
    ]);
}
let catalogThreads, catalogOptions;
function renderCatalog() {
  const threads = state.threads;
  const query = $("query").value.trim().toLowerCase();
  const grouping = $("grouping").value;
  const options = JSON.stringify([
    query,
    grouping,
    filter,
    state.connection,
    state.selectedId,
    state.hasMoreThreads,
  ]);
  if (catalogThreads === threads && catalogOptions === options) return;
  catalogThreads = threads;
  catalogOptions = options;
  const counts = {
    all: threads.length,
    working: 0,
    attention: 0,
    idle: 0,
    saved: 0,
  };
  const visible = [];
  for (const thread of threads) {
    const [key, label] = status(thread);
    const group = statusGroup(key);
    if (group in counts) counts[group]++;
    if (filter !== "all" && group !== filter) continue;
    if (
      query &&
      ![
        threadTitle(thread),
        thread.id,
        thread.cwd,
        thread.latestPrompt,
        thread.lastMessage,
      ].some((s) => s?.toLowerCase().includes(query))
    )
      continue;
    const elapsed = shortTime(thread.updatedAt);
    visible.push({
      thread,
      row: {
        key: thread.id,
        version: JSON.stringify([
          thread.isPinned,
          thread.name,
          thread.preview,
          thread.agentNickname,
          thread.cwd,
          thread.latestPrompt,
          thread.lastMessage,
          thread.updatedAt,
          elapsed,
          label,
          thread.id === state.selectedId,
        ]),
        build: () => sessionRow(thread, elapsed),
      },
    });
  }
  for (const node of $("filters").querySelectorAll("button")) {
    node.setAttribute("aria-pressed", String(node.dataset.filter === filter));
    node.querySelector(".count").textContent = counts[node.dataset.filter];
  }
  reconcile($("session-list"), catalogEntries(visible, grouping));
  $("more-sessions").hidden = !state.hasMoreThreads;
  const empty = $("list-empty");
  empty.hidden = visible.length > 0;
  if (!empty.hidden) {
    if (state.connection !== "connected")
      empty.textContent =
        state.connection === "connecting"
          ? "Connecting to the daemon…"
          : "Waiting for the daemon. If the web server restarted, reopen the private URL printed by the CLI.";
    else if (query || filter !== "all")
      empty.textContent = state.hasMoreThreads
        ? "No matches in the loaded sessions."
        : "No sessions match this filter.";
    else
      empty.textContent =
        "No sessions yet. Start a new session to message Codex.";
  }
}

function inlineText(parent, text) {
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    parent.append(text.slice(offset, match.index));
    if (match[1]) parent.append(el("code", "", match[1]));
    else if (match[2]) parent.append(el("strong", "", match[2]));
    else {
      let url;
      try {
        url = new URL(match[4]);
      } catch {
        /* Local paths remain text. */
      }
      const isWebLink = url && ["https:", "http:"].includes(url.protocol);
      const link = el(isWebLink ? "a" : "span", "", match[3]);
      link.title = match[4];
      if (isWebLink) {
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      parent.append(link);
    }
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}
function markdown(text) {
  const body = el("div", "rich");
  let pre, list, paragraph, fence;
  for (const line of String(text || "").split("\n")) {
    const start = /^\s*(`{3,}|~{3,})/.exec(line);
    if (pre) {
      if (start && start[1][0] === fence[0] && start[1].length >= fence.length)
        pre = null;
      else pre.append(line + "\n");
      continue;
    }
    if (start) {
      fence = start[1];
      pre = el("pre");
      body.append(pre);
      list = paragraph = null;
      continue;
    }
    if (!line.trim()) {
      list = paragraph = null;
      continue;
    }
    const item = /^\s*([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      const tag = /^\d/.test(item[1]) ? "ol" : "ul";
      if (!list || list.localName !== tag) {
        list = el(tag);
        body.append(list);
      }
      const li = el("li");
      inlineText(li, item[2]);
      list.append(li);
      paragraph = null;
      continue;
    }
    list = null;
    const heading = /^(?:#{1,6}\s+|>\s?)(.+)$/.exec(line);
    if (heading) {
      const node = el(line.startsWith(">") ? "blockquote" : "h3");
      inlineText(node, heading[1]);
      body.append(node);
      paragraph = null;
    } else {
      if (!paragraph) {
        paragraph = el("p");
        body.append(paragraph);
      } else paragraph.append("\n");
      inlineText(paragraph, line);
    }
  }
  return body;
}
function userText(content) {
  return (content || [])
    .map((part) => part.text || part.name || part.path || part.type)
    .join("\n");
}
function readableType(type) {
  return String(type || "Tool").replace(/([a-z])([A-Z])/g, "$1 $2");
}
function pretty(value) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function toolBody(item) {
  switch (item.type) {
    case "mcpToolCall":
      return [pretty(item.arguments), pretty(item.error || item.result)]
        .filter(Boolean)
        .join("\n\n");
    case "dynamicToolCall":
      return [pretty(item.arguments), pretty(item.contentItems)]
        .filter(Boolean)
        .join("\n\n");
    case "functionCallOutput":
      return pretty(item.output);
    case "imageGeneration":
      return item.savedPath || item.revisedPrompt || item.status;
    default:
      return pretty(item);
  }
}
function disclosure(kind, label, title, content, meta = "") {
  const details = el("details", "tool");
  details.dataset.itemType = kind;
  const summary = el("summary");
  const titleNode = el("span", "tool-title", title);
  titleNode.title = title || "";
  summary.append(icon("chevron"), el("span", "tool-kind", label), titleNode);
  if (meta) summary.append(el("span", "tool-meta", meta));
  details.append(summary);
  details.ontoggle = () => {
    if (details.open && details.children.length === 1)
      details.append(content());
  };
  return details;
}
function reasoningGroup(items) {
  const parts = items
    .flatMap((item) => [...(item.summary || []), ...(item.content || [])])
    .filter(Boolean);
  const last = items.at(-1);
  const preview = (last.summary?.at(-1) || last.content?.at(-1) || "")
    .trim()
    .split("\n", 1)[0]
    .replace(/^#+\s*|\*\*|__|`/g, "");
  const details = disclosure(
    "reasoning",
    "Reasoning",
    preview,
    () => {
      const content = el("div", "tool-content thought");
      for (const text of parts) content.append(markdown(text));
      if (!parts.length)
        content.textContent = "No reasoning summary available.";
      return content;
    },
    items.length > 1 ? `${items.length} steps` : "",
  );
  details.dataset.itemId = items[0].id;
  return details;
}
function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(1))} s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor(ms / 1000) % 60}s`;
}
function diffBlock(diff) {
  const pre = el("pre", "diff");
  // Keep the patch byte-for-byte copyable, including its final newline.
  for (const line of diff.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const kind = /^(diff --git |index |@@|\+\+\+ |--- )/.test(line)
      ? "hunk"
      : line.startsWith("+")
        ? "added"
        : line.startsWith("-")
          ? "removed"
          : "";
    pre.append(el("span", kind, line));
  }
  return pre;
}
function fileChanges(item) {
  const body = el("div", "tool-content");
  for (const change of item.changes || []) {
    const kind = change.kind?.type;
    const label =
      { add: "Add", delete: "Delete", update: "Update" }[kind] || "Change";
    const path = [change.path, change.kind?.move_path]
      .filter(Boolean)
      .join(" → ");
    body.append(el("p", "file-path", `${label} ${path}`));
    if (change.diff) body.append(diffBlock(change.diff));
  }
  return body;
}
function renderItem(item, turn) {
  if (["userMessage", "agentMessage", "plan"].includes(item.type)) {
    const user = item.type === "userMessage";
    const article = el("article", `message ${user ? "user" : "agent"}`);
    article.dataset.itemType = item.type;
    article.dataset.itemId = item.id;
    const byline = el("header", "byline");
    byline.append(
      el(
        "span",
        "speaker",
        user ? "You" : item.type === "plan" ? "Plan" : "Codex",
      ),
    );
    if (item.phase === "commentary")
      byline.append(el("span", "item-time", "Update"));
    const seconds = item.startedAtMs ? item.startedAtMs / 1000 : turn.startedAt;
    if (seconds)
      byline.append(
        timeElement(
          seconds,
          "item-time",
          new Date(seconds * 1000).toLocaleTimeString(undefined, {
            hour: "numeric",
            minute: "2-digit",
          }),
        ),
      );
    article.append(
      byline,
      user
        ? el("p", "rich plain", userText(item.content))
        : markdown(item.text),
    );
    return article;
  }
  const label =
    {
      commandExecution: "Terminal",
      fileChange: "Files",
      mcpToolCall: "MCP",
      dynamicToolCall: "Tool",
      functionCallOutput: "Output",
      collabAgentToolCall: "Agent",
      subAgentActivity: "Agent",
      webSearch: "Search",
      imageView: "Image",
      imageGeneration: "Image",
      contextCompaction: "Compaction",
    }[item.type] || readableType(item.type);
  const title =
    item.command ||
    (item.server && item.tool ? `${item.server} · ${item.tool}` : item.tool) ||
    item.query ||
    item.name ||
    item.path ||
    item.agentPath ||
    (item.changes || []).map((c) => c.path).join(", ") ||
    "";
  let status =
    {
      inProgress: "Running",
      completed: "Done",
      failed: "Failed",
      declined: "Declined",
    }[item.status] || "";
  if (item.exitCode != null) status = `Exit ${item.exitCode}`;
  const duration =
    item.durationMs ??
    (item.completedAtMs != null && item.startedAtMs != null
      ? item.completedAtMs - item.startedAtMs
      : null);
  const details = disclosure(
    item.type,
    label,
    title,
    () => {
      if (item.type === "fileChange") return fileChanges(item);
      if (item.type === "commandExecution") {
        const body = el("div", "tool-content");
        if (item.cwd) body.append(el("p", "file-path", item.cwd));
        if (item.command) body.append(el("pre", "command", item.command));
        if (item.aggregatedOutput)
          body.append(el("pre", "command-output", item.aggregatedOutput));
        return body;
      }
      return el("pre", "", toolBody(item) || "No output");
    },
    [status, durationText(duration)].filter(Boolean).join(" · "),
  );
  details.dataset.itemId = item.id;
  details.dataset.outcome =
    item.exitCode != null && item.exitCode !== 0 ? "failed" : item.status || "";
  return details;
}
function renderPlan(plan) {
  const box = el("article", "message agent");
  box.dataset.itemType = "plan";
  box.append(el("b", "speaker", "Plan"));
  if (plan.explanation) box.append(markdown(plan.explanation));
  const steps = el("ol", "plan-steps");
  for (const { step, status } of plan.steps) {
    const li = el("li");
    li.dataset.status = status;
    const marker = el(
      "span",
      "plan-marker",
      { completed: "✓", inProgress: "►", pending: "○" }[status] || "•",
    );
    marker.setAttribute(
      "aria-label",
      { completed: "Completed", inProgress: "In progress", pending: "Pending" }[
        status
      ] || status,
    );
    li.append(marker, step);
    steps.append(li);
  }
  box.append(steps);
  return box;
}

function renderRequest(request) {
  const { id, method, params } = request;
  const form = el("form", "request");
  const actions = el("div", "actions");
  const submit = el("button", "primary");
  submit.type = "submit";
  const userInput = method === "item/tool/requestUserInput";
  const permissions = method === "item/permissions/requestApproval";
  const files = method === "item/fileChange/requestApproval";
  const humanCommand =
    method === "item/commandExecution/requestApproval" &&
    params.kind === "humanCommand";
  const hasCommand =
    typeof params.command === "string" && params.command.trim().length > 0;
  const readers = [];
  if (userInput) {
    form.append(el("h3", "", "Codex needs your input"));
    for (const [i, question] of (params.questions || []).entries()) {
      const field = el("fieldset");
      const prompt = question.question || question.header;
      field.append(el("legend", "", prompt));
      const radios = [];
      const addChoice = (label, description) => {
        const choice = el("label", "choice");
        const input = el("input");
        input.type = "radio";
        input.name = `q${i}`;
        input.required = true;
        input.value = label;
        radios.push(input);
        const name = el("span", "", label);
        if (description) name.append(el("small", "", description));
        choice.append(input, name);
        field.append(choice);
        return input;
      };
      for (const option of question.options || [])
        addChoice(option.label, option.description);
      let text;
      let other;
      if (!radios.length || question.isOther) {
        if (radios.length) other = addChoice("Other", "");
        text = el("input", "answer-field");
        text.type = question.isSecret ? "password" : "text";
        text.autocomplete = "off";
        text.setAttribute("aria-label", other ? "Your own answer" : prompt);
        text.required = !other;
        if (other) {
          text.placeholder = "Your own answer";
          text.oninput = () => {
            other.checked = true;
            text.required = true;
          };
          field.onchange = () => {
            text.required = other.checked;
          };
        }
        field.append(text);
      }
      readers.push([
        question.id,
        () =>
          !radios.length || other?.checked
            ? text.value.trim()
            : radios.find((r) => r.checked)?.value,
      ]);
      form.append(field);
    }
    submit.textContent = "Submit answers";
  } else {
    form.append(
      el(
        "h3",
        "",
        permissions
          ? "Review requested permissions"
          : humanCommand
            ? "Human approval required"
            : files
              ? "Review file changes"
              : params.kind === "writeStdin"
                ? "Review terminal input"
                : "Review command",
      ),
    );
    if (params.reason) form.append(el("p", "plain", params.reason));
    if (permissions) form.append(el("pre", "", pretty(params.permissions)));
    if (params.cwd) form.append(el("p", "plain", params.cwd));
    if (hasCommand) form.append(el("pre", "", params.command));
    else if (humanCommand)
      form.append(
        el("p", "", "The daemon did not provide the exact command for review."),
      );
    else if (params.commandActions?.length)
      form.append(el("pre", "", pretty(params.commandActions)));
    if (params.additionalPermissions)
      form.append(el("pre", "", pretty(params.additionalPermissions)));
    if (params.grantRoot)
      form.append(
        el("p", "plain", `Write access for this session: ${params.grantRoot}`),
      );
    if (params.networkApprovalContext)
      form.append(el("pre", "", pretty(params.networkApprovalContext)));
    if (files) {
      const item = state.turns
        .find((turn) => turn.id === params.turnId)
        ?.items.find((item) => item.id === params.itemId);
      if (item?.changes?.length) form.append(el("pre", "", toolBody(item)));
    }
    const allowed =
      params.availableDecisions ??
      (humanCommand ? ["accept", "decline", "cancel"] : null);
    if (!allowed || allowed.includes("decline")) {
      actions.append(
        button("Decline", "secondary", (event) =>
          busy(event.currentTarget, () =>
            client.answer(
              id,
              permissions
                ? { permissions: {}, scope: "turn" }
                : { decision: "decline" },
            ),
          ),
        ),
      );
    }
    if (allowed?.includes("cancel")) {
      actions.append(
        button("Cancel turn", "secondary", (event) =>
          busy(event.currentTarget, () =>
            client.answer(id, { decision: "cancel" }),
          ),
        ),
      );
    }
    submit.hidden =
      (allowed && !allowed.includes("accept")) || (humanCommand && !hasCommand);
    submit.textContent = humanCommand
      ? "Approve once"
      : permissions
        ? "Allow for this turn"
        : "Approve";
  }
  actions.append(submit);
  form.append(actions);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (
      submit.hidden ||
      (humanCommand && (!hasCommand || event.submitter !== submit))
    )
      return;
    busy(submit, async () => {
      let response;
      if (userInput) {
        const answers = Object.create(null);
        for (const [key, read] of readers) {
          const value = read();
          if (!value) throw new Error("Enter an answer for each question.");
          answers[key] = { answers: [value] };
        }
        response = { answers };
      } else
        response = permissions
          ? { permissions: params.permissions, scope: "turn" }
          : { decision: "accept" };
      await client.answer(id, response);
    });
  };
  return form;
}
const scroller = $("history");
function nearLatest() {
  return (
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 65
  );
}
scroller.onscroll = () => {
  $("jump").hidden = nearLatest();
};
$("jump").onclick = () => {
  scroller.scrollTop = scroller.scrollHeight;
};
function renderHistory(changedThread) {
  if (
    !changedThread &&
    previousTurns === state.turns &&
    previousRequests === state.requests
  )
    return;
  const stick = changedThread || nearLatest();
  const oldHeight = scroller.scrollHeight;
  const first = state.turns[0]?.id;
  const prepended =
    !changedThread &&
    first !== previousFirst &&
    state.turns.some((turn) => turn.id === previousFirst);
  previousTurns = state.turns;
  previousFirst = first;
  previousRequests = state.requests;
  const entries = [];
  for (const turn of state.turns) {
    const items = turn.items || [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const key = `${turn.id}/${item.id}`;
      if (item.type === "reasoning") {
        const group = [item];
        while (items[index + 1]?.type === "reasoning")
          group.push(items[++index]);
        entries.push({
          key,
          version: group,
          build: () => reasoningGroup(group),
        });
      } else {
        entries.push({
          key,
          version: item,
          build: () => renderItem(item, turn),
        });
      }
    }
    if (turn.plan)
      entries.push({
        key: `plan/${turn.id}`,
        version: turn.plan,
        build: () => renderPlan(turn.plan),
      });
    if (turn.diff)
      entries.push({
        key: `diff/${turn.id}`,
        version: turn.diff,
        build: () =>
          disclosure("fileChange", "Turn diff", "", () => diffBlock(turn.diff)),
      });
    if (turn.error || turn.status === "interrupted") {
      const message = turn.error?.message || "Turn interrupted";
      entries.push({
        key: `status/${turn.id}`,
        version: message,
        build: () => el("p", "turn-error", message),
      });
    }
  }
  reconcile($("messages"), entries);
  reconcile(
    $("requests"),
    state.requests
      .filter((r) => r.params.threadId === state.selectedId)
      .map((r) => ({ key: r.id, version: r, build: () => renderRequest(r) })),
  );
  if (prepended) scroller.scrollTop += scroller.scrollHeight - oldHeight;
  else if (stick) scroller.scrollTop = scroller.scrollHeight;
  $("jump").hidden = nearLatest();
}
function writeDraft(id, text) {
  if (!id) return;
  if (text) drafts.set(id, text);
  else drafts.delete(id);
  try {
    if (text) sessionStorage.setItem(`codex-draft:${id}`, text);
    else sessionStorage.removeItem(`codex-draft:${id}`);
  } catch {
    // The in-memory draft remains available when tab storage is full or disabled.
  }
}
function readDraft(id) {
  if (!id) return "";
  if (drafts.has(id)) return drafts.get(id);
  try {
    return sessionStorage.getItem(`codex-draft:${id}`) ?? "";
  } catch {
    return "";
  }
}
const commands = [
  ["model", "Choose a model and reasoning effort"],
  ["skills", "Mention an enabled skill from this workspace"],
  ["new", "Start a session in this working directory"],
  ["resume", "Open a saved session by name or ID"],
  ["fork", "Branch the current conversation"],
  ["rename", "Rename this session"],
  ["archive", "Archive this session"],
  ["compact", "Summarize this conversation to free context"],
  ["agents", "Return to the session list"],
  ["copy", "Copy the latest visible reply"],
  ["status", "Show session settings and token usage"],
  ["pwd", "Show the working directory"],
];
const messageBox = $("message");
let pickerKey = "",
  dismissedPicker = "",
  manualCommands = false;
let pickerOptions = [],
  pickerIndex = 0,
  pickerContext = null;

function completionAtCaret() {
  if (
    !state?.thread ||
    state.loadingThread ||
    state.connection !== "connected" ||
    state.thread.canAcceptDirectInput === false
  )
    return null;
  const start = messageBox.selectionStart,
    end = messageBox.selectionEnd;
  if (manualCommands)
    return { kind: "command", query: "", start, end, manual: true };
  if (document.activeElement !== messageBox || start !== end) return null;
  const left = messageBox.value.slice(0, start),
    right = messageBox.value.slice(end);
  const slash = /^\/([\w-]*)$/.exec(left);
  if (slash)
    return {
      kind: "command",
      query: slash[1],
      start: 0,
      end: end + right.match(/^[\w-]*/)[0].length,
    };
  const skill = /\$([\w:-]*)$/.exec(left);
  if (skill)
    return {
      kind: "skill",
      query: skill[1],
      start: start - skill[0].length,
      end: end + right.match(/^[\w:-]*/)[0].length,
    };
  return null;
}
function hidePicker() {
  $("composer-picker").hidden = true;
  pickerOptions = [];
  messageBox.removeAttribute("aria-activedescendant");
  $("command-trigger").setAttribute("aria-expanded", "false");
  $("skill-trigger").setAttribute("aria-expanded", "false");
}
function dismissPicker() {
  dismissedPicker = pickerKey;
  manualCommands = false;
  hidePicker();
}
function markOption(index, scroll) {
  const list = $("composer-options");
  list.children[pickerIndex]?.setAttribute("aria-selected", "false");
  pickerIndex = index;
  const active = list.children[index];
  if (!active) {
    messageBox.removeAttribute("aria-activedescendant");
    return;
  }
  active.setAttribute("aria-selected", "true");
  messageBox.setAttribute("aria-activedescendant", active.id);
  if (scroll) active.scrollIntoView({ block: "nearest" });
}
function showOptions(options, empty) {
  pickerOptions = options;
  const list = $("composer-options");
  list.replaceChildren(
    ...options.map((option, i) => {
      const row = el("div");
      row.id = `composer-choice-${i}`;
      row.dataset.index = i;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.append(
        el("strong", "", option.label),
        el("small", "", option.detail),
      );
      return row;
    }),
  );
  $("picker-empty").textContent = empty;
  $("picker-empty").hidden = options.length > 0;
  markOption(0, false);
}
function updatePicker() {
  const context = completionAtCaret();
  const key = context
    ? JSON.stringify([
        selected,
        state.thread.cwd,
        state.skillsRevision,
        context,
      ])
    : "";
  if (key === pickerKey) return;
  pickerKey = key;
  pickerContext = context;
  if (!context || key === dismissedPicker) {
    hidePicker();
    return;
  }
  dismissedPicker = "";
  const skills = context.kind === "skill";
  $("composer-picker").hidden = false;
  $("command-trigger").setAttribute("aria-expanded", String(!skills));
  $("skill-trigger").setAttribute("aria-expanded", String(skills));
  $("picker-title").textContent = skills ? "Workspace skills" : "Commands";
  $("picker-hint").textContent = skills
    ? "↑↓ choose · Enter to insert"
    : "↑↓ choose · Tab to complete";
  const query = context.query.toLowerCase();
  function matching(options) {
    return options
      .filter(
        (option) =>
          option.name.toLowerCase().includes(query) ||
          option.detail.toLowerCase().includes(query),
      )
      .sort(
        (a, b) =>
          Number(b.name.toLowerCase().startsWith(query)) -
          Number(a.name.toLowerCase().startsWith(query)),
      );
  }
  if (!skills) {
    const options = commands
      .filter(
        ([name]) =>
          !state.activeTurnId || !["compact", "new", "fork"].includes(name),
      )
      .map(([name, detail]) => ({ name, label: `/${name}`, detail }));
    showOptions(matching(options), "No matching commands");
    return;
  }
  showOptions([], "Loading skills…");
  client
    .listSkills()
    .then((catalog) => {
      if (pickerKey !== key || $("composer-picker").hidden) return;
      const counts = new Map();
      for (const skill of catalog)
        counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
      showOptions(
        matching(
          catalog.map((skill) => {
            const duplicate = counts.get(skill.name) > 1;
            const detail =
              skill.interface?.shortDescription ||
              skill.shortDescription ||
              skill.description ||
              "";
            return {
              name: skill.name,
              label: `$${skill.name}`,
              detail: duplicate ? `${detail} · ${skill.path}` : detail,
              insert: duplicate
                ? `[$${skill.name}](skill://${skill.path})`
                : `$${skill.name}`,
            };
          }),
        ),
        "No matching skills",
      );
    })
    .catch((error) => {
      if (pickerKey === key) showOptions([], error.message);
    });
}
function replaceRange(text, start, end) {
  messageBox.setRangeText(text, start, end, "end");
  messageBox.focus({ preventScroll: true });
  messageBox.dispatchEvent(new Event("input"));
}
function beginSkill(replaceCommand = false) {
  manualCommands = false;
  dismissedPicker = "";
  pickerKey = "";
  const start = replaceCommand ? 0 : messageBox.selectionStart;
  const end = replaceCommand
    ? messageBox.value.length
    : messageBox.selectionEnd;
  const pad = start && !/\s/.test(messageBox.value[start - 1]) ? " " : "";
  replaceRange(pad + "$", start, end);
}
function chooseOption(completeOnly) {
  const option = pickerOptions[pickerIndex],
    context = pickerContext;
  if (!option || !context) return;
  dismissPicker();
  if (context.kind === "skill" || (completeOnly && !context.manual)) {
    const insert = option.insert || option.label;
    const tail = messageBox.value.slice(context.end);
    replaceRange(
      insert + (!tail || !/^\s|^[,.;!?)]/.test(tail) ? " " : ""),
      context.start,
      context.end,
    );
  } else if (context.manual) {
    runCommand(option.name, "", true).catch(showError);
  } else {
    replaceRange(option.label, context.start, context.end);
    $("composer").requestSubmit($("send"));
  }
}
$("composer-options").onmousedown = (event) => event.preventDefault();
$("composer-options").onclick = (event) => {
  const option = event.target.closest('[role="option"]');
  if (!option) return;
  markOption(Number(option.dataset.index), false);
  chooseOption(false);
};
$("command-trigger").onclick = () => {
  if (!$("composer-picker").hidden && pickerContext?.kind === "command") {
    dismissPicker();
    return;
  }
  messageBox.focus({ preventScroll: true });
  manualCommands = true;
  pickerKey = dismissedPicker = "";
  updatePicker();
};
$("skill-trigger").onclick = () => beginSkill();
messageBox.addEventListener("click", updatePicker);
messageBox.addEventListener("select", updatePicker);
messageBox.addEventListener("keyup", (event) => {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
    updatePicker();
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#composer")) dismissPicker();
});
$("composer").addEventListener("focusout", (event) => {
  if (event.relatedTarget && !$("composer").contains(event.relatedTarget))
    dismissPicker();
});

function showFacts(title, facts) {
  const body = el("dl", "command-facts");
  for (const [label, value] of facts)
    if (value != null && value !== "")
      body.append(
        el("dt", "", label),
        el("dd", "", typeof value === "object" ? JSON.stringify(value) : value),
      );
  const close = button("Close", "secondary", () => $("dialog").close());
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    $("dialog").close();
  };
  dialog(title, body, [close]);
}
async function modelCommand(args) {
  const thread = state.thread;
  const models = await client.listModels();
  if (state.selectedId !== thread.id)
    throw new Error("The selected session changed.");
  if (!models.length) throw new Error("The daemon did not return any models.");
  const current =
    models.find((model) => model.model === thread.model) ||
    models.find((model) => model.isDefault) ||
    models[0];
  if (args) {
    const match = /^(?:(?!-)(\S+))?(?:\s*--reasoning(?:=|\s+)(\S+))?$/.exec(
      args,
    );
    if (!match)
      throw new Error("Use /model MODEL or /model MODEL --reasoning LEVEL.");
    const chosen = match[1]
      ? models.find(
          (model) => model.model === match[1] || model.id === match[1],
        )
      : current;
    if (!chosen)
      throw new Error("Unknown model. Use /model to view available models.");
    if (
      match[2] &&
      !chosen.supportedReasoningEfforts.some(
        (option) => option.reasoningEffort === match[2],
      )
    )
      throw new Error("That reasoning effort is unavailable for this model.");
    await client.setModel(
      chosen.model,
      match[2] ||
        (chosen.model === thread.model
          ? undefined
          : chosen.defaultReasoningEffort),
    );
    return;
  }
  const body = el("div", "model-choices"),
    model = el("select", "answer-field"),
    effort = el("select", "answer-field");
  const first = el("label", "", "Model"),
    second = el("label", "", "Reasoning effort");
  first.append(model);
  second.append(effort);
  body.append(first, second);
  for (const m of models)
    model.append(new Option(m.displayName || m.model, m.model));
  model.value = current.model;
  function efforts() {
    const target = models.find((m) => m.model === model.value);
    effort.replaceChildren(
      ...target.supportedReasoningEfforts.map(
        (o) => new Option(o.reasoningEffort, o.reasoningEffort),
      ),
    );
    effort.value =
      target.model === thread.model &&
      [...effort.options].some((o) => o.value === thread.reasoningEffort)
        ? thread.reasoningEffort
        : target.defaultReasoningEffort;
    second.hidden = !effort.options.length;
  }
  efforts();
  model.onchange = efforts;
  const save = el("button", "primary", "Use model");
  save.type = "submit";
  $("dialog-form").onsubmit = (event) => {
    event.preventDefault();
    busy(save, async () => {
      if (state.selectedId !== thread.id)
        throw new Error("The selected session changed.");
      await client.setModel(model.value, effort.value || undefined);
      $("dialog").close();
    });
  };
  dialog("Model and reasoning", body, [
    button("Cancel", "secondary", () => $("dialog").close()),
    save,
  ]);
  model.focus();
}
async function runCommand(name, args, manual = false) {
  if (!commands.some(([cmd]) => cmd === name))
    throw new Error(
      `Unknown web command /${name}. Type / to see available commands.`,
    );
  if (args && !["new", "model", "rename", "resume"].includes(name))
    throw new Error(`/${name} does not take arguments.`);
  const thread = state.thread;
  if (!thread) throw new Error("Open a session to use commands.");
  if (state.activeTurnId && ["compact", "new", "fork"].includes(name))
    throw new Error(
      `Wait for the current turn to finish before using /${name}.`,
    );
  switch (name) {
    case "new": {
      const id = await client.createSession(thread.cwd);
      updateUrl(id);
      if (args) await client.renameSession(args);
      return;
    }
    case "fork":
      return forkSelectedSession();
    case "resume": {
      const matches = state.threads.filter(
        (row) => row.id === args || row.name === args,
      );
      if (
        args &&
        (matches.length === 1 || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(args))
      )
        return openThread(matches[0]?.id || args);
      $("switch-session").click();
      if (args) {
        $("navigator-search").value = args;
        $("navigator-search").dispatchEvent(new Event("input"));
      }
      return;
    }
    case "rename":
      return args ? client.renameSession(args) : editDialog("rename");
    case "archive":
      return editDialog("archive");
    case "agents":
      return openThread(null);
    case "skills":
      return beginSkill(!manual);
    case "model":
      return modelCommand(args);
    case "compact":
      return client.compact();
    case "pwd":
      return showFacts("Working directory", [["Directory", thread.cwd]]);
    case "status":
      return showFacts("Session status", [
        ["Session", threadTitle(thread)],
        ["Thread ID", thread.id],
        ["Directory", thread.cwd],
        ["State", status(thread)[1]],
        ["Model", thread.model],
        ["Provider", thread.modelProvider],
        ["Reasoning", thread.reasoningEffort],
        ["Approval", thread.approvalPolicy],
        ["Sandbox", thread.sandbox?.type],
        [
          "Total tokens",
          state.tokenUsage?.total?.totalTokens?.toLocaleString(),
        ],
        [
          "Context window",
          state.tokenUsage?.modelContextWindow?.toLocaleString(),
        ],
      ]);
    case "copy": {
      const reply = state.turns
        .toReversed()
        .flatMap((turn) => turn.items.toReversed())
        .find((item) => item.type === "agentMessage" && item.text)?.text;
      if (!reply) throw new Error("There is no reply to copy.");
      try {
        await navigator.clipboard.writeText(reply);
      } catch {
        showFacts("Copy reply", [["Reply", reply]]);
      }
      return;
    }
  }
}

function composerState() {
  const readOnly = state.thread?.canAcceptDirectInput === false;
  const online = state.connection === "connected";
  const writable = online && state.thread && !state.loadingThread && !readOnly;
  $("message").disabled = readOnly || !state.selectedId;
  $("parent-session").hidden = !(readOnly && state.thread?.parentThreadId);
  $("send").disabled =
    !writable || !$("message").value.trim() || sending.has(state.selectedId);
  $("command-trigger").disabled = $("skill-trigger").disabled = !writable;
  $("queue-message").hidden = !state.activeTurnId || readOnly;
  $("queue-message").disabled =
    $("send").disabled ||
    !state.activeTurnId ||
    /^\/[a-z]/i.test(messageBox.value);
  updatePicker();
  $("send").querySelector("span").textContent = state.activeTurnId
    ? "Steer"
    : "Send";
  $("stop").hidden = !state.activeTurnId || readOnly;
  $("stop").disabled =
    !writable || !state.activeTurnId || pendingButtons.has($("stop"));
  $("composer-status").textContent = readOnly
    ? "Read-only session"
    : !online
      ? "Reconnecting…"
      : state.loadingThread
        ? "Opening session…"
        : state.activeTurnId
          ? "Codex is working"
          : finePointer.matches
            ? "Shift + Enter for a new line"
            : "";
}
$("message").oninput = () => {
  manualCommands = false;
  dismissedPicker = "";
  writeDraft(selected, $("message").value);
  if (state) composerState();
};
$("message").onkeydown = (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (!$("composer-picker").hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissPicker();
      return;
    }
    if (
      pickerOptions.length &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        markOption(
          (pickerIndex +
            pickerOptions.length +
            (event.key === "ArrowUp" ? -1 : 1)) %
            pickerOptions.length,
          true,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        chooseOption(event.key === "Tab");
        return;
      }
    }
  }
  if (
    event.key === "Enter" &&
    !event.isComposing &&
    !event.shiftKey &&
    !event.altKey &&
    (event.ctrlKey || event.metaKey || finePointer.matches)
  ) {
    event.preventDefault();
    if (!$("send").disabled) $("composer").requestSubmit($("send"));
  }
};
$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const queue = event.submitter === $("queue-message");
  if ($("send").disabled || (queue && $("queue-message").disabled)) return;
  const id = state.selectedId;
  const text = $("message").value;
  sending.add(id);
  composerState();
  try {
    const command = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(
      text.trimEnd(),
    );
    if (command) {
      dismissPicker();
      await runCommand(command[1].toLowerCase(), (command[2] || "").trim());
    } else if (queue) await client.queue(text);
    else await client.send(text);
    if (readDraft(id) === text) {
      writeDraft(id, "");
      if (state.selectedId === id && $("message").value === text)
        $("message").value = "";
    }
  } catch (error) {
    showError(error);
  } finally {
    sending.delete(id);
    composerState();
  }
};
$("parent-session").onclick = () => {
  if (state.thread?.parentThreadId) openThread(state.thread.parentThreadId);
};
$("stop").onclick = (event) =>
  busy(event.currentTarget, () => client.interrupt());

function dialog(title, body, buttons) {
  const node = $("dialog");
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(body);
  $("dialog-actions").replaceChildren(...buttons);
  if (!node.open) node.showModal();
  const firstInput = $("dialog-body").querySelector("input");
  if (firstInput) {
    firstInput.focus();
    firstInput.select();
  }
}
function editDialog(mode) {
  const id = state?.selectedId;
  const creating = mode === "create";
  const archiving = mode === "archive";
  const title = creating
    ? "New session"
    : archiving
      ? "Archive session?"
      : "Rename session";
  let field, body;
  if (archiving) {
    body = el(
      "p",
      "",
      `Archive “${threadTitle(state.thread)}” and its spawned child sessions? They will leave the session list.`,
    );
  } else {
    body = el(
      "label",
      "",
      creating ? "Working directory (optional)" : "Session name",
    );
    field = el("input", "answer-field");
    field.required = !creating;
    field.autocomplete = "off";
    if (creating) field.placeholder = "Use the launch directory";
    else field.value = state.thread?.name || "";
    body.append(field);
  }
  const cancel = button("Cancel", "secondary", () => $("dialog").close());
  const submit = el(
    "button",
    archiving ? "secondary danger" : "primary",
    creating ? "Create session" : archiving ? "Archive" : "Save name",
  );
  submit.type = "submit";
  let pending = false;
  $("dialog-form").onsubmit = async (event) => {
    event.preventDefault();
    if (pending) return;
    pending = true;
    submit.disabled = true;
    try {
      if (!creating && state.selectedId !== id)
        throw new Error(
          "The selected session changed. Open its actions again.",
        );
      if (creating) {
        const created = await client.createSession(
          field.value.trim() || undefined,
        );
        updateUrl(created);
      } else if (archiving) {
        await client.archiveSession();
        updateUrl(null, true);
      } else {
        if (!field.value.trim()) throw new Error("Enter a session name.");
        await client.renameSession(field.value.trim());
      }
      $("dialog").close();
      if (creating) requestAnimationFrame(() => $("message").focus());
    } catch (error) {
      showError(error);
    } finally {
      pending = false;
      submit.disabled = false;
    }
  };
  dialog(title, body, [cancel, submit]);
}
$("new-session").onclick = () => editDialog("create");
async function forkSelectedSession() {
  const id = await client.forkSession();
  if (id === state.selectedId) updateUrl(id);
  $("dialog").close();
}
$("thread-actions").onclick = () => {
  $("dialog-form").onsubmit = (event) => event.preventDefault();
  const pinned = state.thread.isPinned;
  const id = state.selectedId;
  dialog("Session actions", el("p", "", threadTitle(state.thread)), [
    button("Cancel", "secondary", () => $("dialog").close()),
    button(pinned ? "Unpin" : "Pin", "secondary", (event) =>
      busy(event.currentTarget, async () => {
        if (state.selectedId !== id)
          throw new Error("The selected session changed.");
        await client.setPinned(!pinned);
        $("dialog").close();
      }),
    ),
    button("Rename", "secondary", () => editDialog("rename")),
    button("Fork", "secondary", (event) =>
      busy(event.currentTarget, forkSelectedSession),
    ),
    button("Archive", "secondary danger", () => editDialog("archive")),
  ]);
};

function renderQueue() {
  const queued = state.queued;
  $("queued").hidden = !queued.length;
  $("queued-count").textContent = `Queued (${queued.length})`;
  reconcile($("queued-list"), queued.map((item) => {
    const text = item.content ?? item.input ?? [];
    const preview = text.filter((part) => part.type === "text").map((part) => part.text).join(" ");
    return { key: item.id, version: preview, build() {
      const row = el("li");
      const label = el("span", "", preview);
      label.title = preview;
      const remove = button("Remove", "secondary", (event) => busy(event.currentTarget, () => client.removeQueued(item.id)));
      remove.setAttribute("aria-label", `Remove queued message ${preview.slice(0, 80)}`);
      row.append(label, remove);
      return row;
    }};
  }));
}
function render() {
  if (!state) return;
  const online = state.connection === "connected";
  const connection = $("connection");
  connection.textContent = online
    ? "Connected"
    : state.connection === "connecting"
      ? "Connecting"
      : "Reconnecting";
  connection.dataset.state = state.connection;
  $("new-session").disabled = !online;
  $("refresh").disabled = !online || pendingButtons.has($("refresh"));
  if (state.error && state.error !== lastError) showError(state.error);
  lastError = state.error;
  if (online && restoreId) {
    const id = restoreId;
    restoreId = null;
    openThread(id, false);
  }
  const id = state.selectedId;
  const changedThread = selected !== id;
  const detail = Boolean(id);
  $("workspace").classList.toggle("reading", detail);
  $("conversation").hidden = !detail;
  renderCatalog();
  if (changedThread) {
    if (!id && selected) updateUrl(null, true);
    selected = id;
    $("message").value = readDraft(id);
    if (detail) $("conversation-title").focus({ preventScroll: true });
    else if (previousTurns) $("catalog-title").focus({ preventScroll: true });
    previousTurns = previousRequests = previousFirst = undefined;
  }
  if (!detail) {
    document.title = "Agents · Codex";
    return;
  }
  const thread =
    state.thread || state.threads.find((thread) => thread.id === id);
  const title = thread ? threadTitle(thread) : "Opening session…";
  document.title = `${title} · Codex`;
  $("conversation-title").textContent = title;
  $("conversation-title").title = title;
  $("thread-location").textContent = thread?.cwd || "";
  $("thread-location").title = thread?.cwd || "";
  $("thread-status").replaceChildren(...(thread ? [pill(thread)] : []));
  $("thread-actions").disabled = !online || !state.thread;
  $("older").hidden = !state.hasOlderTurns;
  $("conversation-empty").hidden =
    state.turns.some((turn) => turn.items?.length || turn.error) ||
    state.requests.length > 0;
  $("conversation-empty").textContent = state.loadingThread
    ? "Opening conversation…"
    : "No messages yet.";
  renderHistory(changedThread);
  renderQueue();
  composerState();
}
if (token && /^[a-zA-Z0-9_-]+$/.test(token)) client.start();
else {
  $("connection").textContent = "Disconnected";
  $("list-empty").textContent =
    "Open the private URL printed by the Codex CLI to view your sessions.";
  $("refresh").disabled = true;
}
window.addEventListener("pagehide", (event) => {
  if (!event.persisted) client.close();
});
