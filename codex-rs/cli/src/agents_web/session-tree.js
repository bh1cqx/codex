import { recordedAgentPath, spawnedSessionParent } from "./daemon.js";
import { isCompositionKey, markCatalogMatch } from "./navigation.js";
export { spawnedSessionParent } from "./daemon.js";

export function agentName(thread) {
  return recordedAgentPath(thread) || thread?.agentNickname || "";
}

const childProblems = ["Failed", "Interrupted", "Stopped", "Unavailable", "Unknown"];
const withoutOutcome = new Set(["Unknown", "Idle", "Saved"]);

export function confirmedAgentOutcome(status) {
  return status && !withoutOutcome.has(status) ? status : "";
}

export function agentOutcomeText(counts) {
  return childProblems.filter(status => counts.has(status))
    .map(status => `${counts.get(status)} ${status.toLowerCase()}`).join(" · ");
}

export function agentRowIssue(outcome, statusKey, lastTurnFailed) {
  if (outcome === "Failed") return statusKey === "error" || lastTurnFailed ? "" : "Failed";
  if (outcome === "Waiting for approval") return statusKey === "approval" ? "" : "Awaiting approval";
  if (outcome === "Needs input") return statusKey === "input" ? "" : "Needs input";
  return ["Interrupted", "Stopped", "Unavailable"].includes(outcome) ? outcome : "";
}

export function agentBranchSummary(statuses, hiddenStatuses = []) {
  const counts = new Map();
  for (const status of statuses) {
    if (confirmedAgentOutcome(status))
      counts.set(status, (counts.get(status) || 0) + 1);
  }
  let completed = counts.get("Completed") || 0, hasOutcome = counts.size > 0;
  for (const status of hiddenStatuses) {
    if (status === "Completed") completed++;
    if (confirmedAgentOutcome(status)) hasOutcome = true;
  }
  const total = statuses.length + hiddenStatuses.length;
  const count = `${total} ${total === 1 ? "agent" : "agents"}`;
  const progress = hasOutcome ? `${completed} of ${count} completed` : count;
  const input = counts.get("Needs input"), approval = counts.get("Waiting for approval");
  const issues = [
    input && (input === 1 ? "1 needs input" : `${input} need input`),
    approval && `${approval} awaiting approval`,
    agentOutcomeText(counts),
  ].filter(Boolean).join(" · ");
  return { progress, issues, failed: counts.has("Failed") };
}

function earlierBell(first, other) {
  return other && (!first || other.bellId < first.bellId) ? other : first;
}

function repeatedLabels(labels) {
  const first = new Map(), repeated = new Set();
  for (const [index, label] of labels.entries()) {
    const key = label.trim().replace(/\s+/gu, " ").normalize("NFC").toLocaleLowerCase();
    if (first.has(key)) {
      repeated.add(first.get(key));
      repeated.add(index);
    } else first.set(key, index);
  }
  return repeated;
}

export function agentBellLabels(actions, directoryLabel) {
  const labels = actions.map(action => action.label);
  if (labels.length < 2) return labels;
  const ambiguous = repeatedLabels(labels);
  if (!ambiguous.size) return labels;
  for (const index of ambiguous) {
    const { cwd } = actions[index];
    if (cwd) labels[index] += " · " + directoryLabel(cwd);
  }
  const shared = repeatedLabels(labels);
  for (const index of ambiguous) {
    const { cwd, id } = actions[index];
    if (!cwd || shared.has(index)) labels[index] += " · Session " + id.slice(-8);
  }
  // A literal title can include the same suffix, and two session IDs can share their last eight characters.
  for (const index of repeatedLabels(labels)) {
    if (ambiguous.has(index)) labels[index] = "Session " + actions[index].id + " · " + actions[index].label;
  }
  return labels;
}

function setBellLabel(button, label) {
  if (button.title === label) return;
  button.title = label;
  button.setAttribute("aria-label", label);
}

// Include the ancestry of matches, even when a parent is outside the current catalog page.
export function sessionForest(entries, threads, includeHiddenChildren = false, ringingOwners, waitingAgents, nodes = new Map()) {
  if (!entries.length) return [];
  const known = new Map();
  for (const thread of threads) known.set(thread.id, thread);
  const roots = [];
  for (const entry of entries) {
    let id = entry.thread.id;
    let existing = nodes.get(id);
    if (existing) {
      existing.match = entry;
      continue;
    }
    const path = [];
    do {
      const thread = known.get(id);
      const child = { id, thread, match: undefined, representative: entry, children: [] };
      nodes.set(id, child);
      path.push(child);
      id = spawnedSessionParent(thread);
      existing = id && nodes.get(id);
    } while (id && !existing);
    path[0].match = entry;
    // Keep every member of a malformed cycle reachable as an independent session.
    const cycle = existing ? path.indexOf(existing) : -1;
    for (let i = 0; i < path.length; i++) {
      const child = path[i], parent = path[i + 1] || existing;
      if (!parent || (cycle >= 0 && i >= cycle)) roots.push(child);
      else parent.children.push(child);
    }
  }
  if (ringingOwners?.size || waitingAgents?.size) {
    // Count from the leaves up so each reachable agent contributes once to its ancestors.
    const ordered = roots.slice();
    for (const branch of ordered) for (const child of branch.children) ordered.push(child);
    for (const branch of ordered.reverse()) {
      branch.agentsWithBells = 0;
      let inputs = 0, approvals = 0, nestedInputs = 0, nestedApprovals = 0, first;
      for (const child of branch.children) {
        const outcome = child.match && waitingAgents?.get(child.id);
        if (outcome === "Needs input") {
          inputs++;
          first ??= child.id;
        } else if (outcome === "Waiting for approval") {
          approvals++;
          first ??= child.id;
        }
        if (child.waiting) {
          nestedInputs += child.waiting.inputs;
          nestedApprovals += child.waiting.approvals;
          first ??= child.waiting.first;
        }
        branch.agentsWithBells += child.agentsWithBells;
        branch.nextAgentBell = earlierBell(branch.nextAgentBell, child.nextAgentBell);
        if (child.match && ringingOwners?.has(child.id)) {
          branch.agentsWithBells++;
          branch.nextAgentBell = earlierBell(branch.nextAgentBell, ringingOwners.get?.(child.id));
        }
      }
      if (first) branch.waiting = {
        first, inputs: inputs + nestedInputs, approvals: approvals + nestedApprovals,
        nestedInputs, nestedApprovals,
      };
    }
  }
  if (includeHiddenChildren) {
    for (const thread of known.values()) {
      if (nodes.has(thread.id)) continue;
      const parent = nodes.get(spawnedSessionParent(thread));
      if (parent && (parent.match || parent.children.length)) {
        parent.hiddenChildIds ??= [];
        parent.hiddenChildIds.push(thread.id);
      }
    }
  }
  return roots;
}

function navigateSessionTree(event) {
  if ((event.key !== "ArrowLeft" && event.key !== "ArrowRight") || event.defaultPrevented ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isCompositionKey(event)) return;
  const control = event.target;
  if (control !== document.activeElement || !control.matches(".session-row[data-thread-id], .agent-branch-toggle, .catalog-side-chat") ||
      control.closest("[hidden], [inert], [data-swipe-stage]")) return;
  const right = event.key === "ArrowRight";
  if (control.matches(".catalog-side-chat")) {
    if (right) return;
    event.preventDefault();
    if (!event.repeat) control.closest(".session-entry").querySelector(".session-row").focus();
    return;
  }
  const entry = control.closest("li"), branch = entry?.agentBranch;
  const toggle = branch?.firstElementChild, open = toggle?.getAttribute("aria-expanded") === "true";
  const parentList = entry?.parentElement;
  const parentToggle = parentList?.matches(".agent-children") ? parentList.parentElement.firstElementChild : null;
  const changeBranch = toggle && (right ? !open : open);
  const destination = right
    ? branch?.lastElementChild.querySelector(".session-row, .agent-branch-toggle") || entry?.catalogSideChats?.querySelector("button:enabled")
    : parentToggle;
  if (!changeBranch && !destination) return;
  event.preventDefault();
  // Holding an arrow must not continue into another branch after focus moves.
  if (event.repeat) return;
  if (changeBranch) toggle.click();
  else destination.focus();
}

export function installSessionTree({ list, el, icon, reconcile, title, activate, refresh, openRingingTerminal }) {
  const expanded = new Set(), foldedMatches = new Set(), browsed = new Set();
  const openBranches = [];
  let lastScope, account;
  let hadAgents = false;
  list.addEventListener("keydown", navigateSessionTree);

  function updateRowIssue(node, label, match) {
    let marker = node.agentIssue;
    if (!label) {
      if (marker) {
        marker.remove();
        node.agentIssue = null;
      }
      return;
    }
    if (!marker) {
      marker = node.agentIssue = el("small", "agent-row-issue");
      const title = node.classList.contains("agent-parent-context")
        ? node.firstElementChild : node.firstElementChild.querySelector(".row-title");
      title.after(marker);
    }
    if (marker.outcome === label && marker.match === match) return;
    markCatalogMatch(marker, label, match);
    marker.toggleAttribute("data-failed", label === "Failed");
    marker.outcome = label;
    marker.match = match;
  }

  function updateBellAction(panel, branch, branchName, visibleActions) {
    const target = branch.nextAgentBell;
    const toggle = panel.firstElementChild;
    let button = panel.bellButton;
    panel.bellTarget = target;
    if (!target) {
      if (!button) return false;
      if (document.activeElement === button) toggle.focus({ preventScroll: true });
      button.parentElement.remove();
      panel.bellButton = null;
      panel.removeAttribute("data-ringing");
      return true;
    }
    const added = !button;
    if (added) {
      const slot = el("span", "agent-bell-action");
      button = panel.bellButton = el("button", "agent-bell-open");
      button.type = "button";
      button.setAttribute("aria-controls", "workspace-terminal");
      button.append(icon("terminal"));
      const current = () => button.isConnected && !button.closest("[hidden], [inert], [data-swipe-stage]") && panel.bellTarget?.bellId;
      activate(button, () => { if (current()) openRingingTerminal(toggle, panel.bellTarget, current); }, current);
      slot.append(button);
      panel.insertBefore(slot, panel.lastElementChild);
      panel.dataset.ringing = "";
    }
    const label = "Open ringing terminal for " + target.title + " in " + branchName;
    if (visibleActions) visibleActions.push({ button, label, id: branch.id, cwd: branch.thread?.cwd });
    else setBellLabel(button, label);
    return added;
  }

  function updateWaitingAction(panel, family, name, view, reveal) {
    const waiting = family.waiting;
    const toggle = panel.firstElementChild;
    let button = panel.waitingButton;
    if (!waiting) {
      if (!button) return false;
      if (document.activeElement === button)
        toggle.focus({ preventScroll: true });
      button.remove();
      panel.waitingButton = panel.waitingKey = panel.revealWaiting = null;
      panel.removeAttribute("data-waiting");
      return true;
    }
    const count = waiting.inputs + waiting.approvals;
    const label =
      count === 1
        ? `Show waiting agent in ${name}`
        : `Show ${count} waiting agents in ${name}`;
    panel.waitingKey = JSON.stringify([
      view.account,
      view.scope,
      family.id,
      waiting.first,
      waiting.inputs,
      waiting.approvals,
    ]);
    panel.revealWaiting = reveal;
    const added = !button;
    if (added) {
      button = panel.waitingButton = el(
        "button",
        "agent-waiting-open",
        "Show waiting",
      );
      button.type = "button";
      const current = () =>
        button.isConnected &&
        !button.closest("[hidden], [inert], [data-swipe-stage]") &&
        panel.waitingKey;
      activate(
        button,
        () => {
          const owner = current();
          if (!owner) return;
          refresh();
          if (current() === owner) panel.revealWaiting();
        },
        current,
      );
      panel.insertBefore(
        button,
        panel.bellButton?.parentElement || panel.lastElementChild,
      );
      panel.dataset.waiting = "";
    }
    if (button.title !== label) {
      button.title = label;
      button.setAttribute("aria-label", label);
    }
    return added;
  }

  function render(entries, threads, view) {
    if (account !== view.account) {
      account = view.account;
      expanded.clear();
      lastScope = undefined;
    }
    if (lastScope !== view.scope) {
      lastScope = view.scope;
      foldedMatches.clear();
      browsed.clear();
    }
    openBranches.length = 0;
    // Reconcile existing branch controls once when the last spawned agent disappears.
    if (!view.agentStates.size && !hadAgents) return entries;
    hadAgents = view.agentStates.size > 0;
    const roots = sessionForest(entries, threads, Boolean(view.scope), view.ringingOwners, view.waitingAgents);
    // Offer complete families only under rows already present in the search results.
    let families;
    function familyFor(id) {
      if (!families) {
        families = new Map();
        sessionForest([...entries, ...view.otherAgents], threads, true, view.ringingOwners, view.waitingAgents, families);
      }
      const family = families.get(id);
      return family?.children.length ? family : null;
    }
    function branchState(branch, browsing) {
      const parentOnly = !browsing && branch.match && !branch.children.length && branch.hiddenChildIds?.length;
      const wholeFamily = parentOnly && view.otherAgents?.length ? familyFor(branch.id) : null;
      const family = wholeFamily || branch;
      const browseFamily = browsing || Boolean(wholeFamily);
      const revealsMatches = !browseFamily && Boolean(view.scope) && (view.searching || !branch.match);
      const manual = browseFamily ? browsed : expanded;
      const folds = revealsMatches ? foldedMatches : manual;
      const open = revealsMatches ? !folds.has(branch.id) : folds.has(branch.id);
      return { family, wholeFamily, browseFamily, folds, open };
    }
    function revealWaiting(branch, browsing, first) {
      const pending = [{ branch, browsing }];
      for (const entry of pending) {
        const { family, folds, browseFamily } = branchState(
          entry.branch,
          entry.browsing,
        );
        if (folds === foldedMatches) folds.delete(family.id);
        else folds.add(family.id);
        for (const child of family.children) {
          if (child.waiting)
            pending.push({ branch: child, browsing: browseFamily });
        }
      }
      refresh();
      const target = document
        .getElementById("session-entry-" + first)
        ?.querySelector(":scope > .session-face > .session-row");
      if (target && list.contains(target) && !target.closest("[hidden], [inert]")) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }

    // A folded ancestor can still remember an open branch below it.
    if (view.scope || expanded.size || browsed.size) {
      const pending = roots.map(branch => ({ branch, browsing: false }));
      for (const { branch, browsing } of pending) {
        const mayHaveBrowsedChildren = browsed.size && branch.hiddenChildIds?.length;
        if (!branch.children.length && !mayHaveBrowsedChildren) continue;
        const { family, browseFamily, folds, open } = branchState(branch, browsing);
        if (open && family.children.length) openBranches.push({ id: branch.id, folds });
        for (const child of family.children) {
          if (child.children.length || child.hiddenChildIds?.length) pending.push({ branch: child, browsing: browseFamily });
        }
      }
    }
    function wrap(branch, nested = false, browsing = false) {
      const { id, thread, match } = branch;
      const { family, wholeFamily, browseFamily, folds, open } = branchState(branch, browsing);
      const { children, hiddenChildIds, agentsWithBells } = family;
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
        updateRowIssue(node, nested && view.agentStates.get(id)?.issue, view.match);
        let panel = node.agentBranch;
        if (!children.length) {
          if (panel) { panel.remove(); node.agentBranch = null; view.changed(); }
          return;
        }
        if (!panel) {
          panel = node.agentBranch = el("div", "agent-branch");
          const toggle = el("button", "agent-branch-toggle"), label = el("span", "agent-branch-label");
          label.append(el("span"), " ", el("small", "agent-branch-results"), " ", el("span", "agent-branch-issues"),
            " ", el("small", "agent-branch-bell"), " ", el("small", "agent-nested-wait"));
          toggle.type = "button";
          toggle.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight");
          toggle.append(icon("chevron"), label);
          const list = el("ul", "agent-children");
          list.id = "session-agent-children-" + id;
          toggle.setAttribute("aria-controls", list.id);
          activate(toggle, () => {
            const folded = toggle.getAttribute("aria-expanded") === "true";
            if (panel.folds === foldedMatches) {
              if (folded) foldedMatches.add(id); else foldedMatches.delete(id);
            } else if (folded) panel.folds.delete(id); else panel.folds.add(id);
            refresh();
          }, () => toggle.isConnected && !toggle.closest("[hidden], [inert]") && id);
          panel.append(toggle, list);
          node.append(panel);
          view.changed();
        }
        const toggle = panel.firstElementChild, list = panel.lastElementChild;
        panel.folds = folds;
        list.toggleAttribute("data-compact", browseFamily || !view.scope);
        const summary = agentBranchSummary(
          children.map(child => view.agentStates.get(child.id)?.outcome),
          hiddenChildIds?.map(id => view.agentStates.get(id)?.outcome),
        );
        let resultCount = "";
        if (wholeFamily) {
          const available = hiddenChildIds ? `${children.length} child ${children.length === 1 ? "agent" : "agents"}` : "child agents";
          resultCount = `${open ? "Browsing" : "Browse"} ${available}`;
        }
        else if (hiddenChildIds) {
          const noun = children.length === 1 ? "child" : "children";
          resultCount = `${children.length} ${noun} ${browsing ? "in this view" : "in results"}`;
        }
        const [progress, results, issues, bell, nestedWait] = toggle.lastElementChild.children;
        if (progress.textContent !== summary.progress) progress.textContent = summary.progress;
        if (results.textContent !== resultCount) results.textContent = resultCount;
        results.hidden = !resultCount;
        if (issues.textContent !== summary.issues) issues.textContent = summary.issues;
        issues.hidden = !summary.issues;
        issues.toggleAttribute("data-failed", summary.failed);
        const bellText = agentsWithBells === 1 ? "1 agent with a terminal bell"
          : agentsWithBells ? `${agentsWithBells} agents with terminal bells` : "";
        if (bell.textContent !== bellText) bell.textContent = bellText;
        bell.hidden = !bellText;
        const { nestedInputs = 0, nestedApprovals = 0 } = family.waiting || {};
        const nestedText = [
          nestedInputs && (nestedInputs === 1 ? "1 nested agent needs input" : `${nestedInputs} nested agents need input`),
          nestedApprovals && (nestedApprovals === 1 ? "1 nested agent awaiting approval" : `${nestedApprovals} nested agents awaiting approval`),
        ].filter(Boolean).join(" · ");
        if (nestedWait.textContent !== nestedText) nestedWait.textContent = nestedText;
        nestedWait.hidden = !nestedText;
        if (updateBellAction(panel, family, name, shown && view.bellActions)) view.changed();
        if (family.waiting || panel.waitingButton) {
          const show = () => revealWaiting(branch, browsing, family.waiting.first);
          if (updateWaitingAction(panel, family, name, view, show)) view.changed();
        }
        const description = [summary.progress, resultCount, summary.issues, nestedText, bellText].filter(Boolean).join(", ");
        toggle.setAttribute("aria-label", description + " · " + name);
        toggle.setAttribute("aria-expanded", String(open));
        list.setAttribute("aria-label", "Agents spawned by " + name);
        list.hidden = !open;
        if (reconcile(list, shown && open ? children.map(child => wrap(child, true, browseFamily)) : [])) view.changed();
      }};
    }
    return roots.map(root => {
      const representative = root.match || root.representative;
      return { ...representative, thread: root.thread || { ...representative.thread, id: root.id, isPinned: false }, row: wrap(root) };
    });
  }
  function updateBellLabels(actions, directoryLabel) {
    const labels = agentBellLabels(actions, directoryLabel);
    actions.forEach(({ button }, index) => setBellLabel(button, labels[index]));
  }
  function collapseBranches() {
    if (!openBranches.length) return;
    for (const { id, folds } of openBranches) {
      if (folds === foldedMatches) folds.add(id);
      else folds.delete(id);
    }
    refresh();
  }
  return {
    render, updateBellLabels, collapseBranches,
    get canCollapseBranches() { return openBranches.length > 0; },
  };
}
