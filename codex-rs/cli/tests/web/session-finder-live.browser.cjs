const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verifySavedResultRename(browser) {
  const page = await browser.newPage();
  try {
    const listed = { id: "a2000000-0000-4000-8000-000000000001", name: "Project", source: "cli",
      cwd: "/project", updatedAt: 10, status: { type: "idle" }, historyMode: "paginated" };
    const saved = { ...listed, id: "a2000000-0000-4000-8000-000000000002", name: "Distant coast" };
    let socket;
    const resumes = [];
    await fixture([listed.id], ({ peer, id, method, params }) => {
      socket = peer;
      const send = data => peer.send(JSON.stringify({ id, result: { data, nextCursor: null } }));
      if (method === "initialize") peer.send(JSON.stringify({ id, result: { userAgent: "codex/0.177.0" } }));
      else if (method === "thread/list") send(params.sectionId || params.sourceKinds.length ? [] : [listed]);
      else if (method === "thread/search") send([{ thread: saved, snippet: "Notes from the coast." }]);
      else if (method === "thread/resume") {
        resumes.push(params.threadId);
        peer.send(JSON.stringify({ id, result: { thread: saved, initialTurnsPage: { data: [], nextCursor: null } } }));
      }
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(`#session-entry-${listed.id}`).waitFor();
    assert.equal(await page.locator(`#session-entry-${saved.id}`).count(), 0);
    await page.locator("#switch-session").click();
    await page.locator("#navigator-search").fill("coast");
    const title = page.locator(`#navigator-session-${saved.id} strong`);
    await title.filter({ hasText: "Distant coast" }).waitFor();
    socket.send(JSON.stringify({ method: "thread/name/updated",
      params: { threadId: saved.id, threadName: "Renamed coast" } }));
    await title.filter({ hasText: "Renamed coast" }).waitFor({ timeout: 2000 });
    await page.evaluate(() => {
      const schedule = window.requestAnimationFrame.bind(window), callbacks = [];
      window.requestAnimationFrame = callback => callbacks.push(callback);
      window.hasFinderFrame = () => callbacks.length > 0;
      window.releaseFinderFrames = () => {
        window.requestAnimationFrame = schedule;
        callbacks.forEach(schedule);
      };
    });
    socket.send(JSON.stringify({ method: "thread/archived", params: { threadId: saved.id } }));
    await page.waitForFunction(() => window.hasFinderFrame(), null, { polling: 10 });
    await page.locator("#navigator-search").press("Enter");
    await page.evaluate(() => window.releaseFinderFrames());
    await title.waitFor({ state: "detached" });
    assert(await page.locator("#navigator").isVisible());
    assert.deepEqual(resumes, []);
    socket.send(JSON.stringify({ method: "thread/unarchived", params: { threadId: saved.id } }));
    await title.filter({ hasText: "Renamed coast" }).waitFor();
    socket.send(JSON.stringify({ method: "thread/deleted", params: { threadId: saved.id } }));
    socket.send(JSON.stringify({ method: "thread/unarchived", params: { threadId: saved.id } }));
    await title.waitFor({ state: "detached" });
  } finally {
    await page.close();
  }
}

async function verify(browser, phone) {
  const viewer = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  const editor = await browser.newPage();
  viewer.setDefaultTimeout(9000);
  editor.setDefaultTimeout(5000);
  const [first, choice, next, last, created] = [
    "Sketch",
    "Field notes",
    "Design brief",
    "Review",
    "New study",
  ].map((name, i) => ({
    name,
    source: "cli",
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    cwd: "/studio",
    updatedAt: i === 4 ? 200 : 100 - i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  const rows = [first, choice, next, last];
  const opens = [];
  let socket, load, nextPoll, holdLookup;
  const initial = new Promise((resolve) => (load = resolve));
  function setup(page) {
    return fixture([], ({ id, method, params, peer }) => {
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      const notify = (method, params) =>
        socket.send(JSON.stringify({ method, params }));
      const thread = rows.find((t) => t.id === params?.threadId);
      if (method === "initialize") {
        reply({ userAgent: "codex/0.177.0" });
      } else if (method === "thread/list" && params.includedThreadIds) {
        assert.equal(params.currentAccountOnly, true);
        assert.equal(params.archived, false);
        const send = () => reply({ data: rows.filter(r => params.includedThreadIds.includes(r.id)), nextCursor: null });
        if (holdLookup) {
          const hold = holdLookup;
          holdLookup = null;
          hold(send);
        } else send();
      } else if (method === "thread/list") {
        const main =
          !params.archived && !params.sectionId && !params.sourceKinds?.length;
        if (page === viewer && main) {
          socket = peer;
          initial.then(() => {
            reply({ data: rows, nextCursor: null });
            nextPoll?.();
            nextPoll = null;
          });
        } else reply({ data: main ? rows : [], nextCursor: null });
      } else if (method === "thread/read" || method === "thread/resume") {
        if (page === viewer && method === "thread/resume")
          opens.push(params.threadId);
        reply({ thread, initialTurnsPage: { data: [], nextCursor: null } });
      } else if (page === editor && method === "thread/start") {
        rows.unshift(created);
        reply({ thread: created });
      } else if (page === editor && method === "thread/name/set") {
        thread.name = params.name;
        reply({});
        notify("thread/name/updated", {
          threadId: thread.id,
          threadName: thread.name,
        });
      } else if (page === editor && method === "thread/archive") {
        assert(thread, "Archive must target an existing session");
        rows.splice(rows.indexOf(thread), 1);
        reply({});
        notify("thread/archived", { threadId: thread.id });
      } else return false;
      return true;
    })(page);
  }
  const finder = viewer.locator("#navigator[open]");
  const input = finder.locator("#navigator-search");
  const options = finder.getByRole("option");
  const option = (thread) => options.filter({ hasText: thread.name });
  const active = options.and(viewer.locator('[aria-selected="true"]'));
  async function check(thread) {
    const expected = rows.map((r) => r.name);
    await viewer.waitForFunction((titles) => {
      const shown = [
        ...document.querySelectorAll(".session-row .row-title bdi"),
      ];
      return (
        shown.length === titles.length &&
        shown.every((el, i) => el.textContent === titles[i])
      );
    }, expected);
    assert.deepEqual(
      await options.locator("strong").allTextContents(),
      expected,
      "The open Finder differs from the session list",
    );
    assert.equal(await active.locator("strong").innerText(), thread.name);
    assert.equal(
      await input.getAttribute("aria-activedescendant"),
      await active.getAttribute("id"),
    );
  }
  const confirm = (name) =>
    editor
      .locator("#dialog-actions")
      .getByRole("button", { name, exact: true })
      .click();
  async function edit(thread, action, name) {
    const row = editor.locator(`.session-row[data-thread-id="${thread.id}"]`);
    await row.click({ button: "right" });
    await editor.getByRole("menuitem", { name: action, exact: true }).click();
    if (name) await editor.locator("#dialog-body input").fill(name);
    await confirm(name ? "Save name" : action);
    if (name) await row.getByText(name, { exact: true }).first().waitFor();
    else await row.waitFor({ state: "detached" });
  }
  try {
    await Promise.all([setup(viewer), setup(editor)]);
    await Promise.all([
      viewer.goto(`${origin}/#token=test`),
      editor.goto(`${origin}/#token=test`),
    ]);
    if (phone) await viewer.locator("#switch-session").tap();
    else await viewer.keyboard.press("Control+k");
    await input.waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await options.count(), 0);
    load();
    await option(first).waitFor();
    await input.press("ArrowDown");
    await check(choice);
    if (!phone) {
      await viewer.context().route(origin + "/**", route => route.fulfill({ contentType: "text/html", body: "<title>Session</title>" }));
      const openTab = async (gesture) => {
        const pending = new Promise(resolve => { holdLookup = resolve; });
        const [tab, reply] = await Promise.all([viewer.context().waitForEvent("page"), pending, gesture()]);
        assert.equal(tab.url(), "about:blank");
        assert(await tab.evaluate(() => window.opener === null && sessionStorage.length === 0));
        return { tab, reply };
      };
      for (const gesture of [() => option(choice).click({ button: "middle" }),
          () => input.press("Control+Enter"), () => option(choice).focus().then(() => viewer.keyboard.press("Meta+Enter"))]) {
        const { tab, reply } = await openTab(gesture);
        reply();
        await tab.waitForURL(url => url.searchParams.get("thread") === choice.id);
        assert.equal(new URL(tab.url()).searchParams.get("view"), "session");
        assert.equal(await tab.evaluate(() => document.referrer), "");
        assert(await finder.isVisible());
        assert.equal(await input.inputValue(), "");
        assert.equal(new URL(viewer.url()).searchParams.has("thread"), false);
        await tab.close();
      }
      const stale = await openTab(() => option(choice).click({ modifiers: ["Control"] }));
      const closed = stale.tab.waitForEvent("close");
      await input.fill("Review");
      await closed;
      stale.reply();
      assert.deepEqual(opens, []);
      await finder.getByRole("button", { name: "Close search" }).click();
      await viewer.locator("#switch-session").click();
      await option(first).waitFor();
      await input.press("ArrowDown");
      await check(choice);
    }
    const held = await active.elementHandle();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Catalog poll timed out")),
        9000,
      );
      nextPoll = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    await viewer.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    assert(
      await held.evaluate((el) => el.isConnected),
      "An unchanged catalog poll replaced the selected option",
    );

    await editor.locator("#new-session").click();
    await confirm("Create session");
    await editor.locator("#workspace.reading").waitFor();
    await editor.locator("#back").click();
    await viewer
      .locator(`.session-row[data-thread-id="${created.id}"]`)
      .waitFor();
    await check(choice);
    assert(
      await held.evaluate(
        (el) => el.isConnected && el.getAttribute("aria-selected") === "true",
      ),
    );
    await edit(choice, "Rename", "Color study");
    await check(choice);
    await edit(first, "Rename", "Sketchbook");
    await check(choice);

    await active.focus();
    const mutations = await viewer.evaluateHandle(() =>
      ["session-list", "navigator-list"].map((id) => {
        const counts = { added: 0, removed: 0 };
        const observer = new MutationObserver((changes) => {
          for (const change of changes) {
            counts.added += change.addedNodes.length;
            counts.removed += change.removedNodes.length;
          }
        });
        observer.observe(document.getElementById(id), { childList: true });
        return { counts, observer };
      }),
    );
    await edit(created, "Archive");
    await check(choice);
    const counts = await mutations.evaluate((lists) =>
      lists.map(({ counts, observer }) => {
        observer.disconnect();
        return counts;
      }),
    );
    assert.deepEqual(
      counts,
      Array(2).fill({ added: 0, removed: 1 }),
      "Archiving the first session should leave every surviving row in place",
    );
    assert(await active.evaluate((el) => el === document.activeElement));
    await input.focus();
    await edit(last, "Archive");
    await check(choice);

    const removed = await active.elementHandle();
    const box = await active.boundingBox();
    // Hold the next paint so input still targets the just-archived option.
    await viewer.evaluate(() => {
      const schedule = window.requestAnimationFrame.bind(window);
      const frames = [];
      window.requestAnimationFrame = (callback) => frames.push(callback);
      window.hasFinderFrame = () => frames.length > 0;
      window.releaseFinderFrames = () => {
        window.requestAnimationFrame = schedule;
        frames.forEach(schedule);
      };
    });
    await edit(choice, "Archive");
    await viewer.waitForFunction(() => window.hasFinderFrame(), null, {
      polling: 10,
    });
    if (phone)
      await viewer.touchscreen.tap(
        box.x + box.width / 2,
        box.y + box.height / 2,
      );
    else await viewer.keyboard.press("Enter");
    await viewer.evaluate(() => window.releaseFinderFrames());
    assert(
      await finder.isVisible(),
      "Activating an archived option closed the Finder",
    );
    assert.deepEqual(
      opens,
      [],
      "Activating an archived option resumed a session",
    );
    await check(next);
    assert(await removed.evaluate((el) => !el.isConnected));
    await removed.evaluate((el) => el.click());
    await edit(next, "Archive");
    await check(first);
    assert.deepEqual(opens, []);
    if (phone) await option(first).tap();
    else await input.press("Enter");
    await viewer.locator("#conversation-title").getByText(first.name).waitFor();
    assert.deepEqual(opens, [first.id]);
  } finally {
    await Promise.all([viewer.close(), editor.close()]);
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await verifySavedResultRename(browser);
    for (const phone of [false, true]) {
      try {
        await verify(browser, phone);
      } catch (error) {
        console.error(phone ? "320px touch" : "1280px desktop", error);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
