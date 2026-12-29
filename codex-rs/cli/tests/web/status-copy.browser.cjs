const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { open, source } = require("./account-usage.browser.cjs");

async function copyBeforePaint(page, field, update, mobile, shortcut = "Enter") {
  await field.focus();
  const box = await field.boundingBox();
  await page.evaluate(
    () =>
      new Promise((ready) =>
        requestAnimationFrame(() => {
          const schedule = window.requestAnimationFrame.bind(window);
          const frames = [];
          window.requestAnimationFrame = (callback) => frames.push(callback);
          window.hasStatusFrame = () => frames.length > 0;
          window.releaseStatusFrames = () => {
            window.requestAnimationFrame = schedule;
            frames.forEach(schedule);
          };
          ready();
        }),
      ),
  );
  update();
  await page.waitForFunction(() => window.hasStatusFrame(), null, {
    polling: 10,
  });
  if (mobile)
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  else await page.keyboard.press(shortcut);
  await page.evaluate(() => window.releaseStatusFrames());
}

async function runtimeBuildDetails(browser, mobile) {
  const daemonCommit = "a".repeat(40), webCommit = "b".repeat(40);
  let response = {
    userAgent: "sdk/4.2.1 editor/0.141.0-alpha.2 (fixture)",
    serverVersion: "0.141.0-alpha.2+stamped",
    buildCommit: daemonCommit,
    webServerVersion: "0.142.0+fixture.3",
    webServerBuildCommit: webCommit,
  };
  const host = source(undefined, {}, () => response);
  const { ctx, page } = await open(browser, mobile ? 320 : 1360, "session", host);
  try {
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text) => {
        if (window.delayBuildCopy)
          await new Promise((_, reject) => { window.rejectBuildCopy = reject; });
        if (window.denyBuildCopy) throw Error("Denied");
        window.buildCopied = text;
      } },
    }));
    const dlg = page.getByRole("dialog", { name: "Session status" });
    async function openDetails() {
      if (!await dlg.isVisible()) {
        await page.locator("#message").fill("/status");
        await page.locator("#message").press("Enter");
      }
      const details = dlg.getByRole("tab", { name: "Details" });
      if (await details.getAttribute("aria-selected") !== "true") await details.click();
    }
    const field = (label) => dlg.getByRole("button", { name: "Copy " + label, exact: true });
    const copied = async (label, expected) => {
      await field(label).click();
      assert.equal(await page.evaluate(() => window.buildCopied), expected);
    };
    await openDetails();
    await copied("Connected daemon build", "0.141.0-alpha.2+stamped · " + daemonCommit);
    await copied("Web server build", "0.142.0+fixture.3 · " + webCommit);
    await field("report").click();
    const text = await page.evaluate(() => window.buildCopied);
    assert(text.includes("Connected daemon build: 0.141.0-alpha.2+stamped · " + daemonCommit));
    assert(text.includes("Web server build: 0.142.0+fixture.3 · " + webCommit));
    assert.equal(await dlg.evaluate(n => n.scrollWidth - n.clientWidth), 0);
    await page.evaluate(() => { window.denyBuildCopy = true; });
    await field("Connected daemon build").click();
    const manual = dlg.getByRole("textbox", { name: "Connected daemon build to copy" });
    assert((await manual.inputValue()).includes(daemonCommit));
    response = { userAgent: "editor/0.172.0 (fixture)", buildCommit: "development checkout" };
    host.clearConnection();
    await manual.waitFor({ state: "detached" });
    await page.waitForFunction(() =>
      document.querySelector("#workspace[data-connected]") &&
      !document.querySelector("#status-panel")?.textContent.includes("0.142.0"));
    await openDetails();
    await page.evaluate(() => { window.denyBuildCopy = false; });
    await copied("Connected daemon build", "0.172.0");
    assert.equal(await field("Web server build").count(), 0);
    await page.evaluate(() => { window.delayBuildCopy = true; });
    await field("report").click();
    await page.waitForFunction(() => typeof window.rejectBuildCopy === "function");
    response = { userAgent: "acme/editor/0.175.0 (fixture)" };
    host.clearConnection();
    await page.waitForFunction(() => !document.querySelector("#workspace[data-connected]"));
    await page.evaluate(async () => {
      window.rejectBuildCopy(Error("Denied"));
      window.delayBuildCopy = false;
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await dlg.getByRole("textbox").count(), 0);
    await page.waitForFunction(() => document.querySelector("#workspace[data-connected]"));
    await openDetails();
    await copied("Connected daemon build", "0.175.0");

    // Earlier daemons cannot verify the account for a saved link.
    response = { userAgent: "acme/editor/0.130.0 (fixture)" };
    host.clearConnection();
    await page.getByText("This daemon cannot verify the saved session’s account.", { exact: true }).waitFor();
    assert.equal(await dlg.isVisible(), false);
  } finally {
    await ctx.close();
  }
}

async function staleManualCopy(browser) {
  const host = source();
  const { ctx, page } = await open(browser, 1360, "session", host);
  try {
    const native = browser.browserType().name() === "chromium";
    if (native) await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(async (useNative) => {
      const clipboard = navigator.clipboard;
      if (useNative) await clipboard.writeText("Previous copy");
      window.readClipboard = () => clipboard.readText();
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async () => { throw Error("Denied"); } },
      });
      document.addEventListener("copy", (event) => { window.nativeStatusCopy = event; }, true);
    }, native);
    await page.locator("#session-runtime").click();
    const dlg = page.getByRole("dialog", { name: "Session status" });
    await dlg.getByRole("button", { name: "Copy report" }).click();
    const manual = dlg.getByRole("textbox", { name: "Report to copy" });
    const snapshot = await manual.inputValue();
    await copyBeforePaint(page, manual, () => host.changeAccount(), false, "Control+c");
    assert(await page.evaluate(() => window.nativeStatusCopy?.defaultPrevented));
    if (native) assert.notEqual(await page.evaluate(() => window.readClipboard()), snapshot);
    await dlg.waitFor({ state: "hidden" });
  } finally {
    await ctx.close();
  }
}

async function check(browser, mobile) {
  const named = {
    limitId: "model-quota",
    limitName: "Example model",
    primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: 1780030800 },
    secondary: {
      usedPercent: 100,
      windowDurationMins: 10080,
      resetsAt: 1780632000,
    },
  };
  const host = source(
    mobile ? { limitId: "codex", primary: null, secondary: null } : undefined,
    { [named.limitId]: named },
  );
  const { ctx, page } = await open(
    browser,
    mobile ? 320 : 1360,
    "session",
    host,
  );
  try {
    if (mobile)
      assert.equal(await page.locator("#account-usage").isVisible(), false);
    else
      await expect(page.locator("#account-usage")).toHaveAccessibleName(
        "Codex usage, 5-hour limit 77% left, Weekly limit 38% left",
      );
    if (!mobile) {
      await page
        .getByRole("button", { name: "Preferences", exact: true })
        .click();
      const prefs = page.getByRole("dialog", {
        name: "Preferences",
        exact: true,
      });
      const headerPrefs = prefs.locator("#header-preferences");
      if (!(await headerPrefs.evaluate((el) => el.open)))
        await headerPrefs.locator("summary").click();
      await prefs
        .getByRole("checkbox", { name: "Desktop: Weekly limit", exact: true })
        .setChecked(false);
      await prefs.getByRole("button", { name: "Save", exact: true }).click();
      await page.locator("#usage-weekly").waitFor({ state: "hidden" });
    }
    const realClipboard =
      !mobile && browser.browserType().name() === "chromium";
    if (realClipboard)
      await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate((useNative) => {
      const clipboard = navigator.clipboard;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (window.holdCopy)
              await new Promise((_, reject) => {
                window.denyHeldCopy = () => reject(Error("Denied"));
              });
            if (window.denyCopy) throw Error("Denied");
            if (useNative) await clipboard.writeText(text);
            else window.lastCopy = text;
          },
          readText: () => (useNative ? clipboard.readText() : window.lastCopy),
        },
      });
    }, realClipboard);
    const dlg = page.getByRole("dialog", { name: "Session status" });
    const copyField = (label) =>
      dlg.getByRole("button", { name: `Copy ${label}`, exact: true });
    const click = (node) => (mobile ? node.tap() : node.click());
    const lastCopy = () => page.evaluate(() => navigator.clipboard.readText());
    const values = () =>
      dlg
        .locator("dl dt")
        .evaluateAll((nodes) =>
          Object.fromEntries(
            nodes.map((n) => [n.textContent, n.nextElementSibling.textContent]),
          ),
        );
    const report = dlg.getByRole("button", { name: "Copy report" }),
      details = dlg.getByRole("tab", { name: "Details" }),
      overview = dlg.getByRole("tab", { name: "Overview" });
    if (mobile) {
      await page.locator("#message").fill("/status");
      await page.locator("#message").press("Enter");
    } else {
      await page.locator("#session-runtime").focus();
      await page.keyboard.press("Enter");
    }
    await dlg.waitFor();
    assert.equal(await overview.getAttribute("aria-selected"), "true");
    const namedFiveHour = dlg.getByRole("button", {
      name: /^Copy Example model · 5-hour limit$/i,
    });
    const namedWeek = dlg.getByRole("button", {
      name: /^Copy Example model · weekly limit$/i,
    });
    await click(namedFiveHour);
    const namedBefore = await lastCopy();
    assert.equal(namedBefore, "12% remaining · Resets May 29, 5:00 AM UTC");
    await click(namedWeek);
    assert.equal(await lastCopy(), "0% remaining · Resets Jun 5, 4:00 AM UTC");
    await copyBeforePaint(
      page,
      namedFiveHour,
      () => host.push({ limitId: named.limitId, primary: { usedPercent: 91 } }),
      mobile,
    );
    assert.equal(await lastCopy(), namedBefore.replace(/^12%/, "9%"));
    if (mobile) {
      assert.equal(await copyField("Account 5-hour limit").count(), 0);
      assert.equal(await copyField("Account weekly limit").count(), 0);
    } else {
      await copyField("Account 5-hour limit").focus();
      await page.keyboard.press("Enter");
      assert.match(await lastCopy(), /^77% remaining · Resets /);
      host.push({
        limitId: "codex",
        primary: {
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: 1780027200,
        },
      });
      await dlg
        .locator("dd")
        .filter({
          has: page.getByRole("button", {
            name: "Copy Account 5-hour limit",
            exact: true,
          }),
          hasText: /^0% remaining · Resets /,
        })
        .waitFor();
      assert(
        await copyField("Account 5-hour limit").evaluate(
          (n) => document.activeElement === n,
        ),
      );
      await page.keyboard.press("Enter");
      assert.match(await lastCopy(), /^0% remaining · Resets /);
    }
    const first = await values();
    assert.equal(first["Tokens in context"], "18,000");
    if (!mobile)
      assert.match(first["Account weekly limit"], /^38% remaining · Resets /);
    if (mobile) await click(details);
    else {
      await overview.focus();
      await page.keyboard.press("ArrowRight");
    }
    assert.equal(await details.getAttribute("aria-selected"), "true");
    assert.equal(
      await dlg.getByRole("tabpanel").getAttribute("aria-labelledby"),
      await details.getAttribute("id"),
    );
    const second = await values();
    assert.equal(
      second["Permissions"],
      await page
        .locator("#session-permissions")
        .evaluate((select) => select.selectedOptions[0].textContent),
    );

    assert.equal(second.Approval, "on-request");
    assert.equal(second.Sandbox, "readOnly");
    assert.equal(await copyField("Approval reviewer").count(), 0);
    await click(copyField("Thread ID"));
    assert.equal(await lastCopy(), second["Thread ID"]);
    await click(report);
    const expected = [
      "Session status",
      ...[
        ["Overview", first],
        ["Details", second],
      ].map(([name, rows]) =>
        [name, ...Object.entries(rows).map(([k, v]) => `${k}: ${v}`)].join(
          "\n",
        ),
      ),
    ].join("\n\n");
    const copied = await lastCopy();
    assert.equal(copied, expected);
    assert.match(
      copied,
      /^Example model · 5-hour limit: 9% remaining · Resets /im,
    );
    assert.match(
      copied,
      /^Example model · weekly limit: 0% remaining · Resets /im,
    );
    await page.evaluate(() => {
      window.denyCopy = true;
    });
    await click(copyField("Directory"));
    async function expectManual(label, value) {
      const field = dlg.getByRole("textbox", { name: label, exact: true });
      await field.waitFor({ timeout: 4000 });
      assert.equal(await field.inputValue(), value);
      assert(await field.evaluate((n) =>
        n.readOnly &&
        n === document.activeElement &&
        n.selectionStart === 0 &&
        n.selectionEnd === n.value.length,
      ));
      assert.equal(await dlg.evaluate((n) => n.scrollWidth - n.clientWidth), 0);
      assert.equal(await details.getAttribute("aria-selected"), "true");
    }
    await expectManual("Directory to copy", second.Directory);
    assert.equal(await lastCopy(), expected);
    if (realClipboard) {
      await page.keyboard.press("Control+c");
      await page.waitForFunction(async (directory) =>
        (await navigator.clipboard.readText()) === directory, second.Directory);
    }
    await click(report);
    await expectManual("Report to copy", expected);
    assert.equal(await lastCopy(), realClipboard ? second.Directory : expected);
    if (realClipboard) {
      await page.keyboard.press("Control+c");
      await page.waitForFunction(async (text) =>
        (await navigator.clipboard.readText()) === text, expected);
    }
    await click(overview);
    assert.equal(await dlg.getByRole("textbox").count(), 0);
    await click(details);
    await page.evaluate(() => { window.holdCopy = true; });
    await click(copyField("Directory"));
    await page.waitForFunction(() => typeof window.denyHeldCopy === "function");
    await click(overview);
    await page.evaluate(async () => {
      window.denyHeldCopy();
      window.holdCopy = false;
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await dlg.getByRole("textbox").count(), 0);
    await click(details);
    await page.evaluate(() => {
      window.denyCopy = false;
    });
    await click(copyField("Directory"));
    await dlg.getByRole("status").getByText("Directory copied").waitFor();
    assert.equal(await lastCopy(), second.Directory);
    const geometry = await copyField("Directory").evaluate((n) => {
      const b = n.getBoundingClientRect(),
        d = n.closest("dialog");
      return {
        w: b.width,
        h: b.height,
        overflow: d.scrollWidth - d.clientWidth,
      };
    });
    assert.equal(geometry.overflow, 0);
    if (mobile) assert(geometry.w >= 44 && geometry.h >= 44);
    if (mobile) await page.keyboard.press("Escape");
    else {
      await copyBeforePaint(page, report, () => host.changeAccount(), mobile);
      assert.equal(await lastCopy(), second.Directory);
    }
    await dlg.waitFor({ state: "hidden" });
  } finally {
    await ctx.close();
  }
  if (mobile) {
    const empty = await open(browser, 320, "session", source(null));
    try {
      await empty.page.locator("#message").fill("/status");
      await empty.page.locator("#message").press("Enter");
      const status = empty.page.getByRole("dialog", { name: "Session status" });
      await status.waitFor();
      assert.equal(
        await status.locator("dt").filter({ hasText: /limit/i }).count(),
        0,
      );
      assert.equal(
        await empty.page.locator("#account-usage").isVisible(),
        false,
      );
    } finally {
      await empty.ctx.close();
    }
  }
}
async function workspaceRoots(browser, mobile) {
  const ctx = await browser.newContext({ viewport: { width: mobile ? 320 : 1360, height: 800 }, isMobile: mobile, hasTouch: mobile });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  const [a, b] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const workspace = "/sample/工作 space", extra = "/sample/peer/" + "reports ".repeat(12) + "#review";
  const cwd = "/sample/cwd", other = "/sample/other", branch = "/sample/project-marker", grant = "/permissions-only";
  const selection = (id, path, roots) => ({ environmentId: id, cwd: path, runtimeWorkspaceRoots: roots });
  const sessions = [a, b].map((id) => ({ id, name: "Private sample", cwd, projectId: branch, updatedAt: 1, status: { type: "idle" }, historyMode: "paginated" }));
  const perms = { sandboxPolicy: { type: "workspaceWrite", writableRoots: [grant] } };
  let peer, held, block = false;
  const writes = [];
  const use = (node) => mobile ? node.tap() : node.click();
  async function openReport() {
    if (mobile && await page.locator('#session-runtime').isHidden()) await use(page.locator('#session-details-toggle'));
    await use(page.locator('#session-runtime'));
    await use(page.getByRole('tab', { name: 'Details', exact: true }));
  }
  const rootRows = () => page.locator('#status-panel').evaluate((panel) =>
    [...panel.querySelectorAll('dt')].filter(n => n.textContent.startsWith('Workspace root'))
      .map(n => [n.textContent, n.nextElementSibling.textContent]));
  async function roots(expected) {
    for (let n = 0; n < 100; n++) {
      if (JSON.stringify(await rootRows()) === JSON.stringify(expected)) return;
      await page.waitForTimeout(20);
    }
    assert.deepEqual(await rootRows(), expected);
  }
  function notify(threadId, settings) {
    peer.send(JSON.stringify({ method: 'thread/settings/updated', params: { threadId, threadSettings: { cwd, ...perms, ...settings } } }));
  }
  try {
    await ctx.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.clip = text; } } }));
    await fixture([a, b], (req) => {
      peer = req.peer;
      const answer = (result) => req.peer.send(JSON.stringify({ id: req.id, result }));
      if (req.method === 'thread/resume') {
        const session = sessions.find(t => t.id === req.params.threadId);
        const finish = () => answer({ thread: session, ...perms, ...(session.id === a ? { runtimeWorkspaceRoots: [workspace, extra] } : {}), initialTurnsPage: { data: [], nextCursor: null } });
        if (block) held = finish;
        else finish();
      } else if (req.method === 'thread/list') answer({data: req.params.archived || req.params.sectionId || req.params.sourceKinds?.length ? [] : sessions, nextCursor: null});
      else {
        if (['thread/settings/update', 'web/permissionModes/set', 'turn/start', 'thread/queue/add'].includes(req.method)) writes.push(req.method);
        return false;
      }
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${a}#token=test`);
    await page.locator('#conversation-title').getByText('Private sample', {exact:true}).waitFor();
    await openReport();
    await roots([['Workspace root 1', workspace], ['Workspace root 2', extra]]);
    const reviewerCopy = page.getByRole("button", { name: "Copy Approval reviewer", exact: true });
    const reportCopy = page.getByRole("button", { name: "Copy report", exact: true });
    assert.equal(await reviewerCopy.count(), 0);
    for (const [wire, label] of [
      ["user", "You"],
      ["auto_review", "Auto-reviewer"],
      ["guardian_subagent", "Auto-reviewer"],
      ["future_<queue>", "future_<queue>"],
      ["constructor", "constructor"],
    ]) {
      notify(a, { approvalsReviewer: wire, runtimeWorkspaceRoots: [workspace, extra] });
      await page.waitForFunction((expected) => Array.from(
        document.querySelectorAll("#status-panel dt"),
        (field) => [field.textContent, field.nextElementSibling.textContent],
      ).some(([field, value]) => field === "Approval reviewer" && value === expected), label);
      await use(reviewerCopy);
      assert.equal(await page.evaluate(() => window.clip), wire);
      await use(reportCopy);
      assert((await page.evaluate(() => window.clip)).split("\n").includes("Approval reviewer: " + wire));
    }
    notify(a, { approvalsReviewer: { type: "not a reviewer" }, runtimeWorkspaceRoots: [workspace, extra] });
    await reviewerCopy.waitFor({ state: "detached" });
    await use(reportCopy);
    assert(!(await page.evaluate(() => window.clip)).includes("Approval reviewer:"));
    const rootCopy = page.getByRole('button', { name: 'Copy Workspace root 2', exact: true });
    await use(rootCopy);
    assert.equal(await page.evaluate(() => window.clip), extra);
    const dlg = page.getByRole('dialog', {name: 'Session status'});
    assert.equal(await dlg.evaluate(n => n.scrollWidth-n.clientWidth), 0);
    notify(b, { environments: [selection('local', other, [grant])] });
    await page.evaluate(() => { window.clip = "unchanged"; });
    await rootCopy.scrollIntoViewIfNeeded();
    await copyBeforePaint(page, rootCopy, () => notify(a, {
      cwd: other,
      modelProvider: "second",
      environments: [selection('local', other, [workspace])],
    }), mobile);
    await roots([['Workspace root', workspace]]);
    assert.equal(await page.evaluate(() => window.clip), "unchanged");
    // A completed older turn has no workspace settings of its own.
    peer.send(JSON.stringify({method:'turn/completed',params:{threadId:a,turn:{id:'prior-turn',status:'completed',items:[]}}}));
    await roots([['Workspace root', workspace]]);
    notify(a, {cwd: other, environments: [selection('local', other, [extra])]});
    await roots([['Workspace root', extra]]);
    assert.equal(await page.locator('#thread-location').textContent(), other);
    notify(a, {environments: [selection('local', cwd, [workspace]), selection('remote-b', other, [extra])]});
    await roots([['Workspace root · local', workspace], ['Workspace root · remote-b', extra]]);
    notify(a, {environments: []});
    await roots([['Workspace roots','None']]);
    notify(a, {environments: [selection('local', cwd, [workspace])]});
    await roots([['Workspace root', workspace]]);
    notify(a, {environments: null});
    await roots([]);
    notify(a, {environments: [selection('local', cwd, [workspace])]});
    await roots([['Workspace root', workspace]]);
    notify(a, {modelProvider: "unknown"});
    await roots([]);
    notify(a, {environments: [selection('local', cwd, [workspace])]});
    await roots([['Workspace root', workspace]]);
    notify(a, {environments: [selection('local', cwd, [workspace, 3])]});
    await roots([]);
    assert.ok(!(await dlg.textContent()).includes(grant));
    assert.ok(!(await dlg.textContent()).includes(branch));
    await page.keyboard.press('Escape');
    await use(page.locator('#back'));
    block = true;
    await use(page.locator(`#session-entry-${b} .session-row`));
    for(let n=0;n<100&&!held;n++) await page.waitForTimeout(20);
    assert.ok(held);
    notify(b, {environments:[selection('local',other,[extra])], cwd:other});
    held();
    await page.locator('#thread-location').getByText(other,{exact:true}).waitFor({state:'attached'});
    await openReport();
    await roots([['Workspace root',extra]]);
    peer.send(JSON.stringify({method:'account/updated',params:{}}));
    await dlg.waitFor({state:'hidden'});
    await openReport();
    await roots([]);
    assert.deepEqual(writes, []);
  } finally { await ctx.close(); }
}

(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await staleManualCopy(b);
    for (const mobile of [false, true]) {
      await runtimeBuildDetails(b, mobile);
      await check(b, mobile);
      await workspaceRoots(b, mobile);
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
