// Run with Playwright installed. Native notifications arrive through the mocked WebSocket.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences, save } = require("./preferences.browser.cjs");
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const command = (id, cmd) => ({
  id,
  type: "commandExecution",
  command: cmd,
  cwd: "/project",
  status: "inProgress",
  aggregatedOutput: "",
});
const thought = (id, text) => ({
  id,
  type: "reasoning",
  summary: [text],
  content: [],
});
const user = (id, text) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text }],
});
function source(prefs) {
  const older = {
    id: "old",
    status: "completed",
    items: [command("one", "ls old")],
  };
  const turn = {
    id: "live",
    status: "inProgress",
    items: [
      command("single", "ls alone"),
      { id: "plan", type: "plan", text: "Review findings" },
      command("single-after-plan", "pwd"),
      user("question", "Work"),
      command("one-new", "scan files"),
      thought("r1", "First thought"),
      thought("r2", "Recent thought"),
    ],
  };
  const state = {};
  state.handle = (frame) => {
    if (prefs.handle(frame)) return true;
    const { id: rpc, method, params, peer } = frame;
    if (method !== "thread/resume") return false;
    const active = params.threadId === id;
    const thread = {
      id: params.threadId,
      name: active ? "Explorer" : "Another session",
      cwd: "/project",
      status: { type: active ? "active" : "idle" },
      canAcceptDirectInput: true,
    };
    const page = active
      ? [turn, older]
      : [
          {
            id: "alt",
            status: "completed",
            items: [command("alt1", "pwd"), command("alt2", "ls")],
          },
        ];
    state.peer = peer;
    peer.send(
      JSON.stringify({
        id: rpc,
        result: { thread, initialTurnsPage: { data: page, nextCursor: null } },
      }),
    );
    return true;
  };
  state.notify = (method, params, requestId) =>
    state.peer.send(
      JSON.stringify({
        id: requestId,
        method,
        params: { threadId: id, turnId: "live", ...params },
      }),
    );
  return state;
}
const groups = (page) => page.locator("#messages details.activity-group");
const summary = (group) => group.locator(":scope > summary.activity-summary");
async function openState(group, opened) {
  await group
    .locator("xpath=self::*[" + (opened ? "@open" : "not(@open)") + "]")
    .waitFor({ state: "attached" });
}
async function latest(group, text) {
  await group
    .locator(":scope > summary .activity-latest")
    .filter({ hasText: text })
    .waitFor({ state: "attached" });
}
async function breakdown(group, text) {
  const label = group.locator(":scope > summary .activity-count");
  await label.filter({ hasText: text }).waitFor();
  assert.equal(await label.textContent(), text);
}
async function bodyIds(group) {
  return group
    .locator(":scope > .activity-items > [data-item-id]")
    .evaluateAll((nodes) => nodes.map((x) => x.dataset.itemId));
}
async function verify(browser, width, touch) {
  const context = await browser.newContext({
    viewport: { width, height: 760 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage(),
      prefs = mockPreferences(),
      sourceData = source(prefs),
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await fixture([id, other], sourceData.handle)(page);
    await page.goto(origin + "/#token=test");
    await page.locator(`[data-thread-id="${id}"]`).click();
    const first = groups(page).first();
    await first.waitFor();
    await openState(first, true);
    assert.equal(await groups(page).count(), 1);
    await breakdown(first, "1 command, 1 reasoning update");
    assert.deepEqual(await bodyIds(first), ["one-new", "r1"]);
    const glyphs = await first.locator(".tool > summary").evaluateAll(summaries => {
      const symbol = style => {
        const id = style.maskImage.match(/#([\w-]+)/)?.[1];
        return document.getElementById(id)?.firstElementChild.getAttribute("href");
      };
      return summaries.flatMap(summary => [
        symbol(getComputedStyle(summary.querySelector(".tool-glyph[aria-hidden=true]"), "::before")),
        symbol(getComputedStyle(summary, "::after")),
      ]);
    });
    assert.deepEqual(glyphs, ["#terminal", "#chevron", "#thought", "#chevron"]);
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    const printed = first.locator(".tool > summary > svg[aria-hidden=true] use");
    assert.deepEqual(await printed.evaluateAll(nodes => nodes.map(node => node.getAttribute("href"))), glyphs);
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    assert.equal(await printed.count(), 0);
    for (const single of [
      "one",
      "single",
      "plan",
      "single-after-plan",
      "question",
    ])
      assert.equal(
        await page.locator(`#messages > [data-item-id="${single}"]`).count(),
        1,
      );
    const toggle = summary(first);
    if (!(await first.evaluate((x) => x.open))) await toggle.click();
    const reasoning = first.locator('details[data-item-id="r1"]');
    await reasoning.locator("summary").click();
    await reasoning.getByText("First thought", { exact: true }).waitFor();
    await reasoning.locator("summary").focus();
    sourceData.notify("item/reasoning/summaryTextDelta", {
      itemId: "r2",
      summaryIndex: 0,
      delta: " revised",
    });
    await latest(first, /Recent thought revised/);
    await reasoning
      .locator(".tool-content")
      .getByText("Recent thought revised", { exact: true })
      .waitFor();
    assert(
      await reasoning
        .locator("summary")
        .evaluate((x) => x === document.activeElement),
    );
    await toggle.click();
    await openState(first, false);
    assert(await first.locator(".activity-latest").isVisible());
    sourceData.notify("item/started", {
      item: command("next", "parallel task"),
    });
    await breakdown(first, "2 commands, 1 reasoning update");
    await latest(first, /parallel task/);
    await openState(first, false);
    sourceData.notify("item/commandExecution/outputDelta", {
      itemId: "one-new",
      delta: "first output\nmost recent scan result\n",
    });
    await latest(first, /most recent scan result/);
    await latest(first, /scan files/);
    sourceData.notify("item/commandExecution/outputDelta", {
      itemId: "one-new",
      delta: "different last output\n\n",
    });
    await latest(first, /different last output/);
    assert(
      !/most recent scan result/.test(
        await first.locator(".activity-latest").textContent(),
      ),
    );
    assert.deepEqual(await bodyIds(first), ["one-new", "r1", "next"]);
    await openState(first, false);
    sourceData.notify("item/started", {
      item: { id: "out", type: "agentMessage", text: "Observation" },
    });
    sourceData.notify("item/started", { item: command("second", "prepare") });
    const singleton = page.locator(
      '#messages > details[data-item-id="second"]',
    );
    const innerNode = await singleton.elementHandle();
    await singleton.locator("summary").focus();
    await page.keyboard.press("Enter");
    assert(!(await singleton.evaluate((el) => el.open)));
    await page.keyboard.press("Enter");
    assert(await singleton.evaluate((el) => el.open));
    sourceData.notify("turn/diff/updated", {
      diff: "diff --git a/lib/marked.js b/lib/marked.js\n--- a/lib/marked.js\n+++ b/lib/marked.js\n@@ -1 +1 @@\n-old\n+new\n",
    });
    const second = groups(page).nth(1);
    await second.waitFor();
    await breakdown(second, "1 command, 1 diff");
    await latest(second, /marked\.js/);
    await openState(second, true);
    assert(
      await second.evaluate(
        (outer, inner) => outer.contains(inner) && inner.open,
        innerNode,
      ),
    );
    const focusAfterPromotion = await second.evaluate((outer) => {
      const focus = document.activeElement;
      return focus === outer.firstElementChild
        ? "group"
        : focus === outer.querySelector('[data-item-id="second"] summary')
          ? "original summary"
          : focus.tagName;
    });
    assert.equal(
      focusAfterPromotion,
      "original summary",
      `promoted singleton focus at ${width}px (touch ${touch})`,
    );
    await innerNode.dispose();
    assert.equal(
      await page.locator('#messages > [data-item-id="out"]').count(),
      1,
    );
    const deviceSetting =
      width <= 760 || touch ? "mobileActivityGroups" : "desktopActivityGroups";
    if (deviceSetting === "desktopActivityGroups")
      await save(page, { desktopActivityGroups: "collapsed" });
    await save(page, { [deviceSetting]: "expanded" });
    await openState(second, true);
    await openState(first, false);
    await toggle.click();
    await openState(first, true);
    assert(await reasoning.evaluate((x) => x.open));
    await save(page, { [deviceSetting]: "collapsed" });
    await openState(second, true);
    await openState(first, true);
    await second.getByRole("link", { name: "Full diff", exact: true }).click();
    const diff = page.getByRole("dialog", { name: "Session diff" });
    await diff
      .getByRole("heading", { name: "lib/marked.js", exact: true })
      .waitFor();
    await diff.getByRole("button", { name: "Close", exact: true }).click();
    await diff.waitFor({ state: "hidden" });
    sourceData.notify(
      "item/tool/requestUserInput",
      {
        questions: [
          {
            id: "confirm",
            header: "Confirm",
            question: "Choose an answer",
            options: [
              { label: "Yes", description: "Continue" },
              { label: "No", description: "Stop" },
            ],
          },
        ],
      },
      9001,
    );
    await page.locator("#requests form").waitFor();
    assert.equal(await page.locator(".activity-items form").count(), 0);
    assert.equal(await groups(page).count(), 2);
    await page.locator("#back").click();
    await page.locator(`[data-thread-id="${other}"]`).click();
    await groups(page).first().waitFor();
    await openState(groups(page).first(), false);
    assert.deepEqual(await bodyIds(groups(page).first()), ["alt1", "alt2"]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
async function initiallyFolded(browser) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  try {
    const prefs = mockPreferences();
    prefs.replaceOnDisk({ ...prefs.current, desktopActivityGroups: "collapsed", desktopKeepCurrentGroupCollapsed: true });
    const live = source(prefs);
    await fixture([id, other], live.handle)(page);
    await page.goto(origin + "/?thread=" + id + "#token=test");
    const group = groups(page).first();
    async function hiddenBody(itemId) {
      await openState(group, false);
      const row = group.locator(`details.tool[open][data-item-id="${itemId}"]`);
      await row.waitFor({ state: "attached" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await row.locator(".tool-content").count(), 0, "a folded group must defer its live tool body");
      return row;
    }
    const active = await hiddenBody("one-new");
    live.notify("item/commandExecution/outputDelta", { itemId: "one-new", delta: "First line\nLast line" });
    await latest(group, /Last line/);
    assert.deepEqual(await bodyIds(group), ["one-new", "r1"]);
    const firstOutput = active.evaluate(tool => new Promise(resolve => {
      function sample() {
        if (tool.closest(".activity-group").open) resolve(tool.querySelector(".command-output")?.textContent);
        else requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    }));
    await summary(group).click();
    assert.equal(await firstOutput, "First line\nLast line", "the first expanded frame shows the latest output");
    const output = active.locator(".command-output");
    await output.waitFor();
    assert.equal(await output.textContent(), "First line\nLast line");
    await summary(group).click();
    live.notify("item/started", { item: {
      id: "lookup", type: "mcpToolCall", server: "fixture", tool: "lookup",
      status: "inProgress", arguments: { path: "report.md" },
    } });
    const call = await hiddenBody("lookup");
    await summary(group).click();
    await call.locator(".tool-content").getByText(/report\.md/).waitFor();
  } finally {
    await page.close();
  }
}
async function currentGroupPreferences(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 810 } });
  try {
    const prefs = mockPreferences();
    const live = source(prefs);
    const page = await context.newPage();
    await fixture([id, other], live.handle)(page);
    await page.goto(origin + "/?thread=" + id + "#token=test");
    const group = groups(page).first();
    await openState(group, true);
    const dialog = page.getByRole("dialog", { name: "Preferences", exact: true });
    const section = dialog.getByRole("group", { name: "Activity groups", exact: true });
    const device = (name) => section.getByRole("group", { name, exact: true });
    const keep = (name) => device(name).getByRole("checkbox", {
      name: "Keep the current group collapsed", exact: true,
    });
    async function settings() {
      await page.getByRole("button", { name: "Preferences", exact: true }).click();
      await dialog.waitFor();
    }
    await settings();
    assert(await keep("Desktop").isHidden());
    assert(!(await keep("Mobile").isChecked()));
    await keep("Mobile").check();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(prefs.updates, []);

    await settings();
    assert(!(await keep("Mobile").isChecked()));
    await device("Desktop").getByRole("radio", { name: "Collapsed", exact: true }).check();
    await keep("Mobile").check();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await openState(group, true);
    await page.setViewportSize({ width: 390, height: 810 });
    await openState(group, false);
    const prompt = page.locator('#messages > [data-item-id="question"]');
    const withinHistory = () => prompt.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      const view = document.querySelector("#history").getBoundingClientRect();
      return bounds.top >= view.top - 1 && bounds.bottom <= view.bottom + 1;
    });
    await prompt.scrollIntoViewIfNeeded();
    live.notify("item/commandExecution/outputDelta", {
      itemId: "one-new", delta: "Still scanning\n".repeat(80),
    });
    await latest(group, /Still scanning/);
    await openState(group, false);
    assert(await withinHistory());
    await page.setViewportSize({ width: 1280, height: 810 });
    await openState(group, true);
    await page.setViewportSize({ width: 390, height: 810 });
    await openState(group, false);

    await page.reload();
    await openState(group, false);
    await settings();
    await device("Mobile").getByRole("radio", { name: "Expanded", exact: true }).check();
    assert(await keep("Mobile").isHidden());
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await openState(group, true);
    await settings();
    await device("Mobile").getByRole("radio", { name: "Collapsed", exact: true }).check();
    assert(await keep("Mobile").isChecked());
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await openState(group, false);
    await summary(group).click();
    live.notify("item/started", { item: command("next", "second scan") });
    await latest(group, /second scan/);
    await openState(group, true);
    await summary(group).click();
    live.notify("item/commandExecution/outputDelta", { itemId: "next", delta: "progress" });
    await latest(group, /progress/);
    await openState(group, false);
  } finally {
    await context.close();
  }
}

async function independent(browser) {
  const desktop = await browser.newContext({
      viewport: { width: 1280, height: 840 },
    }),
    mobile = await browser.newContext({
      viewport: { width: 320, height: 710 },
      isMobile: true,
      hasTouch: true,
    });
  const prefs = mockPreferences();
  // Exercise the existing global preferences format returned by older bridges.
  prefs.replaceOnDisk({
    colorScheme: "system",
    palette: "github",
    activityGroups: "auto",
  });
  try {
    const visit = async (context) => {
      const page = await context.newPage();
      await fixture([id, other], source(prefs).handle)(page);
      await page.goto(`${origin}/?thread=${other}#token=test`);
      await groups(page).first().waitFor();
      return page;
    };
    const d = await visit(desktop),
      m = await visit(mobile);
    const dg = groups(d).first(),
      mg = groups(m).first();
    await openState(dg, true);
    await openState(mg, false);
    await save(d, { mobileActivityGroups: "expanded" });
    await openState(mg, true);
    await openState(dg, true);
    await save(m, { desktopActivityGroups: "collapsed" });
    await openState(dg, false);
    await openState(mg, true);
    await d.setViewportSize({ width: 760, height: 710 });
    await openState(dg, true);
    await d.setViewportSize({ width: 761, height: 710 });
    await openState(dg, false);
    await m.setViewportSize({ width: 990, height: 710 });
    await openState(mg, true);
    await summary(dg).click();
    await openState(dg, true);
    await save(m, { mobileActivityGroups: "collapsed" });
    await openState(mg, false);
    await openState(dg, true);
    assert.deepEqual(prefs.updates, [
      { mobileActivityGroups: "expanded" },
      { desktopActivityGroups: "collapsed" },
      { mobileActivityGroups: "collapsed" },
    ]);
  } finally {
    await desktop.close();
    await mobile.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {},
    );
    try {
      await initiallyFolded(b);
      await currentGroupPreferences(b);
      await independent(b);
      for (const [width, touch] of [
        [1280, false],
        [390, false],
        [320, true],
        [990, true],
      ])
        await verify(b, width, touch);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
