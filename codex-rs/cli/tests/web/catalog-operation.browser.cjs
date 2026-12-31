const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { renderedContrast } = require("./theme-contrast.browser.cjs");
const id = "00000000-0000-4000-8000-000000000051";
async function verify(browser, width) {
  const ctx = await browser.newContext({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
    timezoneId: "UTC",
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(4500);
    const now = Date.UTC(2026, 0, 13, 12) / 1000;
    await p.addInitScript((timestamp) => {
      Date.now = () => timestamp;
      const interval = window.setInterval;
      window.setInterval = (callback, delay, ...args) => {
        if (delay === 4000) window.pollCatalog = callback;
        return interval(callback, delay, ...args);
      };
    }, now * 1000);
    const original = "/bin/bash -lc 'npm test -- --runInBand'";
    const item = (id, command, status = "inProgress", extra = {}) => ({
      type: "commandExecution",
      id,
      command,
      status,
      ...extra,
    });
    let current = {
      id: "active-turn",
      status: "inProgress",
      startedAt: now - 480,
    };
    const testCommand = item("test", original);
    let items = [
      {
        type: "userMessage",
        id: "prompt",
        content: [{ type: "text", text: "Check the report." }],
      },
      { type: "agentMessage", id: "reply", text: "The report is ready." },
      testCommand,
    ];
    const rec = {
      id,
      name: "Weekly export",
      cwd: "/sample/ledger",
      updatedAt: now - 10,
      status: { type: "active", activeFlags: [] },
      historyMode: "paginated",
      canAcceptDirectInput: true,
    };
    const neighbor = { ...rec, id: "00000000-0000-4000-8000-000000000052",
      name: "Archive notes", status: { type: "idle" }, updatedAt: now - 30 };
    let readState = { revision: "initial", firstUnread: null };
    const calls = [];
    let socket, releasePreview;
    let holdPreview = false;
    await fixture([id], ({ peer, method, params, id: seq }) => {
      socket = peer;
      calls.push(method);
      const send = (result) => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "thread/list") {
        const data = params.sourceKinds?.length || params.sectionId ? [] : [rec, neighbor];
        send({
          data,
          readStates: data.length ? { [id]: readState } : {},
          nextCursor: null,
        });
      } else if (params?.threadId === neighbor.id && (method === "thread/turns/list" || method === "thread/items/list")) {
        send({ data: [], nextCursor: null });
      } else if (method === "thread/turns/list") {
        const result = { data: [{ ...current, items: [] }], nextCursor: null };
        if (holdPreview) releasePreview = () => send(result);
        else send(result);
      } else if (method === "thread/items/list")
        send({
          data: items
            .slice()
            .reverse()
            .map((i, n) => ({
              item: i,
              turnId: current.id,
              startedAtMs: (now - 25 - n) * 1000,
              completedAtMs: i.status === "completed" ? now * 1000 : null,
            })),
          nextCursor: null,
        });
      else if (method === "thread/read" || method === "thread/resume")
        send({
          thread: rec,
          ...(method === "thread/read" ? { readState } : {}),
          initialTurnsPage: { data: [{ ...current, items }], nextCursor: null },
        });
      else return false;
      return true;
    })(p);
    const emit = (method, params) =>
      socket.send(
        JSON.stringify({ method, params: { threadId: id, ...params } }),
      );
    const row = p.locator(`.session-row[data-thread-id="${id}"]`),
      live = row.locator(".row-operation");
    const failed = p.locator('#filters [data-filter="failed"]');
    const failedOption = p.locator(
      '#more-filters option[value="failed"]:not([hidden])',
    );
    const failedCount = async (n) => {
      await p.waitForFunction(
        (value) =>
          document.querySelector('[data-filter="failed"] .count')
            ?.textContent === String(value),
        n,
      );
    };
    await p.goto(origin + "/#token=test");
    await live
      .getByText("Running tests · turn started 8m ago", { exact: true })
      .waitFor();
    await failed.waitFor({ state: "hidden" });
    await failedOption.waitFor({ state: "detached" });
    const height = (await row.boundingBox()).height;
    assert(!calls.includes("thread/resume"));
    assert.equal(calls.filter((x) => x === "thread/items/list").length, 1);
    for (const [offset, minutes] of [[59, 8], [60, 9], [0, 8]]) {
      await p.evaluate(timestamp => {
        Date.now = () => timestamp;
        window.pollCatalog();
      }, (now + offset) * 1000);
      await live.getByText(`Running tests · turn started ${minutes}m ago`, {exact: true}).waitFor();
    }
    // Streaming bytes do not allocate another catalog row or query the rest of the transcript.
    await live.evaluate((el) => (window.activityLabel = el));
    emit("item/commandExecution/outputDelta", {
      turnId: current.id,
      itemId: "test",
      delta: "passing row",
    });
    assert(await live.evaluate((el) => el === window.activityLabel));
    const read = item("read", "cat src/export.ts", "inProgress", {
      commandActions: [
        { type: "read", name: "export.ts", path: "src/export.ts" },
      ],
      startedAtMs: now * 1000,
    });
    testCommand.status = "completed";
    testCommand.exitCode = 0;
    emit("item/completed", { turnId: current.id, item: testCommand });
    items.push(read);
    if (width >= 600) {
      const more = p.locator(`#session-entry-${id} .row-more`);
      await more.hover();
      await p.mouse.down();
    }
    emit("item/started", { turnId: current.id, item: read });
    await live
      .getByText("Reading src/export.ts · turn started 8m ago", { exact: true })
      .waitFor();
    rec.recencyAt = now;
    socket.send(
      JSON.stringify({
        method: "account/updated",
        params: { reason: "workspaceRoutingReady" },
      }),
    );
    const lastActive = row.locator(
      `time[datetime="${new Date(now * 1000).toISOString()}"]`,
    );
    await lastActive.waitFor();
    assert.equal(await lastActive.textContent(), "Just now");
    readState = {
      revision: "unread",
      firstUnread: { type: "turn", turnId: current.id },
    };
    emit("thread/readState/changed", { readState });
    const unread = row.locator(".unread-dot");
    await unread.waitFor();
    assert.equal(await unread.textContent(), "Unread. ");
    if (width >= 600) {
      await p.mouse.up();
      const menu = p.getByRole("menu", { name: `Actions for ${rec.name}` });
      await menu.waitFor();
      await p.keyboard.press("Escape");
    }
    emit("item/completed", { turnId: "another-turn", item: read });
    assert(await live.isVisible());
    const postStatus = (flags) => {
      rec.status = { type: "active", activeFlags: flags };
      emit("thread/status/changed", { status: rec.status });
    };
    postStatus(["waitingOnApproval"]);
    await live.waitFor({ state: "detached" });
    await row.getByText("Approval", { exact: true }).waitFor();
    postStatus([]);
    await live.waitFor();
    read.status = "completed";
    read.exitCode = 0;
    emit("item/completed", { turnId: current.id, item: read });
    await live.waitFor({ state: "detached" });
    await row.getByText("The report is ready.", { exact: false }).waitFor();
    assert(Math.abs((await row.boundingBox()).height - height) <= 1);
    current = { id: "second-turn", status: "inProgress" };
    items = [];
    emit("turn/started", { turn: current });
    await p.waitForFunction(
      () =>
        document.querySelector(".session-row .pill")?.textContent === "Working",
    );
    const generic = item("opaque", "echo sample && npm test", "inProgress");
    items = [generic];
    emit("item/started", { turnId: current.id, item: generic });
    await live
      .getByText("Running echo sample && npm test", { exact: true })
      .waitFor();
    if (width >= 600) {
      await unread.hover();
      await p.mouse.down();
      rec.name = "Revised weekly export";
      emit("thread/name/updated", { threadName: rec.name });
      await row.getByText(rec.name, { exact: true }).waitFor();
      readState = { revision: "read", firstUnread: null };
      emit("thread/readState/changed", { readState });
      await unread.waitFor({ state: "detached" });
      await p.mouse.up();
    } else await row.click();
    await p
      .locator("#conversation-title")
      .getByText(rec.name, { exact: true })
      .waitFor();
    await p.locator('[data-item-id="opaque"]').waitFor();
    const visibility = await p.evaluateHandle(() => {
      let writes = 0;
      const observer = new MutationObserver((records) => { writes += records.length; });
      for (const panel of document.querySelectorAll(".decision-check"))
        observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
      observer.observe(document.getElementById("query"), { attributes: true, attributeFilter: ["title"] });
      return () => { observer.disconnect(); return writes; };
    });
    emit("item/agentMessage/delta", { turnId: current.id, itemId: "reply", delta: " Checked." });
    await p.locator('[data-item-id="reply"]').getByText(/Checked\./).waitFor();
    assert.equal(await visibility.evaluate((finish) => finish()), 0, "Streaming a reply should leave the catalog search controls alone");
    await visibility.dispose();
    const finder = p.locator("#navigator");
    if (width >= 600) {
      await p.keyboard.press("Control+k");
      await finder.getByText(neighbor.name, { exact: true }).waitFor();
    }
    const visits = width >= 600 && await p.locator(`.session-row[data-thread-id="${neighbor.id}"]`).evaluateHandle((row, id) => {
      let count = 0;
      row.toggleAttribute = function (name, ...args) {
        if (name === "data-query-result") count++;
        return Element.prototype.toggleAttribute.call(this, name, ...args);
      };
      const option = document.getElementById("navigator-session-" + id);
      const last = Object.getOwnPropertyDescriptor(Element.prototype, "lastElementChild").get;
      Object.defineProperty(option, "lastElementChild", { configurable: true, get() { count++; return last.call(this); } });
      return () => { delete row.toggleAttribute; delete option.lastElementChild; return count; };
    }, neighbor.id);
    const tool = {
      id: "lookup",
      type: "mcpToolCall",
      server: "reports",
      tool: "lookup",
      status: "inProgress",
      arguments: { privateArg: "unneeded" },
      startedAtMs: (now + 2) * 1000,
    };
    items.push(tool);
    emit("item/started", { turnId: current.id, item: tool });
    if (width < 600) await p.locator("#back").click();
    const priorResumes = calls.filter((m) => m === "thread/resume").length;
    await live.getByText("Running reports · lookup", { exact: true }).waitFor({ state: "attached" });
    if (visits) {
      assert.equal(await visits.evaluate(finish => finish()), 0, "A new tool should update only its session preview");
      await visits.dispose();
      await p.keyboard.press("Escape");
      await finder.waitFor({ state: "hidden" });
    }
    tool.status = "completed";
    emit("item/completed", { turnId: current.id, item: tool });
    current.status = "failed";
    emit("turn/completed", { turn: { ...current, items } });
    await live.waitFor({ state: "detached" });
    emit("item/started", {
      turnId: "active-turn",
      item: item("old", original),
    });
    rec.status = { type: "idle" };
    emit("thread/status/changed", { status: rec.status });
    await row.getByText("Idle", { exact: true }).waitFor();
    assert(!(await live.count()));
    const failure = row.getByText("Last turn failed", { exact: true });
    await failure.waitFor();
    await failedCount(1);
    assert.equal(
      await p.locator('[data-filter="attention"] .count').innerText(),
      "0",
    );
    for (const [flags, label] of [
      [[], "Working"],
      [["waitingOnUserInput"], "Needs input"],
      [["waitingOnApproval"], "Approval"],
    ]) {
      postStatus(flags);
      await row.getByText(label, { exact: true }).waitFor();
      assert(await failure.isHidden());
      await failedCount(0);
    }
    rec.status = { type: "notLoaded" };
    emit("thread/status/changed", { status: rec.status });
    await row.getByText("Saved", { exact: true }).waitFor();
    emit("turn/completed", { turn: { ...current, items } });
    await failure.waitFor();
    const mobile = width < 600;
    emit("web/preferences/changed", {
      palette: mobile ? "nord" : "github-contrast",
      colorScheme: "dark",
      sessionColorStyle: "background",
      sessionColors: { [id]: "amber" },
      mobileFontSizes: { other: 24 },
    });
    const coloredFailure = ".session-face[data-color=amber] .row-last-failure";
    await p.locator(coloredFailure).waitFor();
    await p.locator("#select-sessions").click();
    if (mobile) await row.tap();
    else await row.click();
    assert.equal(await row.getAttribute("aria-pressed"), "true");
    if (!mobile) await row.hover();
    const [label] = await renderedContrast(
      p,
      [coloredFailure],
      "saved failure",
    );
    assert(label.ratio >= (mobile ? 4.5 : 7), `Failure label: ${label.ratio}`);
    assert(
      await failure.evaluate((node) => {
        const text = document.createRange();
        text.selectNodeContents(node);
        const box = node.getBoundingClientRect();
        return (
          text.getClientRects().length === 1 &&
          box.width < node.parentElement.clientWidth &&
          box.width >= text.getBoundingClientRect().width
        );
      }),
    );
    await p.locator("#clear-session-selection").click();
    const selectFilter = async (name) => {
      const button = p.locator(`#filters [data-filter="${name}"]:visible`);
      const more = p.locator(`#more-filters:visible:has(option[value="${name}"]:enabled)`);
      await button.or(more).waitFor();
      if (await button.isVisible()) await button.click();
      else await more.selectOption(name);
    };
    await selectFilter("saved");
    await failure.waitFor();
    await selectFilter("attention");
    await row.waitFor({ state: "detached" });
    await selectFilter("all");
    await failure.waitFor();
    if (!mobile) {
      await p.locator("#back").click();
      await p.locator("#workspace.reading").waitFor({ state: "hidden" });
    }
    if (mobile) assert.equal(await failedOption.textContent(), "Failed 1");
    else await failed.waitFor();
    const historyReads = () =>
      calls.filter((method) =>
        [
          "thread/read",
          "thread/resume",
          "thread/turns/list",
          "thread/items/list",
          "thread/search",
        ].includes(method),
      ).length;
    const initialReads = historyReads();
    const query = p.locator("#query");
    await query.fill("FaILeD");
    await failure
      .locator("mark")
      .getByText("failed", { exact: true })
      .waitFor();
    await selectFilter("failed");
    await query.fill("last turn");
    await failure
      .locator("mark")
      .getByText("Last turn", { exact: true })
      .waitFor();
    await query.fill("");
    await failure.waitFor();
    assert.equal(await failure.locator("mark").count(), 0);
    assert.equal(historyReads(), initialReads);
    rec.status = { type: "systemError" };
    emit("thread/status/changed", { status: rec.status });
    await p.waitForFunction(
      () => document.querySelector('[data-filter="attention"] .count').textContent === "1",
    );
    assert.equal(
      await failed.locator(".count").textContent(),
      "1",
      "Keep a confirmed failed turn in Failed when the daemon reports Error",
    );
    await row.getByText("Error", { exact: true }).waitFor();
    assert(await failure.isHidden());
    await selectFilter("attention");
    await row.getByText("Error", { exact: true }).waitFor();
    await selectFilter("failed");
    const beforeSearch = historyReads();
    await query.fill("last turn");
    await failure.locator("mark").getByText("Last turn", { exact: true }).waitFor();
    await query.fill("");
    await row.getByText("Error", { exact: true }).waitFor();
    assert(await failure.isHidden());
    assert.equal(historyReads(), beforeSearch);
    rec.status = { type: "notLoaded" };
    emit("thread/status/changed", { status: rec.status });
    await failure.waitFor();
    await p.reload();
    await failure.waitFor();
    assert.equal(await failed.getAttribute("aria-pressed"), "true");
    holdPreview = true;
    postStatus([]);
    await failedCount(0);
    await p.evaluate(() => {
      const count = document.querySelector('[data-filter="failed"] .count');
      window.failureCountChanges = [];
      new MutationObserver(() =>
        window.failureCountChanges.push(count.textContent),
      ).observe(count, { childList: true, subtree: true, characterData: true });
    });
    current = { id: "recovered", status: "completed", startedAt: now + 1 };
    rec.status = { type: "idle" };
    emit("thread/status/changed", { status: rec.status });
    await p.locator("#refresh").click();
    for (let i = 0; !releasePreview && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert(
      releasePreview,
      "A normal catalog refresh must have started the held preview",
    );
    assert.equal(await failed.locator(".count").textContent(), "0");
    holdPreview = false;
    releasePreview();
    await selectFilter("all");
    await row.getByText("Idle", { exact: true }).waitFor();
    assert(!(await failure.isVisible()));
    assert(!(await p.evaluate(() => window.failureCountChanges.includes("1"))));
    rec.status = { type: "systemError" };
    emit("thread/status/changed", { status: rec.status });
    await row.getByText("Error", { exact: true }).waitFor();
    assert.equal(await failed.locator(".count").textContent(), "0");
    rec.status = { type: "idle" };
    emit("thread/status/changed", { status: rec.status });
    await row.getByText("Idle", { exact: true }).waitFor();
    current = {
      id: "another-failure",
      status: "inProgress",
      startedAt: now + 2,
    };
    emit("turn/started", { turn: current });
    current.status = "failed";
    emit("turn/completed", { turn: current });
    await failure.waitFor();
    await selectFilter("failed");
    postStatus([]);
    await failedCount(0);
    await row.waitFor({ state: "detached" });
    assert.equal(await failed.getAttribute("aria-pressed"), "true");
    if (mobile) assert.equal(await failedOption.textContent(), "Failed 0");
    else assert(await failed.isVisible());
    await selectFilter("all");
    await row.waitFor();
    await failed.waitFor({ state: "hidden" });
    await failedOption.waitFor({ state: "detached" });
    assert.equal(
      calls.filter((m) => m === "thread/resume").length,
      priorResumes,
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    for (const w of [1280, 320]) await verify(b, w);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
