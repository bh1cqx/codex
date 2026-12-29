import {
  ELICITATION_REQUEST, approvalStart, catalogQuestionScan, earliestDecisionTime,
  element, pendingDecisionTime, questionProjection, watchDirectoryFit,
} from "./questions.js";

// The inbox attaches only the session the reader chooses. Decisions stay bound to their original owner.
export function installDecisionInbox({
  getState,
  isCompositionKey,
  catalogStatus,
  threadTitle,
  directoryLabel,
  sessionQuestion,
  sessionSearchPattern,
  renderQuestionMatch,
  decisionTimeLabel,
  approvalTitle,
  renderRequest,
  renderAsyncQuestions,
  openOwner,
  restoreOwner,
  loadEarlier,
  onClose,
  onPaneChange,
}) {
  const $ = (name) =>
    document.getElementById(
      name === "dialog" ? "decision-inbox" : "inbox-" + name,
    );
  const panel = $("dialog"),
    list = $("list"),
    body = $("decisions"),
    picker = $("choice"),
    filter = $("query");
  const location = $("location"), pathDetails = $("location-details");
  const fitDirectory = watchDirectoryFit(location, pathDetails);
  let committedFilter, enterChoice;
  let directoryOwner;
  let selected,
    original,
    opener,
    generation = 0,
    loading = false,
    failure = "";
  let listVersion,
    cardVersion,
    cardEpoch = 0,
    chosen,
    chosenRequest,
    rows = [],
    choices = [],
    visited = new Set();
  let projectionInputs, projected, fetchCheckpoint, cardEvidence;
  const edits = new Map();
  const formKey = (threadId, requestId) => JSON.stringify(["form", threadId, requestId]);
  let inScope, direct, initialDrain;
  let draftOwner, pickerItems, pressed, releaseTimer;
  const titleFor = (row) => threadTitle(row);
  const isDecision = (kind) => kind === "input" || kind === "approval";
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  function setDirectory(owner, path = "") {
    const changed = owner !== directoryOwner || location.textContent !== path;
    if (changed) {
      const focused = pathDetails.contains(document.activeElement) || document.activeElement === location;
      directoryOwner = owner;
      pathDetails.open = false;
      setText(location, path);
      setText($("location-full"), path);
      $("directory").hidden = !path;
      if (path) fitDirectory();
      if (focused && panel.open) {
        const target = !path ? $("owner") : pathDetails.hidden ? location : pathDetails.querySelector("summary");
        target.focus({ preventScroll: true });
      }
    }
    setText($("location-label"), path ? directoryLabel(path) : "");
  }
  $("select-location").onclick = () => {
    const state = getState();
    if (panel.open && pathDetails.open && directoryOwner === selected?.id && draftOwner === state.catalogAccount &&
        state.selectedId === directoryOwner && state.mainId === directoryOwner)
      window.getSelection()?.selectAllChildren($("location-full"));
  };
  function selectDecision(choice) {
    if (!choice) return;
    chosen = choice.key;
    selected.expectedTurn = choice.turnId;
    chosenRequest = choice.request;
    sync();
  }
  function selectRow(row, question) {
    if (!row || !panel.open) return;
    initialDrain = null;
    const s = getState();
    if (
      selected?.id === row.id &&
      s.mainId === row.id &&
      s.selectedId === row.id &&
      s.thread?.id === row.id &&
      !s.loadingThread &&
      !failure
    ) {
      panel.dataset.pane = "detail";
      sync();
      onPaneChange?.();
      $("owner").focus({ preventScroll: true });
      return;
    }
    selected = {
      id: row.id,
      title: titleFor(row),
      cwd: row.cwd ?? "",
      kind: catalogStatus(row)[0],
    };
    const id = selected.id;
    const mine = ++generation;
    chosen = question ? JSON.stringify(["async", question.id]) : null;
    selected.expectedTurn = question?.turn;
    chosenRequest = cardVersion = null;
    body.replaceChildren();
    cardEpoch++;
    loading = false;
    failure = "";
    choices = [];
    visited.clear();
    fetchCheckpoint = null;
    panel.dataset.pane = "detail";
    onPaneChange?.();
    if (
      s.selectedId !== id ||
      s.mainId !== id ||
      (!s.thread && !s.loadingThread)
    ) {
      openOwner(id).catch((error) => {
        if (panel.open && generation === mine) {
          failure = error.message;
          sync();
        }
      });
    }
    sync();
    $("owner").focus({ preventScroll: true });
  }
  function projection(s) {
    const inputs = [
      s.thread.id,
      s.thread.historyMode,
      s.turns,
      s.requests,
      s.submittedQuestions,
      s.unconfirmedQuestions,
      s.activeTurnId,
      s.hasOlderTurns,
    ];
    if (projectionInputs && inputs.every((v, i) => v === projectionInputs[i]))
      return projected;
    projectionInputs = inputs;
    const items = [];
    for (const request of s.requests) {
      const external = request.method === ELICITATION_REQUEST;
      if (
        request.params.threadId !== s.thread.id ||
        (!external &&
          request.params.turnId &&
          s.activeTurnId &&
          request.params.turnId !== s.activeTurnId)
      )
        continue;
      const question = request.method === "item/tool/requestUserInput";
      if (question && !request.params.questions?.length) continue;
      items.push({
        key: JSON.stringify(["request", request.id]),
        request,
        startedAtMs: approvalStart(request),
        title: question
          ? request.params.questions[0].question ||
            request.params.questions[0].header ||
            "Question"
          : external
            ? request.params.mode === "form"
              ? `Questions from ${request.params.serverName}`
              : `External action · ${request.params.serverName}`
            : approvalTitle(request),
        kind: question || external ? "input" : "approval",
        turnId: request.params.turnId,
      });
    }
    const scan = catalogQuestionScan(s.thread.historyMode === "legacy");
    for (let i = s.turns.length - 1; i >= 0 && !scan.complete; i--) {
      const turn = s.turns[i];
      for (let j = turn.items.length - 1; j >= 0 && !scan.complete; j--)
        scan.observe(turn.items[j], turn.id);
    }
    const complete = scan.complete || !s.hasOlderTurns;
    if (![...scan.sources.values()].some(source => source?.questions.length))
      return (projected = { items, complete });
    const { sources } = questionProjection(s.turns);
    for (const turn of [...s.turns].reverse()) {
      if (s.activeTurnId && turn.id !== s.activeTurnId) continue;
      for (const item of turn.items) {
        const pending = scan.sources.get(item.id);
        if (!pending || pending.turnId !== turn.id) continue;
        for (const row of sources.get(item) ?? []) {
          const key = row.questionItemId;
          if (
            !key ||
            !pending.questions.some((q) => q.id === key) ||
            s.submittedQuestions.has(key) ||
            s.unconfirmedQuestions.has(key)
          )
            continue;
          items.push({
            key: JSON.stringify(["async", key]),
            title: row.prompt,
            kind: "input",
            startedAtMs: pending.startedAtMs,
            turnId: turn.id,
            row,
          });
        }
      }
    }
    return (projected = { items, complete });
  }
  function updatePicker(items, current) {
    const visible = items.length > 1 || (items.length === 1 && !current);
    $("picker").hidden = !visible;
    if (!visible) return;
    if (items !== pickerItems) {
      pickerItems = items;
      const labels = items.map((choice, i) => {
        const params = choice.request?.params;
        const detail =
          choice.kind === "approval"
            ? params.command ||
              params.networkApprovalContext?.host ||
              params.grantRoot ||
              params.reason
            : choice.request?.method === ELICITATION_REQUEST &&
              params.environmentId;
        const title =
          typeof detail === "string" && detail.trim()
            ? `${choice.title} · ${detail}`
            : choice.title;
        return `${i + 1}. ${title.replace(/\s+/g, " ").trim()}`;
      });
      if (
        picker.length !== items.length + 1 ||
        items.some((choice, i) => {
          const option = picker.options[i + 1];
          return option.value !== choice.key || option.text !== labels[i];
        })
      ) {
        const placeholder = new Option("Choose a pending decision", "");
        placeholder.disabled = true;
        placeholder.hidden = true;
        picker.replaceChildren(
          placeholder,
          ...items.map((c, i) => new Option(labels[i], c.key)),
        );
      }
    }
    const key = current?.key ?? "";
    if (picker.value !== key) picker.value = key;
  }
  function updateList(s) {
    const query = (committedFilter ?? filter.value).trim();
    const match = sessionSearchPattern(query);
    const candidates = [];
    for (const row of s.threads) {
      if (inScope && !inScope(row)) continue;
      const [kind, label] = catalogStatus(row);
      if (!isDecision(kind) && kind !== "error") continue;
      const title = titleFor(row);
      const question = match && sessionQuestion(row, match, s);
      if (
        match &&
        !question &&
        ![title, row.cwd, label].some((text) => text && match.test(text))
      )
        continue;
      const timing = isDecision(kind) && pendingDecisionTime(row, s);
      const directory = row.cwd ? directoryLabel(row.cwd) : "";
      candidates.push({ row, kind, label, title, question, timing, directory });
    }
    rows = candidates;
    const decisions = candidates.filter(({ kind }) => isDecision(kind));
    const errors = candidates.filter(({ kind }) => kind === "error");
    const earliest = earliestDecisionTime(decisions);
    const version = JSON.stringify([
      selected?.id,
      query,
      candidates.map(({ row, kind, title, question, timing, directory }) => [
        row.id,
        kind,
        title,
        row.cwd,
        directory,
        question,
        timing?.at,
        timing && decisionTimeLabel(timing, earliest),
      ]),
    ]);
    setText(
      $("count"),
      `${decisions.length} ${decisions.length === 1 ? "session awaiting a decision" : "sessions awaiting decisions"}${query ? " shown" : ""}`,
    );
    if (pressed || version === listVersion) return;
    listVersion = version;
    const focused = document.activeElement;
    const focusId = list.contains(focused) && focused.dataset.inboxThread;
    const buttons = focusId ? new Map() : null;
    const fragment = document.createDocumentFragment();
    for (const [name, group] of [
      ["Decisions", decisions],
      ["Errors", errors],
    ]) {
      const heading = element("h3", "inbox-group", name);
      heading.append(
        element("span", "inbox-group-count", String(group.length)),
      );
      fragment.append(heading);
      if (!group.length) {
        fragment.append(
          element(
            "p",
            "inbox-empty",
            query
              ? `No matching ${name.toLowerCase()} in the sessions shown.`
              : name === "Errors"
                ? "No errors."
                : "No decisions found in the sessions shown.",
          ),
        );
        continue;
      }
      for (const { row, kind, label, title, question, timing, directory } of group) {
        const button = element("button", "inbox-entry");
        button.type = "button";
        button.dataset.inboxThread = row.id;
        buttons?.set(row.id, button);
        button.dataset.status = kind;
        if (selected?.id === row.id)
          button.setAttribute("aria-current", "true");
        button.append(
          element("strong", "inbox-session", title),
          element("span", "inbox-kind", label),
        );
        if (row.cwd) {
          const cwd = element("bdi", "inbox-cwd", directory);
          cwd.title = row.cwd;
          if (directory !== row.cwd) {
            const hiddenMatch = match && !match.test(directory) && match.exec(row.cwd);
            if (hiddenMatch) {
              const excerpt = element("bdi");
              excerpt.append(element("mark", "", hiddenMatch[0]));
              cwd.prepend(excerpt, " · ");
            }
            cwd.setAttribute("aria-hidden", "true");
            button.append(element("bdi", "sr-only", row.cwd));
          }
          button.append(cwd);
        }
        if (question) {
          const excerpt = element("bdi", "inbox-question");
          renderQuestionMatch(excerpt, question, match);
          button.append(excerpt);
        }
        if (timing) {
          const time = element("time", "inbox-cwd", decisionTimeLabel(timing, earliest));
          const date = new Date(timing.at);
          time.dateTime = date.toISOString();
          time.title = `${timing.label} ${date.toLocaleString()}`;
          button.append(time);
        }
        fragment.append(button);
      }
    }
    function neighbor(direction) {
      for (let row = focused[direction]; row; row = row[direction]) {
        const button = buttons.get(row.dataset.inboxThread);
        if (button) return button;
      }
    }
    const target =
      buttons &&
      (buttons.get(focusId) ||
        neighbor("nextElementSibling") ||
        neighbor("previousElementSibling") ||
        fragment.querySelector("button") ||
        $("close"));
    const oldBounds = target && focused.getBoundingClientRect();
    const paneBounds = target && list.getBoundingClientRect();
    list.replaceChildren(fragment);
    if (target) {
      target.focus({ preventScroll: true });
      if (
        list.contains(target) &&
        oldBounds.bottom > paneBounds.top &&
        oldBounds.top < paneBounds.bottom
      ) {
        const bounds = target.getBoundingClientRect();
        if (bounds.bottom <= paneBounds.top || bounds.top >= paneBounds.bottom)
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }
  function checkEarlier() {
    if (loading || !selected) return;
    const mine = generation;
    fetchCheckpoint = selected.id;
    loading = true;
    failure = "";
    sync();
    Promise.resolve()
      .then(() => {
        if (
          panel.open &&
          generation === mine &&
          getState().thread?.id === selected.id
        )
          return loadEarlier();
      })
      .catch((error) => {
        if (mine === generation) failure = error.message;
      })
      .finally(() => {
        if (mine === generation) {
          loading = false;
          sync();
        }
      });
  }
  function nextChoice() {
    const others = choices.filter((c) => !visited.has(c.request || c.key));
    if (others.length) return { choice: others[0] };
    const index = rows.findIndex(({ row }) => row.id === selected?.id);
    for (let n = 1; n <= rows.length; n++) {
      const candidate = rows[(index + n) % rows.length];
      if (isDecision(candidate.kind) && candidate.row.id !== selected?.id)
        return candidate;
    }
    const pending = choices.find(
      (c) => c.key !== chosen || c.request !== chosenRequest,
    );
    if (pending) return { choice: pending };
  }
  function sync() {
    if (!panel.open) return;
    const s = getState();
    if (!s) return;
    if (s.connection !== "connected" || draftOwner !== s.catalogAccount)
      edits.clear();
    if (draftOwner !== s.catalogAccount) cardVersion = undefined;
    draftOwner = s.catalogAccount;
    if (direct && (direct.account !== s.catalogAccount || s.connection !== "connected")) return close(false);
    if (!direct) updateList(s);
    if (initialDrain && (!s.daemonDrain || initialDrain !== s.daemonDrain ||
        s.connection !== "connected" || s.daemonDrain.waitingForUser !== 1)) initialDrain = null;
    if (initialDrain && s.catalogStatus === "ready") {
      initialDrain = null;
      const waiting = rows.filter(({ kind }) => isDecision(kind));
      if (waiting.length === 1 && !filter.value) return selectRow(waiting[0].row);
    }
    $("back").hidden = Boolean(direct) || !selected || panel.dataset.pane !== "detail";
    $("earlier").hidden = true;
    $("next").hidden = true;
    const id = selected?.id;
    if (!id) {
      setDirectory(null);
      $("picker").hidden = true;
      setText($("owner"), "Select a session");
      setText($("status"), "Choose a session to review its current request.");
      return;
    }
    const owner = s.threads.find((t) => t.id === id);
    setText($("owner"), owner ? titleFor(owner) : selected.title);
    setDirectory(id, owner?.cwd ?? selected.cwd);
    const attached =
      s.connection === "connected" &&
      !s.loadingThread &&
      s.thread?.id === id &&
      s.selectedId === id &&
      s.mainId === id;
    const available =
      attached &&
      s.thread.canAcceptDirectInput !== false &&
      !s.sessionUnavailable;
    const data = available ? projection(s) : { items: [], complete: true };
    choices = data.items;
    if (!chosen && choices.length && (!direct || choices.length === 1)) {
      chosen = choices[0].key;
      chosenRequest = choices[0].request;
    }
    const current = available
      ? choices.find(
          (c) =>
            c.key === chosen && (!selected.expectedTurn || c.turnId === selected.expectedTurn) &&
            (!c.request || c.request === chosenRequest),
        )
      : null;
    updatePicker(choices, current);
    let status = "";
    if (s.connection !== "connected")
      status = "Reconnect to review this session.";
    else if (s.selectedId !== id || s.mainId !== id)
      status = "The selected session changed.";
    else if (s.loadingThread) status = "Opening session…";
    else if (!attached)
      status =
        s.threadLoadError ||
        s.sessionUnavailable ||
        failure ||
        "This session is unavailable.";
    else if (!available) status = "This session is read-only.";
    else if (!current && chosen) status = "This decision is no longer pending.";
    else if (!current && choices.length) status = "Choose a pending decision.";
    else if (!current && owner && catalogStatus(owner)[0] === "error")
      status =
        s.turns.findLast((turn) => turn.error)?.error?.message ||
        "This session reported an error.";
    else if (!current && owner && isDecision(catalogStatus(owner)[0]))
      status = "Waiting for a confirmed request from this session.";
    else if (!current) status = "No pending decision in this session.";
    if (current?.startedAtMs !== undefined)
      status = decisionTimeLabel({ at: current.startedAtMs, label: current.kind === "approval" ? "Requested" : "Asked" });
    if (failure && attached) status = failure;
    setText($("status"), status);
    if (current) visited.add(current.request || current.key);
    const version =
      current?.request ??
      (current &&
        JSON.stringify([current.turnId, current.key, current.title, current.row.options]));
    const evidence =
      current?.request?.method === "item/fileChange/requestApproval"
        ? s.turns
            .find((turn) => turn.id === current.turnId)
            ?.items.find((item) => item.id === current.request.params.itemId)
        : null;
    if (cardVersion !== version || cardEvidence !== evidence) {
      cardEvidence = evidence;
      cardVersion = version;
      const epoch = ++cardEpoch;
      body.replaceChildren();
      if (current) {
        const allowed = () => {
          const latest = getState();
          if (
            !panel.open ||
            epoch !== cardEpoch ||
            latest.catalogAccount !== draftOwner ||
            latest.selectedId !== id ||
            latest.mainId !== id ||
            latest.thread?.id !== id ||
            latest.thread.canAcceptDirectInput === false ||
            latest.loadingThread ||
            latest.connection !== "connected"
          )
            return false;
          return projection(latest).items.some(
            (c) =>
              c.key === current.key && c.turnId === current.turnId &&
              (!c.request || c.request === current.request),
          );
        };
        let draft;
        if (current.request?.method === ELICITATION_REQUEST && current.request.params.mode === "form") {
          // Resuming the thread replays the pending request as a new object.
          const key = formKey(id, current.request.id);
          const params = JSON.stringify(current.request.params);
          draft = edits.get(key);
          if (draft?.params !== params) {
            draft = { params };
            edits.set(key, draft);
          }
        } else if (current.kind === "input" && current.request?.method !== ELICITATION_REQUEST) {
          const key = JSON.stringify([
            id,
            current.turnId,
            current.key,
            current.request?.params.itemId,
            current.request?.params.questions ?? [
              current.title,
              current.row.options,
            ],
          ]);
          draft = edits.get(key) ?? {};
          edits.set(key, draft);
        }
        if (current.request)
          body.append(renderRequest(current.request, allowed, draft));
        else {
          const host = element("div");
          body.append(host);
          renderAsyncQuestions(
            host,
            [current.row],
            id,
            current.turnId,
            allowed,
            draft,
          );
        }
      }
    }
    $("earlier").hidden =
      !available ||
      data.complete ||
      Boolean(current) ||
      !(owner && isDecision(catalogStatus(owner)[0]));
    $("earlier").disabled = loading;
    $("next").hidden = !nextChoice();
    if (
      !current &&
      !chosen &&
      !loading &&
      !failure &&
      available &&
      !data.complete &&
      owner?.hasPendingAsyncQuestion &&
      fetchCheckpoint !== id
    )
      checkEarlier();
  }
  function open(matchesSession, query = "", target, question, trigger, pendingDrain) {
    if (panel.open) return;
    const s = getState();
    if (!s) return;
    direct = target && { account: s.catalogAccount };
    inScope = matchesSession;
    initialDrain = pendingDrain;
    filter.value = query;
    original = {
      id: s.mainId,
      side: s.selectedId !== s.mainId ? s.selectedId : null,
    };
    opener = trigger ?? document.activeElement;
    selected = null;
    chosen = chosenRequest = cardVersion = listVersion = null;
    choices = [];
    body.replaceChildren();
    setDirectory(null);
    panel.dataset.pane = "list";
    panel.toggleAttribute("data-direct", Boolean(direct));
    panel.showModal();
    if (target) {
      rows = [];
      selectRow(target, question);
    } else {
      sync();
      if (!selected) (list.querySelector("button") ?? $("close")).focus({ preventScroll: true });
    }
  }
  function close(restore = true) {
    if (!panel.open) return;
    onClose?.();
    const from = original;
    direct = initialDrain = null;
    panel.removeAttribute("data-direct");
    const current = getState();
    const wasSelected = selected?.id;
    generation++;
    cardEpoch++;
    selected =
      chosen =
      chosenRequest =
      original =
      projectionInputs =
      projected =
        null;
    choices = [];
    edits.clear();
    pickerItems = null;
    picker.replaceChildren();
    body.replaceChildren();
    list.replaceChildren();
    filter.value = "";
    committedFilter = enterChoice = undefined;
    pressed = null;
    clearTimeout(releaseTimer);
    panel.close();
    setDirectory(null);
    if (restore && wasSelected && current.selectedId === wasSelected && from)
      restoreOwner(from.id, from.side);
    const target = opener;
    const focusAfterClose = document.activeElement;
    if (restore && target?.isConnected)
      requestAnimationFrame(() => {
        if (
          !panel.open &&
          (document.activeElement === focusAfterClose || document.activeElement === document.body) &&
          target.isConnected &&
          target.getClientRects().length
        )
          target.focus({ preventScroll: true });
      });
    opener = null;
  }
  function plainFilterKey(event) {
    return !event.defaultPrevented && committedFilter === undefined && !isCompositionKey(event) &&
      !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  }
  filter.addEventListener("compositionstart", () => {
    committedFilter = filter.value;
    enterChoice = undefined;
  });
  filter.addEventListener("compositionend", () => {
    committedFilter = undefined;
    sync();
  });
  filter.oninput = (event) => {
    enterChoice = undefined;
    if (committedFilter === undefined && !event.isComposing) sync();
  };
  filter.onblur = () => { enterChoice = undefined; };
  filter.onkeydown = (event) => {
    if (!plainFilterKey(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      sync();
      list.querySelector(".inbox-entry")?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      const options = list.querySelectorAll(".inbox-entry");
      enterChoice = undefined;
      if (filter.value.trim() && options.length === 1)
        enterChoice = { id: options[0].dataset.inboxThread, account: draftOwner, query: filter.value };
    }
  };
  filter.onkeyup = (event) => {
    if (event.key !== "Enter") return;
    const choice = enterChoice;
    enterChoice = undefined;
    if (!choice || !plainFilterKey(event) ||
        choice.account !== getState().catalogAccount || choice.query !== filter.value) return;
    event.preventDefault();
    sync();
    if (rows.length === 1 && rows[0].row.id === choice.id) selectRow(rows[0].row);
  };
  function releaseEntry() {
    if (!pressed) return;
    pressed = null;
    clearTimeout(releaseTimer);
    sync();
  }
  const entryId = (target) =>
    target.closest("[data-inbox-thread]")?.dataset.inboxThread;
  list.addEventListener("pointerdown", (event) => {
    if (event.isPrimary && event.button === 0) {
      clearTimeout(releaseTimer);
      pressed = entryId(event.target);
    }
  });
  document.addEventListener(
    "pointerup",
    (event) => {
      if (!pressed || !event.isPrimary) return;
      if (!list.contains(event.target)) releaseEntry();
      // A touch can dispatch its compatibility click after a zero-delay timer.
      else if (event.pointerType !== "touch")
        releaseTimer = setTimeout(releaseEntry, 0);
    },
    true,
  );
  document.addEventListener("pointercancel", releaseEntry, true);
  list.addEventListener("keydown", releaseEntry);
  list.onclick = (event) => {
    const id = entryId(event.target);
    const original = pressed;
    releaseEntry();
    if (
      !id ||
      ((event.detail || event.pointerType) && original && original !== id)
    )
      return;
    selectRow(rows.find(({ row }) => row.id === id)?.row);
  };
  picker.onchange = () =>
    selectDecision(choices.find((c) => c.key === picker.value));
  $("earlier").onclick = checkEarlier;
  $("next").onclick = () => {
    const n = nextChoice();
    if (n?.choice) {
      selectDecision(n.choice);
      $("owner").focus({ preventScroll: true });
    } else if (n?.row) selectRow(n.row);
  };
  $("back").onclick = () => {
    panel.dataset.pane = "list";
    sync();
    onPaneChange?.();
    (
      list.querySelector('[aria-current="true"]') ??
      list.querySelector("button") ??
      $("close")
    ).focus({ preventScroll: true });
  };
  $("close").onclick = () => close();
  panel.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  return {
    open, close, sync,
    forgetRequest: (threadId, requestId) => edits.delete(formKey(threadId, requestId)),
    clearDrafts: () => edits.clear(),
  };
}
