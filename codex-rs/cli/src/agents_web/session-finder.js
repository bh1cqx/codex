import {
  THREAD_LIST_ID_LIMIT,
  continuedItemOutput,
  exactSessionId,
  isStreamRetry,
  itemLifecycle,
  recalledPluginPrompt,
  recency,
  recordedAgentPath,
  sessionTime,
  spawnedSessionParent,
  turnViewId,
  withinSessionDateRange,
} from "./daemon.js";
import { assistantPreviewText } from "./file-citations.js";
import {
  appendSavedExcerpt,
  appendSearchMatch,
  catalogMatch,
  catalogMatchParts,
  indexedMessageMatches,
  isCompositionKey,
  linkedDestinationKey,
  linkedSessionLabels,
  loadedMessageMatch,
  localDateLabel,
  localTimeLabel,
  matchAt,
  messageExcerptFrom,
  nthSearchMatch,
  pasteSessionLink,
  pastedSessionLink,
  recordedBranchBadge,
  recordedGitBranch,
  savedExcerptMatches,
  savedMarkdownMatches,
  savedUserLinks,
  scrollByPage,
  sessionLinkStatus,
  sessionQuestion,
  sessionSearchFields,
  sessionSearchPattern,
  showSessionColor,
  validTurnLinkId,
} from "./navigation.js";
import { parseQuestionReply } from "./questions.js";

const byId = (id) => document.getElementById(id);

function shortTurnLabel(turn) {
  const id = [...turn];
  return id.length > 24
    ? `${id.slice(0, 10).join("")}…${id.slice(-10).join("")}`
    : turn;
}

function appendFinderMatch(node, [before, hit, after]) {
  const prefix = document.createElement("span");
  prefix.className = "finder-match-prefix";
  prefix.textContent = before;
  appendSearchMatch(node, [prefix, hit, after]);
}

function catalogRowLookup(client) {
  if (client.catalogRow) return client.catalogRow;
  // Older tabs can load this finder after the gateway restarts.
  const indexes = new WeakMap();
  return id => {
    const rows = client.state.threads;
    let index = indexes.get(rows);
    if (!index) {
      index = new Map(rows.map(row => [row.id, row]));
      indexes.set(rows, index);
    }
    return index.get(id);
  };
}

export function installSessionFinder({
  canOpenFinder,
  labelFinder,
  canShowOutline,
  visitedIds,
  previousSession,
  directoryPathText,
  headerHasOutline,
  openDecisionInbox,
  exportArchivedConversation,
  turnIdButton,
  newProjectSession,
  catalogGroupChoices,
  jumpToGroup,
  client,
  sessionWindow,
  openThread,
  reserveLinkedSessionTab,
  linkedWindowUrl,
  threadTitle,
  reconcile,
  pill,
  sessionGroup,
  isActiveSession,
  activeOperation,
  recentSideTitle,
  sideBadge,
  statusText,
  failureReason,
  agentOutcomes,
  readComposerSelection,
  restorePrompt,
  jumpToTurn,
  turnOutline,
  firstUnreadOutlineTurn,
  outlineTurns,
  loadedMessageText,
  loadedMessageSource = (turn, item) => ({ text: loadedMessageText(turn, item) }),
}) {
  const catalogRow = catalogRowLookup(client);
  const dialog = byId("navigator");
  const input = byId("navigator-search");
  const list = byId("navigator-list");
  // Older open tabs install the stable finder URL without the dialog callbacks.
  if (!canOpenFinder) {
    canOpenFinder = mode => {
      const catalog = mode === "sessions" || mode === "project" || mode === "groups";
      return !document.querySelector("dialog[open]") && !(sessionWindow && catalog) &&
        (catalog || Boolean(client.state.thread)) &&
        (mode !== "recall" || client.state.thread.canAcceptDirectInput !== false);
    };
    labelFinder = (mode, scope, query, {linkScope, directory, turn}) => {
      const titles = {
        sessions: "Switch sessions", groups: "Jump to group", project: "Project sessions",
        recall: "Recall a prompt", outline: "Turn outline", messages: "Search this conversation",
        working: "Working sessions", active: "Active sessions in this catalog", attention: "Sessions needing you",
      };
      byId("navigator-title").textContent = linkScope
        ? (pastedSessionLink(query)?.idsOnly ? "Choose a session by ID" : "Choose a linked session")
        : directory ? "Search messages" : turn ? "Search this turn" : titles[mode === "sessions" && scope ? scope : mode];
      const placeholders = {
        groups: "Find a group", project: "Case-sensitive search", sessions: "Search titles, text, or status",
        outline: "Filter turns", messages: "Search messages", recall: "Search this session’s prompts",
      };
      if (mode === "groups" || mode === "project") input.placeholder = placeholders[mode];
      else input.placeholder = scope ? "Filter these sessions" : directory ? "Search saved messages" : placeholders[mode];
    };
  }
  byId("close-navigator").onclick = () => dialog.close();
  const sortButton = byId("navigator-sort");
  const dateFilter = byId("navigator-date-filter"), dates = byId("navigator-dates");
  const since = byId("navigator-since"), before = byId("navigator-before");
  const dateKind = byId("navigator-date-kind"), clearDates = byId("navigator-clear-dates");
  const sinceLabel = byId("navigator-since-label"), beforeLabel = byId("navigator-before-label");
  let dateRange;
  const groupNeedsYou = byId("group-needs-you");
  const more = byId("navigator-more");
  const retry = byId("navigator-retry");
  const retrySessionsLabel = retry.textContent;
  const empty = byId("navigator-empty");
  const archive = byId("navigator-archive");
  const archiveMessages = byId("navigator-archive-messages");
  const previewPanel = byId("archive-preview");
  const previewHistory = byId("archive-preview-history");
  const previewMatches = byId("archive-preview-matches");
  const matchPosition = byId("archive-match-position");
  const previousMatch = byId("archive-match-previous");
  const nextMatch = byId("archive-match-next");
  const browseTurns = byId("archive-browse-turns");
  const searchAgain = byId("archive-search-again");
  const previewMore = byId("archive-preview-more");
  const previewExport = byId("archive-preview-export");
  const previewRestore = byId("archive-preview-restore");
  const previewRestoreError = byId("archive-preview-restore-error");
  const previewStatus = byId("archive-preview-status");
  let archiveDateTime;
  function refreshFinderDates() {
    archiveDateTime = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "medium",
    });
    for (const container of [list, previewHistory])
      for (const time of container.querySelectorAll("time[datetime]"))
        time.refreshClock();
  }
  refreshFinderDates();
  const createInProject = byId("navigator-create-project-session");
  const outlineButton = byId("navigator-turn-outline");
  const outcomeLabel = byId("navigator-outcome"), outcome = outcomeLabel.querySelector("select");
  const countOutcomes = byId("navigator-count-outcomes"), outcomeCounts = byId("navigator-outcome-counts");
  function canSwitchToOutline() {
    return mode === "messages" && !headerHasOutline() && canShowOutline();
  }
  const previousButton = byId("navigator-previous");
  const inboxButton = byId("open-inbox-from-switcher");
  let recentlyOpenedFirst = false;
  function hasVisitOrder() {
    return (
      mode === "sessions" && !dateRange && !searchDirectory && !searchBranch && !scope && !catalogLinkScope && !input.value.trim()
    );
  }
  function updateHeader() {
    const previous =
      mode === "sessions" && !dateRange && !searchDirectory && !searchBranch && !scope && !catalogLinkScope && previousSession();
    if (previousButton.hidden !== !previous) previousButton.hidden = !previous;
    const title = previous ? threadTitle(previous) : "";
    if (previousButton.title !== title) previousButton.title = title;
    const hideInbox =
      mode !== "sessions" || scope !== "attention" || !openDecisionInbox;
    if (inboxButton.hidden !== hideInbox) inboxButton.hidden = hideInbox;
  }
  previousButton.onclick = () => {
    const previous = previousSession();
    if (previous) {
      dialog.close();
      openThread(previous.id);
    }
  };
  inboxButton.onclick = () => {
    const query = input.value;
    dialog.close();
    openDecisionInbox?.(query);
  };
  const author = byId("navigator-author").querySelector("select");
  const matchCase = byId("navigator-match-case"), wholeWords = byId("navigator-whole-words");
  function messageOptions() {
    if (matchCase.checked || wholeWords.checked)
      return { caseSensitive: matchCase.checked, wholeWord: wholeWords.checked };
  }
  let sessionSearch,
    searchCursor,
    localSearch,
    lookup = 0;
  let refreshLocalSessions, highlightedOption;
  let heldSessionResult, releasedTouchResult, resultTab;
  function resultKey(target) {
    const button = target.closest?.(
      ".navigator-option, .navigator-result-action",
    );
    return button?.id || button?.dataset.session;
  }
  document.addEventListener(
    "pointerdown",
    () => {
      releasedTouchResult = null;
    },
    true,
  );
  list.addEventListener(
    "click",
    (event) => {
      const original = releasedTouchResult;
      releasedTouchResult = null;
      if (
        original &&
        (event.detail || event.pointerType) &&
        original !== resultKey(event.target)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (mode === "groups" && dialog.open) {
          // Require a fresh choice before Enter can activate the group under a stale touch.
          groupChoiceRemoved = true;
          input.focus({ preventScroll: true });
        }
      }
    },
    true,
  );
  function releaseSessionResult() {
    const held = heldSessionResult;
    if (!held) return;
    heldSessionResult = null;
    held.listeners.abort();
    if (held.changed && activeSessionSearch(held.search))
      refreshMetadataMatches(held.search);
  }
  list.addEventListener("pointerdown", (event) => {
    const key = resultKey(event.target);
    if (
      (event.button !== 0 && event.button !== 1) ||
      !event.isPrimary ||
      (mode !== "groups" && !sessionSearch?.saved && !recentlyOpenedFirst) ||
      !key
    )
      return;
    heldSessionResult?.listeners.abort();
    const listeners = new AbortController();
    const held = (heldSessionResult = { search: sessionSearch, listeners });
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener(
      "pointerup",
      (up) => {
        if (up.pointerId !== event.pointerId) return;
        // A compatibility click can land after the touch ends and the results move.
        if (up.pointerType === "touch") releasedTouchResult = key;
        setTimeout(() => {
          if (heldSessionResult === held) releaseSessionResult();
        }, 0);
      },
      options,
    );
    document.addEventListener(
      "pointercancel",
      (cancel) => {
        if (cancel.pointerId === event.pointerId) releaseSessionResult();
      },
      options,
    );
    list.addEventListener("click", releaseSessionResult, {
      signal: listeners.signal,
    });
  });
  let renderedKeyedMode;
  let groupOptionId = 0;
  let seenSearchCursors = new Set();
  let projectedItems = new Map();
  let messageCounts = new Map();
  let excerptSource;
  let messageReturn, messageHistory, messagePageError, messageTurn, ownerVisit;
  let recallSelection, openedFromSearchAction, searchDirectory, searchBranch;
  const recalledPrompts = new WeakMap();
  let historyAvailability;
  let outlineRecent, outlineEarlier, outlineUnread, outlineReturn, outlineScan;
  let countingOutcomes;
  function availableHistory() {
    if (mode === "messages" || mode === "outline" || mode === "recall")
      return client.historyAvailability(sourceThreadId);
  }
  const current = (n) =>
    generation === n &&
    (!ownerVisit || ownerVisit()) &&
    sourceAccount === client.state.catalogAccount &&
    dialog.open &&
    (Boolean(refreshLocalSessions) || client.state.selectedId === sourceThreadId);
  let archiveCursor = null;
  const archiveCursors = new Set();
  let preferredArchiveId, archiveOnline, archivePreview;
  let searchingArchiveMessages = false;
  let searchingSavedTitles = false;
  let projectPage;
  let groupChoiceRemoved = false;
  let scope = "",
    catalogLinkScope;
  let restoring = false;
  let keyboardTarget = input;
  let mode,
    sourceAccount,
    sourceThreadId,
    selected,
    matches,
    generation = 0,
    timer;

  function moveHighlight(index) {
    if (projectPage) {
      projectPage.chooseAgain = false;
      lookup++;
    }
    if (mode === "archived" && matches?.length) preferredArchiveId = null;
    if (sessionSearch) {
      sessionSearch.restoreId = null;
      sessionSearch.userSelected = true;
    }
    highlight(index, true);
  }

  function highlight(index, scroll = false) {
    selected = Math.min(Math.max(index, 0), list.children.length - 1);
    const row = list.children[selected];
    const active = row?.matches(".navigator-option")
      ? row
      : row?.querySelector(".navigator-option");
    if (highlightedOption !== active) {
      highlightedOption?.setAttribute("aria-selected", "false");
      const oldButton = highlightedOption
        ?.closest('[role="row"]')
        ?.querySelector(".navigator-result-action");
      if (oldButton) oldButton.tabIndex = -1;
      highlightedOption = active;
      active?.setAttribute("aria-selected", "true");
      const button = row?.querySelector(".navigator-result-action");
      if (button) button.tabIndex = 0;
    }
    if (!active) {
      keyboardTarget.removeAttribute("aria-activedescendant");
      return;
    }
    if (keyboardTarget.getAttribute("aria-activedescendant") !== active.id)
      keyboardTarget.setAttribute("aria-activedescendant", active.id);
    if (scroll) active.scrollIntoView({ block: "nearest" });
  }

  async function openResultTab(index) {
    if (!matches[index] || matches[index].sideChat?.storage === "temporary" || !current(generation)) return;
    const tab = reserveLinkedSessionTab(false);
    if (!tab) return;
    resultTab = tab;
    try {
      await choose(index, input, tab);
    } catch (error) {
      if (resultTab === tab && current(generation)) draw(matches, error.message);
    } finally {
      if (resultTab === tab) resultTab = null;
      tab.finish();
    }
  }

  async function choose(index, opener = input, destinationTab = null) {
    const item = matches[index];
    if (!item || restoring || sourceAccount !== client.state.catalogAccount)
      return;
    if (mode === "groups") {
      jumpToGroup(item.id, () => {
        if (!current(generation) || !matches.some((row) => row.id === item.id))
          return false;
        dialog.close();
        return true;
      });
      return;
    }
    if (mode === "messages" || mode === "outline") {
      const n = generation,
        token = ++lookup;
      try {
        const active = () => current(n) && token === lookup;
        const saved = mode === "outline" && outlineScan?.turns.find(turn => turnViewId(turn) === item.turnId);
        if (saved && !(await outlineScan.source.open(saved, active))) return;
        const point = currentMessagePoint(item);
        const ok = point && await jumpToTurn(
          sourceThreadId,
          point,
          active,
          () => {
            if (mode === "messages") rememberMessageSearch(point);
            else {
              const turn = client.state.thread.historyMode === "legacy" &&
                client.state.turns.find(turn => turnViewId(turn) === point.turnId);
              outlineReturn = {
                current: client.sessionVisit(sourceThreadId, { allowOffline: true }),
                query: input.value,
                outcome: outcome.value,
                selected: turn
                  ? { ...point, nativeTurnId: turn.id, openingItem: turn.items[0] }
                  : point,
              };
            }
            dialog.close();
          },
        );
        if (!ok && current(n) && lookup === token) {
          if (point?.turnCursor && client.state.thread.historyMode === "legacy") {
            const rows = revealedMessageRows(point);
            retry.hidden = rows !== matches;
            draw(rows, rows === matches ? "This search result changed. Search again." :
              "The saved reply is open. Choose a visible match.", item.id);
          } else {
            empty.textContent = "This message or turn is no longer available.";
            empty.hidden = false;
          }
        }
      } catch (error) {
        if (current(n) && lookup === token) {
          if (mode === "outline" && error.historyChanged) {
            resetOutlineScan();
            drawOutline();
          }
          empty.textContent = error.message;
          empty.hidden = false;
        }
      }
      return;
    }
    if (item.sideChat) {
      if (!current(generation) || client.state.connection !== "connected" ||
          !client.hasCatalogMembership(item.link.main)) return;
      const parent = client.catalogSessionById(item.link.main);
      const siblings = client.state.recentSideChats.get(item.link.main);
      const chat = siblings?.find(chat => chat.id === item.id);
      if (!parent || !withinSessionDateRange(parent, dateRange) || chat?.storage !== item.sideChat.storage ||
          !sideChatRow(parent, chat, siblings, sessionSearchPattern(input.value.trim()))) return;
      if (destinationTab) destinationTab.finish(linkedWindowUrl(item.link));
      else {
        dialog.close();
        if (client.state.selectedId !== item.id || client.state.thread?.id !== item.id)
          openThread(item.link.main, true, item.id);
      }
      return;
    }
    if (mode === "sessions" && item.link) {
      const tab = destinationTab ?? (item.link.review ? reserveLinkedSessionTab(false) : null);
      if (item.link.review && !tab) return;
      try {
        if (sessionSearch?.link?.links)
          await openBundledLink(sessionSearch, item, tab);
        else await findLinkedSession(sessionSearch, true, tab);
      } finally {
        tab?.finish();
      }
      return;
    }
    if (mode === "sessions" && (item.exact || destinationTab)) {
      const n = generation,
        token = ++lookup;
      const valid = () => current(n) && token === lookup;
      const { thread, status } = await client.findSessionById(
        item.id,
        searchDirectory || "",
        valid,
        Boolean(destinationTab),
      );
      if (!valid()) return;
      if (!thread || !withinSessionDateRange(thread, dateRange) || (searchDirectory && thread.cwd !== searchDirectory) ||
          (searchBranch && recordedGitBranch(thread.gitInfo) !== searchBranch)) {
        const retry = status === "retry" || status === "unsupported";
        draw(
          destinationTab && retry ? matches : matches.filter((row) => row.id !== item.id),
          retry
            ? "Could not verify this session. Search again to retry."
            : "This session is no longer available.",
        );
        return;
      }
    }
    if (mode === "archived") {
      return searchingArchiveMessages
        ? openArchivePreview(item, index, opener)
        : restoreArchived(item);
    }
    if (mode === "project") {
      const page = projectPage,
        n = generation,
        token = ++lookup;
      const valid = () =>
        current(n) &&
        token === lookup &&
        projectPage.revision === client.state.projectListRevision &&
        projectPage.online;
      try {
        await page.pending;
        if (!valid() || !matches.some((row) => row.id === item.id)) return;
        if (page.refreshPages) {
          if (!more.hidden) more.focus({ preventScroll: true });
          return;
        }
        const thread = await client.findProjectSession(scope, item.id, valid);
        if (!valid()) return;
        if (!thread || thread.projectId !== scope) {
          projectPage.chooseAgain = true;
          draw(
            matches.filter((row) => row.id !== item.id),
            "This session is no longer in this project. Choose another session.",
          );
          return;
        }
      } catch (error) {
        if (valid()) draw(matches, error.message);
        return;
      }
    }
    if (refreshLocalSessions) {
      if (!current(generation)) return;
      // A catalog notification can remove the clicked row before the next paint.
      if (!refreshLocalSessions(item.id)) {
        refreshLocalSessions();
        return;
      }
    } else if (sessionSearch?.saved) {
      if (!activeSessionSearch(sessionSearch)) return;
      const saved = sessionSearch.saved.get(item.id);
      if (!saved || !savedSessionEntry(sessionSearch, saved, item, agentOutcomes())) {
        refreshMetadataMatches(sessionSearch, true);
        if (!matches.some((row) => row.id === item.id)) return;
      }
    }
    if (destinationTab) {
      if (matches.some((row) => row.id === item.id))
        destinationTab.finish(linkedWindowUrl({ main: item.id }));
      return;
    }
    dialog.close();
    if (mode === "sessions" || mode === "project") openThread(item.id);
    else if (mode === "recall") {
      if (ownerVisit())
        restorePrompt(sourceThreadId, item.text, recallSelection, item.bindings);
    } else {
      const target = byId("messages").querySelector(
        `[data-item-id="${CSS.escape(item.id)}"]`,
      );
      if (!target) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "center" });
    }
  }

  function canFindOffline(id) {
    return client.state.mainId === id && client.historyAvailability(id) === "offline";
  }

  function needsSearchAttach(id) {
    const { state } = client;
    return state.mainId !== id || state.thread?.id !== id || state.loadingThread;
  }

  async function findInResult(row, search) {
    if (!matches.includes(row)) return;
    if (refreshLocalSessions) refreshLocalSessions();
    else {
      if (!search || !activeSessionSearch(search)) return;
      refreshMetadataMatches(search, true);
    }
    if (!matches.some((item) => item.id === row.id && item.findInSession)) return;
    const query = search?.query ?? input.value.trim();
    const role = search?.messageAuthor ?? "all";
    const { state } = client;
    const offline = state.connection !== "connected";
    if (offline && !canFindOffline(row.id)) return;
    const handoff = ++generation;
    if (search) search.generation = handoff;
    refreshLocalSessions = null;
    sourceThreadId = state.selectedId;
    const needsAttach = !offline && needsSearchAttach(row.id);
    const explicitOpen = row.findInSession === "open";
    draw([], `Checking messages in ${row.title}…`);
    dialog.setAttribute("aria-busy", "true");
    input.readOnly = true;
    author.disabled = true;
    input.focus();
    function keepResult(notice) {
      input.readOnly = false;
      author.disabled = false;
      dialog.removeAttribute("aria-busy");
      ownerVisit = null;
      if (search) {
        search.checkNotice = notice;
        search.restoreId = row.id;
        refreshMetadataMatches(search, true);
        search.restoreId = null;
      } else update(notice, row.id);
    }
    const noMatch = "The session matched the catalog search. No visible message contains these words.";
    let firstPage = null, readError;
    if (needsAttach) {
      if (!explicitOpen) {
        ownerVisit = client.sessionVisit(sourceThreadId);
        try {
          firstPage = await client.checkCatalogMessages(row.id, query, role);
        } catch (error) {
          if (current(handoff)) keepResult(`Could not check messages. ${error.message}`);
          return;
        }
        if (!current(handoff)) return;
        if (!firstPage) {
          keepResult("This server checks messages after you open the session. Choose Open and search.");
          return;
        }
        if (!firstPage.data.length && !firstPage.nextCursor) {
          keepResult(noMatch);
          return;
        }
      }
      ownerVisit = null;
      sourceThreadId = row.id;
      empty.textContent = `Opening ${row.title}…`;
      const opening = openThread(row.id);
      ownerVisit = client.sessionVisit(row.id);
      await opening;
    }
    if (generation !== handoff || !dialog.open) return;
    const visit = client.sessionVisit(row.id, { allowOffline: true });
    if (!current(handoff) || !visit() || state.thread?.id !== row.id ||
        (!offline && (state.loadingThread || state.sessionUnavailable))) {
      dialog.close();
      return;
    }
    ownerVisit = visit;
    empty.textContent = `Checking messages in ${row.title}…`;
    if (!offline && client.supportsSavedMessageSearch()) {
      try {
        firstPage = await client.searchMessages(row.id, query, null, role, firstPage);
      } catch (error) {
        firstPage = null;
        if (client.supportsSavedMessageSearch()) readError = error.message;
      }
    }
    if (!current(handoff) || !visit()) return;
    const canSearch = firstPage ? firstPage.data.length || firstPage.nextCursor :
      (!offline && state.hasOlderTurns) || !loadedMessages(query, role).next().done;
    if (!canSearch) {
      keepResult(firstPage ? noMatch :
        readError ? `No match in the loaded turns. Could not check saved messages. ${readError}` :
        "No visible match in the loaded turns.");
      return;
    }
    dialog.close();
    show("messages", "", query, { visit, firstPage, readError, messageAuthor: role });
  }

  async function restoreArchived(row, preview) {
    const visit = generation;
    if (restoring || !current(visit) || !matches.includes(row)) return;
    if (
      preview &&
      (archivePreview !== preview || preview.generation !== visit ||
        !previewPanel.open || client.state.connection !== "connected" ||
        !client.hasArchivedSession(row.id))
    )
      return;
    if (searchingArchiveMessages && !client.hasArchivedSession(row.id)) {
      removeUnavailableArchiveResults();
      return;
    }
    restoring = true;
    if (preview) {
      preview.controller.abort();
      previewRestoreError.textContent = "";
      previewExport.disabled = true;
      previewRestore.setAttribute("aria-disabled", "true");
      previewRestore.textContent = "Restoring…";
    }
    try {
      const acknowledged = await client.restoreSession(row.id);
      if (!current(visit) || client.state.connection !== "connected") return;
      if (preview) {
        if (archivePreview !== preview) return;
        if (!acknowledged) return unavailableArchivePreview();
        closeArchivePreview(false);
      }
      dialog.close();
      openThread(row.id);
    } catch (error) {
      if (current(visit) && preview && archivePreview === preview) {
        if (!client.hasArchivedSession(row.id)) return unavailableArchivePreview();
        previewRestoreError.textContent = `Could not restore this session. ${error.message}`;
        preview.controller = new AbortController();
      } else if (!preview && current(visit)) {
        empty.textContent = error.message;
        empty.hidden = false;
      }
    } finally {
      restoring = false;
      if (preview && archivePreview === preview) {
        previewExport.disabled = false;
        previewRestore.removeAttribute("aria-disabled");
        previewRestore.textContent = "Restore and open";
        if (preview.loading && !preview.controller.signal.aborted) {
          preview.loading = false;
          if (preview.matchMode) void loadArchiveMatch(preview, preview.requestedMatch);
          else void loadArchivePreview();
        }
      }
    }
  }

  function closeArchivePreview(restoreFocus = true) {
    const visit = archivePreview;
    archivePreview = null;
    visit?.controller.abort();
    if (previewPanel.open) previewPanel.close();
    previewHistory.replaceChildren();
    byId("archive-preview-name").textContent = "";
    showSessionColor(byId("archive-preview-color"));
    const path = byId("archive-preview-directory");
    path.textContent = path.title = "";
    previewStatus.textContent = "";
    previewRestoreError.textContent = "";
    previewRestore.removeAttribute("aria-disabled");
    previewRestore.textContent = "Restore and open";
    if (restoreFocus && visit && current(visit.generation)) {
      const opener = visit.opener.isConnected
        ? visit.opener
        : list.querySelector(
            `.archive-preview-action[data-session="${CSS.escape(visit.id)}"]`,
          );
      (opener ?? input).focus({ preventScroll: true });
      list.scrollTop = visit.scrollTop;
    }
  }

  function unavailableArchivePreview() {
    preferredArchiveId = archivePreview.id;
    closeArchivePreview(false);
    draw(
      matches.filter((row) => row.id !== preferredArchiveId),
      "This session is no longer available in the archive.",
    );
    input.focus({ preventScroll: true });
  }

  function removeUnavailableArchiveResults() {
    const remaining = matches.filter((row) =>
      client.hasArchivedSession(row.id),
    );
    if (remaining.length === matches.length) return;
    const previous = preferredArchiveId ?? matches[selected]?.id;
    const focusedRow = list.contains(document.activeElement);
    if (!remaining.some((row) => row.id === previous))
      preferredArchiveId = previous;
    draw(remaining, "A session left these archive results.", previous);
    if (focusedRow && document.activeElement === document.body)
      input.focus({ preventScroll: true });
  }

  function archiveTurn(turn, visit, selectedItem, range) {
    const group = document.createElement("section");
    group.className = "archive-turn";
    for (const item of turn.items ?? []) {
      const user = item.type === "userMessage";
      if ((!user && item.type !== "agentMessage") || isStreamRetry(item))
        continue;
      const parts = item.content ?? [];
      const selected = item === selectedItem;
      const prompt = user
        ? parts
            .map((part) => {
              if (part.type === "text") return selected ? "" : part.text;
              if (["skill", "mention"].includes(part.type))
                return (selected && item.searchText.includes(part.name)) || parts.some(
                  (p) => p.type === "text" && p.text.includes(part.name),
                )
                  ? ""
                  : part.name;
              if (["image", "localImage"].includes(part.type))
                return "Image attachment";
              if (["audio", "localAudio"].includes(part.type))
                return "Audio attachment";
              return "";
            })
            .filter(Boolean)
            .join("\n")
        : "";
      const text = selected ? item.searchText : user ? prompt : previewText(item, turn);
      if (!text.trim()) continue;
      const message = document.createElement("article");
      message.className = user ? "archive-prompt" : "archive-reply";
      const speaker = document.createElement("b");
      speaker.textContent = user ? "You" : "Codex";
      const body = document.createElement("p");
      body.dir = "auto";
      const partsToMark = selected ? matchAt(text, range.start, range.end).parts
        : !selectedItem && catalogMatchParts(text, visit.match, false);
      if (partsToMark) appendSearchMatch(body, partsToMark);
      else body.textContent = text;
      message.append(speaker, body);
      if (selected && prompt) {
        const labels = document.createElement("p");
        labels.dir = "auto";
        labels.textContent = prompt;
        message.append(labels);
      }
      group.append(message);
    }
    if (!group.childElementCount) return null;
    if (Number.isFinite(turn.startedAt)) {
      const date = new Date(turn.startedAt * 1000);
      if (Number.isFinite(date.getTime())) {
        const time = document.createElement("time");
        time.dateTime = date.toISOString();
        time.refreshClock = () => {
          time.textContent = archiveDateTime.format(date);
        };
        time.refreshClock();
        group.prepend(time);
      }
    }
    const actions = document.createElement("div");
    actions.className = "archive-turn-actions";
    if (!visit.ambiguous.has(turn.id) && validTurnLinkId(turn.id) &&
        ["completed", "failed", "interrupted"].includes(turn.status)) {
      const action = document.createElement("button");
      action.dataset.exportTurn = turn.id;
      action.dataset.sessionTool = "";
      action.type = "button";
      action.className = "secondary";
      action.textContent = "Export this turn";
      action.setAttribute("aria-haspopup", "dialog");
      bindPreviewAction(action, current => {
        if (current === visit) exportArchivePreview(visit, action, turn.id);
      });
      actions.append(action);
    }
    actions.append(turnIdButton(turn.id, () =>
      currentArchivePreview(visit) && !restoring && client.hasArchivedSession(visit.id)));
    group.append(actions);
    return group;
  }

  function currentArchivePreview(visit) {
    return archivePreview === visit && previewPanel.open && current(visit.generation);
  }
  function markAmbiguousArchiveTurn(visit, id) {
    if (visit.ambiguous.has(id)) return;
    visit.ambiguous.add(id);
    previewHistory.querySelector(`[data-export-turn="${CSS.escape(id)}"]`)?.remove();
  }
  function archiveMatchSearch(query) {
    return { query, index: -1, hits: [], counts: new Map(), cursors: new Set() };
  }
  function updateArchiveMatchControls(visit) {
    const { search, matchMode, loading } = visit;
    previewMatches.hidden = !search;
    if (!search) return;
    browseTurns.textContent = matchMode ? "Browse turns" : "Back to matches";
    previousMatch.hidden = nextMatch.hidden = matchPosition.hidden = !matchMode;
    const { index, hits, next } = search;
    matchPosition.textContent = index < 0 ? "" : next === null
      ? `Match ${index + 1} of ${hits.length}` : `Match ${index + 1}`;
    previousMatch.setAttribute("aria-disabled", loading || index <= 0);
    nextMatch.setAttribute("aria-disabled", loading || index < 0 || (index + 1 >= hits.length && next === null));
    searchAgain.setAttribute("aria-disabled", loading);
  }

  async function loadArchiveMatch(visit, index) {
    const { search, controller } = visit;
    const valid = () => !controller.signal.aborted && currentArchivePreview(visit);
    if (!valid() || !visit.matchMode || restoring || visit.loading || index < 0) return;
    visit.loading = true;
    visit.requestedMatch = index;
    visit.retryMatch = null;
    previewMore.setAttribute("aria-disabled", "true");
    previewStatus.textContent = "Finding saved match…";
    updateArchiveMatchControls(visit);
    let offerRefresh = true;
    try {
      while (index >= search.hits.length && search.next !== null) {
        const page = await client.searchArchivedOccurrences(
          visit.id, search.query, search.next ?? null, valid, controller.signal,
        );
        if (!valid()) return;
        if (page === null) {
          if (author.value !== "all") throw new Error("This server cannot open archived matches by author. Choose Everyone to search both authors.");
          visit.search = null;
          visit.notice = "This daemon supports browsing saved turns.";
          return showArchiveView(visit, false);
        }
        if (page.nextCursor && search.cursors.has(page.nextCursor)) {
          search.next = null;
          previewStatus.textContent = "The server returned a repeated match page.";
          return;
        }
        for (const hit of page.data) {
          const anchor = visit.matchAnchors.get(hit.turnId);
          if (anchor && anchor !== hit.turnCursor) markAmbiguousArchiveTurn(visit, hit.turnId);
          else visit.matchAnchors.set(hit.turnId, hit.turnCursor);
          const key = JSON.stringify([hit.turnCursor, hit.itemId]);
          const occurrence = search.counts.get(key) ?? 0;
          search.hits.push({ hit, occurrence });
          search.counts.set(key, occurrence + 1);
        }
        search.next = page.nextCursor;
        if (search.next) search.cursors.add(search.next);
      }
      const selected = search.hits[index];
      if (!selected) {
        previewStatus.textContent = search.hits.length ? "No more saved matches." : "No matching saved messages.";
        return;
      }
      const { hit, occurrence } = selected;
      const turn = await client.readArchivedMatch(visit.id, hit, valid, controller.signal);
      if (!valid()) return;
      const item = turn?.items.find(item => item.id === hit.itemId);
      const text = item?.searchText;
      const match = typeof text === "string" && nthSearchMatch(indexedMessageMatches(text, search.query), occurrence);
      search.index = index;
      previewHistory.replaceChildren();
      if (!match || !savedExcerptMatches(text, match.start, match.end, hit.snippet, hit.snippetMatchRange)) {
        previewStatus.textContent = "This saved match changed.";
        return;
      }
      previewHistory.append(archiveTurn(turn, visit, item, match));
      previewStatus.textContent = "";
      previewHistory.querySelector("mark").scrollIntoView({ block: "center", inline: "nearest" });
      offerRefresh = false;
    } catch (error) {
      if (!valid()) return;
      if (error.code === "ARCHIVE_UNAVAILABLE") return unavailableArchivePreview();
      previewStatus.textContent = `Could not open the saved match. ${error.message}`;
      visit.retryMatch = index;
      previewMore.textContent = "Retry match";
      offerRefresh = search.hits.length > 0 || search.next != null;
    } finally {
      if (valid()) {
        visit.loading = false;
        updateArchiveMatchControls(visit);
        const focused = document.activeElement;
        previewMore.removeAttribute("aria-disabled");
        previewMore.hidden = visit.retryMatch == null;
        searchAgain.hidden = !offerRefresh;
        if ((focused === previewMore || focused === searchAgain) && focused.hidden) {
          const control = [previewMore, searchAgain, nextMatch, previousMatch, browseTurns].find(
            button => !button.hidden && button.getAttribute("aria-disabled") !== "true",
          );
          control.focus({ preventScroll: true });
        }
      }
    }
  }

  function showArchiveView(previous, matchMode) {
    previous.controller?.abort();
    const visit = archivePreview = {
      ...previous, matchMode, loading: false, pressedAction: null, retryMatch: null,
      controller: new AbortController(), cursor: null, cursors: new Set(), turns: new Set(),
    };
    previewHistory.replaceChildren();
    searchAgain.hidden = true;
    previewMore.hidden = true;
    previewMore.removeAttribute("aria-disabled");
    updateArchiveMatchControls(visit);
    if (matchMode) void loadArchiveMatch(visit, Math.max(0, visit.search.index));
    else void loadArchivePreview();
  }

  async function loadArchivePreview() {
    const visit = archivePreview;
    if (!visit || visit.loading || restoring) return;
    const { controller } = visit;
    const valid = () => !controller.signal.aborted && currentArchivePreview(visit);
    if (!valid()) return;
    const cursor = visit.cursor;
    visit.loading = true;
    previewStatus.textContent =
      cursor == null ? "Loading saved messages…" : "Loading older turns…";
    previewMore.setAttribute("aria-disabled", "true");
    const top = previewHistory.scrollTop;
    try {
      const page = await client.readArchivedPage(
        visit.id,
        cursor,
        valid,
        controller.signal,
      );
      if (!valid()) return;
      const repeated =
        page.nextCursor != null && visit.cursors.has(page.nextCursor);
      let first;
      for (const turn of repeated ? [] : page.turns) {
        if (visit.turns.has(turn.id)) markAmbiguousArchiveTurn(visit, turn.id);
        visit.turns.add(turn.id);
        const group = archiveTurn(turn, visit);
        if (group) {
          first ??= group;
          previewHistory.append(group);
        }
      }
      visit.cursor = repeated ? null : page.nextCursor;
      if (visit.cursor != null) visit.cursors.add(visit.cursor);
      let notice = "";
      if (repeated) notice = "The server returned a repeated history page.";
      else if (!first) {
        if (visit.cursor != null) notice = "No saved messages in these turns.";
        else
          notice = previewHistory.childElementCount
            ? "No older messages."
            : "No saved messages.";
      }
      previewStatus.textContent = notice || visit.notice || "";
      if (
        cursor != null &&
        first &&
        document.activeElement === previewMore &&
        previewHistory.scrollTop === top
      ) {
        first.tabIndex = -1;
        first.focus({ preventScroll: true });
        first.scrollIntoView({ block: "start" });
      } else if (
        visit.cursor == null &&
        document.activeElement === previewMore
      ) {
        const target = previewHistory.childElementCount
          ? previewHistory
          : byId("archive-preview-close");
        target.focus({ preventScroll: true });
      }
      previewMore.textContent = "Load older turns";
      previewMore.hidden = visit.cursor == null;
    } catch (error) {
      if (!valid()) return;
      if (error.code === "ARCHIVE_UNAVAILABLE")
        return unavailableArchivePreview();
      previewStatus.textContent = `Could not load saved messages. ${error.message}`;
      previewMore.textContent = "Retry";
      previewMore.hidden = false;
    } finally {
      if (valid()) {
        visit.loading = false;
        previewMore.removeAttribute("aria-disabled");
      }
    }
  }

  function openArchivePreview(row, index, opener) {
    if (
      archivePreview ||
      restoring ||
      !current(generation) ||
      mode !== "archived" ||
      matches[index] !== row
    )
      return;
    preferredArchiveId = null;
    highlight(index);
    const query = searchingArchiveMessages && input.value.trim();
    const visit = {
      id: row.id,
      opener,
      ambiguous: new Set(),
      matchAnchors: new Map(),
      match: sessionSearchPattern(query),
      search: query && archiveMatchSearch(query),
      generation,
      scrollTop: list.scrollTop,
    };
    byId("archive-preview-name").textContent = row.title;
    showSessionColor(byId("archive-preview-color"), client.state.preferences?.sessionColors?.[row.id]);
    const path = byId("archive-preview-directory");
    path.textContent = path.title = row.detail ?? "";
    previewExport.disabled = false;
    previewPanel.showModal();
    byId("archive-preview-close").focus({ preventScroll: true });
    showArchiveView(visit, Boolean(query));
  }
  previewMore.onclick = () => archivePreview?.matchMode
    ? loadArchiveMatch(archivePreview, archivePreview.retryMatch) : loadArchivePreview();
  bindPreviewAction(searchAgain, visit => {
    if (!visit.matchMode || visit.loading || restoring) return;
    visit.search = archiveMatchSearch(visit.search.query);
    previewHistory.replaceChildren();
    void loadArchiveMatch(visit, 0);
  });
  bindPreviewAction(previousMatch, visit => {
    if (previousMatch.getAttribute("aria-disabled") !== "true") void loadArchiveMatch(visit, visit.search.index - 1);
  });
  bindPreviewAction(nextMatch, visit => {
    if (nextMatch.getAttribute("aria-disabled") !== "true") void loadArchiveMatch(visit, visit.search.index + 1);
  });
  bindPreviewAction(browseTurns, visit => {
    if (visit.search && !restoring) showArchiveView(visit, !visit.matchMode);
  });
  function bindPreviewAction(button, action) {
    const press = () => { if (archivePreview) archivePreview.pressedAction = button; };
    button.onpointerdown = press;
    button.onpointercancel = () => {
      if (archivePreview?.pressedAction === button) archivePreview.pressedAction = null;
    };
    button.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) event.preventDefault();
      else press();
    };
    // A Space release can reach the same button after another preview opens.
    button.onkeyup = (event) => {
      if (event.key === " " && archivePreview?.pressedAction !== button) event.preventDefault();
    };
    button.onclick = (event) => {
      const visit = archivePreview;
      if (!visit) return;
      const pressed = visit.pressedAction === button;
      visit.pressedAction = null;
      if (!event.detail || pressed) action(visit);
    };
  }
  function exportArchivePreview(visit, opener, turnId) {
    const valid = () => currentArchivePreview(visit) && !restoring &&
      client.state.connection === "connected" && client.hasArchivedSession(visit.id);
    if (!valid()) return;
    opener.focus({ preventScroll: true });
    exportArchivedConversation(visit.id, byId("archive-preview-name").textContent, valid, turnId);
  }
  bindPreviewAction(previewExport, visit => exportArchivePreview(visit, previewExport));
  bindPreviewAction(previewRestore, (preview) => {
    const row = matches.find((item) => item.id === preview.id);
    if (row) void restoreArchived(row, preview);
  });
  byId("archive-preview-close").onclick = () => closeArchivePreview();
  previewPanel.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeArchivePreview();
  });
  previewPanel.addEventListener("close", () => {
    if (!previewPanel.open && archivePreview) closeArchivePreview();
  });

  function syncResultColor(option) {
    const surface = option.parentElement?.matches('[role="row"]') ? option.parentElement : option;
    const color = client.state.preferences?.sessionColors?.[option.dataset.colorSession];
    if (surface.dataset.color === color) return;
    let marker = option.querySelector(".session-color-swatch");
    if (color) {
      if (!marker) {
        marker = document.createElement("span");
        marker.className = "session-color-swatch";
        marker.setAttribute("aria-hidden", "true");
        option.querySelector(".option-name > strong").prepend(marker);
      }
      showSessionColor(marker, color);
      surface.dataset.color = color;
    } else {
      marker?.remove();
      delete surface.dataset.color;
    }
    const description = [option.searchDescription, color && marker.title].filter(Boolean).join(" · ");
    if (description) option.setAttribute("aria-description", description);
    else option.removeAttribute("aria-description");
  }

  let displayedColors;
  function syncFinderColors() {
    const colors = client.state.preferences?.sessionColors;
    if (sourceAccount !== client.state.catalogAccount || displayedColors === colors) return;
    displayedColors = colors;
    for (const option of list.querySelectorAll("[data-color-session]")) syncResultColor(option);
    if (archivePreview) showSessionColor(byId("archive-preview-color"), colors?.[archivePreview.id]);
  }

  function finderParents(rows) {
    const parents = new Map(), firstByTitle = new Map(), sharedTitles = new Set();
    for (const row of rows) {
      // A saved search result can predate the child's current catalog entry.
      const thread = sessionSearch?.saved ? catalogRow(row.id) ?? row.thread : row.thread;
      const id = spawnedSessionParent(thread);
      if (!id) continue;
      const title = threadTitle(catalogRow(id), "");
      parents.set(row.id, { id, title });
      if (firstByTitle.has(title) && firstByTitle.get(title) !== id) sharedTitles.add(title);
      else firstByTitle.set(title, id);
    }
    for (const parent of parents.values()) parent.showId = !parent.title || sharedTitles.has(parent.title);
    return parents;
  }

  function draw(rows, message, previous = matches?.[selected]?.id, appendFrom = 0, keepOptions = false) {
    if (input.readOnly) return;
    const local = Boolean(refreshLocalSessions);
    const savedSearch = sessionSearch?.saved && sessionSearch;
    const sessions = local || Boolean(savedSearch);
    list.toggleAttribute("data-defer-layout", sessions || mode === "messages");
    const parents = sessions && rows.length ? finderParents(rows) : null;
    const keyedMode =
      savedSearch ||
      (sessions || mode === "outline" || mode === "groups" ? mode : null);
    let next = appendFrom ? selected : rows.findIndex((row) => row.id === previous);
    if (sessions && next < 0 && previous && rows.length) {
      const positions = new Map(rows.map((row, i) => [row.id, i]));
      const neighbor =
        matches.slice(selected + 1).find((row) => positions.has(row.id)) ??
        matches.slice(0, selected).findLast((row) => positions.has(row.id));
      next = positions.get(neighbor?.id) ?? Math.min(selected, rows.length - 1);
    }
    next = Math.max(0, next);
    let keepInView = false;
    const old = list.children[selected];
    const focused = document.activeElement;
    const focusedOption =
      (sessions || mode === "groups") &&
      list.contains(focused) &&
      focused.matches(".navigator-option");
    if (
      old &&
      ((keyedMode &&
        keyedMode === renderedKeyedMode &&
        (sessions || mode === "groups") &&
        previous &&
        (next !== selected || rows[next]?.id !== previous)) ||
        (catalogLinkScope && sessionSearch?.userSelected && focused === list))
    ) {
      const option = old.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      keepInView = option.bottom > bounds.top && option.top < bounds.bottom;
    }
    const focusedFind = document.activeElement?.closest(
      ".navigator-result-action",
    )?.dataset.session;
    matches = rows;
    const search = sessionSearch;
    const archived = mode === "archived";
    const hasActions = archived || (mode !== "messages" && rows.some((row) => row.findInSession));
    const role = hasActions ? "grid" : "listbox";
    if (input.getAttribute("aria-haspopup") !== role)
      input.setAttribute("aria-haspopup", role);
    if (list.getAttribute("role") !== role) list.setAttribute("role", role);
    const buildOption = (row, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.tabIndex = -1;
      option.className = "navigator-option";
      if (mode === "groups") {
        option.classList.add("group-option");
        if (row.id.startsWith("branch/"))
          option.classList.add("branch-group-option");
        option.id = `navigator-group-${++groupOptionId}`;
      } else {
        if (mode === "outline") option.classList.add("outline-option");
        option.id = keyedMode
          ? `navigator-${sessions ? "session" : "turn"}-${row.id}`
          : `navigator-option-${index}`;
      }
      option.setAttribute("role", hasActions ? "gridcell" : "option");
      option.setAttribute("aria-selected", "false");
      const name = document.createElement("span");
      name.className = "option-name";
      const branchName =
        !row.link?.side &&
        row.matchedField?.label !== "Branch" &&
        recordedGitBranch(row.thread?.gitInfo);
      const branch = branchName ? recordedBranchBadge(branchName) : null;
      const title = document.createElement("strong");
      title.dir = "auto";
      if (row.timeInTitle) title.className = "outline-clock";
      const sessionTitle = mode === "sessions" || mode === "project" || archived;
      if (sessionTitle) title.className = "finder-session-title";
      if (sessionTitle || row.titleMatch) title.title = row.title;
      if (row.titleMatch) {
        if (sessions) appendFinderMatch(title, row.titleMatch.parts);
        else appendSavedExcerpt(title, row.title, row.titleMatch);
      } else if (row.range) {
        const { start, end } = row.range;
        appendSearchMatch(title, [
          row.title.slice(0, start),
          row.title.slice(start, end),
          row.title.slice(end),
        ]);
      } else title.textContent = row.title;
      name.append(title);
      if (row.operation) {
        const operation = document.createElement("small");
        operation.dir = "auto";
        operation.textContent = row.operation;
        operation.title = row.operation;
        name.append(operation);
      }
      if (row.agentPath) {
        const field = document.createElement("small");
        field.className = "option-agent-path";
        field.title = row.agentPath;
        const value = document.createElement("span");
        const path = document.createElement("bdi");
        if (row.agentPathMatch) appendFinderMatch(path, row.agentPathMatch);
        else path.textContent = row.agentPath;
        value.append(path);
        field.append("Agent path · ", value);
        name.append(field);
      }
      const parent = parents?.get(row.id);
      if (parent) {
        const field = document.createElement("small");
        field.className = "option-agent-parent";
        field.title = [parent.title, parent.id].filter(Boolean).join(" · ");
        field.append("Parent ·");
        if (parent.title) {
          const label = document.createElement("bdi");
          label.className = "option-parent-title";
          label.textContent = parent.title;
          field.append(" ", label);
        }
        if (parent.showId) {
          const id = document.createElement("bdi");
          id.className = "option-parent-id";
          id.textContent = parent.id;
          field.append(" ", id);
        }
        name.append(field);
      }
      if (row.requested) {
        const requested = document.createElement("small");
        requested.className = "linked-diff-detail";
        requested.textContent = row.requested;
        name.append(requested);
      }
      if (row.matchedField) {
        const { label, text, parts } = row.matchedField;
        const field = document.createElement("small");
        field.dir = "auto";
        field.title = text;
        field.append(`${label} · `);
        if (label === "Failure reason" || row.matchedField.excerpt) {
          if (label === "Failure reason") field.classList.add("failure-match");
          const passage = document.createElement("bdi");
          appendSavedExcerpt(passage, text, row.matchedField.excerpt ?? row.matchedField);
          field.append(passage);
        } else if (label === "Directory") {
          const path = document.createElement("bdi");
          appendFinderMatch(path, parts);
          field.append(path);
        } else if (parts) appendSearchMatch(field, parts);
        else field.append(text);
        name.append(field);
      }
      if (
        row.detail &&
        (!row.matchedField || row.matchedField.excerpt || archived || mode === "project")
      ) {
        const detail = document.createElement("small");
        detail.dir = "auto";
        const withBranch =
          branch &&
          row.detail === row.thread.cwd &&
          !row.directoryMatch &&
          !row.snippetMatch;
        if (row.link?.turn) {
          detail.className = "linked-turn-id";
          detail.title = row.detail;
          const label = document.createElement("bdi");
          label.textContent = `Turn ${row.turnLabel ?? row.link.turn}`;
          detail.append(label);
          if (row.turnLabel && row.turnLabel !== row.link.turn) {
            const full = document.createElement("bdi");
            full.className = "linked-turn-full";
            full.setAttribute("aria-hidden", "true");
            full.textContent = row.link.turn;
            detail.append(full);
          }
          const context = document.createElement("span");
          context.className = "linked-turn-context";
          context.textContent = row.detail.slice(
            `Turn ${row.link.turn} · `.length,
          );
          detail.append(context);
          option.setAttribute(
            "aria-label",
            [row.title, row.detail, branch?.title].filter(Boolean).join(", "),
          );
        } else if ((row.sideChat?.active || row.sideChat?.idle === true) && sideBadge) {
          const badge = row.sideChat.active ? sideBadge("Active side chat") : sideBadge("Idle side chat", "idle");
          detail.append(badge, " · ", row.sideParentTitle);
        } else if (row.timeRange) {
          const { start, end } = row.timeRange;
          appendSavedExcerpt(detail, row.detail, matchAt(row.detail, start, end, false));
        } else if (row.snippetMatch) {
          option.setAttribute("aria-description", row.detail);
          appendSavedExcerpt(detail, row.detail, row.snippetMatch);
        } else if (row.directoryMatch) {
          appendSavedExcerpt(detail, row.detail, row.directoryMatch);
        } else if (archived || mode === "project" || withBranch) {
          detail.className = "option-directory";
          detail.title = row.detail;
          const path = document.createElement("bdi");
          path.textContent = row.detail;
          detail.append(path);
        } else detail.textContent = row.detail;
        if (withBranch) {
          const checkout = document.createElement("span");
          checkout.className = "option-checkout";
          checkout.append(detail, branch);
          name.append(checkout);
        } else name.append(detail);
      }
      if (branch && !branch.parentNode) name.append(branch);
      option.append(name);
      const facts = row.findInSession ? document.createElement("span") : option;
      if (facts !== option) {
        facts.className = "option-facts";
        option.append(facts);
      }
      function setArchiveLabel(timeDescription) {
        option.setAttribute(
          "aria-label",
          [
            `${searchingArchiveMessages ? "Preview" : "Restore and open"} ${row.title}`,
            row.detail,
            branch?.title,
            row.matchedField &&
              `${row.matchedField.label} ${row.matchedField.text}`,
            timeDescription,
            `Session ID ${row.id}`,
          ]
            .filter(Boolean)
            .join(", "),
        );
      }
      if (row.timestamp != null) {
        const date = new Date(row.timestamp * 1000);
        const time = document.createElement("time");
        const recalled = mode === "recall";
        const timeLabel = recalled ? "Turn started" : searchSort === "created" ? "Created" : "Last active";
        time.className = "item-time";
        time.dateTime = date.toISOString();
        time.refreshClock = () => {
          time.title = `${timeLabel}: ${date.toLocaleString()}`;
          const today = new Date(Date.now());
          time.textContent = archived ? archiveDateTime.format(date)
            : recalled || date.toDateString() === today.toDateString()
              ? localTimeLabel(date, today)
              : localDateLabel(date, today);
          if (archived) setArchiveLabel(`${timeLabel} ${time.textContent}`);
          else time.setAttribute("aria-label", time.title);
        };
        time.refreshClock();
        if (recalled) name.append(time);
        else facts.append(time);
      } else if (archived) setArchiveLabel();
      if (
        (mode === "sessions" || mode === "project") &&
        (row.link
          ? (row.link.side || row.link.main) === client.state.selectedId
          : row.thread?.id === client.state.mainId)
      ) {
        const here = document.createElement("small");
        here.className = "navigator-here";
        here.textContent = "Open here";
        facts.append(here);
      }
      if (row.thread && !archived && !row.link?.side)
        facts.append(pill(row.thread, undefined, row.statusMatch));
      if (mode === "archived") {
        option.classList.add("archive-option");
        const identity = document.createElement("small");
        identity.className = "archive-identity";
        const id = document.createElement(row.exactId ? "mark" : "span");
        id.textContent = row.id;
        identity.append("ID · ", id);
        name.append(identity);
        const action = document.createElement("small");
        action.textContent = searchingArchiveMessages ? "Preview" : "Restore";
        option.append(action);
        if (searchingArchiveMessages) {
          option.classList.add("archive-preview-action");
          option.dataset.session = row.id;
          option.setAttribute("aria-haspopup", "dialog");
        }
      }
      const canOpenTab = (mode === "sessions" || mode === "project") && row.sideChat?.storage !== "temporary";
      const resultIndex = () => keyedMode
        ? matches.findIndex((item) => item.id === row.id)
        : (matches[index] === row ? index : -1);
      const openSeparate = (event) => {
        event.preventDefault();
        if (!event.repeat && list.contains(option)) void openResultTab(resultIndex());
      };
      option.onclick = (event) => {
        if (canOpenTab && (event.ctrlKey || event.metaKey)) openSeparate(event);
        else if (list.contains(option)) choose(resultIndex(), option);
      };
      if (canOpenTab) {
        option.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
        option.onauxclick = (event) => { if (event.button === 1) openSeparate(event); };
        option.onkeydown = (event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey) &&
              !event.altKey && !event.shiftKey && !isCompositionKey(event)) openSeparate(event);
        };
      }
      const wrapper = hasActions ? document.createElement("div") : option;
      if (hasActions) {
        wrapper.setAttribute("role", "row");
        wrapper.append(option);
      }
      if (row.thread && !row.link?.side && (mode === "sessions" || mode === "project" || archived)) {
        option.dataset.colorSession = row.thread.id;
        option.searchDescription = option.getAttribute("aria-description");
        syncResultColor(option);
      }
      if (!hasActions) return option;
      if (archived ? !client.hasArchivedSession(row.id) : !row.findInSession)
        return wrapper;
      wrapper.className = archived ? "archive-result" : "navigator-result";
      const cell = document.createElement("div");
      cell.setAttribute("role", "gridcell");
      const find = document.createElement("button");
      find.type = "button";
      find.tabIndex = -1;
      find.className = "navigator-result-action secondary";
      if (archived && searchingArchiveMessages) {
        find.textContent = "Restore";
        find.title = `Restore and open ${row.title}`;
        find.onclick = () => restoreArchived(row);
      } else if (archived) {
        find.classList.add("archive-preview-action");
        find.textContent = "Preview";
        find.title = `Preview ${row.title}`;
        find.setAttribute("aria-haspopup", "dialog");
        find.onclick = () => openArchivePreview(row, index, find);
      } else {
        find.classList.add("find-in-result");
        if (row.findInSession === "open") {
          find.textContent = "Open and search";
          find.title = `Open and search ${row.title}`;
        } else {
          find.textContent = row.findInSession === "check" ? "Check messages" : "Find matches";
          find.title = `${find.textContent} in ${row.title}`;
        }
        find.onclick = () => {
          if (!list.contains(find)) return;
          const current = matches.find((match) => match.id === row.id);
          if (current?.findInSession) findInResult(current, search);
        };
      }
      find.setAttribute("aria-label", find.title);
      find.setAttribute(
        "aria-description",
        [row.detail, branch?.title, archived && `Session ID ${row.id}`]
          .filter(Boolean)
          .join(" · "),
      );
      find.dataset.session = row.id;
      find.onfocus = () => highlight(resultIndex());
      cell.append(find);
      wrapper.append(cell);
      return wrapper;
    };
    if (renderedKeyedMode && renderedKeyedMode !== keyedMode) {
      // Detach obsolete options in one DOM operation before clearing their keys.
      list.replaceChildren();
      reconcile(list, []);
    }
    if (keyedMode) {
      if (!renderedKeyedMode) list.replaceChildren();
      reconcile(
        list,
        rows.map((row, index) => ({
          key: row.id,
          version: [
            row.title,
            row.titleMatch?.parts[0].length,
            row.titleMatch?.parts[1].length,
            row.agentPath,
            row.agentPathMatch?.[0].length,
            row.agentPathMatch?.[1].length,
            parents?.get(row.id)?.title,
            parents?.get(row.id)?.id,
            parents?.get(row.id)?.showId,
            row.detail,
            row.operation,
            row.thread?.gitInfo?.branch,
            row.range?.start,
            row.range?.end,
            row.timeRange?.start,
            row.timeRange?.end,
            JSON.stringify(row.matchedField || row.snippetMatch),
            hasActions,
            row.findInSession,
            row.timestamp,
            row.link?.side ? row.id === client.state.selectedId : row.id === client.state.mainId,
            row.sideChat?.storage,
          ],
          build: () => buildOption(row, index),
          update(node) {
            if (mode === "groups") {
              let badge = node.querySelector(".group-waiting");
              if (row.waiting) {
                if (!badge) {
                  badge = document.createElement("span");
                  badge.className = "group-waiting";
                  node.append(badge);
                }
                const label = `${row.waiting} waiting`;
                if (badge.textContent !== label) badge.textContent = label;
              } else badge?.remove();
              return;
            }
            if (!sessions || !row.thread) return;
            const previous = hasActions
              ? node.querySelector(".pill")
              : node.lastElementChild;
            const current = pill(row.thread, previous, row.statusMatch);
            if (current !== previous && !previous.isEqualNode(current))
              previous.replaceWith(current);
          },
        })),
      );
    } else if (appendFrom) {
      const page = document.createDocumentFragment();
      for (let i = appendFrom; i < rows.length; i++) page.append(buildOption(rows[i], i));
      list.append(page);
    } else if (!keepOptions) {
      list.replaceChildren(...rows.map(buildOption));
    }
    renderedKeyedMode = keyedMode;
    // A cached result can reopen after its color changed in another tab.
    syncFinderColors();
    highlight(next, keepInView);
    if (focusedOption && !list.contains(document.activeElement))
      (focused.isConnected ? focused : keyboardTarget).focus({
        preventScroll: true,
      });
    if (focusedFind) {
      const target = list.querySelector(
        `.navigator-result-action[data-session="${CSS.escape(focusedFind)}"]`,
      );
      (target ?? input).focus({ preventScroll: true });
    }
    if (empty.textContent !== message) empty.textContent = message;
    if (empty.hidden !== !message) empty.hidden = !message;
  }

  function previewText(item, turn) {
    return assistantPreviewText(
      item.text ?? "",
      turn.status === "inProgress" &&
        item === turn.items.at(-1) &&
        item.completedAtMs == null &&
        item[itemLifecycle] !== "item/completed",
    );
  }

  function excerptForHit(text, { start, end }) {
    if (excerptSource?.text !== text) excerptSource = { text };
    return messageExcerptFrom(excerptSource, start, end - start);
  }

  function matchesSearchTurn(turn, scope) {
    return turn?.id === scope.id && (
      turn === scope.opened ||
      (scope.cursor && client.searchTurnCursor(turn) === scope.cursor) ||
      (scope.opened.items[0] && turn.items?.[0] === scope.opened.items[0]) ||
      (!client.isRepeatedTurn(turn.id) && turnViewId(turn) === scope.viewId)
    );
  }

  function selectedSearchTurn() {
    if (!messageTurn) return null;
    if (client.state.turns.includes(messageTurn.opened) || client.state.historyTurn === messageTurn.opened)
      return messageTurn.opened;
    return client.state.turns.find(turn => matchesSearchTurn(turn, messageTurn)) ??
      (matchesSearchTurn(client.state.historyTurn, messageTurn) ? client.state.historyTurn : null);
  }

  function turnNeedsLoadedSearch() {
    return messageTurn && (!selectedSearchTurn() ||
      (!messageTurn.cursor && client.state.thread?.historyMode === "legacy"));
  }

  function* loadedMessages(query, role, scoped = false) {
    if (!query) return;
    const options = scoped ? messageOptions() : undefined;
    const turns = scoped && messageTurn ? [selectedSearchTurn()].filter(Boolean)
      : client.state.historyTurn ? [client.state.historyTurn, ...client.state.turns] : client.state.turns;
    for (let t = turns.length - 1; t >= 0; t--) {
      const turn = turns[t];
      const turnId = turnViewId(turn);
      for (let i = (turn.items?.length ?? 0) - 1; i >= 0; i--) {
        const item = turn.items[i];
        if (
          !["userMessage", "agentMessage"].includes(item.type) ||
          isStreamRetry(item) ||
          (role !== "all" && item.type !== role)
        )
          continue;
        const source = loadedMessageSource(turnId, item.id);
        if (!source?.text) continue;
        let occurrence = 0;
        for (const hit of indexedMessageMatches(source.text, query, options, source)) {
          yield {
            id: JSON.stringify([turnId, item.id, occurrence]),
            itemId: item.id,
            turnId,
            ...(client.state.thread.historyMode === "legacy" && {
              nativeTurnId: turn.id,
              loadedItem: item,
              openingItem: turn.items[0],
            }),
            indexedQuery: query,
            matchOptions: options,
            occurrence: occurrence++,
            ...messageExcerptFrom(source, hit.start, hit.end - hit.start),
            detail: item.type === "userMessage" ? "You" : "Codex",
          };
        }
      }
    }
  }

  function currentMessagePoint(row) {
    if (!row.nativeTurnId || !client.isRepeatedTurn(row.nativeTurnId)) return row;
    // A new attempt can change the view ID of a result already on screen.
    const turn = client.state.turns.find(
      t => t.id === row.nativeTurnId &&
        ((row.openingItem && t.items[0] === row.openingItem) || t.items.includes(row.loadedItem)),
    );
    if (!turn) return null;
    const turnId = turnViewId(turn);
    return { ...row, turnId, id: JSON.stringify([turnId, row.itemId, row.occurrence]) };
  }

  function revealedMessageRows(item) {
    let rows = matches;
    const turn = !localSearch && client.loadedSearchTurn(item);
    // Revealing an older turn can make full follow-up labels available for its saved excerpts.
    if (turn) {
      const items = new Map();
      for (const entry of turn.items) {
        if (hasFollowupPrompt(entry)) {
          items.set(entry.id, entry);
          projectedItems.delete(searchItemKey(item, entry.id));
        }
      }
      if (items.size)
        rows = matches.flatMap((row) => {
          const entry = row.turnId === turn.id &&
            (client.state.thread.historyMode !== "legacy" || row.turnCursor === item.turnCursor) &&
            items.get(row.itemId);
          if (!entry) return [row];
          const parts = indexedItemPreview(
            searchItemKey(row),
            entry,
            turn,
            input.value.trim(),
            row.occurrence,
          );
          return parts?.map((part) => ({ ...row, ...part })) ?? [row];
        });
    }
    return rows;
  }

  function rememberMessageSearch(item) {
    if (!input.value.trim()) return;
    messageReturn = {
      current: client.sessionVisit(sourceThreadId, { allowOffline: true }),
      query: input.value,
      author: author.value,
      matchOptions: messageOptions(),
      turn: messageTurn,
      selected: item,
      visibleMatches: localSearch && matches.length,
      page: !localSearch && {
        history: messageHistory,
        rows: revealedMessageRows(item),
        cursor: searchCursor,
        seen: seenSearchCursors,
        counts: messageCounts,
        projected: projectedItems,
      },
      notice: localSearch ? empty.textContent : messagePageError,
    };
  }

  function loadedResults(query, message, selectedId, limit = 25) {
    const items = loadedMessages(query, author.value, true);
    localSearch = { items, next: items.next(), message, unavailable: messageTurn && !selectedSearchTurn() };
    drawLoadedPage([], selectedId, limit);
  }

  function loadedSearchNotice() {
    if (messageTurn) return "Searching messages loaded for this turn.";
    return client.state.hasOlderTurns
      ? "Searching loaded turns. Load earlier turns to include more messages."
      : "Searching loaded turns.";
  }

  function drawLoadedPage(rows, selectedId, limit = 25) {
    const start = rows.length;
    while (!localSearch.next.done && rows.length - start < Math.max(25, limit)) {
      rows.push(localSearch.next.value);
      localSearch.next = localSearch.items.next();
    }
    const offline = historyAvailability === "offline";
    more.hidden = localSearch.next.done && (Boolean(messageTurn) || offline || !client.state.hasOlderTurns);
    more.textContent = localSearch.next.done ? "Load earlier turns" : "More matches";
    let message = localSearch.message;
    if (offline)
      message = rows.length
        ? "Offline · Showing loaded messages."
        : "Offline · No matches in loaded messages.";
    if (messageTurn && !selectedSearchTurn()) message = "This turn is no longer available.";
    draw(
      rows,
      message || (rows.length ? "" : messageTurn ? "No matches in the loaded turn." : "No matches in loaded turns."),
      selectedId,
      start,
    );
  }

  function searchItemKey(hit, itemId = hit.itemId) {
    const turn = client.state.thread.historyMode === "legacy" ? hit.turnCursor : hit.turnId;
    return JSON.stringify([turn, itemId]);
  }

  // A saved excerpt can start inside a hidden prompt. Use the complete local item when available.
  function hasFollowupPrompt(item) {
    return item?.type === "agentMessage" && item.text?.includes(":codex-followup[");
  }

  function indexedItemPreview(key, item, turn, query, occurrence) {
    if (!item) return null;
    let projected = projectedItems.get(key);
    if (projected === null) return null;
    if (!projected) {
      const text = loadedMessageText(turnViewId(turn), item.id);
      if (text == null) return null;
      if (text === item.text) {
        projectedItems.set(key, null);
        return null;
      }
      // A jump may load this item after its earlier occurrences were listed.
      projected = { text, matches: savedMarkdownMatches(text, query, messageOptions()), occurrence };
      for (let i = 0; i < occurrence; i++)
        if (projected.matches.next().done) break;
      projectedItems.set(key, projected);
    }
    const { value: match } = projected.matches.next();
    return match
      ? [
          {
            ...excerptForHit(projected.text, match),
            occurrence: projected.occurrence++,
            localExcerpt: true,
          },
        ]
      : [];
  }

  function setMessagePage(cursor, error = "") {
    searchCursor = cursor;
    messagePageError = error;
    more.hidden = !cursor;
    more.textContent = cursor && error ? "Retry more matches" : "More matches";
    if (error) {
      empty.textContent = error;
      empty.hidden = false;
    }
  }

  async function findMessages(n, query, cursor, page) {
    if (!current(n)) return;
    if (!cursor) messageHistory = client.state.turns;
    try {
      for (;;) {
        const appliedOptions = messageOptions();
        page ??= await client.searchMessages(
          sourceThreadId,
          query,
          cursor,
          author.value,
          undefined,
          messageTurn?.id,
          messageTurn?.cursor,
          appliedOptions,
        );
        if (!current(n)) return;
        if (turnNeedsLoadedSearch())
          return loadedResults(query, loadedSearchNotice());
        const next = page.nextCursor;
        if (next == null) break;
        if (typeof next !== "string" || !next.length)
          throw new Error("Codex returned an invalid search cursor.");
        if (seenSearchCursors.has(next)) {
          setMessagePage(
            null,
            "Search stopped because the server pointed back to a previous page.",
          );
          return;
        }
        seenSearchCursors.add(next);
        if ((!messageTurn && author.value === "all") || page.data.length) break;
        cursor = next;
        searchCursor = next;
        page = undefined;
      }
      const rows = cursor ? matches : [];
      const appendFrom = rows.length;
      const options = messageOptions();
      let previousHit, turn, followup;
      for (const hit of page.data) {
        const key = searchItemKey(hit);
        const occurrence = messageCounts.get(key) || 0;
        messageCounts.set(key, occurrence + 1);
        // Consecutive occurrences in one saved message share its loaded content.
        if (!previousHit || previousHit.turnId !== hit.turnId ||
            previousHit.itemId !== hit.itemId || previousHit.turnCursor !== hit.turnCursor) {
          previousHit = hit;
          turn = client.loadedSearchTurn(hit);
          const item = turn?.items?.find((entry) => entry.id === hit.itemId);
          followup = hasFollowupPrompt(item) ? item : null;
        }
        const previews = indexedItemPreview(key, followup, turn, query, occurrence) ?? [
          {
            occurrence,
            title: hit.snippet,
            range: hit.snippetMatchRange,
          },
        ];
        for (const preview of previews)
          rows.push({
            ...preview,
            indexedQuery: query,
            matchOptions: options,
            id: JSON.stringify([cursor, rows.length]),
            itemId: hit.itemId,
            turnId: hit.turnId,
            turnCursor: hit.turnCursor,
            searchRole: hit.role,
            detail: author.value === "all" &&
              (hit.role === "user" ? "You" : hit.role === "assistant" ? "Codex" : ""),
          });
      }
      setMessagePage(page.nextCursor);
      draw(
        rows,
        rows.length
          ? ""
          : searchCursor
            ? "No matches for this author on this page."
            : "No matching messages.",
        matches[selected]?.id,
        appendFrom,
      );
    } catch (error) {
      if (!current(n)) return;
      if (error.unconfirmedMessageOptions) {
        loadedResults(query, "This daemon cannot confirm these matching options. Searching loaded messages.");
        return;
      }
      if (cursor) {
        setMessagePage(
          page ? null : cursor,
          `Could not load more matches. ${error.message}`,
        );
      } else {
        loadedResults(query, client.supportsSavedMessageSearch()
          ? `${messageTurn ? "Searching the loaded turn." : "Searching loaded turns."} ${error.message}`
          : loadedSearchNotice());
        if (messageTurn && client.supportsSavedMessageSearch()) retry.hidden = false;
      }
    }
  }

  function matchingSessionField(thread, match, projectName, reason, outcome) {
    if (!match) return;
    const question = sessionQuestion(thread, match, client.state);
    if (question)
      return {
        label: "Question",
        text: question,
        parts: catalogMatchParts(question, match, true),
      };
    const fields = sessionSearchFields(thread, projectName, undefined, reason, outcome);
    if (thread.latestPromptAttachment) fields.push(["Latest prompt", thread.latestPromptAttachment]);
    for (const [label, text] of fields) {
      const found = catalogMatch(
        text, match, label === "Failure reason" ? "words" : true,
      );
      if (found) return { label, text, ...found };
    }
    const parts = catalogMatchParts(thread.cwd, match);
    if (parts) return { label: "Directory", text: thread.cwd, parts };
  }

  function finderAgentPath(thread, requiredParent) {
    const path = recordedAgentPath(thread);
    if (!path.startsWith("/")) return "";
    const parent = spawnedSessionParent(thread);
    return parent && (requiredParent === undefined || parent === requiredParent) ? path : "";
  }

  function catalogMessageAction(source, query, clipped) {
    if (!source.includes("](")) return true;
    if (clipped) return "check";
    const projected = savedUserLinks(source)?.text;
    return projected && indexedMessageMatches(projected, query).next().done ? "check" : true;
  }

  function sessionEntry(thread, { query, match, exactId, snippetPattern, messageAuthor }, metadata = {}) {
    if (messageAuthor) match = null;
    const { status, reason, outcome } = metadata;
    const exact = thread.id === exactId;
    const statusMatch = !exact && status && match?.test(status) ? match : undefined;
    const title = threadTitle(thread);
    const reportedPath = metadata.agentPath ?? finderAgentPath(thread);
    const agentPath = reportedPath === title ? "" : reportedPath;
    const snippet = typeof thread.searchSnippet === "string" && thread.searchSnippet.trim()
      ? thread.searchSnippet : "";
    const row = {
      id: thread.id,
      exact,
      title,
      titleMatch: exact ? null : catalogMatch(title, match),
      agentPath,
      agentPathMatch: agentPath && !exact ? catalogMatchParts(agentPath, match) : null,
      detail: exact ? `Exact ID · ${thread.id}` : snippet || thread.cwd,
      matchedField:
        !exact &&
        match &&
        matchingSessionField(
          thread,
          match,
          client.projectName(thread.projectId),
          reason,
          statusMatch ? undefined : outcome,
        ),
      statusMatch,
      snippetMatch: !exact && catalogMatch(snippet, snippetPattern, "compact-words"),
      findInSession: Boolean(snippet) && catalogMessageAction(snippet, query, snippet.startsWith("... ") || snippet.endsWith(" ...")),
      thread,
    };
    if (query && !exact && !messageAuthor && (!snippet || row.findInSession === "check")) {
      const lowerQuery = query.toLowerCase();
      for (const [label, text, attachment, excerptEnd] of [
        ["Latest prompt", thread.latestPromptAttachment, true],
        ["Latest prompt", thread.latestPrompt, false, thread.promptExcerptEnd],
        ["Latest reply", thread.lastMessage, false, thread.replyExcerptEnd],
      ]) {
        if (typeof text !== "string" || !text) continue;
        // The local finder compares locale-independent lowercase strings.
        const hit = loadedMessageMatch(text, lowerQuery, "und");
        if (!hit) continue;
        if (!snippet && !row.matchedField && !row.titleMatch && !row.agentPathMatch && !statusMatch) {
          row.matchedField = {
            label, text, excerpt: matchAt(text, hit.start, hit.end, "compact-words"),
          };
        }
        if (!attachment) {
          row.findInSession = catalogMessageAction(text, query, excerptEnd !== undefined);
          if (row.findInSession === true) break;
        }
      }
    }
    if (row.findInSession) {
      if (client.state.connection !== "connected") {
        if (!canFindOffline(row.id)) row.findInSession = false;
      } else if (!client.canCheckCatalogMessages(row.id, query) && needsSearchAttach(row.id)) {
        row.findInSession = "open";
      }
    }
    return row;
  }

  function sessionTimestamp(thread, byCreation) {
    return byCreation ? sessionTime(thread.createdAt) : recency(thread);
  }

  function orderSessionMatches(rows, sort, query = "") {
    const term = query.toLowerCase();
    for (const row of rows) {
      row.timestamp = row.sideChat ? sessionTime(row.sideChat.updatedAt) : sessionTimestamp(row.thread, sort === "created");
      row.titlePriority = 0;
      if (sort === "relevance" && term) {
        const title = row.title.trim().toLowerCase();
        if (title === term) row.titlePriority = 3;
        else if (title.startsWith(term)) row.titlePriority = 2;
        else if (title.includes(term)) row.titlePriority = 1;
      }
    }
    return rows.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        b.titlePriority - a.titlePriority ||
        (b.timestamp ?? -Infinity) - (a.timestamp ?? -Infinity),
    );
  }
  let searchSort = "relevance";
  function showSearchSort() {
    const created = searchSort === "created";
    const archived = mode === "archived";
    const listing = (dateRange || searchBranch) && !input.value.trim();
    const label = created ? "Created" : searchSort === "relevance" && !archived && !listing
      ? "Relevance" : "Last active";
    sortButton.textContent = label;
    if (archived || listing) {
      sortButton.setAttribute("aria-label", "Sort by creation time");
      sortButton.setAttribute("aria-pressed", String(created));
    } else {
      sortButton.setAttribute("aria-label", `Sort sessions: ${label}`);
      sortButton.removeAttribute("aria-pressed");
    }
    sortButton.title = created ? "Show last active first"
      : archived || listing || searchSort === "relevance" ? "Show newest created first" : "Show title matches first";
  }

  function activeSessionSearch(search) {
    return (
      sessionSearch === search &&
      current(search.generation) &&
      search.account === client.state.catalogAccount &&
      client.state.connection === "connected"
    );
  }

  function linkInScope(link, thread) {
    if (!dateRange && !scope && !catalogLinkScope) return true;
    const parent = thread ?? client.catalogSessionById(link.main);
    if (parent && !withinSessionDateRange(parent, dateRange)) return false;
    if (!scope && !catalogLinkScope) return true;
    return Boolean(
      parent &&
        (scope === "working" && link.side
          ? client.state.connection === "connected" && client.hasCatalogMembership(parent.id) &&
            client.state.recentSideChats.get(parent.id)?.some(chat => chat.id === link.side && chat.active)
          : !scope || sessionGroup(parent) === scope) &&
        (!catalogLinkScope || catalogLinkScope(parent, link)),
    );
  }
  function bundleRow(link, result, turnLabel) {
    if (!result.thread || !linkInScope(link, result.thread)) return null;
    return {
      id: link.turn || link.review ? linkedDestinationKey(link) : link.side || link.main,
      link,
      turnLabel,
      thread: result.thread,
      ...linkedSessionLabels(
        result.thread,
        result.side,
        threadTitle,
        link.turn,
        link.review,
      ),
    };
  }

  function drawBundle(search) {
    const links = search.link.links;
    const rows = [];
    let pending = 0,
      missing = 0,
      unavailable = 0,
      retry = 0,
      filtered = 0;
    for (const [i, link] of links.entries()) {
      const result = search.results[i];
      if (!result) {
        pending++;
        continue;
      }
      const row = bundleRow(link, result, search.turnLabels.get(link));
      if (row) {
        if (link.review) row.detail = `Link ${i + 1} · ${row.detail}`;
        rows.push(row);
      } else if (result.thread) filtered++;
      else if (result.status === "retry") retry++;
      else if (result.status === "unsupported") unavailable++;
      else missing++;
    }
    const noun = links.some((link) => link.turn || link.review) ? "destination" : "session";
    const note = [
      `${rows.length} of ${links.length} ${search.link.idsOnly ? "" : "linked "}${noun}${links.length === 1 ? "" : "s"} found.`,
      pending && `Checking ${pending} more…`,
      missing && `${missing} not found.`,
      filtered && `${filtered} outside the current filters.`,
      unavailable && `${unavailable} unavailable.`,
      retry && `${retry} could not be checked.`,
    ]
      .filter(Boolean)
      .join(" ");
    more.hidden = !retry;
    more.disabled = search.loading;
    more.textContent = search.link.idsOnly ? "Retry ID lookup" : "Retry link lookup";
    draw(rows, note);
  }

  async function findBundle(search) {
    if (!activeSessionSearch(search) || search.loading) return;
    const active = () => activeSessionSearch(search);
    const { links } = search.link;
    const pending = links.keys();
    const memberships = new Map();
    let frame;
    search.loading = true;
    more.disabled = true;
    async function checkLinks() {
      for (const i of pending) {
        if (!active()) return;
        if (search.results[i] && search.results[i].status !== "retry") continue;
        const link = links[i];
        // Multiple turn links can share one session and saved-side membership check.
        const key = `${link.main}/${link.side ?? ""}`;
        if (!memberships.has(key))
          memberships.set(key, client.findSessionLink(link, "", active));
        const result = await memberships.get(key);
        if (!active()) return;
        search.results[i] = result;
        frame ??= requestAnimationFrame(() => {
          frame = undefined;
          if (active()) drawBundle(search);
        });
      }
    }
    try {
      if (search.link.idsOnly) {
        const indices = [...pending].filter(i => !search.results[i] || search.results[i].status === "retry");
        for (let offset = 0; offset < indices.length && active(); offset += THREAD_LIST_ID_LIMIT) {
          const page = indices.slice(offset, offset + THREAD_LIST_ID_LIMIT);
          const results = await client.findSessionIdPage(page.map(i => links[i].main), active);
          if (!active()) return;
          for (const i of page) search.results[i] = results.get(links[i].main);
          drawBundle(search);
        }
      } else {
        await Promise.all(
          Array.from({ length: Math.min(3, links.length) }, checkLinks),
        );
      }
    } finally {
      cancelAnimationFrame(frame);
      search.loading = false;
      if (active()) drawBundle(search);
    }
  }

  function openCheckedLink(link, tab) {
    if (tab) tab.finish(linkedWindowUrl(link));
    else {
      dialog.close();
      openThread(link.main, true, link.side, link.turn ?? null);
    }
  }

  async function openBundledLink(search, item, tab) {
    const attempt = ++lookup;
    const valid = () => activeSessionSearch(search) && lookup === attempt;
    if (!valid()) return;
    const result = await client.findSessionLink(item.link, "", valid, true);
    if (!valid()) return;
    if (!bundleRow(item.link, result)) {
      for (const [i, link] of search.link.links.entries())
        if (link.main === item.link.main && link.side === item.link.side)
          search.results[i] = result;
      drawBundle(search);
      return;
    }
    openCheckedLink(item.link, tab);
  }

  async function findLinkedSession(search, open = false, tab) {
    if (!search?.link || !activeSessionSearch(search) || search.loading) return;
    const link = search.link;
    search.loading = true;
    more.disabled = true;
    try {
      const { status, thread, side } = await client.findSessionLink(
        link,
        "",
        () => activeSessionSearch(search),
        open,
      );
      if (!activeSessionSearch(search)) return;
      more.hidden = status !== "retry";
      more.textContent = "Retry link lookup";
      if (!thread || !linkInScope(link, thread)) {
        draw([], sessionLinkStatus(status));
      } else if (open) {
        openCheckedLink(link, tab);
      } else {
        draw(
          [
            {
              id: link.turn || link.review
                ? linkedDestinationKey(link)
                : link.side || link.main,
              link,
              thread,
              turnLabel: link.turn && shortTurnLabel(link.turn),
              ...linkedSessionLabels(thread, side, threadTitle, link.turn, link.review),
            },
          ],
          "",
        );
      }
    } finally {
      search.loading = false;
      if (activeSessionSearch(search)) more.disabled = false;
    }
  }

  function searchMetadata(thread, agentState) {
    return {
      status: statusText(thread),
      reason: failureReason?.(thread),
      outcome: agentState(thread)?.searchLabel,
      agentPath: finderAgentPath(thread),
    };
  }

  function sideChatRow(parent, chat, siblings, match, exactId) {
    if (!chat || (!chat.active && (scope || !match))) return;
    const title = recentSideTitle(chat, siblings);
    const kind = chat.active ? "Active side chat" : chat.idle === true ? "Idle side chat" : "Recent side chat";
    const sideParentTitle = threadTitle(parent);
    const detail = `${kind} · ${sideParentTitle}`;
    if (!match || match.test(title) || match.test(chat.id) || (chat.active && match.test(detail)))
      return { id: chat.id, title, titleMatch: catalogMatch(title, match), detail,
        exact: chat.id === exactId, link: { main: parent.id, side: chat.id }, sideChat: chat, sideParentTitle };
  }

  function localSessionMatches(query, match, exactId, confirmed, agentState = agentOutcomes(), threads = client.state.threads) {
    if (searchDirectory || (query && author.value !== "all")) return [];
    const rows = [];
    const search = { query, match, exactId };
    const showSides = scope === "active" || scope === "working" || (!scope && !dateRange && !searchBranch && !catalogLinkScope);
    for (const thread of threads) {
      if (searchBranch && recordedGitBranch(thread.gitInfo) !== searchBranch) continue;
      if (!withinSessionDateRange(thread, dateRange)) continue;
      const siblings = showSides && client.state.recentSideChats.get(thread.id);
      const firstSide = rows.length;
      if (siblings && client.state.connection === "connected" && client.hasCatalogMembership(thread.id)) {
        for (const chat of siblings) {
          const row = sideChatRow(thread, chat, siblings, match, exactId);
          if (row) rows.push(row);
        }
      }
      if (scope === "active") {
        if (client.state.connection !== "connected" || !client.hasCatalogMembership(thread.id) || !isActiveSession(thread)) continue;
      } else if (scope && sessionGroup(thread) !== scope) continue;
      if (thread.id === exactId && !confirmed) continue;
      const metadata = match ? searchMetadata(thread, agentState) : undefined;
      if (query && !sessionQuestion(thread, match, client.state)) {
        const fields = sessionSearchFields(thread, client.projectName(thread.projectId),
          metadata.status, metadata.reason, metadata.outcome);
        const matchesField = match.test(metadata.agentPath) ||
          fields.some(([, text]) => typeof text === "string" && match.test(text));
        const filePreview = thread.name && thread.preview?.startsWith('Attached file "')
          ? ccxBoot.promptPreviewLabel?.(thread.preview) : null;
        const text = [threadTitle(thread), thread.preview, filePreview, thread.cwd, thread.id,
          thread.latestPromptAttachment, thread.latestPrompt, thread.lastMessage];
        if (!matchesField && !text.some(value => value?.toLowerCase().includes(query))) continue;
      }
      const row = sessionEntry(thread, search, metadata);
      if (scope === "active") row.operation = activeOperation?.(thread);
      if (!scope && !query && rows.length !== firstSide) rows.splice(firstSide, 0, row);
      else rows.push(row);
    }
    return rows;
  }

  function savedSessionEntry(search, thread, known, agentState) {
    if (client.savedSearchRowRemoved?.(thread.id)) return;
    const merged = { ...known?.thread, ...thread };
    const renamed = client.savedSearchName(thread.id);
    if (search.titles && renamed !== undefined && thread.name?.includes(search.query) &&
        !client.matchesSavedTitle(renamed, thread.preview, search.query)) return;
    if (renamed !== undefined) merged.name = renamed;
    // A saved search page can predate catalog metadata changes.
    const membership = catalogRow(thread.id);
    if (searchDirectory && (membership?.cwd ?? thread.cwd) !== searchDirectory) return;
    const metadata = membership && searchMetadata(membership, agentState);
    if (membership) {
      for (const field of ["name", "preview"])
        if (!Object.hasOwn(merged, field) && Object.hasOwn(membership, field))
          merged[field] = membership[field];
      merged.projectId = membership.projectId;
      merged.status = membership.status;
      merged.hasPendingAsyncQuestion = membership.hasPendingAsyncQuestion;
      merged.canAcceptDirectInput = membership.canAcceptDirectInput;
      for (const key of ["model", "modelProvider"])
        if (Object.hasOwn(membership, key)) merged[key] = membership[key];
      if (
        membership.gitInfo === null ||
        membership.gitInfo?.branch !== undefined
      )
        merged.gitInfo = membership.gitInfo;
      // Prefer native activity from either snapshot over unrelated legacy updates.
      for (const key of ["recencyAt", "updatedAt"]) {
        const latest = sessionTime(membership[key]);
        if (latest !== null)
          merged[key] = Math.max(latest, sessionTime(thread[key]) ?? latest);
      }
      merged.createdAt = sessionTime(membership.createdAt) ?? thread.createdAt;
      // Earlier catalog records can identify the parent without including the agent path.
      if (!metadata.agentPath && !Object.hasOwn(membership.source?.subAgent?.thread_spawn ?? {}, "agent_path")) {
        metadata.agentPath = finderAgentPath(thread, spawnedSessionParent(membership));
      }
    }
    if (!withinSessionDateRange(merged, dateRange) || (searchBranch && recordedGitBranch(merged.gitInfo) !== searchBranch)) return;
    return sessionEntry(merged, search, metadata);
  }

  function drawSessionMatches(search, rows, activating) {
    // Keep the pressed result under the pointer until click chooses its session.
    if (!activating && heldSessionResult?.search === search) {
      heldSessionResult.changed = true;
      return;
    }
    let notice = search.notice;
    if (!notice && !rows.size) {
      if (!search.finished) notice = "Searching sessions…";
      else
        notice = search.cursor
          ? "No visible matches on this page."
          : "No matching sessions.";
    }
    draw(
      orderSessionMatches([...rows.values()], search.sort, search.query),
      [search.note, search.checkNotice, notice].filter(Boolean).join(" "),
      search.restoreId ?? matches?.[selected]?.id,
    );
  }

  function refreshMetadataMatches(search, activating = false) {
    const agentState = agentOutcomes();
    const exact = search.exactId && client.catalogSessionById(search.exactId);
    search.recentSides = client.state.recentSideChats;
    const local = search.titles ? [] : localSessionMatches(
      search.query.toLowerCase(),
      search.match,
      search.exactId,
      exact,
      agentState,
    );
    const rows = new Map(local.map((row) => [row.id, row]));
    if (search.remoteExact && !exact)
      rows.set(search.exactId, search.remoteExact);
    for (const [id, thread] of search.saved) {
      const row = savedSessionEntry(search, thread, rows.get(id), agentState);
      if (row) rows.set(id, row);
    }
    drawSessionMatches(search, rows, activating);
  }

  async function findSessions(search) {
    if (search.link?.links) return findBundle(search);
    if (search.link) return findLinkedSession(search);
    if (!activeSessionSearch(search) || search.loading) return;
    search.loading = true;
    more.disabled = true;
    try {
      if (search.exactId && !search.checkedId) {
        const lookup = await client.findSessionById(search.exactId, "", () =>
          activeSessionSearch(search),
        );
        if (!activeSessionSearch(search)) return;
        search.checkedId = true;
        if (lookup.thread && withinSessionDateRange(lookup.thread, dateRange)) {
          const target = sessionEntry(lookup.thread, search);
          search.remoteExact = target;
          const rows = [
            target,
            ...matches.filter((row) => row.id !== target.id),
          ];
          draw(
            orderSessionMatches(rows, search.sort),
            search.note,
            search.restoreId ??
              (search.userSelected ? matches[selected]?.id : target.id),
          );
        } else {
          search.note ||=
            lookup.status === "unsupported"
              ? "This daemon can only find IDs in loaded sessions."
              : lookup.status === "retry"
                ? "Could not verify the session ID. Search again to retry."
                : "No saved session with this ID was found.";
        }
      }
      const sort = search.sort === "created" ? "created_at" : "recency_at";
      let page;
      if (search.titles) page = await client.searchSavedTitles(search.query, search.cursor, sort);
      else if (search.query) {
        page = await client.searchSessions(search.query, search.cursor, sort, searchDirectory, dateRange, searchBranch, search.messageAuthor);
      } else page = await client.listSavedSessions(search.cursor, sort, searchDirectory, dateRange, searchBranch);
      if (!activeSessionSearch(search)) return;
      const rows = new Map(matches.map((row) => [row.id, row]));
      const agentState = agentOutcomes();
      for (const thread of page.data) {
        if (thread.id === search.exactId) continue;
        search.saved.set(thread.id, thread);
        const row = savedSessionEntry(search, thread, rows.get(thread.id), agentState);
        if (row) rows.set(thread.id, row);
        else rows.delete(thread.id);
      }
      const repeated = page.nextCursor && search.seen.has(page.nextCursor);
      search.cursor = repeated ? null : page.nextCursor;
      if (search.cursor) search.seen.add(search.cursor);
      more.hidden = !search.cursor;
      more.textContent = search.titles ? "More title matches" : search.query ? "More matches" : "Load more sessions";
      search.finished = true;
      search.notice = repeated
        ? "Codex returned a repeated search cursor."
        : "";
      drawSessionMatches(search, rows);
      // A selected saved hit may appear on a later page in the other order.
      if (!search.cursor || rows.has(search.restoreId)) search.restoreId = null;
    } catch (error) {
      if (!activeSessionSearch(search)) return;
      if (
        search.sort === "created" &&
        (error.code === -32602 ||
          (error.code === -32600 &&
            /sort.?key|created_at/i.test(error.message)))
      ) {
        searchSort = "recent";
        const note = "This server rejected creation-time search. Showing last active first.";
        if (input.readOnly) {
          // Keep the selected conversation's occurrence check alive while retrying the catalog.
          search.sort = searchSort;
          search.cursor = null;
          search.seen.clear();
          search.note = note;
          search.loading = false;
          showSearchSort();
          await findSessions(search);
        } else update(note, search.restoreId ?? matches?.[selected]?.id);
        return;
      }
      more.textContent = search.cursor ? "Retry more matches" : "Retry search";
      more.hidden = false;
      search.notice = `Could not search older sessions. ${error.message}`;
      draw(matches, [search.note, search.notice].filter(Boolean).join(" "));
    } finally {
      search.loading = false;
      if (activeSessionSearch(search)) more.disabled = false;
    }
  }

  function localSessionNotice(hasMatches) {
    const { connection, catalogStatus } = client.state;
    if (connection === "connecting")
      return hasMatches
        ? "Reconnecting. Showing loaded sessions."
        : "Connecting to the daemon…";
    if (connection !== "connected")
      return hasMatches
        ? "Disconnected. Showing loaded sessions."
        : "Disconnected. Waiting to reconnect…";
    if (catalogStatus === "error")
      return hasMatches
        ? "Could not refresh sessions. Showing loaded sessions."
        : "Could not load sessions.";
    if (catalogStatus === "loading")
      return hasMatches ? "Refreshing loaded sessions…" : "Loading sessions…";
    if (hasMatches) return "";
    if (scope === "active" && !input.value.trim()) return "No active conversations in the loaded session list.";
    return scope
      ? "No matching sessions in the loaded list."
      : "No sessions yet.";
  }

  function clearOutcomeCounts() {
    countingOutcomes?.abort();
    countingOutcomes = undefined;
    countOutcomes.removeAttribute("aria-busy");
    countOutcomes.textContent = "Count outcomes";
    outcomeCounts.hidden = true;
    outcomeCounts.textContent = "";
  }
  countOutcomes.onclick = async () => {
    if (countingOutcomes || mode !== "outline" || !["online", "offline"].includes(availableHistory())) return;
    const n = generation, controller = new AbortController();
    countingOutcomes = controller;
    countOutcomes.setAttribute("aria-busy", "true");
    outcomeCounts.hidden = false;
    outcomeCounts.textContent = "Counting turns…";
    try {
      const saved = await client.savedOutcomeCounts(sourceThreadId, controller.signal);
      if (controller.signal.aborted || !current(n)) return;
      const counts = saved ?? { completed: 0, failed: 0, interrupted: 0, inProgress: 0 };
      if (!saved) {
        for (const turn of outlineTurns(outlineScan?.turns)) {
          if (!Object.hasOwn(counts, turn.status)) throw new Error("A loaded turn has an unknown outcome.");
          counts[turn.status]++;
        }
      }
      const groups = Array.from(outcome.options).filter(option => option.value)
        .map(option => `${counts[option.value].toLocaleString()} ${option.textContent.toLowerCase()}`);
      outcomeCounts.textContent = [saved ? "All saved turns" : "Loaded turns", ...groups].join(" · ");
      countOutcomes.textContent = "Refresh counts";
    } catch (error) {
      if (!controller.signal.aborted && current(n)) outcomeCounts.textContent = error.message;
    } finally {
      if (countingOutcomes === controller) {
        countingOutcomes = undefined;
        countOutcomes.removeAttribute("aria-busy");
      }
    }
  };
  function resetOutlineScan() {
    clearOutcomeCounts();
    outlineScan?.controller.abort();
    outlineScan = null;
  }
  function drawOutline(selectedId) {
    outlineRecent = client.state.turns;
    outlineEarlier = client.state.historyTurn;
    outlineUnread = firstUnreadOutlineTurn();
    const turns = turnOutline(input.value.trim().toLocaleLowerCase(), outcome.value, outlineScan?.turns);
    const offline = historyAvailability === "offline";
    more.hidden = offline || !client.state.hasOlderTurns || outlineScan?.more === false;
    more.textContent = outcome.value ? "Find earlier turns" : "Load earlier turns";
    const message = turns.length ? "" : "No matching turns.";
    draw(
      turns,
      offline ? `Offline · ${message || "Showing loaded turns."}` : message,
      selectedId,
    );
  }

  async function findEarlierOutcomes(n) {
    if (!outlineScan) {
      const controller = new AbortController();
      outlineScan = {
        controller, turns: [], more: true,
        source: client.outlineOutcomeSource(sourceThreadId, outcome.value, controller.signal),
      };
    }
    const scan = outlineScan, query = input.value.trim().toLocaleLowerCase();
    const shown = new Set(matches.map(row => row.id));
    empty.textContent = "Checking earlier turns…";
    empty.hidden = false;
    while (current(n) && scan === outlineScan && scan.source) {
      const page = await scan.source.next({ withItems: Boolean(query) });
      if (!current(n) || scan !== outlineScan) return;
      if (!page) {
        scan.controller.abort();
        scan.turns = [];
        scan.source = null;
        break;
      }
      scan.turns.push(...page.data);
      scan.more = page.more;
      if (!page.more || (page.data.length && (!query || turnOutline(query, outcome.value, page.data).some(row => !shown.has(row.id))))) {
        drawOutline();
        return;
      }
    }
    if (!current(n) || scan !== outlineScan) return;
    // Legacy and older servers load their ordinary pages so repeated attempts stay distinct.
    while (client.state.hasOlderTurns && current(n) && scan === outlineScan) {
      const previous = client.state.turns;
      await client.loadOlderTurns(undefined, () => current(n) && scan === outlineScan);
      if (!current(n) || scan !== outlineScan) return;
      if (previous === client.state.turns || turnOutline(query, outcome.value).some(row => !shown.has(row.id))) break;
    }
    drawOutline();
  }

  let compositionStartValue, needsInitialResults = false;
  function update(note = "", restoreId, refreshPages = 0, firstMessagePage, { typing = false } = {}) {
    if (compositionStartValue !== undefined) return;
    resultTab?.finish();
    if (archivePreview) closeArchivePreview(false);
    const current = ++generation;
    clearTimeout(timer);
    timer = undefined;
    resetOutlineScan();
    client.cancelSavedSearches();
    excerptSource = null;
    releaseSessionResult();
    sessionSearch = null;
    projectPage = null;
    refreshLocalSessions = null;
    retry.hidden = true;
    more.disabled = false;
    updateHeader();
    const term = input.value.trim();
    const query = term.toLowerCase();
    if (mode === "archived" && (!term || (author.value === "all" && client.state.connection !== "connected" && !searchDirectory && !searchBranch)))
      searchingArchiveMessages = false;
    const link = mode === "sessions" && scope !== "active" && author.value === "all" && !searchDirectory && !searchBranch && pastedSessionLink(term);
    const allowTitleSearch = mode === "sessions" && term && !scope && !catalogLinkScope && !link &&
      !searchDirectory && !searchBranch && !dateRange && author.value === "all" && !exactSessionId(query) &&
      client.state.connection === "connected" && client.searchSavedTitles;
    if (!allowTitleSearch && searchingSavedTitles) {
      searchingSavedTitles = false;
      if (mode === "sessions") labelFinder(mode, scope, term, { linkScope: catalogLinkScope, directory: searchDirectory });
    }
    archiveMessages.hidden = !allowTitleSearch && (mode !== "archived" || !term);
    if (mode === "sessions") {
      archiveMessages.disabled = false;
      archiveMessages.textContent = searchingSavedTitles ? "Back to all matches" : "Search titles";
      if (searchingSavedTitles) {
        byId("navigator-title").textContent = "Search saved titles";
        input.placeholder = "Case-sensitive title or preview";
      }
    }
    const catalogAuthors = term && (mode === "archived" ? searchingArchiveMessages :
      mode === "sessions" && !searchingSavedTitles && !scope && !catalogLinkScope && !link && (author.value !== "all" || !exactSessionId(query)));
    byId("navigator-message-options").hidden = mode !== "messages" && !catalogAuthors;
    if (!hasVisitOrder()) {
      recentlyOpenedFirst = false;
      showSearchSort();
    }
    sortButton.hidden =
      mode !== "archived" &&
      (mode !== "sessions" || Boolean(scope || link) || (!query && !dateRange && !searchBranch));
    if (dateRange && since.valueAsNumber >= before.valueAsNumber) {
      client.closeArchived();
      archiveOnline = client.state.connection === "connected";
      more.hidden = true;
      draw([], since.valueAsNumber === before.valueAsNumber
        ? "No sessions in this date range."
        : "Choose a start date on or before the end date.");
      return;
    }
    historyAvailability = availableHistory();
    countOutcomes.disabled = !["online", "offline"].includes(historyAvailability);
    if (mode === "groups") {
      groupChoiceRemoved = false;
      more.hidden = true;
      drawGroups(restoreId, false);
      return;
    }
    if (
      historyAvailability === "loading" ||
      historyAvailability === "unavailable"
    ) {
      more.hidden = true;
      draw(
        [],
        historyAvailability === "loading"
          ? "Loading conversation…"
          : "Reopen this session after connecting to browse its history.",
      );
      return;
    }
    if (mode === "outline") {
      drawOutline(restoreId);
      return;
    }
    if (mode === "messages") {
      searchCursor = null;
      localSearch = false;
      seenSearchCursors = new Set();
      projectedItems = new Map();
      messageCounts = new Map();
      const saved = client.supportsSavedMessageSearch();
      if (!query || historyAvailability === "offline" || !saved || firstMessagePage === null ||
          turnNeedsLoadedSearch()) {
        loadedResults(term, note || (saved && firstMessagePage !== null ? "" : loadedSearchNotice()));
        return;
      }
      more.hidden = true;
      draw([], messageTurn ? "Searching turn…" : "Searching conversation…");
      if (firstMessagePage) return void findMessages(current, term, null, firstMessagePage);
      if (typing) {
        timer = setTimeout(() => {
          timer = undefined;
          void findMessages(current, term, null);
        }, 160);
      } else void findMessages(current, term, null);
      return;
    }
    if (mode === "archived") {
      client.closeArchived();
      archiveOnline = client.state.connection === "connected";
      archiveMessages.textContent = searchingArchiveMessages
        ? "Session details"
        : "Search saved messages";
      archiveMessages.disabled = !archiveOnline;
      byId("navigator-title").textContent = searchingArchiveMessages
        ? "Archived messages"
        : "Archived sessions";
      archiveCursor = null;
      archiveCursors.clear();
      preferredArchiveId = restoreId;
      more.hidden = true;
      more.textContent = "Load more archived sessions";
      if (!archiveOnline) {
        draw([], "Disconnected. Waiting to load archived sessions.");
        return;
      }
      draw(
        [],
        searchingArchiveMessages
          ? "Searching saved messages…"
          : "Loading archived sessions…",
      );
      timer = setTimeout(
        () => loadArchived(current, term, null, note),
        term && (searchDirectory || searchBranch || !searchingArchiveMessages) ? 220 : 0,
      );
      return;
    }
    if (mode === "project") {
      const online = client.state.connection === "connected";
      projectPage = {
        pages: 0,
        refreshPages,
        cursor: null,
        revision: client.state.projectListRevision,
        online,
      };
      projectCaption();
      if (refreshPages && document.activeElement === more)
        input.focus({ preventScroll: true });
      more.hidden = true;
      if (!online) return draw([], "Reconnect to browse project sessions.");
      if (refreshPages) projectPage.pending = loadProject(current, term);
      else {
        draw([], "Loading project sessions…");
        timer = setTimeout(
          () => {
            projectPage.pending = loadProject(current, term);
          },
          term ? 220 : 0,
        );
      }
      return;
    }
    if (mode === "recall") {
      more.hidden =
        historyAvailability !== "online" || !client.state.hasOlderTurns;
      more.textContent = "Load earlier turns";
      const turns = client.state.historyTurn
        ? [client.state.historyTurn, ...client.state.turns]
        : client.state.turns;
      const filter = term.toLocaleLowerCase();
      const prompts = [];
      for (const turn of turns) {
        for (const item of turn.items ?? []) {
          if (
            item.type !== "userMessage" ||
            isStreamRetry(item) ||
            parseQuestionReply(item)
          )
            continue;
          let prompt = recalledPrompts.get(item);
          if (!prompt) {
            prompt = recalledPluginPrompt(item.content);
            recalledPrompts.set(item, prompt);
          }
          const { text, bindings } = prompt;
          if (!text.trim()) continue;
          const hit = loadedMessageMatch(text, filter);
          if (filter && !hit) continue;
          prompts.push({
            id: JSON.stringify([turn.id, item.id]),
            title: text,
            text,
            bindings,
            timestamp: sessionTime(turn.startedAt),
            titleMatch: hit && matchAt(text, hit.start, hit.end, true),
          });
        }
      }
      draw(
        prompts.reverse(),
        prompts.length ? "" : "No matching prompts in the loaded turns.",
      );
      return;
    }
    more.hidden = Boolean(query) || !client.state.hasMoreThreads;
    more.textContent = "Load more sessions";
    if (searchDirectory && !term && !dateRange) {
      more.hidden = true;
      return draw([], "Enter text to search saved messages.");
    }
    if (link) {
      more.hidden = true;
      if (link.error) return draw([], link.error);
      if (link.links) {
        if (client.state.connection !== "connected")
          return draw([], link.idsOnly ? "Reconnect to look up these session IDs." : "Reconnect to look up these links.");
        const results = link.links.map(({ main, side }) => {
          const thread = !side && client.catalogSessionById(main);
          return thread ? { status: "done", thread } : null;
        });
        const search = (sessionSearch = {
          generation: current,
          account: client.state.catalogAccount,
          link,
          results,
          turnLabels: new Map(),
        });
        const labels = new Map();
        for (const link of search.link.links) {
          if (!link.turn) continue;
          const short = shortTurnLabel(link.turn);
          const key = JSON.stringify([link.main, link.side, short]);
          const prior = labels.get(key);
          if (prior) search.turnLabels.set(prior, prior.turn);
          search.turnLabels.set(link, prior ? link.turn : short);
          labels.set(key, link);
        }
        drawBundle(search);
        if (results.some((result) => !result))
          timer = setTimeout(() => findBundle(search), 220);
        return;
      }
      const search = (sessionSearch = {
        generation: current,
        account: client.state.catalogAccount,
        link,
        inScope: linkInScope(link),
      });
      if (!search.inScope)
        return draw([], "No linked session matches this filter.");
      if (client.state.connection !== "connected")
        return draw([], "Reconnect to look up this link.");
      draw([], "Checking the linked conversation…");
      timer = setTimeout(() => findLinkedSession(search), 220);
      return;
    }
    const match = sessionSearchPattern(term);
    const messageAuthor = term && author.value !== "all" ? author.value : undefined;
    const exactId = searchDirectory || searchBranch || messageAuthor ? null : exactSessionId(query);
    const localOnly = scope || (!query && !dateRange && !searchBranch);
    if (localOnly || client.state.connection !== "connected") {
      refreshLocalSessions = (target) => {
        if (!localOnly && client.state.connection === "connected")
          return update("", matches[selected]?.id);
        const confirmed = exactId && client.catalogSessionById(exactId);
        if (target) {
          const thread = catalogRow(target);
          return thread && localSessionMatches(query, match, exactId, confirmed, agentOutcomes(), [thread])
            .some(row => row.id === target);
        }
        updateHeader();
        if (match && !exactId) client.loadProjectNames();
        const rows = localSessionMatches(query, match, exactId, confirmed);
        if (hasVisitOrder()) {
          const recent = visitedIds();
          if (recent.length < 2) recentlyOpenedFirst = false;
          sortButton.hidden = recent.length < 2;
          sortButton.setAttribute("aria-pressed", String(recentlyOpenedFirst));
          sortButton.setAttribute("aria-label", "Recently opened first");
          sortButton.textContent = "Recently opened";
          sortButton.title = recentlyOpenedFirst
            ? "Restore default session order"
            : "Show recently opened sessions first";
          if (recentlyOpenedFirst) {
            const rank = new Map(recent.map((id, i) => [id, i]));
            rows.sort(
              (a, b) =>
                (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size),
            );
          }
        }
        const { connection, catalogStatus, hasMoreThreads } = client.state;
        const online = connection === "connected";
        const hideMore =
          !online ||
          catalogStatus !== "ready" ||
          Boolean(query) ||
          !hasMoreThreads;
        const hideRetry = !online || catalogStatus !== "error";
        const focused = document.activeElement;
        if (more.hidden !== hideMore) more.hidden = hideMore;
        if (retry.hidden !== hideRetry) retry.hidden = hideRetry;
        if ((focused === more && hideMore) || (focused === retry && hideRetry))
          keyboardTarget.focus({ preventScroll: true });
        const previous = restoreId;
        restoreId = undefined;
        draw(
          query ? orderSessionMatches(rows, searchSort, query) : rows,
          note || (localOnly ? localSessionNotice(rows.length > 0) : "Reconnect to search older sessions."),
          previous,
        );
      };
      return refreshLocalSessions();
    }
    const confirmed = exactId && client.catalogSessionById(exactId);
    if (match && !exactId && !searchDirectory) client.loadProjectNames();
    const search = (sessionSearch = {
      generation: current,
      query: term,
      match,
      titles: searchingSavedTitles,
      messageAuthor,
      snippetPattern: sessionSearchPattern(
        term.replace(/\p{White_Space}+/gu, " "),
      ),
      exactId,
      checkedId: Boolean(confirmed),
      saved: new Map(),
      recentSides: client.state.recentSideChats,
      metadataRevision: client.state.catalogMetadataRevision,
      catalog: client.state.threads,
      sort: searchSort,
      note,
      restoreId,
      cursor: null,
      seen: new Set(),
      account: client.state.catalogAccount,
    });
    const local = searchingSavedTitles ? [] : localSessionMatches(query, match, exactId, confirmed);
    if (exactId && local.some(row => row.id === exactId && row.sideChat)) search.checkedId = true;
    draw(
      orderSessionMatches(local, searchSort, query),
      note || (local.length ? "" : "Searching sessions…"),
      restoreId,
    );
    timer = setTimeout(() => findSessions(search), 220);
  }

  function projectCaption() {
    createInProject.disabled = !projectPage.online;
    if (projectPage.captionRevision === client.state.catalogMetadataRevision)
      return;
    projectPage.captionRevision = client.state.catalogMetadataRevision;
    if (projectPage.online) void client.loadProjectNames();
    const caption = byId("navigator-project");
    const name = client.projectName(scope);
    const duplicates =
      name &&
      client.state.threads.filter(
        ({ projectId }) =>
          projectId &&
          projectId !== scope &&
          client.projectName(projectId) === name,
      );
    const short = scope.slice(-8);
    const text = duplicates?.length
      ? `${name} · ${duplicates.some(({ projectId }) => projectId.endsWith(short)) ? scope : short}`
      : name || scope;
    if (caption.textContent !== text) caption.textContent = text;
    caption.title = name ? `${name} · ${scope}` : scope;
  }

  async function loadProject(n, term) {
    const page = projectPage;
    const rows = page.cursor ? matches.slice() : [];
    const match = sessionSearchPattern(term);
    let cursor = page.cursor;
    let fetched = 0;
    more.disabled = true;
    try {
      do {
        const result = await client.listProjectSessions(scope, term, cursor);
        if (!current(n)) return;
        for (const thread of result.data) {
          const title = threadTitle(thread);
          const titleMatch = catalogMatch(title, match, true);
          const preview =
            !titleMatch && catalogMatchParts(thread.preview, match, true);
          rows.push({
            id: thread.id,
            title,
            titleMatch,
            matchedField: preview && {
              label: "Preview",
              text: thread.preview,
              parts: preview,
            },
            thread,
            detail: thread.cwd,
            timestamp: sessionTimestamp(thread, false),
          });
        }
        cursor = result.nextCursor;
        fetched++;
      } while (cursor && fetched < page.refreshPages);
      const previous = matches[selected]?.id;
      page.chooseAgain = Boolean(
        previous && !rows.some((row) => row.id === previous),
      );
      page.refreshPages = 0;
      page.pages += fetched;
      page.cursor = cursor;
      more.hidden = !cursor;
      more.textContent = "Load more sessions";
      let notice = "";
      if (page.chooseAgain)
        notice =
          "The selected session left these results. Choose another session.";
      else if (!rows.length) {
        notice = "No sessions in this project.";
        if (cursor) notice = "No visible sessions on this page.";
        else if (term)
          notice =
            "No matching sessions in this project. Match the capitalization in the saved title or preview.";
      }
      draw(rows, notice, previous);
    } catch (error) {
      if (!current(n)) return;
      more.hidden = error.code === "PROJECT_SCOPE_UNSUPPORTED";
      more.textContent = "Retry";
      draw(more.hidden ? [] : matches, error.message);
    } finally {
      if (current(n)) more.disabled = false;
    }
  }

  function archiveSearchResult(thread, match, requestedId, byCreation) {
    if (!withinSessionDateRange(thread, dateRange)) return;
    const title = threadTitle(thread);
    const row = {
      id: thread.id,
      thread,
      title,
      detail: thread.cwd,
      timestamp: sessionTimestamp(thread, byCreation),
    };
    if (searchingArchiveMessages) {
      const text = thread.searchSnippet;
      row.matchedField = {
        label: "Message",
        text,
        excerpt: catalogMatch(text, match, true),
      };
      return row;
    }
    if (requestedId) {
      if (thread.id.toLowerCase() !== requestedId) return;
      row.exactId = true;
      return row;
    }
    row.titleMatch = catalogMatch(title, match, true);
    row.directoryMatch = catalogMatch(thread.cwd, match, true);
    if (!row.titleMatch && !row.directoryMatch)
      row.matchedField = matchingSessionField(thread, match);
    if (!match || row.titleMatch || row.directoryMatch || row.matchedField)
      return row;
  }

  async function loadArchived(requestGeneration, query, cursor, note = "") {
    const messages = searchingArchiveMessages;
    const rows = new Map(
      (cursor == null ? [] : matches).map((row) => [row.id, row]),
    );
    const before = rows.size;
    const match = sessionSearchPattern(
      messages ? query.replace(/\p{White_Space}+/gu, " ") : query,
    );
    const requestedId = !messages && exactSessionId(query);
    const byCreation = searchSort === "created";
    const sort = byCreation ? "created_at" : "recency_at";
    function drawPage(message) {
      if (messages) {
        for (const id of rows.keys())
          if (!client.hasArchivedSession(id)) rows.delete(id);
      }
      const id = preferredArchiveId ?? matches[selected]?.id;
      if (rows.has(preferredArchiveId)) preferredArchiveId = null;
      const missing =
        preferredArchiveId && more.hidden && rows.size
          ? messages
            ? "Previous selection unavailable. Choose a match to preview."
            : "Previous selection unavailable. Choose a session to restore."
          : "";
      draw(
        [...rows.values()],
        [note, message, missing].filter(Boolean).join(" "),
        id,
      );
    }
    let pages = 0;
    try {
      do {
        const page = messages
          ? await client.searchArchivedMessages(query, cursor, sort, searchDirectory, dateRange, searchBranch, author.value)
          : await client.listArchived(cursor, query ? 100 : 25, sort, searchDirectory, dateRange, searchBranch);
        if (!current(requestGeneration)) return;
        for (const thread of page.data) {
          const row = archiveSearchResult(
            thread,
            match,
            requestedId,
            byCreation,
          );
          if (row) rows.set(thread.id, row);
        }
        archiveCursors.add(cursor);
        pages++;
        cursor = requestedId && rows.size > 0 ? null : page.nextCursor;
        if (cursor && archiveCursors.has(cursor)) {
          archiveCursor = null;
          more.hidden = true;
          drawPage("Codex returned a repeated archive cursor.");
          return;
        }
      } while (
        !messages &&
        query &&
        cursor &&
        rows.size - before < 25 &&
        pages < 5
      );
      archiveCursor = cursor;
      more.hidden = !archiveCursor;
      more.textContent = messages
        ? "More matches"
        : query
          ? "Search more archived sessions"
          : "Load more archived sessions";
      drawPage(
        rows.size
          ? ""
          : archiveCursor
            ? "No matches on these pages."
            : messages
              ? "No saved messages match."
              : "No archived sessions match.",
      );
    } catch (error) {
      if (!current(requestGeneration)) return;
      if (
        byCreation &&
        [-32600, -32602].includes(error.code) &&
        /created_at|sort.?key/i.test(error.message) &&
        !/cursor/i.test(error.message)
      ) {
        searchSort = "recent";
        update(
          "This server rejected creation-time sorting. Showing last active first.",
          preferredArchiveId ?? matches[selected]?.id,
        );
        return;
      }
      if (messages && error.code === -32601) {
        archiveCursor = null;
        more.hidden = true;
        drawPage("Saved message search is unavailable on this server.");
        return;
      }
      archiveCursor = cursor;
      more.hidden = false;
      more.textContent = messages
        ? "Retry message search"
        : "Retry archive search";
      drawPage(error.message);
    }
  }

  function show(next, filter = "", query = "", settings = {}, opening) {
    if (!opening && !canOpenFinder(next)) return;
    const { linkScope, visit, directory, branch, firstPage, readError, turn, messageAuthor } = settings;
    const saved =
      next === "messages" &&
      !query &&
      !visit &&
      messageReturn?.current() &&
      (!turn || (messageReturn.turn && matchesSearchTurn(turn, messageReturn.turn)))
        ? messageReturn
        : null;
    const outline = next === "outline" && !query && outlineReturn?.current()
      ? outlineReturn : null;
    const keepOptions = mode === "messages" && saved?.page?.rows === matches;
    if (next === "outline") outlineReturn = null;
    if (next !== "outline") messageReturn = null;
    if (mode === "archived") client.closeArchived();
    dialog.removeAttribute("aria-busy");
    mode = next;
    searchingSavedTitles = false;
    messageTurn = saved?.turn ?? (turn ? { id: turn.id, viewId: turnViewId(turn), opened: turn, cursor: client.searchTurnCursor(turn) } : null);
    retry.hidden = true;
    retry.textContent = mode === "messages" ? "Search again" : retrySessionsLabel;
    groupNeedsYou.hidden = true;
    groupNeedsYou.setAttribute("aria-pressed", "false");
    compositionStartValue = opening?.composition;
    needsInitialResults = compositionStartValue !== undefined;
    openedFromSearchAction = (opening?.opener ?? document.activeElement) === byId("search-all-sessions");
    recentlyOpenedFirst = false;
    const initialGroup = mode === "groups" ? filter : null;
    sourceAccount = client.state.catalogAccount;
    searchSort = "relevance";
    byId("navigator-message-options").hidden = mode !== "messages";
    matchCase.parentElement.hidden = wholeWords.parentElement.hidden = mode !== "messages";
    matchCase.checked = Boolean(saved?.matchOptions?.caseSensitive);
    wholeWords.checked = Boolean(saved?.matchOptions?.wholeWord);
    outcomeLabel.hidden = mode !== "outline";
    outcome.value = outline?.outcome ?? "";
    outlineButton.hidden = !canSwitchToOutline();
    author.disabled = false;
    author.value = saved?.author ?? messageAuthor ?? "all";
    scope = mode === "groups" ? "" : filter;
    catalogLinkScope = linkScope;
    searchDirectory = directory;
    searchBranch = branch;
    sourceThreadId = client.state.selectedId;
    ownerVisit =
      next === "recall"
        ? client.sessionVisit(sourceThreadId, { allowOffline: true })
        : (saved?.current ?? visit);
    recallSelection = next === "recall" ? readComposerSelection() : null;
    matches = [];
    input.readOnly = false;
    if (!opening) input.value = saved?.query ?? outline?.query ?? query;
    const sessions = mode === "sessions";
    const choosingLink = Boolean(catalogLinkScope);
    keyboardTarget.removeAttribute("aria-activedescendant");
    keyboardTarget = choosingLink ? list : input;
    input.parentElement.hidden = choosingLink;
    if (choosingLink) list.tabIndex = 0;
    else list.removeAttribute("tabindex");
    archive.hidden = !sessions || Boolean(scope) || choosingLink;
    dateFilter.hidden = archive.hidden;
    dates.hidden = true;
    dateFilter.setAttribute("aria-expanded", "false");
    dateKind.value = "updated";
    since.value = before.value = "";
    readDates();
    createInProject.hidden = mode !== "project";
    archive.setAttribute("aria-pressed", "false");
    const caption = byId("navigator-project");
    caption.hidden = mode !== "project" && !searchDirectory && !searchBranch;
    caption.classList.toggle("navigator-branch-scope", Boolean(searchBranch));
    if (searchDirectory) caption.textContent = caption.title = directoryPathText(searchDirectory);
    if (searchBranch) caption.textContent = caption.title = `Git branch: ${searchBranch}`;
    if (!caption.hidden)
      dialog.setAttribute("aria-describedby", "navigator-project");
    else dialog.removeAttribute("aria-describedby");
    if (!opening) labelFinder(mode, scope, query, { linkScope, directory, turn: messageTurn });
    if (mode === "project") {
      input.title =
        "Search saved titles and previews using their original capitalization.";
      input.setAttribute("aria-description", input.title);
    } else {
      input.removeAttribute("title");
      input.removeAttribute("aria-description");
    }
    if (!opening) dialog.showModal();
    if (saved && !turnNeedsLoadedSearch() && (!saved.page || client.searchHistoryKey(saved.page.history) === client.searchHistoryKey(client.state.turns))) {
      ++generation;
      historyAvailability = availableHistory();
      more.disabled = false;
      if (saved.page) {
        const page = saved.page;
        messageHistory = page.history;
        localSearch = false;
        seenSearchCursors = page.seen;
        messageCounts = page.counts;
        projectedItems = page.projected;
        setMessagePage(page.cursor, saved.notice);
        draw(page.rows, saved.notice, saved.selected.id, 0, keepOptions);
      } else loadedResults(saved.query.trim(), saved.notice, currentMessagePoint(saved.selected)?.id, saved.visibleMatches);
      highlightedOption?.scrollIntoView({ block: "nearest" });
    } else update(readError ? `Searching loaded turns. ${readError}` : "",
      outline ? currentMessagePoint(outline.selected)?.turnId : initialGroup, 0, firstPage);
    if (!opening) keyboardTarget.focus();
    if (saved || outline) input.select();
    if (outline || (initialGroup && matches[selected]?.id === initialGroup))
      highlightedOption?.scrollIntoView({ block: "nearest" });
  }

  function drawGroups(previous = matches[selected]?.id, live = true) {
    const pattern = sessionSearchPattern((compositionStartValue ?? input.value).trim());
    const groups = catalogGroupChoices();
    const onlyWaiting = groupNeedsYou.getAttribute("aria-pressed") === "true";
    const anyWaiting = groups.some((group) => group.waiting > 0);
    if (!anyWaiting && !onlyWaiting && document.activeElement === groupNeedsYou)
      input.focus({ preventScroll: true });
    groupNeedsYou.hidden = !onlyWaiting && !anyWaiting;
    const rows = [];
    for (const group of groups) {
      if (onlyWaiting && !group.waiting) continue;
      const titleMatch = pattern?.exec(group.title);
      const detailMatch =
        !titleMatch && catalogMatch(group.detail, pattern, true);
      if (pattern && !titleMatch && !detailMatch) continue;
      const count = `${group.count} ${group.count === 1 ? "session" : "sessions"}`;
      rows.push({
        id: group.id,
        title: group.title,
        ...(titleMatch && {
          range: {
            start: titleMatch.index,
            end: titleMatch.index + titleMatch[0].length,
          },
        }),
        detail: group.detail || (group.expanded ? count : `${count} · Collapsed`),
        waiting: group.waiting,
        snippetMatch: detailMatch,
      });
    }
    if (live && previous && !rows.some((row) => row.id === previous))
      groupChoiceRemoved = true;
    let message = "";
    if (!rows.length)
      message = onlyWaiting && !anyWaiting ? "No groups need a response." : "No matching groups.";
    else if (groupChoiceRemoved)
      message = "The selected group is no longer here. Choose another group.";
    draw(rows, message, previous);
  }
  groupNeedsYou.onclick = () => {
    if (mode !== "groups" || !current(generation)) return;
    const enabled = groupNeedsYou.getAttribute("aria-pressed") === "true";
    groupNeedsYou.setAttribute("aria-pressed", String(!enabled));
    groupChoiceRemoved = false;
    drawGroups(matches[selected]?.id, false);
  };
  input.addEventListener("paste", event => {
    if (mode === "sessions" && !searchDirectory && !searchBranch) pasteSessionLink(event);
  });
  outlineButton.onclick = () => {
    if (!current(generation) || !canSwitchToOutline()) return;
    const query = input.value;
    const origin = client.sessionVisit(sourceThreadId, { allowOffline: true });
    dialog.close();
    if (origin()) show("outline", "", query, { visit: origin });
  };
  author.onchange = matchCase.onchange = wholeWords.onchange = () => update();
  outcome.onchange = () => update();
  dateFilter.onclick = () => {
    dates.hidden = !dates.hidden;
    dateFilter.setAttribute("aria-expanded", String(!dates.hidden));
  };
  function readDates() {
    const created = dateKind.value === "created", label = created ? "Created" : "Updated";
    const start = since.valueAsNumber / 1000, end = before.valueAsNumber / 1000;
    sinceLabel.textContent = label + " since (UTC)";
    beforeLabel.textContent = label + " before (UTC)";
    dateRange = Number.isFinite(start) || Number.isFinite(end) ? {
      ...(Number.isFinite(start) && { [created ? "createdSince" : "updatedSince"]: start }),
      ...(Number.isFinite(end) && { [created ? "createdBefore" : "updatedBefore"]: end }),
    } : undefined;
    dateFilter.toggleAttribute("data-active", Boolean(dateRange));
    dateFilter.textContent = dateRange ? "Dates set" : "Dates";
    dateFilter.title = !dateRange ? "Filter sessions by date"
      : label + " " + [since.value && `since ${since.value}`, before.value && `before ${before.value}`]
          .filter(Boolean).join(" · ") + " (UTC)";
    before.setAttribute("aria-invalid", String(start > end));
  }
  function applyDates() {
    readDates();
    update();
  }
  dateKind.onchange = since.onchange = before.onchange = applyDates;
  clearDates.onclick = () => {
    since.value = before.value = "";
    applyDates();
  };
  sortButton.onclick = () => {
    if (hasVisitOrder()) {
      if (visitedIds().length < 2) return;
      recentlyOpenedFirst = !recentlyOpenedFirst;
      update();
      highlight(0, true);
      input.focus({ preventScroll: true });
      return;
    }
    const id =
      mode === "archived"
        ? (preferredArchiveId ?? matches[selected]?.id)
        : (sessionSearch?.restoreId ?? matches[selected]?.id);
    if (mode === "archived" || ((dateRange || searchBranch) && !input.value.trim()))
      searchSort = searchSort === "created" ? "recent" : "created";
    else searchSort = searchSort === "relevance" ? "created" : searchSort === "created" ? "recent" : "relevance";
    update("", id);
  };
  archive.onclick = () => {
    if (sessionWindow) return;
    if (mode === "archived") client.closeArchived();
    mode = mode === "archived" ? "sessions" : "archived";
    const archived = mode === "archived";
    searchingArchiveMessages = Boolean(archived && (searchDirectory || searchBranch || author.value !== "all") && input.value.trim());
    archive.setAttribute("aria-pressed", String(archived));
    if (archived) {
      byId("navigator-title").textContent = "Archived sessions";
      input.placeholder = "Search archived sessions";
    } else labelFinder("sessions", "", "", { directory: searchDirectory });
    matches = [];
    update();
    input.focus();
  };
  archiveMessages.onclick = () => {
    if (mode === "sessions" && !archiveMessages.hidden && current(generation)) {
      searchingSavedTitles = !searchingSavedTitles;
      if (!searchingSavedTitles) labelFinder(mode, scope, input.value, {});
      update();
      input.focus({ preventScroll: true });
      return;
    }
    if (
      mode !== "archived" ||
      !input.value.trim() ||
      !current(generation) ||
      !archiveOnline
    )
      return;
    searchingArchiveMessages = !searchingArchiveMessages;
    if (!searchingArchiveMessages) author.value = "all";
    update();
    input.focus({ preventScroll: true });
  };
  createInProject.onclick = () => {
    if (mode === "project" && projectPage?.online)
      newProjectSession(scope, byId("navigator-project").textContent);
  };
  input.addEventListener("compositionstart", () => {
    if (dialog.open) compositionStartValue = input.value;
  });
  input.addEventListener("compositionend", () => {
    const previous = compositionStartValue;
    compositionStartValue = undefined;
    if (dialog.open && previous !== undefined && (previous !== input.value || needsInitialResults)) {
      needsInitialResults = false;
      if (!searchDirectory && !searchBranch) searchingArchiveMessages = author.value !== "all";
      update();
    }
  });
  input.oninput = (event) => {
    if (compositionStartValue !== undefined || event.isComposing) return;
    if (!searchDirectory && !searchBranch) searchingArchiveMessages = author.value !== "all";
    const typing = !["insertFromPaste", "insertFromDrop", "insertReplacementText"].includes(event.inputType);
    update("", undefined, 0, undefined, { typing });
  };
  dialog.addEventListener("keydown", (event) => {
    if (compositionStartValue !== undefined || isCompositionKey(event) || event.target !== keyboardTarget) return;
    if (
      mode === "groups" &&
      groupChoiceRemoved &&
      matches.length &&
      ["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key) &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      groupChoiceRemoved = false;
      empty.hidden = true;
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      const step = event.key === "PageDown" ? 1 : -1;
      // Page navigation measures row heights before choosing its destination.
      list.removeAttribute("data-defer-layout");
      const next = scrollByPage(list, selected, step, (i) => list.children[i]);
      if (next !== selected) moveHighlight(next);
      else highlightedOption?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Escape") {
      event.preventDefault();
      dialog.close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveHighlight(selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (
      event.target === list &&
      (event.key === "Home" || event.key === "End")
    ) {
      event.preventDefault();
      moveHighlight(event.key === "Home" ? 0 : matches.length - 1);
    } else if (
      event.key === "Enter" ||
      (event.target === list && event.key === " ")
    ) {
      event.preventDefault();
      if (
        event.repeat ||
        (mode === "groups" && groupChoiceRemoved) ||
        (mode === "archived" && preferredArchiveId) ||
        projectPage?.chooseAgain
      )
        return;
      if (
        sessionSearch?.exactId &&
        !matches[selected]?.exact &&
        !sessionSearch.userSelected
      )
        return;
      if (mode === "messages" && timer !== undefined && current(generation)) {
        clearTimeout(timer);
        timer = undefined;
        void findMessages(generation, input.value.trim(), null);
        return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey &&
          !event.shiftKey && (mode === "sessions" || mode === "project")) {
        void openResultTab(selected);
      } else choose(selected);
    }
  });
  retry.onclick = () => {
    if (mode === "messages" && current(generation)) {
      keyboardTarget.focus({ preventScroll: true });
      update();
      return;
    }
    if (!refreshLocalSessions || !current(generation)) return;
    keyboardTarget.focus({ preventScroll: true });
    if (
      client.state.connection === "connected" &&
      client.state.catalogStatus === "error"
    )
      client.refresh().catch(() => {}); // The catalog status reports the failure.
  };
  more.onclick = async () => {
    if (
      refreshLocalSessions &&
      (!current(generation) ||
        client.state.connection !== "connected" ||
        client.state.catalogStatus !== "ready" ||
        !client.state.hasMoreThreads)
    )
      return;
    if (sessionSearch) {
      if (keyboardTarget === list) list.focus({ preventScroll: true });
      return findSessions(sessionSearch);
    }
    const n = generation;
    const focusedPage =
      (["archived", "project", "messages", "outline"].includes(mode) ||
        refreshLocalSessions) &&
      document.activeElement === more;
    more.disabled = true;
    try {
      if (mode === "outline" && outcome.value) {
        await findEarlierOutcomes(n);
        return;
      }
      if (mode === "project") {
        projectPage.pending = loadProject(n, input.value.trim());
        await projectPage.pending;
        return;
      }
      if (mode === "messages" && !localSearch && searchCursor) {
        await findMessages(generation, input.value.trim(), searchCursor);
        return;
      }
      if (mode === "messages" && localSearch && !localSearch.next.done) {
        drawLoadedPage(matches, matches[selected]?.id);
        return;
      }
      if (mode === "archived") {
        await loadArchived(generation, input.value.trim(), archiveCursor);
        return;
      }
      await (mode !== "sessions"
        ? client.loadOlderTurns()
        : client.loadMoreThreads());
      if (current(n)) {
        if (refreshLocalSessions) refreshLocalSessions();
        else if (mode === "messages" && localSearch)
          loadedResults(input.value.trim(), localSearch.message,
            matches[selected] && currentMessagePoint(matches[selected])?.id, matches.length);
        else update();
      }
    } catch (error) {
      if (current(n)) {
        if (refreshLocalSessions) refreshLocalSessions();
        else {
          if (mode === "outline" && error.historyChanged) {
            resetOutlineScan();
            drawOutline();
          }
          empty.textContent = error.message;
          empty.hidden = false;
        }
      }
    } finally {
      if (current(n)) {
        more.disabled = false;
        if (
          focusedPage &&
          (document.activeElement === document.body ||
            document.activeElement === more)
        )
          (more.hidden ? input : more).focus({ preventScroll: true });
      }
    }
  };
  dialog.addEventListener("close", () => {
    compositionStartValue = undefined;
    resultTab?.finish();
    if (dialog.open) return;
    resetOutlineScan();
    excerptSource = null;
    releaseSessionResult();
    if (document.activeElement === document.body || dialog.contains(document.activeElement)) {
      if (mode === "sessions" && scope === "active" && client.state.selectedId === sourceThreadId) {
        byId("drain-active-sessions").focus({ preventScroll: true });
      } else if (mode === "groups") {
        const fallback = byId("catalog-filter-jump");
        (fallback.getClientRects().length ? fallback : byId("grouping")).focus({
          preventScroll: true,
        });
      } else if (mode === "sessions" && openedFromSearchAction &&
                 sourceAccount === client.state.catalogAccount) {
        const options = byId("catalog-search-options");
        if (options.offsetWidth) options.focus({ preventScroll: true });
      }
    }
    recallSelection = null;
    outlineRecent = outlineEarlier = outlineUnread = undefined;
    if (archivePreview) closeArchivePreview(false);
    if (mode === "archived") client.closeArchived();
    if (mode === "project") client.closeProjectSessions();
    dialog.removeAttribute("aria-busy");
    generation++;
    clearTimeout(timer);
    timer = undefined;
    if (mode === "messages") {
      // Returning from a result can reuse the options when its excerpts are unchanged.
      if (messageReturn?.page?.rows !== matches) {
        matches = [];
        list.replaceChildren();
      }
      localSearch = null;
      projectedItems = new Map();
      seenSearchCursors = new Set();
      messageCounts = new Map();
      messageHistory = null;
      input.value = "";
    }
    client.cancelSavedSearches();
    sessionSearch = null;
    projectPage = null;
    refreshLocalSessions = null;
  });
  return {
    show,
    showOpening: show,
    closeArchivePreview,
    refreshFinderDates,
    refreshGroupChoices() {
      if (mode !== "groups" || !dialog.open) return;
      if (current(generation)) drawGroups();
      else dialog.close();
    },
    checkSearchOwner(calendarChanged) {
      if (messageReturn && !messageReturn.current()) {
        if (!dialog.open && messageReturn.page?.rows === matches) {
          matches = [];
          list.replaceChildren();
        }
        messageReturn = null;
      }
      if (outlineReturn && !outlineReturn.current()) outlineReturn = null;
      if (dialog.open && mode === "messages")
        outlineButton.hidden = !canSwitchToOutline();
      if (!dialog.open) {
        if (archivePreview) closeArchivePreview(false);
        return;
      }
      if (sessionSearch?.saved && client.state.connection !== "connected" && current(sessionSearch.generation) &&
          matches.some(row => row.findInSession && canFindOffline(row.id)))
        return update("", matches[selected]?.id);
      if (
        (ownerVisit && !ownerVisit()) ||
        sourceAccount !== client.state.catalogAccount ||
        (["project", "archived", "groups"].includes(mode) &&
          client.state.selectedId !== sourceThreadId) ||
        (historyAvailability && client.state.selectedId !== sourceThreadId) ||
        (sessionSearch && !activeSessionSearch(sessionSearch))
      ) {
        if (archivePreview) closeArchivePreview(false);
        dialog.close();
      } else if (mode === "archived") {
        if (archiveOnline !== (client.state.connection === "connected")) {
          const id =
            archivePreview?.id ?? preferredArchiveId ?? matches[selected]?.id;
          update("", id);
        } else if (
          archivePreview &&
          !restoring &&
          !client.hasArchivedSession(archivePreview.id)
        ) {
          unavailableArchivePreview();
        } else if (searchingArchiveMessages && !restoring) {
          removeUnavailableArchiveResults();
        }
      } else if (projectPage) {
        if (
          projectPage.revision !== client.state.projectListRevision ||
          projectPage.online !== (client.state.connection === "connected")
        )
          update("", undefined, Math.max(1, projectPage.pages));
        else projectCaption();
      } else if (historyAvailability !== availableHistory()) update();
      else if (mode === "messages" && messageTurn && Boolean(selectedSearchTurn()) === Boolean(localSearch?.unavailable))
        update();
      else if (
        mode === "outline" &&
        (historyAvailability === "online" ||
          historyAvailability === "offline") &&
        !more.disabled &&
        (calendarChanged ||
          (outlineRecent !== client.state.turns && !continuedItemOutput(outlineRecent, client.state.turns)) ||
          outlineEarlier !== client.state.historyTurn ||
          outlineUnread !== firstUnreadOutlineTurn())
      )
        drawOutline();
    },
    refreshScopedSessions(selectedStatus, calendarChanged, agentRevision, { snippetsOnly = false } = {}) {
      if (!dialog.open) return;
      syncFinderColors();
      // The unfiltered session switcher shows names, directories and status.
      if (snippetsOnly && refreshLocalSessions && !scope && !input.value && !searchBranch &&
          !dateRange && !searchDirectory && !catalogLinkScope) return;
      if (refreshLocalSessions) return refreshLocalSessions();
      const search = sessionSearch;
      if (search?.saved && activeSessionSearch(search)) {
        const revised =
          search.metadataRevision !== client.state.catalogMetadataRevision;
        const rowsChanged = search.catalog !== client.state.threads;
        const statusChanged = search.selectedStatus !== selectedStatus;
        const agentsChanged = search.agentRevision !== agentRevision;
        const sidesChanged = search.recentSides !== client.state.recentSideChats;
        if (revised || rowsChanged || statusChanged || agentsChanged || calendarChanged || sidesChanged) {
          search.catalog = client.state.threads;
          search.selectedStatus = selectedStatus;
          search.agentRevision = agentRevision;
          search.metadataRevision = client.state.catalogMetadataRevision;
          if (!search.exactId && !searchDirectory && (revised || rowsChanged))
            client.loadProjectNames();
          if (revised || rowsChanged || sidesChanged || !search.exactId) refreshMetadataMatches(search);
        }
      }
      if (
        scope &&
        search?.link &&
        !search.link.links &&
        search.inScope !== linkInScope(search.link)
      )
        update();
    },
  };
}
