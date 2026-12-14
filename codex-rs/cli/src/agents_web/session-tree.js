import { spawnedSessionParent } from "./daemon.js";
import { isCompositionKey } from "./navigation.js";
export { spawnedSessionParent } from "./daemon.js";

export function agentName(thread) {
  const path = thread?.source?.subAgent?.thread_spawn?.agent_path;
  return (typeof path === "string" && path) || thread?.agentNickname || "";
}

// Include the ancestry of matches, even when a parent is outside the current catalog page.
export function sessionForest(entries, threads) {
  const known = new Map(threads.map(thread => [thread.id, thread]));
  const matches = new Map(entries.map(entry => [entry.thread.id, entry]));
  const nodes = new Map(), resolved = new Set(), roots = [];
  function node(id, representative) {
    if (!nodes.has(id)) nodes.set(id, { id, thread: known.get(id), match: matches.get(id), representative, children: [] });
    return nodes.get(id);
  }
  for (const entry of entries) {
    let current = node(entry.thread.id, entry);
    const path = [], seen = new Set();
    while (!resolved.has(current.id) && !seen.has(current.id)) {
      path.push(current);
      seen.add(current.id);
      const parent = spawnedSessionParent(current.thread);
      if (!parent) { current = null; break; }
      current = node(parent, entry);
    }
    // Keep every member of a malformed cycle reachable as an independent session.
    const cycle = current && seen.has(current.id) ? path.indexOf(current) : -1;
    for (let i = 0; i < path.length; i++) {
      const child = path[i], parent = path[i + 1] || current;
      if (!parent || (cycle >= 0 && i >= cycle)) roots.push(child);
      else parent.children.push(child);
      resolved.add(child.id);
    }
  }
  return roots;
}

function navigateSessionTree(event) {
  if ((event.key !== "ArrowLeft" && event.key !== "ArrowRight") || event.defaultPrevented ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isCompositionKey(event)) return;
  const control = event.target;
  if (control !== document.activeElement || !control.matches(".session-row[data-thread-id], .agent-branch-toggle") ||
      control.closest("[hidden], [inert], [data-swipe-stage]")) return;
  const entry = control.closest("li"), branch = entry?.agentBranch;
  const toggle = branch?.firstElementChild, open = toggle?.getAttribute("aria-expanded") === "true";
  const parentList = entry?.parentElement;
  const parentToggle = parentList?.matches(".agent-children") ? parentList.previousElementSibling : null;
  const right = event.key === "ArrowRight";
  const changeBranch = toggle && (right ? !open : open);
  const destination = right ? branch?.lastElementChild.querySelector(".session-row, .agent-branch-toggle") : parentToggle;
  if (!changeBranch && !destination) return;
  event.preventDefault();
  // Holding an arrow must not continue into another branch after focus moves.
  if (event.repeat) return;
  if (changeBranch) toggle.click();
  else destination.focus();
}

export function installSessionTree({ list, el, icon, reconcile, title, activate, refresh }) {
  const expanded = new Set(), foldedMatches = new Set();
  let lastScope, account;
  list.addEventListener("keydown", navigateSessionTree);

  function render(entries, threads, view) {
    if (account !== view.account) {
      account = view.account;
      expanded.clear();
      lastScope = undefined;
    }
    if (lastScope !== view.scope) {
      lastScope = view.scope;
      foldedMatches.clear();
    }
    const roots = sessionForest(entries, threads);
    function wrap(branch) {
      const { id, thread, match, children } = branch;
      const name = (thread && (agentName(thread) || title(thread))) || `Parent session · ${id.slice(-8)}`;
      const base = match?.row || {
        key: "agent-parent/" + id, version: [view.account, name],
        build() {
          const node = el("li", "agent-parent-context");
          node.id = "session-entry-agent-parent/" + id;
          const label = el("bdi", "", name);
          label.dir = "auto";
          node.append(label);
          return node;
        },
      };
      return { ...base, update(node, shown = true) {
        if (shown && match) view.preferred?.add(id);
        if (base.update) base.update(node, shown);
        else node.hidden = !shown;
        let panel = node.agentBranch;
        if (!children.length) {
          if (panel) { panel.remove(); node.agentBranch = null; view.changed(); }
          return;
        }
        if (!panel) {
          panel = node.agentBranch = el("div", "agent-branch");
          const toggle = el("button", "agent-branch-toggle"), caption = el("span");
          toggle.type = "button";
          toggle.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight");
          toggle.append(icon("chevron"), caption);
          const list = el("ul", "agent-children");
          list.id = "session-agent-children-" + id;
          toggle.setAttribute("aria-controls", list.id);
          activate(toggle, () => {
            const folded = toggle.getAttribute("aria-expanded") === "true";
            if (lastScope) {
              if (folded) foldedMatches.add(id); else foldedMatches.delete(id);
            } else if (folded) expanded.delete(id); else expanded.add(id);
            refresh();
          }, () => toggle.isConnected && !toggle.closest("[hidden], [inert]") && id);
          panel.append(toggle, list);
          node.append(panel);
          view.changed();
        }
        const toggle = panel.firstElementChild, list = panel.lastElementChild;
        const open = view.scope ? !foldedMatches.has(id) : expanded.has(id);
        list.toggleAttribute("data-compact", !view.scope);
        const statuses = children.map(child => view.agentStatus(id, child.thread));
        const units = children.length === 1 ? "agent" : "agents";
        const count = `${children.length} ${units}`;
        const caption = statuses.some(status => status && !["Unknown", "Idle", "Saved"].includes(status))
          ? `${statuses.filter(status => status === "Completed").length} of ${count} completed` : count;
        if (toggle.lastElementChild.textContent !== caption) toggle.lastElementChild.textContent = caption;
        toggle.setAttribute("aria-label", caption + " · " + name);
        toggle.setAttribute("aria-expanded", String(open));
        list.setAttribute("aria-label", "Agents spawned by " + name);
        list.hidden = !open;
        if (reconcile(list, shown && open ? children.map(wrap) : [])) view.changed();
      }};
    }
    return roots.map(root => {
      const representative = root.match || root.representative;
      return { ...representative, thread: root.thread || { ...representative.thread, id: root.id, isPinned: false }, row: wrap(root) };
    });
  }
  return { render };
}
