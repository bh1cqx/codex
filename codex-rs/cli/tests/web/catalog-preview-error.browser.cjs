const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3, 4].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const savedError =
  "The provider timed out before it could finish <this request>. Try again.";
const pagedError =
  "The report could not be validated. Check the date range and try again.";
const liveError = "The connection closed before the response finished.";
const debugDetails = "Diagnostic detail reserved for the transcript.";
const inventoryReply = "The inventory is available. The provider finished syncing.";
const commandOutput = "Detailed stdout from a tool, not the turn error.";

function completeMatchFits(field) {
  const bounds = field.getBoundingClientRect();
  const label = field.querySelector("b")?.firstChild ?? field.firstChild;
  const hit = field.querySelector("mark").firstChild;
  if (field.scrollLeft !== 0) return false;
  for (const node of [label, hit]) {
    for (let i = 0; i < node.length; i++) {
      if (node.data[i].trim() === "") continue;
      const range = new Range();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rect = range.getBoundingClientRect();
      if (
        !rect.width || !rect.height || rect.left < bounds.left - 1 ||
        rect.right > bounds.right + 1 || rect.top < bounds.top - 1 ||
        rect.bottom > bounds.bottom + 1
      ) return false;
    }
  }
  return true;
}

async function check(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const calls = [];
  const sessions = ids.map((id, index) => ({
    id,
    name: ["Invoice report", "Retry notes", "Delivery summary", "New account"][
      index
    ],
    historyMode: index === 0 ? "legacy" : "paginated",
    status: { type: "idle" },
    cwd: "/project",
    updatedAt: 100 - index,
  }));
  const error = (message) => ({
    message,
    additionalDetails: debugDetails,
    codexErrorInfo: { other: {} },
  });
  const turns = [
    {
      id: "saved-failure",
      status: "failed",
      startedAt: 1,
      error: error(savedError),
    },
    {
      id: "paged-failure",
      status: "failed",
      startedAt: 2,
      error: error(
        JSON.stringify({
          error: {
            message: pagedError,
            type: "invalid_request_error",
            param: "input",
          },
          debug: debugDetails,
        }),
      ),
    },
    { id: "no-message", status: "failed", startedAt: 3, error: error("  ") },
    {
      id: "new-account",
      status: "completed",
      startedAt: 4,
      error: error("An old failure does not describe this turn."),
    },
  ];
  const items = [
    {
      id: "tool",
      type: "commandExecution",
      status: "failed",
      command: "sample validation",
      aggregatedOutput: commandOutput,
    },
    { id: "agent", type: "agentMessage", text: inventoryReply },
    {
      id: "user",
      type: "userMessage",
      content: [{ type: "text", text: "Check the inventory." }],
    },
  ];
  let socket,
    hold,
    foreign = false,
    markStatusRefresh = false,
    pendingList,
    rejectHistory = false;
  const deferred = [];
  const nextPaint = () =>
    page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
  try {
    await fixture([], ({ id, method, params, peer }) => {
      socket = peer;
      calls.push({ method, thread: params?.threadId });
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const index = ids.indexOf(params?.threadId);
      if (method === "web/preferences/get")
        send({
          palette: "github",
          colorScheme: "light",
          desktopFontSizes: { other: 24, reply: 24 },
          mobileFontSizes: { other: 24, reply: 24 },
        });
      else if (method === "thread/list") {
        if (markStatusRefresh) sessions[1].name = "Refreshed retry notes";
        const listed = !(params.archived || params.sectionId || params.sourceKinds?.length);
        const result = {
          data: listed
            ? sessions.filter((_, i) => (foreign ? i === 3 : i < 3)).map((row) => ({ ...row }))
            : [],
          nextCursor: null,
          readStates: {},
        };
        if (pendingList && listed) {
          const pending = pendingList;
          pendingList = null;
          pending.resolve(() => send(result));
        } else send(result);
      } else if (method === "thread/turns/list" && index >= 0) {
        const turn = { ...turns[index], items: items.toReversed() };
        const reply = () => {
          if (rejectHistory && index === 1)
            peer.send(JSON.stringify({ id, error: { code: -32603, message: "History temporarily unavailable" } }));
          else send({ data: [turn], nextCursor: null });
        };
        if (hold === index) deferred.push(reply);
        else reply();
      } else if (method === "thread/items/list") {
        assert.equal(params.deferOutput.commandExecution, true);
        send({
          data: items.map((item) => ({ turnId: params.turnId, item })),
          nextCursor: null,
        });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const row = (i) => page.locator(`#session-entry-${ids[i]} .session-row`);
    const preview = page.locator("#catalog-preview");
    const reason = preview.getByRole("region", {
      name: "Failure reason",
      exact: true,
    });
    const badge = preview.getByText("Last turn failed", { exact: true });
    const open = async (i) => {
      if (phone) {
        await page.locator(`#session-entry-${ids[i]} .row-more`).tap();
        await page
          .getByRole("menuitem", { name: "Preview session", exact: true })
          .tap();
      } else await row(i).press("p");
      await preview.waitFor();
    };
    const use = (elem) => (phone ? elem.tap() : elem.click());
    const emit = (method, params) =>
      socket.send(
        JSON.stringify({ method, params: { threadId: ids[1], ...params } }),
      );
    const reads = () =>
      calls.filter(({ method }) =>
        [
          "thread/turns/list",
          "thread/items/list",
          "thread/read",
          "thread/resume",
          "thread/search",
          "thread/readState/update",
          "web/catalog/readState/update",
        ].includes(method),
      );
    await row(0).getByText("Last turn failed", { exact: true }).waitFor();
    await row(1).getByText("Last turn failed", { exact: true }).waitFor();
    await row(2).getByText("Last turn failed", { exact: true }).waitFor();
    await row(2)
      .getByText(inventoryReply, { exact: true })
      .waitFor();
    await nextPaint();
    const query = page.locator("#query");
    const beforeFilter = reads().length;
    await query.fill("finished");
    const replyLine = row(0).locator(".snippet-line.agent");
    const replyHit = replyLine.locator("mark");
    await replyHit.waitFor();
    const failureLabel = row(0).locator(".row-last-failure");
    assert(await failureLabel.isVisible());
    assert.equal(await replyHit.evaluate((n) => n.previousSibling.data), "…");
    assert(await replyLine.evaluate(completeMatchFits));
    await query.fill("TiMeD OuT bEfOrE iT CoUlD");
    await nextPaint();
    assert.equal(
      await row(0).count(),
      1,
      "Find the session by its recorded failure reason",
    );
    const line = row(0).locator(".snippet-line").filter({ hasText: "Failure reason" });
    await line.locator("mark").getByText("timed out before it could", { exact: true }).waitFor();
    assert(await failureLabel.isHidden(), "A matched failure reason only needs one label");
    assert.equal(await line.locator("mark").evaluate((n) => n.previousSibling.data), "…provider ");
    assert(
      await line.evaluate(completeMatchFits),
      "Show the complete field label and matching phrase without horizontal scrolling",
    );
    await open(0);
    await reason.locator("mark").getByText("timed out before it could", { exact: true }).waitFor();
    await use(preview.getByRole("button", { name: "Close", exact: true }));
    await query.fill("t");
    await line.locator("mark").waitFor();
    await failureLabel.locator("mark").waitFor();
    await query.fill(debugDetails);
    await nextPaint();
    assert.equal(await row(1).count(), 0);
    await query.fill("");
    assert.equal(reads().length, beforeFilter);
    if (phone) await use(page.locator("#switch-session"));
    else await page.keyboard.press("Control+k");
    const finder = page.locator("#navigator[open]");
    await finder.locator("#navigator-search").fill("timed out");
    const savedHit = finder.locator(".failure-match mark").getByText("timed out", { exact: true });
    await savedHit.waitFor();
    assert.equal(await savedHit.evaluate((n) => n.previousSibling.data), "…provider ");
    await finder.locator("#navigator-search").fill("NOT BE VALIDATED. CHECK THE DATE RANGE");
    const hit = finder.locator(".navigator-option").filter({ hasText: "Retry notes" });
    const excerpt = hit.locator("small").filter({ hasText: "Failure reason" });
    await excerpt.locator("mark").getByText("not be validated. Check the date range", { exact: true }).waitFor();
    assert(await excerpt.evaluate(completeMatchFits), "Keep the whole Finder match visible");
    const searchRetry = { id: "search-retry", status: "inProgress", startedAt: 3 };
    turns[1] = searchRetry;
    emit("turn/started", { turn: searchRetry });
    await hit.waitFor({ state: "detached" });
    turns[1] = { ...searchRetry, status: "failed", error: error(pagedError) };
    emit("turn/completed", { turn: turns[1] });
    await excerpt.locator("mark").getByText("not be validated. Check the date range", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await finder.waitFor({ state: "hidden" });
    const warm = reads().length;
    await open(0);
    await badge.waitFor();
    await reason.getByText(savedError, { exact: true }).waitFor();
    assert.equal(await reason.locator("h4").textContent(), "Failure reason");
    assert(await reason.getByRole("button", { name: "Read full reason" }).isHidden());
    assert.equal(await reason.locator("this").count(), 0);
    assert(!(await row(0).innerText()).includes(savedError));
    assert(!(await preview.innerText()).includes(debugDetails));
    assert(!(await preview.innerText()).includes(commandOutput));
    await use(
      preview.getByRole("button", { name: "Next session", exact: true }),
    );
    await preview.getByText("Retry notes", { exact: true }).waitFor();
    assert(await badge.isVisible());
    await reason.getByText(pagedError, { exact: true }).waitFor();
    assert(!(await preview.innerText()).includes(debugDetails));
    await use(
      preview.getByRole("button", { name: "Next session", exact: true }),
    );
    await preview.getByText("Delivery summary", { exact: true }).waitFor();
    assert(await badge.isVisible());
    assert(await reason.isHidden());
    await use(
      preview.getByRole("button", { name: "Previous session", exact: true }),
    );
    await reason.getByText(pagedError, { exact: true }).waitFor();
    assert.equal(
      reads().length,
      warm,
      "Opening and paging a warmed preview must not read history or write a receipt",
    );

    hold = 1;
    const retry = { id: "retry", status: "inProgress", startedAt: 5 };
    turns[1] = retry;
    emit("turn/started", { turn: retry });
    await badge.waitFor({ state: "hidden" });
    const stopped = {
      ...retry,
      status: "failed",
      completedAt: 6,
      error: error(liveError),
    };
    turns[1] = stopped;
    emit("turn/completed", { turn: stopped });
    await reason.getByText(liveError, { exact: true }).waitFor();
    await badge.waitFor();
    assert(
      deferred.length > 0,
      "The matching failure must be visible before the outstanding history returns",
    );
    assert(!(await row(1).innerText()).includes(liveError));
    // An idle list for the same history can arrive before its error status notice.
    pendingList = Promise.withResolvers();
    const idleList = pendingList.promise;
    sessions[1].name = "Unchanged retry history";
    await page.locator("#refresh").dispatchEvent("click");
    const releaseIdleList = await idleList;
    releaseIdleList();
    await preview.getByText("Unchanged retry history", { exact: true }).waitFor();
    assert(deferred.length > 0);
    assert(await reason.getByText(liveError, { exact: true }).isVisible());
    assert(await badge.isVisible());

    // The list starts with an idle row and returns after its live status changes.
    pendingList = Promise.withResolvers();
    const listReply = pendingList.promise;
    markStatusRefresh = true;
    await page.locator("#refresh").dispatchEvent("click");
    const releaseList = await listReply;
    sessions[1].status = { type: "systemError" };
    emit("thread/status/changed", { status: sessions[1].status });
    await preview
      .locator("#catalog-preview-badge")
      .getByText("Error", { exact: true })
      .waitFor();
    releaseList();
    await preview.getByText("Refreshed retry notes", { exact: true }).waitFor();
    assert(deferred.length > 0);
    assert(await reason.getByText(liveError, { exact: true }).isVisible());
    assert(await badge.isHidden());
    assert.equal(await row(1).locator(".row-last-failure").count(), 0);
    // Materializing the just-failed turn can advance both list clocks before history arrives.
    sessions[1].updatedAt += 9;
    sessions[1].recencyAt = sessions[1].updatedAt;
    sessions[1].name = "Changed retry history";
    markStatusRefresh = false;
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Changed retry history", { exact: true }).waitFor();
    const lastFailure = preview.getByRole("region", {
      name: "Last confirmed failure", exact: true,
    });
    assert(deferred.length > 0);
    assert(await reason.isHidden());
    assert(await lastFailure.getByText(liveError, { exact: true }).isVisible());
    assert(await lastFailure.getByRole("button", { name: "Review failed turn…", exact: true }).isVisible());
    assert(!(await row(1).innerText()).includes(liveError));
    emit("turn/completed", { turn: {
      id: "superseded", status: "failed", startedAt: 1,
      error: error("Superseded failure"),
    } });
    await nextPaint();
    assert(await lastFailure.getByText(liveError, { exact: true }).isVisible());
    assert(await lastFailure.getByRole("button", { name: "Review failed turn…", exact: true }).isVisible());
    assert(!(await preview.textContent()).includes("Superseded failure"));
    // Another list at the same newer version still has no answer about the latest turn.
    sessions[1].name = "Still checking retry history";
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Still checking retry history", { exact: true }).waitFor();
    assert(await lastFailure.getByText(liveError, { exact: true }).isVisible());
    assert(await lastFailure.getByRole("button", { name: "Review failed turn…", exact: true }).isVisible());
    await use(preview.getByRole("button", { name: "Next session", exact: true }));
    await preview.getByText("Delivery summary", { exact: true }).waitFor();
    assert(await lastFailure.isHidden());
    assert(!(await preview.textContent()).includes(liveError));
    await use(preview.getByRole("button", { name: "Previous session", exact: true }));
    await lastFailure.getByText(liveError, { exact: true }).waitFor();
    hold = undefined;
    for (const finish of deferred.splice(0)) finish();
    await reason.getByText(liveError, { exact: true }).waitFor();
    assert(await lastFailure.isHidden());

    // The current terminal can be newer even when this observer missed its start event.
    hold = 1;
    const unseen = { id: "unseen", status: "inProgress", startedAt: 6 };
    emit("turn/started", { turn: unseen });
    turns[1] = { ...unseen, completedAt: 8, status: "failed", error: error(liveError) };
    emit("turn/completed", { turn: turns[1] });
    await reason.getByText(liveError, { exact: true }).waitFor();
    sessions[1].updatedAt += 1;
    sessions[1].recencyAt = sessions[1].updatedAt;
    sessions[1].name = "Another native history change";
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Another native history change", { exact: true }).waitFor();
    await lastFailure.getByText(liveError, { exact: true }).waitFor();
    const missedStart = {
      id: "missed-start", status: "failed", startedAt: 9, completedAt: 10,
      error: error("The newer turn failed."),
    };
    turns[1] = missedStart;
    emit("turn/completed", { turn: missedStart });
    await reason.getByText("The newer turn failed.", { exact: true }).waitFor();
    assert(await lastFailure.isHidden());

    // A rejected read cannot carry the old warning across a capability change.
    sessions[1].name = "Checking a second time";
    sessions[1].updatedAt += 1;
    sessions[1].recencyAt = sessions[1].updatedAt;
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Checking a second time", { exact: true }).waitFor();
    await lastFailure.getByText("The newer turn failed.", { exact: true }).waitFor();
    rejectHistory = true;
    hold = undefined;
    for (const finish of deferred.splice(0)) finish();
    await nextPaint();
    assert(await lastFailure.getByText("The newer turn failed.", { exact: true }).isVisible());
    hold = 1;
    rejectHistory = false;
    sessions[1].canAcceptDirectInput = false;
    sessions[1].name = "Read-only history";
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Read-only history", { exact: true }).waitFor();
    assert(await lastFailure.isHidden());
    assert(await reason.isHidden());
    sessions[1].canAcceptDirectInput = true;
    sessions[1].updatedAt += 1;
    sessions[1].recencyAt = sessions[1].updatedAt;
    sessions[1].name = "Writable history";
    await page.locator("#refresh").dispatchEvent("click");
    await preview.getByText("Writable history", { exact: true }).waitFor();
    assert(await lastFailure.isHidden());
    hold = undefined;
    for (const finish of deferred.splice(0)) finish();
    await reason.getByText("The newer turn failed.", { exact: true }).waitFor();
    hold = 1;
    const old = {
      id: "no-message",
      status: "failed",
      startedAt: 2,
      error: error("Superseded failure"),
    };
    emit("turn/completed", { turn: old });
    await nextPaint();
    assert.equal(await reason.locator("p").innerText(), "The newer turn failed.");
    sessions[1].status = { type: "active", activeFlags: [] };
    emit("thread/status/changed", { status: sessions[1].status });
    await reason.waitFor({ state: "hidden" });
    assert(await badge.isHidden());
    assert(!(await preview.textContent()).includes(liveError));
    sessions[1].status = { type: "idle" };
    emit("thread/status/changed", { status: sessions[1].status });
    assert(await reason.isHidden());
    const disconnect = "stream disconnected before completion: ";
    for (const [index, unknown] of [
      JSON.stringify({ output: commandOutput, details: debugDetails }),
      JSON.stringify({ error: { message: '{"debug":"private"}' } }),
      disconnect + JSON.stringify({ debug: debugDetails, toolOutput: commandOutput }),
      disconnect + '[{"debug":"' + debugDetails + '"}]',
      disconnect + '{"message":"' + debugDetails,
      JSON.stringify({
        error: { message: liveError },
        detail: "x".repeat(20_000),
      }),
    ].entries()) {
      const turn = {
        id: "attempt-" + index,
        status: "inProgress",
        startedAt: 11 + index,
      };
      turns[1] = turn;
      emit("turn/started", { turn });
      await badge.waitFor({ state: "hidden" });
      turns[1] = { ...turn, status: "failed", error: error(unknown) };
      emit("turn/completed", { turn: turns[1] });
      await badge.waitFor();
      assert(await reason.isHidden());
      assert(!(await preview.textContent()).includes(debugDetails));
    }
    const later = { id: "last", status: "inProgress", startedAt: 20 };
    turns[1] = later;
    emit("turn/started", { turn: later });
    // The 240-code-unit boundary falls inside the emoji.
    const prefix = "The remote worker could not finish. ".padEnd(239, "x");
    const long = prefix + "👩🏽‍💻" + " supplemental text".repeat(150);
    turns[1] = {
      ...later,
      status: "failed",
      completedAt: 21,
      error: error(disconnect + JSON.stringify({ error: { message: long }, debug: debugDetails })),
    };
    emit("turn/completed", { turn: turns[1] });
    await reason.getByText(prefix + "…", { exact: true }).waitFor();
    const bounded = await reason.locator("p").textContent();
    assert(bounded.length <= 241 && !bounded.includes("supplemental"));
    assert.equal(await reason.locator("p").getAttribute("dir"), "auto");
    assert(await reason.evaluate((n) => n.scrollWidth <= n.clientWidth + 1));
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    hold = undefined;
    for (const finish of deferred.splice(0)) finish();
    await nextPaint();
    assert(await reason.getByText(prefix + "…", { exact: true }).isVisible());
    const show = preview.getByRole("button", { name: "Read full reason", exact: true });
    const hide = preview.getByRole("button", { name: "Show reason excerpt", exact: true });
    await use(show);
    await reason.getByText(long, { exact: true }).waitFor();
    assert.equal(await hide.getAttribute("aria-expanded"), "true");
    assert(!(await preview.textContent()).includes(debugDetails));
    await use(hide);
    await reason.getByText(bounded, { exact: true }).waitFor();
    hold = 1;
    await use(show);
    await preview.getByRole("button", { name: "Loading reason…" }).waitFor();
    await use(
      preview.getByRole("button", { name: "Next session", exact: true }),
    );
    await preview.getByText("Delivery summary", { exact: true }).waitFor();
    hold = undefined;
    for (const finish of deferred.splice(0)) finish();
    await nextPaint();
    assert(await reason.isHidden());
    assert(!(await preview.textContent()).includes(prefix));
    await use(
      preview.getByRole("button", { name: "Previous session", exact: true }),
    );
    await reason.getByText(prefix + "…", { exact: true }).waitFor();
    const literal = disconnect + "The worker closed the stream…";
    turns[1] = { ...turns[1], error: error(literal) };
    emit("turn/completed", { turn: turns[1] });
    await reason.getByText(literal, { exact: true }).waitFor();
    assert(await show.isHidden(), "A literal ellipsis on a complete reason is not truncation");
    foreign = true;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await preview.waitFor({ state: "hidden" });
    await row(3).waitFor();
    await open(3);
    assert(await reason.isHidden());
    assert(!(await preview.textContent()).includes(prefix));
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.equal(
      calls.filter(({ method }) =>
        [
          "thread/resume",
          "thread/readState/update",
          "web/catalog/readState/update",
          "turn/start",
          "turn/steer",
          "thread/queue/add",
        ].includes(method),
      ).length,
      0,
    );
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
