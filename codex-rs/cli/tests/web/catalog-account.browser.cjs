const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    hasTouch: width === 320,
    isMobile: width === 320,
  });
  page.setDefaultTimeout(4500);
  const sessions = ["First", "Second"].map((name, i) => ({
    id: `00000000-0000-4000-8000-00000000000${i + 1}`,
    cwd: `/project/${name.toLowerCase()}`,
    name,
    status: i
      ? { type: "idle" }
      : { type: "active", activeFlags: ["waitingOnApproval"] },
    updatedAt: 1,
  }));
  let owner = 0,
    socket,
    hold = false;
  const pending = [];
  async function nextRead(account) {
    for (let i = 0; i < 100; i++) {
      const index = pending.findIndex((read) => read.owner === account);
      if (index >= 0) return pending.splice(index, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`Expected a catalog read for account ${account}`);
  }
  const row = page.locator("#session-list .session-row");
  const notice = page.locator("#list-empty");
  const picker = page.locator("#navigator");
  const options = picker.getByRole("option");
  const switchOwner = (next) => {
    owner = next;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
  };
  const refresh = () => page.locator("#refresh").evaluate((el) => el.click());
  try {
    await fixture([], ({ peer, method, params, id }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const list = (data) => send({ data, nextCursor: null, readStates: {} });
      if (method === "thread/list") {
        const owned = sessions[owner];
        if (params.includedThreadIds)
          list(
            owned && params.includedThreadIds.includes(owned.id) ? [owned] : [],
          );
        else if (params.archived)
          list(owned ? [{ ...owned, name: `${owned.name} archived` }] : []);
        else if (params.sectionId || params.sourceKinds?.length) list([]);
        else if (hold) {
          pending.push({
            owner,
            finish: () => list(owned ? [owned] : []),
            fail: (message) =>
              peer.send(
                JSON.stringify({ id, error: { code: -32000, message } }),
              ),
          });
        } else list(owned ? [owned] : []);
      } else if (method === "thread/loaded/list") list([sessions[0].id]);
      else if (method === "thread/read")
        send({ thread: sessions.find((s) => s.id === params.threadId) });
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await row.getByText("First", { exact: true }).waitFor();
    await page.locator("#select-sessions").click();
    await row.click();
    await page.locator("#query").fill("first");
    await page.locator("#switch-session").click();
    await options.filter({ hasText: "First" }).waitFor();
    hold = true;
    await refresh();
    const former = await nextRead(0);
    switchOwner(1);
    await notice.filter({ hasText: /^Loading sessions/ }).waitFor();
    assert.equal(await row.count(), 0);
    assert.equal(await page.locator("#query").inputValue(), "");
    assert.equal(
      await page.locator("#select-sessions").getAttribute("aria-pressed"),
      "false",
    );
    await picker.waitFor({ state: "hidden" });
    await page.locator("#switch-session").click();
    assert.equal(await options.count(), 0);
    await page.locator("#close-navigator").click();
    (await nextRead(1)).fail("Second catalog unavailable");
    await notice.filter({ hasText: "Could not load sessions" }).waitFor();
    await page.locator("#retry-catalog").click();
    await page.locator("#switch-session").click();
    assert.equal(await options.count(), 0);
    (await nextRead(1)).finish();
    await options.filter({ hasText: "Second" }).waitFor();
    await page.locator("#close-navigator").click();
    await row.getByText("Second", { exact: true }).waitFor();
    former.fail("Old catalog unavailable");
    await refresh();
    (await nextRead(1)).finish();
    assert.deepEqual(await row.locator(".row-title").allTextContents(), [
      "Second",
    ]);
    assert(
      !(await page
        .locator("#notice")
        .getByText("Old catalog unavailable")
        .isVisible()),
    );

    await page.locator("#switch-session").click();
    await page.locator("#navigator-archive").click();
    await picker
      .getByRole("gridcell", { name: /^Restore and open Second archived/ })
      .waitFor();
    switchOwner(2);
    await picker.waitFor({ state: "hidden" });
    (await nextRead(2)).finish();
    await notice.filter({ hasText: /^No sessions yet/ }).waitFor();

    for (const mode of ["directory", "rename", "inbox"]) {
      hold = false;
      switchOwner(0);
      await row.getByText("First", { exact: true }).waitFor();
      if (mode === "directory") await page.locator("#filter-directory").click();
      else if (mode === "inbox") {
        await page.locator('[data-filter="attention"]').click();
        await page.locator("#open-decision-inbox").click();
        await page
          .locator("#inbox-list")
          .getByText("First", { exact: true })
          .waitFor();
      } else {
        await page.locator(".row-more").click();
        await page
          .getByRole("menuitem", { name: "Rename", exact: true })
          .click();
      }
      const dialog = page.locator(
        mode === "inbox" ? "#decision-inbox[open]" : "#dialog[open]",
      );
      await dialog.waitFor();
      hold = true;
      socket.send(
        JSON.stringify({
          method: "account/updated",
          params: { reason: "workspaceRoutingReady" },
        }),
      );
      (await nextRead(0)).finish();
      assert(await dialog.isVisible());
      hold = false;
      switchOwner(1);
      await dialog.waitFor({ state: "hidden" });
      await row.getByText("Second", { exact: true }).waitFor();
    }

    owner = 0;
    hold = true;
    await socket.close({ code: 1000 });
    const reconnect = await nextRead(0);
    await page.locator("#filter-directory").click();
    const field = page.getByRole("searchbox", { name: "Find a directory" });
    await field.fill("project");
    const choices = page.locator("#dialog .directory-choice");
    assert.equal(await choices.count(), 0);
    reconnect.finish();
    await choices.filter({ hasText: sessions[0].cwd }).waitFor();
    assert.deepEqual(
      await choices.evaluateAll((nodes) => nodes.map((n) => n.title)),
      [sessions[0].cwd],
    );
    assert.equal(await field.inputValue(), "project");
    assert(
      await page
        .getByRole("button", { name: "Filter", exact: true })
        .isEnabled(),
    );
  } finally {
    await page.close();
  }
}

async function reconnectFilter(browser, width, outcome) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: width === 320, hasTouch: width === 320 });
  page.setDefaultTimeout(4500);
  const owner = (digit, principal = true) => ({ owner: digit.repeat(64), accountPrincipal: principal });
  let peer, hold = false, checks = 0;
  const pending = [];
  async function wait(test) {
    for (let tries = 0; tries < 150 && !test(); tries++)
      await page.waitForTimeout(20);
    assert.ok(test(), `Expected a fresh catalog owner check for ${outcome}`);
  }
  const paint = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const status = (value) => page.locator(`[data-filter="${value}"][aria-pressed="true"]`).waitFor({ state: "attached" });
  const notify = () => peer.send(JSON.stringify({ method: "account/updated", params: {} }));
  const choose = async (value) => {
    await paint();
    const button = page.locator(`#filters [data-filter="${value}"]`);
    if (await button.isVisible()) {
      if (width === 320) await button.tap();
      else await button.click();
    } else if (value === "unread" && outcome === "early all to unread") {
      await page.locator("#more-filters").focus();
      await page.keyboard.press("u");
    } else await page.locator("#more-filters").selectOption(value);
    await status(value);
  };
  try {
    await fixture(["00000000-0000-4000-8000-000000000001"], (frame) => {
      peer = frame.peer;
      if (frame.method !== "web/catalogViews/owner") return false;
      checks++;
      const reply = (result) => frame.peer.send(JSON.stringify({ id: frame.id, result }));
      if (hold) pending.push((result) => result ? reply(result) : frame.peer.send(JSON.stringify({
        id: frame.id, error: { code: -32000, message: "Account unavailable" },
      })));
      else reply(owner("a"));
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.locator("#session-list .session-row").waitFor();
    const earlyChoice = outcome.startsWith("early ");
    const withDraft = outcome === "early drafts to unread";
    if (withDraft) {
      await page.evaluate(() => sessionStorage.setItem("codex-draft:00000000-0000-4000-8000-000000000001", "Unsent fixture note"));
      await page.reload();
      await page.locator("#session-list .session-row").waitFor();
    }
    const previous = earlyChoice ? "unread" : "working";
    await choose(withDraft ? "drafts" : previous);
    await wait(() => checks > 0);
    if (outcome === "early all to unread") await choose("all");
    if (outcome === "same") {
      await page.locator("#filter-directory").click();
      await page.getByRole("searchbox", { name: "Find a directory" }).fill("/project");
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.locator("#clear-directory").waitFor();
      await page.locator("#filter-color").click();
      await page.getByRole("menuitemradio", { name: "No color", exact: true }).click();
    }
    await page.locator("#query").fill("previous search");
    await paint();
    hold = true;
    await peer.close({ code: 1000 });
    await wait(() => pending.length === 1);
    if (withDraft) {
      pending.shift()(owner("a"));
      await page.waitForFunction(() => !document.getElementById("workspace").inert);
      await wait(() => pending.length === 1);
    }
    const first = pending.shift();
    if (earlyChoice) {
      await choose("unread");
      if (outcome === "early cleared") await choose("all");
      if (outcome === "early directory") {
        await page.locator("#filter-directory").click();
        await page.getByRole("searchbox", { name: "Find a directory" }).fill("/project");
        await page.getByRole("button", { name: "Filter", exact: true }).click();
      }
    }
    if (outcome === "late") {
      first(owner("a"));
      await paint();
    }
    notify();
    if (withDraft) {
      await page.locator("#account-transition").waitFor();
      assert.ok(await page.locator("#workspace").evaluate((n) => n.inert));
      first(owner("a"));
      await wait(() => pending.length === 1);
      pending.shift()(owner("a"));
      await page.waitForFunction(() => !document.getElementById("workspace").inert);
    }
    await page.waitForFunction(() => document.getElementById("query").value === "");
    await status("all");
    if (outcome !== "late" && !withDraft) first(owner("a"));
    await paint();
    assert.equal(await page.locator('[data-filter="all"]').getAttribute("aria-pressed"), "true");
    if (outcome === "early cleared" || outcome === "early directory") {
      assert.equal(await page.locator("#query").inputValue(), "");
      assert.ok(await page.locator("#clear-directory").isHidden());
      return;
    }
    await wait(() => pending.length === 1);
    if (outcome === "choose") await choose("all");
    if (outcome === "other choice") await choose("attention");
    if (outcome === "new query") await page.locator("#query").fill("current search");
    if (outcome === "group") await page.locator("#grouping").selectOption("status");
    if (outcome === "navigate") {
      await page.locator("#session-list .session-row").click();
      await page.locator("#conversation-title").waitFor();
    }
    if (outcome === "repeated") {
      notify();
      await paint();
    }
    const failed = outcome === "missing" || outcome === "early failed owner";
    const different = outcome === "different" || outcome === "early different owner";
    pending.shift()(failed ? null : owner(different ? "b" : "a", outcome !== "weak"));
    if (outcome === "repeated") {
      await paint();
      if (pending.length) pending.shift()(owner("a"));
    }
    let expected = "all";
    if (earlyChoice && !failed && !different) expected = "unread";
    if (outcome === "same" || outcome === "late") expected = "working";
    if (outcome === "other choice") expected = "attention";
    await status(expected);
    await paint();
    assert.equal(await page.locator(`#filters [data-filter="${expected}"]`).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#query").inputValue(), outcome === "new query" ? "current search" : "");
    if (outcome === "group") assert.equal(await page.locator("#grouping").inputValue(), "status");
    assert.ok(await page.locator("#clear-directory").isHidden());
    assert.equal(await page.locator("#filter-color").getAttribute("data-color-label"), "All sessions");
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) {
      await verify(browser, width);
      for (const outcome of ["same", "late", "choose", "other choice", "new query", "group", "navigate", "weak", "missing", "different", "repeated", "early reselect", "early all to unread", "early drafts to unread", "early cleared", "early different owner", "early failed owner", "early directory"])
        await reconnectFilter(browser, width, outcome);
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
