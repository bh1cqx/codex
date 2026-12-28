const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { sample, ids } = require("./catalog-attention.browser.cjs");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function supersededQuestions(browser) {
  const page = await browser.newPage();
  try {
    await fixture([])(page);
    await page.goto(origin + "/");
    const result = await page.evaluate(async () => {
      const { installDecisionInbox } = await import("/decision-inbox.js");
      const user = { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Continue" }] };
      const question = { type: "agentMessage", id: "ask", questions: [{ title: "Which report?" }] };
      let earlierReads = 0;
      const earlier = { id: "earlier", get items() { earlierReads++; return [question]; } };
      const row = { id: "selected", historyMode: "paginated" };
      const state = { thread: row, threads: [row], turns: [earlier, { id: "latest", items: [user] }],
        requests: [], submittedQuestions: new Set(), unconfirmedQuestions: new Set(),
        selectedId: row.id, mainId: row.id, connection: "connected", catalogAccount: "current", hasOlderTurns: false };
      const inbox = installDecisionInbox({ getState: () => state, catalogStatus: () => ["input"], threadTitle: () => "Session",
        directoryLabel: () => "", renderAsyncQuestions: (card, rows) => { card.textContent = rows[0].prompt; } });
      inbox.open(null, "", row);
      const skipped = earlierReads === 0;
      const turns = [{ id: "loaded", items: [] }];
      state.turns = turns;
      state.hasOlderTurns = true;
      inbox.sync();
      const earlierButton = document.getElementById("inbox-earlier");
      const canCheck = !earlierButton.hidden;
      state.hasOlderTurns = false;
      inbox.sync();
      const exhausted = earlierButton.hidden;
      state.turns = [{ id: "latest", items: [user, question] }];
      inbox.sync();
      return { skipped, canCheck, exhausted, text: document.getElementById("inbox-decisions").textContent };
    });
    assert.deepEqual(result, { skipped: true, canCheck: true, exhausted: true, text: "Which report?" });
  } finally {
    await page.close();
  }
}

async function lazyInbox(browser) {
  const page = await browser.newPage();
  const requests = [], first = Promise.withResolvers();
  try {
    const host = sample();
    await host.setup(page);
    await page.route("**/decision-inbox.js*", async route => {
      requests.push(new URL(route.request().url()).search);
      if (requests.length === 1) {
        await first.promise;
        return route.fulfill({ status: 503, body: "" });
      }
      return route.fallback();
    });
    await page.goto(origin + "/#token=sample");
    await page.locator(".session-row").first().waitFor();
    await page.locator("[data-filter=attention]").click();
    assert.deepEqual(requests, []);
    const trigger = page.getByRole("button", { name: "Decision inbox", exact: true });
    await trigger.click();
    await page.locator("#inbox-count").filter({ hasText: "Loading…" }).waitFor();
    await require("playwright/test").expect.poll(() => requests.length).toBe(1);
    await page.locator("#inbox-close").click();
    first.resolve();
    await page.waitForFunction(() => !document.querySelector(".inbox-panels").hidden);
    assert.equal(await page.locator("#decision-inbox").isVisible(), false);
    await trigger.click();
    await page.locator("#inbox-query").waitFor();
    assert.deepEqual(requests, ["", "?retry=1"]);
  } finally {
    first.resolve();
    await page.close();
  }
}

async function focusAfterRemoval(browser, width) {
  const host = sample();
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  try {
    await host.setup(page);
    await page.goto(origin + "/#token=sample");
    await page.locator(".session-row").first().waitFor();
    const [first, middle, last, added, failed] = ids;
    host.status(failed, null);
    for (const id of [first, middle, last])
      host.status(id, "waitingOnUserInput");
    await page.locator("[data-filter=attention]").click();
    await page
      .getByRole("button", { name: "Decision inbox", exact: true })
      .click();
    const list = page.locator("#inbox-list");
    const entry = (id) => list.locator(`[data-inbox-thread="${id}"]`);
    const close = page.locator("#inbox-close");
    const focused = (locator) =>
      locator.evaluate((el) => el === document.activeElement);
    await entry(last).waitFor();
    const reads = [...host.historyCalls];
    await entry(first).press("Tab");
    assert(await focused(entry(middle)));
    host.status(middle, null);
    await entry(middle).waitFor({ state: "detached" });
    assert(
      await focused(entry(last)),
      "focus follows the next remaining decision",
    );
    host.status(last, null);
    await entry(last).waitFor({ state: "detached" });
    assert(
      await focused(entry(first)),
      "the previous decision remains reachable at the end",
    );

    await close.focus();
    host.status(added, "waitingOnUserInput");
    await entry(added).waitFor();
    assert(
      await focused(close),
      "a new decision must not take focus from Close",
    );
    await entry(added).focus();
    host.status(first, null);
    await entry(first).waitFor({ state: "detached" });
    assert(await focused(entry(added)));
    host.status(added, null);
    await entry(added).waitFor({ state: "detached" });
    assert(await focused(close), "an empty inbox returns focus to Close");
    assert.deepEqual(host.responses, []);
    assert.deepEqual(
      host.historyCalls.filter((method) => method === "thread/resume"),
      reads.filter((method) => method === "thread/resume"),
    );
  } finally {
    await page.close();
  }
}

async function filterInbox(browser, width) {
  const host = sample("aurora", "dark", true);
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  try {
    await host.setup(page);
    const [requestOwner, approval, , recordedOwner] = ids;
    const entry = (id) => page.locator(`[data-inbox-thread="${id}"]`);
    const input = page.getByRole("searchbox", {
      name: "Filter inbox sessions",
    });
    const inbox = page.locator("#decision-inbox");
    const forms = inbox.getByRole("form", { name: "Question", exact: true });
    await page.goto(origin + "/#token=sample");
    await page
      .locator(`.session-row[data-thread-id="${recordedOwner}"]`)
      .getByText(/Which regions/)
      .waitFor();
    host.status(requestOwner, "waitingOnUserInput");
    host.status(approval, "waitingOnApproval");
    await page.locator("[data-filter=attention]").click();
    await page.locator("#query").fill("Which period");
    await page.locator("#open-decision-inbox").click();
    assert.equal(await input.inputValue(), "Which period");
    await entry(recordedOwner)
      .getByText("Which period should it cover?")
      .waitFor();
    assert.equal(await entry(recordedOwner).locator(".inbox-question mark").innerText(), "Which period");
    assert.equal(await inbox.locator(".inbox-entry").count(), 1);
    await input.fill("approval");
    await entry(approval).waitFor();
    assert.equal(await inbox.locator(".inbox-entry").count(), 1);
    await input.focus();
    await input.evaluate((field) => {
      field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      field.value = "no pending session matches this preedit";
      field.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    });
    host.status(requestOwner, "waitingOnApproval");
    await entry(requestOwner).waitFor();
    assert.equal(await inbox.locator(".inbox-entry").count(), 2);
    await input.press("Enter");
    assert(!host.historyCalls.includes("thread/resume"));
    await input.evaluate((field) => field.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: field.value }),
    ));
    await inbox.getByText("No matching decisions in the sessions shown.").waitFor();
    host.status(requestOwner, "waitingOnUserInput");
    await input.fill("approval");
    await entry(requestOwner).waitFor({ state: "detached" });
    await entry(approval).waitFor();
    await input.press("ArrowDown");
    assert(await entry(approval).evaluate((option) => option === document.activeElement));
    assert(!host.historyCalls.includes("thread/resume"));
    await input.focus();
    await page.keyboard.down("Enter");
    host.status(approval, null);
    host.status(requestOwner, "waitingOnApproval");
    await entry(requestOwner).waitFor();
    await entry(approval).waitFor({ state: "detached" });
    await page.keyboard.up("Enter");
    assert(await input.evaluate((field) => field === document.activeElement));
    assert(!host.historyCalls.includes("thread/resume"));
    host.status(requestOwner, "waitingOnUserInput");
    host.status(approval, "waitingOnApproval");
    await input.fill("Unknown report queue");
    await inbox
      .getByText("No matching decisions in the sessions shown.")
      .waitFor();
    assert(!host.historyCalls.includes("thread/resume"));
    await input.fill("Choose a report");
    await entry(requestOwner).waitFor();
    await input.press("Enter");
    assert(await inbox.locator("#inbox-owner").evaluate((el) => el === document.activeElement));
    await inbox
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const longQuestion = "Before sending the report, ".repeat(60) + "which Delivery Channel should we use?";
    host.request(requestOwner, 819, "item/tool/requestUserInput", {
      questions: [
        {
          id: "format",
          question: longQuestion,
          options: [],
          isOther: true,
        },
      ],
    });
    const draft = forms.getByRole("textbox", {
      name: longQuestion,
    });
    await draft.fill("Local unsent choice");
    if (width < 600) await page.locator("#inbox-back").click();
    await input.fill("delivery channel");
    const excerpt = entry(requestOwner).locator(".inbox-question");
    await excerpt.locator("mark").getByText("Delivery Channel", { exact: true }).waitFor();
    assert.equal(await excerpt.getAttribute("title"), longQuestion);
    assert(!(await excerpt.innerText()).includes("Before sending"));
    host.status(approval, null);
    await input.fill("no eligible owner");
    await inbox
      .getByText("No matching decisions in the sessions shown.")
      .waitFor();
    await input.fill("delivery channel");
    await entry(requestOwner).click();
    assert.equal(await draft.inputValue(), "Local unsent choice");
    assert.equal(
      host.historyCalls.filter((m) => m === "thread/resume").length,
      1,
    );
    assert.deepEqual(host.responses, []);
    await page.locator("#inbox-close").click();
    assert.equal(await page.locator("#inbox-query").inputValue(), "");
    assert.equal(await page.locator("#query").inputValue(), "Which period");
  } finally {
    await page.close();
  }
}

async function heldInboxEntry(browser) {
  const host = sample();
  const context = await browser.newContext({
    viewport: { width: 390, height: 820 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    const touch = await context.newCDPSession(page);
    await host.setup(page);
    await page.goto(origin + "/#token=sample");
    const [first, held, next, other] = ids;
    for (const id of [first, held, next, other])
      host.status(id, "waitingOnUserInput");
    await page.locator("[data-filter=attention]").tap();
    await page.locator("#open-decision-inbox").tap();
    const entry = (id) => page.locator(`[data-inbox-thread="${id}"]`);
    await entry(held).waitFor();
    for (const removed of [held, other]) {
      const box = await entry(held).boundingBox();
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      });
      host.status(removed, null);
      await page.waitForFunction(
        () =>
          document.querySelector("#inbox-list .inbox-session") &&
          document.querySelector("#inbox-count").textContent.startsWith("3 "),
      );
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      if (removed === held) {
        await entry(held).waitFor({ state: "hidden" });
        assert.equal(
          await page.locator("#decision-inbox").getAttribute("data-pane"),
          "list",
        );
        assert(!host.historyCalls.includes("thread/resume"));
        host.status(held, "waitingOnUserInput");
        await entry(held).waitFor();
      } else {
        await page
          .locator("#inbox-owner")
          .getByText("Approve the report check")
          .waitFor();
        assert.equal(
          host.historyCalls.filter((m) => m === "thread/resume").length,
          1,
        );
      }
    }
    assert.deepEqual(host.responses, []);
  } finally {
    await context.close();
  }
}

async function inboxDirectories(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({ viewport: { width, height: 820 }, isMobile: phone, hasTouch: phone });
  const root = "/projects/" + "archived-checkouts/".repeat(14);
  const longName = "weekly-export-".repeat(16) + "reports";
  const directories = [root + "from-archive/شمال/studio", root + longName, root + "active/جنوب/studio"];
  const host = sample("aurora", "dark", false, directories);
  const [first, second, sibling] = ids;
  const row = id => page.locator(`#inbox-list [data-inbox-thread="${id}"]`);
  const input = page.getByRole("searchbox", { name: "Filter inbox sessions" });
  try {
    await host.setup(page);
    await page.goto(origin + "/#token=fixture");
    await page.locator(".session-row").first().waitFor();
    host.status(first, "waitingOnUserInput");
    host.status(second, "waitingOnApproval");
    await page.locator("[data-filter=attention]").click();
    await page.locator("#open-decision-inbox").click();
    const button = row(first), path = button.locator("bdi.inbox-cwd");
    await path.waitFor();
    assert.equal(await path.innerText(), "شمال/studio");
    assert.equal(await path.getAttribute("title"), directories[0]);
    assert((await button.ariaSnapshot()).includes(directories[0]));
    await page.evaluate(() => { document.documentElement.dir = "rtl"; });
    await input.fill("FROM-ARCHIVE");
    await path.locator("mark").getByText("from-archive", { exact: true }).waitFor();
    assert((await path.innerText()).includes("شمال/studio"));
    assert.equal(await page.locator("#inbox-list .inbox-entry").count(), 1);
    await input.fill("from-archive/شمال/studio");
    await row(first).waitFor();
    await input.fill("");
    const longLabel = row(second).locator("bdi.inbox-cwd");
    await longLabel.waitFor();
    assert.equal(await longLabel.textContent(), longName);
    assert.equal(await longLabel.getAttribute("title"), directories[1]);
    assert(await longLabel.evaluate(n => n.getBoundingClientRect().height <= 2 * parseFloat(getComputedStyle(n).lineHeight) + 1));
    const resumes = host.historyCalls.filter(m => m === "thread/resume").length;
    await button.focus();
    host.archive(sibling);
    await page.waitForFunction(id => document.querySelector(`[data-inbox-thread="${id}"] bdi.inbox-cwd`)?.textContent === "studio", first);
    assert(await button.evaluate(n => n === document.activeElement));
    assert.equal(host.historyCalls.filter(m => m === "thread/resume").length, resumes);
    if (phone) await button.tap();
    else await button.press("Enter");
    const details = page.locator("#inbox-location-details");
    const summary = details.locator("summary");
    await summary.waitFor();
    if (phone) await summary.tap();
    else await summary.press("Enter");
    assert.equal(await details.locator("#inbox-location-full").innerText(), directories[0]);
    assert.deepEqual(host.responses, []);
  } finally {
    await page.close();
  }
}

async function reviewFromCatalog(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({ viewport: { width, height: 820 }, isMobile: phone, hasTouch: phone });
  const [input, approval, , async] = ids;
  const parent = "/work/" + "project-archives/".repeat(14);
  const directories = ["/studio", parent + "جنوب/gallery", "/inventory", parent + "شمال/gallery"];
  const host = sample("aurora", "dark", true, directories);
  const entry = id => page.locator(`#session-entry-${id}`);
  const modal = page.locator("#catalog-preview"), inbox = page.locator("#decision-inbox");
  const click = control => phone ? control.tap() : control.click();
  async function menu(id) {
    await click(entry(id).locator(".row-more"));
    await page.locator("#row-menu").waitFor();
  }
  try {
    await host.setup(page);
    await page.goto(origin + "/#token=fixture");
    await entry(async).locator(".row-question").waitFor();
    await menu(async);
    await click(page.getByRole("menuitem", { name: "Preview session", exact: true }));
    const second = modal.getByRole("button", { name: "Review Which period should it cover?" });
    await click(second);
    await inbox.waitFor();
    await inbox.locator("#inbox-decisions").getByText("Which period should it cover?").waitFor();
    const path = inbox.locator("#inbox-location-details"), location = inbox.locator("#inbox-location");
    const showPath = async (index, suffix) => {
      const control = path.locator("summary");
      await control.getByText(suffix, { exact: true }).waitFor();
      if (phone) await control.tap();
      else await control.press("Enter");
      const full = path.locator("#inbox-location-full");
      assert.equal(await full.innerText(), directories[index]);
      const select = path.getByRole("button", { name: "Select path", exact: true });
      if (phone) await select.tap();
      else await select.press("Enter");
      assert.equal(await page.evaluate(() => getSelection().toString()), directories[index]);
    };
    const reads = [...host.historyCalls];
    await showPath(3, "شمال/gallery");
    assert.deepEqual(host.historyCalls, reads);
    assert.equal(await inbox.locator("#inbox-choice").inputValue(),
      JSON.stringify(["async", JSON.stringify(["request_user_input_async", "which-regions", 1])]));
    await page.keyboard.press("Escape");
    await modal.waitFor();
    assert.equal(await location.textContent(), "");
    assert.equal(await path.locator("#inbox-location-full").textContent(), "");
    assert(await second.evaluate(n => n === document.activeElement));
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    await page.waitForFunction(id => document.getElementById("session-entry-" + id)?.contains(document.activeElement), async);
    host.status(approval, "waitingOnApproval");
    await menu(approval);
    await click(page.getByRole("menuitem", { name: "Review decision", exact: true }));
    await inbox.getByText("Waiting for a confirmed request from this session.").waitFor();
    assert.equal(await inbox.locator("#inbox-decisions button").count(), 0);
    host.request(approval, 940, "item/commandExecution/requestApproval", { command: "echo example", cwd: "/sandbox/command-cwd" });
    await inbox.locator("pre.command").getByText("echo example", { exact: true }).waitFor();
    assert(!(await path.evaluate(el => el.open)));
    await showPath(1, "جنوب/gallery");
    assert((await inbox.locator("#inbox-decisions").innerText()).includes("/sandbox/command-cwd"));
    await page.keyboard.press("Escape");
    assert.deepEqual(host.responses, []);
    await page.waitForFunction(id => document.getElementById("session-entry-" + id)?.contains(document.activeElement), approval);
    assert(await entry(input).isVisible());
  } finally {
    await page.close();
  }
}

async function enlargedApproval(browser) {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, hasTouch: true, isMobile: true });
  const host = sample();
  const owner = ids[1];
  const card = page.locator("#inbox-decisions .approval-request");
  async function assertReadable() {
    const geometry = await card.evaluate(form => {
      const pane = form.closest("#inbox-detail"), heading = form.querySelector("h3");
      const range = new Range();
      range.selectNodeContents(heading);
      const lines = [...range.getClientRects()].filter(line => line.width);
      const bounds = pane.getBoundingClientRect();
      return {
        lines: new Set(lines.map(line => Math.round(line.top))).size,
        contained: lines.every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1),
        overflow: pane.scrollWidth - pane.clientWidth,
      };
    });
    assert(geometry.lines <= 2 && geometry.contained, "The complete enlarged approval heading fits in two lines");
    assert(geometry.overflow <= 1, "Approval evidence fits inside the decision pane");
  }
  try {
    await host.setup(page);
    await page.goto(origin + "/#token=fixture");
    await page.locator("#session-entry-" + owner).waitFor();
    await page.addStyleTag({ content: "#inbox-detail { --other-font-size: 24px; }" });
    host.status(owner, "waitingOnApproval");
    await page.locator("#session-entry-" + owner + " .row-more").tap();
    await page.getByRole("menuitem", { name: "Review decision", exact: true }).tap();
    await page.locator("#inbox-status").getByText("Waiting for a confirmed request from this session.").waitFor();
    host.request(owner, 955, "item/commandExecution/requestApproval", { kind: "humanCommand", command: "wc -l inventory.csv", cwd: "/samples" });
    await card.locator("pre.command").getByText("wc -l inventory.csv", { exact: true }).waitFor();
    await assertReadable();
    await page.evaluate(() => { document.documentElement.dir = "rtl"; });
    const readonly = "/permissions/confirmed/" + "long-directory-".repeat(5) + "inventory/品目.csv";
    host.request(owner, 956, "item/permissions/requestApproval", { permissions: { fileSystem: { read: [readonly] } } });
    const choices = page.locator("#inbox-choice");
    await choices.selectOption(JSON.stringify(["request", 956]));
    await card.locator("dd").getByText(readonly, { exact: true }).waitFor();
    await assertReadable();
    assert.deepEqual(host.responses, []);
  } finally { await page.close(); }
}

async function check(browser, width) {
  const host = sample("aurora", "dark", true);
  const [q, a, other, async, failed] = ids;
  const ctx = await browser.newContext({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
    timezoneId: "UTC",
    locale: "en-US",
  });
  const observer = await browser.newContext();
  try {
    await host.setup(ctx);
    await host.setup(observer);
    const p = await ctx.newPage(),
      second = await observer.newPage();
    p.setDefaultTimeout(4500);
    await p.clock.install({ time: new Date("2027-01-01T23:59:40Z") });
    second.setDefaultTimeout(4500);
    await p.goto(origin + "/#token=sample");
    await second.goto(`${origin}/?thread=${a}#token=sample`);
    const row = (id) => p.locator(`.session-row[data-thread-id="${id}"]`);
    await row(q).waitFor();
    await second
      .locator("#conversation-title")
      .getByText("Approve the report check")
      .waitFor();
    host.status(q, "waitingOnUserInput");
    host.status(a, "waitingOnApproval");
    assert(!(await p.locator("#decision-inbox").isVisible()));
    assert(!(await p.locator("#open-decision-inbox").isVisible()));
    await p.locator("[data-filter=attention]").click();
    await p
      .getByRole("button", { name: "Decision inbox", exact: true })
      .click();
    const box = p.getByRole("dialog", { name: "Decision inbox", exact: true });
    const picker = box.getByRole("combobox", { name: "Pending decisions" });
    const pick = (id) => box.locator(`[data-inbox-thread="${id}"]`);
    await box.waitFor();
    await pick(a).waitFor();
    await pick(failed).waitFor();
    await box.getByRole("heading", { name: /^Errors/ }).waitFor();
    const choose = async (id) => {
      if (width < 600 && (await box.locator("#inbox-back").isVisible()))
        await box.locator("#inbox-back").click();
      await pick(id).click();
    };
    await choose(a);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const requested = new Date("2027-01-01T11:23:45Z");
    assert.equal(await pick(a).locator("time").count(), 0);
    host.request(a, 801, "item/commandExecution/requestApproval", {
      startedAtMs: requested.getTime(),
      kind: "humanCommand",
      command: "wc -l sample.csv",
      availableDecisions: ["accept", "decline"],
    });
    const allow = box.getByRole("button", { name: "Allow once" });
    await allow.waitFor();
    const status = box.locator("#inbox-status");
    await status.getByText(/Requested.*11:23/).waitFor();
    assert.doesNotMatch(await status.textContent(), /Jan/);
    await p.clock.fastForward(30_000);
    await status.getByText(/Requested.*Jan 1.*11:23/).waitFor();
    assert.equal(await pick(a).locator("time").getAttribute("datetime"), requested.toISOString());
    assert.match(await pick(a).locator("time").textContent(), /Jan 1.*11:23.*Earliest known/);
    if (width >= 600)
      assert.match(await p.locator(`.session-row[data-thread-id="${a}"] .decision-time`).textContent(), /Jan 1/);
    assert.equal(await pick(q).locator("time").count(), 0);
    assert(!(await picker.isVisible()), "one pending request needs no picker");
    assert.equal(
      await box.locator("pre.command").textContent(),
      "wc -l sample.csv",
    );
    await allow.evaluate((button) => (window.oldButton = button));
    await second
      .locator("#requests")
      .getByRole("button", { name: "Deny", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    assert(!(await allow.isVisible()));
    await p.evaluate(() => window.oldButton.click());
    await p.waitForTimeout(25);
    assert.deepEqual(host.responses, [
      { threadId: a, response: { decision: "decline" } },
    ]);
    assert.equal(
      await box.locator("#inbox-owner").textContent(),
      "Approve the report check",
    );
    await choose(q);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const reportQuestions = {
      questions: [
        {
          id: "format",
          header: "Format",
          question: "Choose the layout?",
          options: [
            { label: "CSV", description: "Rows with headers" },
            { label: "JSON", description: "Objects" },
          ],
          isOther: true,
        },
        { id: "note", question: "What should the report cover?", options: [] },
      ],
    };
    const ask = () =>
      host.request(q, 802, "item/tool/requestUserInput", reportQuestions);
    ask();
    const form = box.getByRole("form", { name: "Question", exact: true });
    await form.getByText("Question", { exact: true }).waitFor();
    assert.equal(await box.locator("#inbox-status").textContent(), "");
    assert.equal(await pick(q).locator("time").count(), 0);
    await form
      .getByRole("group", { name: "Choose the layout?", exact: true })
      .getByText("Your answer", { exact: true })
      .waitFor();
    await form
      .getByRole("textbox", { name: "Your own answer" })
      .fill("Spreadsheet");
    await form.getByRole("radio", { name: /CSV/ }).check();
    await form.getByRole("button", { name: "Next", exact: true }).click();
    await form.getByRole("textbox").fill("The weekly totals");
    if (width < 600) await box.locator("#inbox-back").click();
    const oldCard = await pick(failed).evaluate((button) => {
      button.click();
      return document.querySelector("#inbox-decisions form") !== null;
    });
    assert.equal(
      oldCard,
      false,
      "Switching owners must remove the previous owner's answers immediately",
    );
    await box.getByText("This session reported an error.").waitFor();
    await choose(q);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    ask();
    await form.waitFor();
    assert.equal(await form.locator(".question-position").textContent(), "2/2");
    assert.equal(
      await form.getByRole("textbox").inputValue(),
      "The weekly totals",
    );
    await form.getByRole("button", { name: "Back", exact: true }).click();
    assert(await form.getByRole("radio", { name: /CSV/ }).isChecked());
    assert.equal(
      await form.getByRole("textbox", { name: "Your own answer" }).inputValue(),
      "Spreadsheet",
    );
    await form.getByRole("button", { name: "Next", exact: true }).click();
    await form
      .getByRole("button", { name: "Submit answers", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    assert.equal(
      await box.locator("#inbox-owner").textContent(),
      "Choose a report format",
    );
    assert.deepEqual(host.responses.at(-1), {
      threadId: q,
      response: {
        answers: {
          format: { answers: ["CSV"] },
          note: { answers: ["The weekly totals"] },
        },
      },
    });
    await box
      .getByRole("button", { name: "Next decision", exact: true })
      .click();
    await form
      .getByRole("group", {
        name: "Which regions should the report include?",
        exact: true,
      })
      .waitFor();
    await form.getByRole("radio", { name: /Both regions/ }).check();
    await picker.waitFor();
    const bounds = await picker.boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width);
    if (width < 600) assert(bounds.height >= 44);
    const prompts = await picker.locator("option").allTextContents();
    const period = prompts.find((label) => label.includes("Which period"));
    const regions = prompts.find((label) => label.includes("Which regions"));
    assert(period && regions);
    await picker.selectOption({ label: period });
    await form.getByRole("radio", { name: "Month", exact: true }).check();
    await choose(async);
    assert(
      await form.getByRole("radio", { name: "Month", exact: true }).isChecked(),
    );
    await picker.selectOption({ label: regions });
    assert(await form.getByRole("radio", { name: /Both regions/ }).isChecked());
    assert.equal(host.responses.length, 2);
    await form
      .getByRole("button", { name: "Submit answer", exact: true })
      .click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    await box
      .getByRole("button", { name: "Next decision", exact: true })
      .click();
    await form
      .getByRole("group", {
        name: "Which period should it cover?",
        exact: true,
      })
      .waitFor();
    assert(
      await form.getByRole("radio", { name: "Month", exact: true }).isChecked(),
    );
    host.status(q, "waitingOnUserInput");
    await choose(q);
    const protectedQuestions = {
      questions: [
        { id: "private", question: "Enter the private answer", isSecret: true },
        { id: "note", question: "What is the public note?" },
      ],
    };
    const replay = async (questions) => {
      await box
        .getByText("Waiting for a confirmed request from this session.")
        .waitFor();
      host.request(q, 803, "item/tool/requestUserInput", questions);
      await form.waitFor();
    };
    await replay(protectedQuestions);
    await form.locator('input[type="password"]').fill("test entry");
    await form.getByRole("button", { name: "Next", exact: true }).click();
    await form.getByRole("textbox").fill("Keep this note");
    await choose(failed);
    await choose(q);
    await replay(protectedQuestions);
    assert.equal(await form.locator('input[type="password"]').inputValue(), "");
    assert(
      await form
        .getByRole("button", { name: "Next", exact: true })
        .isDisabled(),
    );
    await form.locator('input[type="password"]').fill("new entry");
    await form.getByRole("button", { name: "Next", exact: true }).click();
    assert.equal(
      await form.getByRole("textbox").inputValue(),
      "Keep this note",
    );
    await choose(failed);
    await choose(q);
    await replay({
      questions: [
        { id: "note", question: "Which folder should hold the report?" },
      ],
    });
    assert.equal(await form.getByRole("textbox").inputValue(), "");
    assert(
      await form
        .getByRole("button", { name: "Submit answer", exact: true })
        .isDisabled(),
    );
    assert.equal(host.responses.length, 2);
    host.status(a, "waitingOnApproval");
    await choose(a);
    await box
      .getByText("Waiting for a confirmed request from this session.")
      .waitFor();
    const requestApproval = (id, command) =>
      host.request(a, id, "item/commandExecution/requestApproval", {
        kind: "humanCommand",
        command,
        availableDecisions: ["accept", "decline"],
      });
    requestApproval(804, "wc -l report.csv");
    await allow.waitFor();
    await allow.evaluate((button) => {
      window.previousApproval = button;
    });
    requestApproval(805, "head -5 report.csv");
    await picker.waitFor();
    const command = "head -5 report.csv";
    const approvalLabels = await picker.locator("option").allTextContents();
    await picker.selectOption({
      label: approvalLabels.find((text) => text.includes(command)),
    });
    assert.equal(await box.locator("pre.command").textContent(), command);
    await picker.focus();
    const longCommand = `wc -l reports/${"weekly-".repeat(20)}summary.csv`;
    requestApproval(806, longCommand);
    await picker
      .locator("option")
      .filter({ hasText: longCommand })
      .waitFor({ state: "attached" });
    assert.equal(
      await picker.evaluate((el) => document.activeElement === el),
      true,
    );
    assert.equal(await box.locator("pre.command").textContent(), command);
    assert(
      await picker.evaluate(
        (el) =>
          el.closest("#inbox-detail").scrollWidth <=
          el.closest("#inbox-detail").clientWidth,
      ),
    );
    await p.evaluate(() => window.previousApproval.click());
    assert.equal(
      host.responses.length,
      2,
      "inspecting another command sent a decision",
    );
    await box.getByRole("button", { name: "Deny", exact: true }).click();
    await box
      .getByText("This decision is no longer pending.", { exact: true })
      .waitFor();
    assert.equal(
      await picker.inputValue(),
      "",
      "an externally changing queue must not silently select the next approval",
    );
    assert.deepEqual(host.responses.at(-1), {
      threadId: a,
      response: { decision: "decline" },
    });
    const remaining = second.locator("#requests pre.command");
    await remaining.filter({ hasText: command }).waitFor({ state: "detached" });
    assert.deepEqual(await remaining.allTextContents(), [
      "wc -l report.csv",
      longCommand,
    ]);
    await choose(failed);
    await box.getByText("This session reported an error.").waitFor();
    assert.equal(await box.locator("#inbox-decisions button").count(), 0);
    assert.equal(new URL(p.url()).searchParams.get("thread"), null);
    await box.getByRole("button", { name: "Close", exact: true }).click();
    await box.waitFor({ state: "hidden" });
    await p.locator("#catalog-title").waitFor();
    await p.locator("#conversation").waitFor({ state: "hidden" });
  } finally {
    await ctx.close();
    await observer.close();
  }
}
(async () => {
  const b = process.argv.includes("--webkit")
    ? await webkit.launch()
    : await chromium.launch({
        executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      });
  try {
    await lazyInbox(b);
    await supersededQuestions(b);
    for (const w of [1280, 320]) {
      await check(b, w);
      await reviewFromCatalog(b, w);
      await focusAfterRemoval(b, w);
      await filterInbox(b, w);
      await inboxDirectories(b, w);
    }
    await enlargedApproval(b);
    if (!process.argv.includes("--webkit")) await heldInboxEntry(b);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
