const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, side, other] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const copyLabel = "Copy link to this turn";
const older = "turn 04/notes?tag=one&next#read+λ";
const recent = "turn-42";
const makeUrl = (turn, sideId) => {
  const url = new URL(origin);
  url.searchParams.set("thread", main);
  if (sideId) url.searchParams.set("side", sideId);
  if (turn) url.searchParams.set("focusTurn", turn);
  return url;
};

function backend({ holdHeaders, holdLocation, locate = false, temporary, longReplies = false, running, holdSidePage } = {}) {
  const records = [main, side, other].map((id) => ({
    id,
    name: "Field report",
    source: "cli",
    cwd: "/workspace/reports",
    updatedAt: 1800000000,
    status: { type: "idle" },
    historyMode: holdLocation ? "legacy" : "paginated",
    canAcceptDirectInput: true,
    ...(id === side &&
      (temporary
        ? { ephemeral: true, forkedFromId: main }
        : { attachedToThreadId: main, threadSource: "tui_side_chat" })),
  }));
  const all = Array.from({ length: 44 }, (_, i) =>
    i === 3 ? older : `turn-${String(i + 1).padStart(2, "0")}`,
  ).reverse();
  const calls = [];
  function pageOfTurns(threadId, params) {
    const start = params.cursor
      ? Number(params.cursor.slice("offset/".length))
      : 0;
    assert(!params.cursor || /^offset\/\d+$/.test(params.cursor));
    const chosen = all.slice(start, start + params.limit);
    return {
      data: chosen.map((id) => ({
        id,
        nativeTurnId: "unrelated extension field",
        status: id === running ? "inProgress" : "completed",
        itemsView: params.itemsView,
        durationMs: 2000,
        items:
          params.itemsView === "notLoaded"
            ? []
            : [
                {
                  id: `ask-${threadId}-${id}`,
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: `Question from ${threadId} for ${id}`,
                    },
                  ],
                },
                ...(longReplies
                  ? [
                      {
                        id: `reasoning-${threadId}-${id}`,
                        type: "reasoning",
                        summary: [],
                        content: [],
                      },
                      {
                        id: `hook-${threadId}-${id}`,
                        type: "hookPrompt",
                        fragments: [
                          { text: "Sample context", hookRunId: "example" },
                        ],
                      },
                    ]
                  : []),
                {
                  id: `reply-${threadId}-${id}`,
                  type: "agentMessage",
                  phase: "final_answer",
                  text:
                    `Answer from ${threadId} for ${id}` +
                    (longReplies
                      ? ". Review the delivery receipt.".repeat(30)
                      : ""),
                },
              ],
      })),
      nextCursor:
        start + chosen.length < all.length
          ? `offset/${start + chosen.length}`
          : null,
    };
  }
  return {
    calls,
    setup: fixture([], ({ peer, id, method, params }) => {
      calls.push({ method, params });
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0", webTurnLocation: locate,
        ...(locate && { buildCommit: "a".repeat(40), webServerBuildCommit: "a".repeat(40) }) });
      else if (method === "thread/list")
        send({
          data:
            params.archived ||
            params.sectionId ||
            (params.sourceKinds?.length && !params.sourceKinds.includes("cli"))
              ? []
              : records.filter(
                  (t) =>
                    t.id !== side &&
                    (!params.includedThreadIds ||
                      params.includedThreadIds.includes(t.id)),
                ),
          nextCursor: null,
        });
      else if (method === "thread/read" || method === "thread/resume") {
        const thread = records.find((t) => t.id === params.threadId);
        send({
          thread,
          initialTurnsPage: pageOfTurns(
            thread.id,
            params.initialTurnsPage || { itemsView: "full", limit: 8 },
          ),
        });
      } else if (method === "thread/turns/locate") {
        const index = all.indexOf(params.turnId);
        const reply = () => send({ turnCursor: index < 0 ? null : "offset/" + index });
        if (holdLocation) holdLocation(reply);
        else reply();
      } else if (method === "thread/turns/list") {
        const reply = () => send(pageOfTurns(params.threadId, params));
        if (holdSidePage && params.threadId === side && params.cursor && params.limit === 1) {
          holdSidePage(reply);
          holdSidePage = null;
        } else if (
          holdHeaders &&
          params.itemsView === "notLoaded" &&
          params.limit === 32 &&
          params.cursor
        ) {
          holdHeaders(reply);
          holdHeaders = null;
        } else reply();
      } else if (method === "web/sideConversation/list")
        send({
          storage: temporary ? "temporary" : "attached",
          chats: [{ id: side, name: "Field notes" }],
        });
      else if (method === "web/sideConversation/open")
        send({ threadId: side, storage: temporary ? "temporary" : "attached" });
      else if (method === "web/catalog/linkedSide")
        send({
          side:
            params.threadId === main && params.sideThreadId === side
              ? { id: side, name: "Field notes", attachedToThreadId: main }
              : null,
        });
      else return false;
      return true;
    }),
  };
}

const act = (node, phone) => (phone ? node.tap() : node.press("Enter"));
const anchor = (page, turn) =>
  page.locator(`[data-turn-start=${JSON.stringify(turn)}]`);
async function focused(page, id, turn) {
  await page.waitForFunction(
    ({ id, turn }) => {
      const el = document.activeElement;
      const loc = new URL(location.href);
      if (
        el?.dataset.turnStart !== turn ||
        (loc.searchParams.get("side") || loc.searchParams.get("thread")) !== id
      )
        return false;
      const bounds = document.getElementById("history").getBoundingClientRect();
      const first = document.querySelector(
        `.message[data-turn-id="${CSS.escape(turn)}"]`,
      );
      if (!first || !el.hasAttribute("data-catchup-target")) return false;
      const box = first.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + Math.min(box.height / 2, 12);
      return (
        box.top >= bounds.top - 1 &&
        box.top + Math.min(box.height, 24) <= bounds.bottom &&
        first.contains(document.elementFromPoint(x, y))
      );
    },
    { id, turn },
  );
  await page
    .getByText(`Question from ${id} for ${turn}`, { exact: true })
    .waitFor();
}
async function checkActionRow(container, phone, alignedEnd = false) {
  const row = container.locator(".turn-actions");
  await row.waitFor();
  const controls = row.getByRole("button");
  const layout = await controls.evaluateAll(buttons => buttons.map(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return { name: button.getAttribute("aria-label"), title: button.title,
      symbol: button.querySelector("use")?.getAttribute("href"), text: button.textContent, x, y, width, height };
  }));
  assert.deepEqual(layout.map(item => item.name), [copyLabel, "Search this turn", "Copy turn ID"]);
  assert.deepEqual(layout.map(item => item.symbol), ["#link-icon", "#search", "#copy-id"]);
  for (const item of layout) {
    assert.equal(item.text, "");
    assert.equal(item.title, item.name);
    assert.equal(item.y, layout[0].y);
    assert(item.width >= (phone ? 44 : 24) && item.width <= (phone ? 44 : 32));
    assert(item.height >= (phone ? 44 : 24));
  }
  assert(layout[1].x >= layout[0].x + layout[0].width && layout[2].x >= layout[1].x + layout[1].width);
  if (alignedEnd) {
    const right = await container.evaluate(node => node.getBoundingClientRect().right);
    assert(Math.abs(right - layout[2].x - layout[2].width) <= 3);
  }
  if (!phone) {
    await controls.first().focus();
    await controls.first().press("Tab");
    assert(await controls.nth(1).evaluate(node => document.activeElement === node));
    await controls.nth(1).press("Tab");
    assert(await controls.last().evaluate(node => document.activeElement === node));
  }
}

async function copyFromTurn(page, threadId, turn, phone) {
  const recap = page.locator(`.turn-recap[data-turn-id=${JSON.stringify(turn)}]`);
  await checkActionRow(recap, phone, true);
  await act(recap.getByRole("button", { name: "Copy turn ID", exact: true }), phone);
  await page.waitForFunction(id => window.copiedTurnUrl === id, turn);
  const button = recap.getByRole("button", { name: copyLabel, exact: true });
  await assert.doesNotReject(
    button.waitFor(),
    "A saved turn should offer Copy link to this turn",
  );
  await page.evaluate(() => delete window.copiedTurnUrl);
  await act(button, phone);
  await page.waitForFunction(() => typeof window.copiedTurnUrl === "string");
  const url = new URL(await page.evaluate(() => window.copiedTurnUrl));
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/");
  assert.equal(url.hash, "");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    thread: main,
    ...(threadId === side && { side }),
    focusTurn: turn,
  });
  return url.href;
}
async function run(browser, { phone, sideId } = {}) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1360, height: 780 },
    hasTouch: Boolean(phone),
    isMobile: Boolean(phone),
  });
  context.setDefaultTimeout(5000);
  try {
    await context.addInitScript(() =>
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copiedTurnUrl = text;
          },
        },
      }),
    );
    const page = await context.newPage();
    const api = backend();
    await api.setup(page);
    const target = sideId || main;
    await page.goto(makeUrl(null, sideId).href + "#token=fixture");
    await anchor(page, recent).waitFor({ state: "attached" });
    const url = await copyFromTurn(page, target, recent, phone);
    assert.deepEqual(
      [...new URL(page.url()).searchParams.keys()].sort(),
      sideId ? ["side", "thread"] : ["thread"],
    );
    const fresh = await context.newPage();
    const second = backend({ locate: !sideId });
    await second.setup(fresh);
    await fresh.goto(origin + "/#token=fixture");
    const query = fresh.locator("#query");
    await query.fill(url);
    const lookup = fresh.locator("#catalog-lookup");
    await act(lookup, phone);
    const result = fresh.locator(".linked-session-result");
    await result.waitFor();
    assert((await result.innerText()).includes(recent));
    await act(result, phone);
    await focused(fresh, target, recent);
    const bookmarked = makeUrl(older, sideId);
    second.calls.length = 0;
    await fresh.goto(bookmarked.href);
    await focused(fresh, target, older);
    const fetches = second.calls.filter(
      ({ method, params }) =>
        method === "thread/turns/list" && params.threadId === target,
    );
    if (sideId) assert(fetches.some(({ params }) => params.itemsView === "notLoaded"));
    else {
      assert(second.calls.some(({ method, params }) =>
        method === "thread/turns/locate" && params.threadId === target && params.turnId === older));
      assert(!fetches.some(({ params }) => params.itemsView === "notLoaded" && params.cursor && params.limit === 32), JSON.stringify(fetches.map(q => q.params)));
    }
    assert(
      fetches.some(
        ({ params }) => params.itemsView === "full" && params.limit === 1,
      ),
    );
    const copied = await copyFromTurn(fresh, target, older, phone);
    assert.equal(new URL(copied).searchParams.get("focusTurn"), older);
    await fresh.goBack();
    await focused(fresh, target, recent);
    await fresh.goForward();
    await focused(fresh, target, older);
    assert(
      !second.calls.some(({ method }) =>
        ["turn/start", "turn/steer", "thread/fork", "thread/rollback"].includes(
          method,
        ),
      ),
    );
  } finally {
    await context.close();
  }
}

async function revisitDetachedTurn(browser) {
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 } });
  try {
    const api = backend({ locate: true, longReplies: true });
    await api.setup(page);
    await page.goto(makeUrl(older).href + "#token=fixture");
    await focused(page, main, older);
    const reply = page.locator(`[data-item-id="reply-${main}-${older}"]`);
    await reply.evaluate(row => {
      const history = document.getElementById("history");
      history.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      history.scrollTop += row.getBoundingClientRect().top - history.getBoundingClientRect().top;
    });
    await page.locator("#jump").waitFor();
    const inset = await reply.evaluate(row =>
      row.getBoundingClientRect().top - document.getElementById("history").getBoundingClientRect().top);
    const select = id => page.locator(`.session-row[data-thread-id="${id}"]`).click();
    await select(other);
    await page.locator(`[data-item-id="ask-${other}-turn-44"]`).waitFor();
    const start = api.calls.length;
    await select(main);
    await reply.waitFor();
    await page.waitForFunction(({id, top}) => {
      const row = document.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
      return row && Math.abs(row.getBoundingClientRect().top -
        document.getElementById("history").getBoundingClientRect().top - top) < 2;
    }, {id: `reply-${main}-${older}`, top: inset});
    assert.equal(await page.locator(".history-gap").count(), 1);
    const targetReads = api.calls.slice(start).filter(q => q.params?.threadId === main);
    assert.equal(targetReads.filter(q => q.method === "thread/turns/locate").length, 1);
    const pages = targetReads.filter(q => q.method === "thread/turns/list" && q.params.itemsView === "full");
    assert(!pages.some(q => q.params.limit === 8 && q.params.cursor), JSON.stringify(pages.map(q => q.params)));
  } finally {
    await page.close();
  }
}

async function linkedSideHistory(browser) {
  const page = await browser.newPage();
  try {
    const api = backend({ locate: true });
    await api.setup(page);
    for (const turn of [older, "turn-44"]) {
      api.calls.length = 0;
      await page.goto(makeUrl(turn, side).href + "#token=fixture");
      await focused(page, side, turn);
      await page.locator("#message").fill("Continue this side conversation");
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))));
      const childReads = api.calls.filter(q => q.params?.threadId === side);
      assert.equal(childReads.filter(q => q.method === "thread/resume").length, 1);
      assert.deepEqual(childReads.filter(q => q.method === "thread/turns/locate").map(q => q.params.turnId),
        turn === older ? [turn] : []);
      assert.deepEqual(childReads.filter(q => q.method === "thread/turns/list" && q.params.cursor)
        .map(q => [q.params.limit, q.params.itemsView]), turn === older ? [[1, "full"]] : [[7, "full"]]);
      assert(!api.calls.some(q => q.method === "thread/turns/locate" && q.params.threadId === main));
    }
  } finally { await page.close(); }
}

async function pastedSideHistory(browser) {
  const page = await browser.newPage();
  try {
    let release;
    const api = backend({ locate: true, holdSidePage: reply => { release = reply; } });
    await api.setup(page);
    await page.goto(origin + "/#token=fixture");
    await page.locator("#query").fill(makeUrl(older, side).href);
    await page.locator("#catalog-lookup").press("Enter");
    await page.locator(".linked-session-result").press("Enter");
    await expect.poll(() => Boolean(release)).toBe(true);
    await page.goBack();
    await page.locator("#query").waitFor();
    release();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))));
    assert.equal(await anchor(page, older).count(), 0);
    await page.goForward();
    await focused(page, side, older);
    await page.locator("#message").fill("Continue the linked turn");
    const history = api.calls.filter(q => q.params?.threadId === side &&
      ["thread/resume", "thread/turns/locate", "thread/turns/list"].includes(q.method));
    const visit = [["thread/resume"], ["thread/turns/locate", older], ["thread/turns/list", 1, "full"]];
    assert.deepEqual(history.map(({method, params}) =>
      [method, params.turnId, params.limit, params.itemsView].filter(x => x !== undefined)), [...visit, ...visit]);
  } finally { await page.close(); }
}

async function backToPlainSession(browser, kind) {
  const resized = Boolean(kind);
  const page = await browser.newPage({
    viewport: { width: 1360, height: 780 },
  });
  page.setDefaultTimeout(5000);
  try {
    await backend({ longReplies: resized }).setup(page);
    await page.goto(makeUrl(null).href + "#token=fixture");
    await page
      .getByText(`Question from ${main} for turn-37`, { exact: true })
      .waitFor();
    const history = page.locator("#history");
    const position = () => history.evaluate((node) => node.scrollTop);
    const end = await position();
    const pane = await history.boundingBox();
    await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
    await page.mouse.wheel(0, -460);
    await page.waitForFunction(
      (last) => document.getElementById("history").scrollTop < last - 300,
      end,
    );
    const item = `${kind || "reply"}-${main}-turn-39`;
    const reading = page.locator(`[data-item-id="${item}"]`);
    if (resized) {
      await reading.evaluate((node) => {
        const pane = node.closest("#history");
        pane.scrollTop +=
          node.getBoundingClientRect().top -
          pane.getBoundingClientRect().top -
          pane.clientHeight / 2 +
          Math.min(10, node.getBoundingClientRect().height / 2);
      });
      await page.locator("#jump").waitFor();
    }
    await page.locator("#query").fill(makeUrl(older).href);
    await page.locator("#catalog-lookup").press("Enter");
    const result = page.locator(".linked-session-result");
    await result.focus();
    // Measure the visible content at navigation, after the catalog verifies the link.
    await page.evaluate(
      (id) => {
        const replace = window.history.replaceState;
        window.history.replaceState = function (state, ...args) {
          if (state?.turnReturn) {
            const pane = document.getElementById("history");
            const row = id && pane.querySelector(`[data-item-id="${id}"]`);
            window.positionBeforeTurnLink = {
              top: pane.scrollTop,
              inset: row
                ? row.getBoundingClientRect().top -
                  pane.getBoundingClientRect().top
                : null,
            };
            window.history.replaceState = replace;
          }
          return replace.call(this, state, ...args);
        };
      },
      resized ? item : null,
    );
    await page.keyboard.press("Enter");
    await focused(page, main, older);
    const { top: middle, inset } = await page.evaluate(
      () => window.positionBeforeTurnLink,
    );
    assert(middle < end - 300);
    if (resized) await page.setViewportSize({ width: 900, height: 780 });
    await page.goBack();
    await page.waitForURL(
      (url) =>
        url.searchParams.get("thread") === main &&
        !url.searchParams.has("focusTurn"),
    );
    await anchor(page, older).waitFor({ state: "detached" });
    await page.waitForFunction(
      ({ item, inset, top }) => {
        const history = document.getElementById("history");
        if (history.querySelector("[data-catchup-target]")) return false;
        if (inset === null) return Math.abs(history.scrollTop - top) < 3;
        const row = history.querySelector(`[data-item-id="${item}"]`);
        return (
          row &&
          Math.abs(
            row.getBoundingClientRect().top -
              history.getBoundingClientRect().top -
              inset,
          ) < 2
        );
      },
      { item, inset, top: middle },
    );
    if (kind === "reasoning" || kind === "hook")
      assert.equal(await reading.evaluate((node) => node.open), false);
    await page.goForward();
    await focused(page, main, older);
  } finally {
    await page.close();
  }
}

async function copyIdWhileLinkIsPending(browser) {
  const page = await browser.newPage();
  try {
    const locate = Promise.withResolvers();
    await backend({ locate: true, holdLocation: locate.resolve }).setup(page);
    await page.addInitScript(() => {
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { value: { writeText: text => window.copies.push(text) } });
    });
    await page.goto(makeUrl().href + "#token=fixture");
    const recap = page.locator(`.turn-recap[data-turn-id="${recent}"]`);
    await recap.getByRole("button", { name: copyLabel }).click();
    const release = await locate.promise;
    const neighbor = page.locator('.turn-recap[data-turn-id="turn-43"]');
    await neighbor.getByRole("button", { name: "Copy turn ID", exact: true }).press("Enter");
    await page.waitForFunction(() => window.copies[0] === "turn-43");
    release();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(() => window.copies), ["turn-43"]);
  } finally { await page.close(); }
}

async function delayedTarget(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    const held = Promise.withResolvers();
    const api = backend({ holdHeaders: held.resolve });
    await api.setup(page);
    await page.goto(makeUrl(older).href + "#token=fixture");
    const timeout = AbortSignal.timeout(5000);
    const release = await Promise.race([
      held.promise,
      new Promise((_, reject) =>
        timeout.addEventListener(
          "abort",
          () => reject(Error("No history request for the linked turn")),
          { once: true },
        ),
      ),
    ]);
    const message = page.locator("#message");
    await message.fill("I am editing this conversation.");
    release();
    const settled = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    await settled();
    assert(await message.evaluate((node) => node === document.activeElement));
    assert.equal(await message.inputValue(), "I am editing this conversation.");
    assert(
      !(await anchor(page, older).evaluateAll((nodes) =>
        nodes.some((node) => node.hasAttribute("data-catchup-target")),
      )),
    );
  } finally {
    await page.close();
  }
}

async function runningTurnActions(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 780 }, hasTouch: phone, isMobile: phone,
  });
  try {
    const running = "turn-44";
    await backend({ running }).setup(page);
    await page.goto(makeUrl().href + "#token=fixture");
    const prompt = page.locator(`.message.user[data-turn-id="${running}"] .byline`);
    await checkActionRow(prompt, phone);
    await page.locator("#history").press("Alt+a");
    await page.locator("#full-history").waitFor();
    await checkActionRow(prompt, phone);
    const standalone = page.locator("#messages > .turn-actions").first();
    await standalone.waitFor();
    const right = await standalone.evaluate(node => node.parentElement.getBoundingClientRect().right - node.getBoundingClientRect().right);
    assert(Math.abs(right) <= 1);
    await act(standalone.getByRole("button", { name: "Search this turn" }), phone);
    await page.getByRole("heading", { name: "Search this turn" }).waitFor();
  } finally {
    await page.close();
  }
}

if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await run(browser);
      await run(browser, { phone: true, sideId: side });
      await linkedSideHistory(browser);
      await pastedSideHistory(browser);
      for (const phone of [false, true]) await runningTurnActions(browser, phone);
      await copyIdWhileLinkIsPending(browser);
      await delayedTarget(browser);
      await revisitDetachedTurn(browser);
      await backToPlainSession(browser);
      await backToPlainSession(browser, "reply");
      await backToPlainSession(browser, "reasoning");
      await backToPlainSession(browser, "hook");
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
