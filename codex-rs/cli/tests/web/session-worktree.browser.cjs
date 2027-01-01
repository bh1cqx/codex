const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [parent, other] = [1, 2].map(n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"));
const root = "/work/repository", twin = "/work/archive/topic";
const linked = "/work/sessions/" + "project-directory/".repeat(15) + "topic";
const cmd = (id, cwd) => ({ id, type: "commandExecution", cwd, command: "pwd", status: "inProgress" });

async function check(browser, phone) {
  const page = await browser.newPage({ viewport: { width: phone ? 390 : 1280, height: 800 } });
  const reads = [];
  let wire, held, race, busy, latestCommand, branch = null;
  const initialPage = { data: [{ id: "now", items: [cmd("saved", root + "/src")], status: "inProgress" }], nextCursor: "older" };
  const status = page.locator("#session-worktree"), message = page.locator("#message");
  const row = id => page.locator(`.session-row[data-thread-id="${id}"]`);
  const notice = (method, params) => wire.send(JSON.stringify({ method, params }));
  try {
    await fixture([parent, other], ({ peer, method, params, id }) => {
      wire = peer;
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/read" || method === "thread/resume") {
        reply({ thread: { id: params.threadId, cwd: root + "/src", name: "Worktree session",
          status: { type: "idle" }, historyMode: "paginated" }, initialTurnsPage: initialPage });
      } else if (method === "thread/turns/list" && params.cursor === "older") {
        reply({ data: [{ id: "old", status: "completed", items: [cmd("old-item", twin)] }], nextCursor: null });
      } else if (method === "web/worktree/current") {
        reads.push(params);
        if (busy) {
          busy = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Worktree lookup busy." } }));
        } else if (params.itemId === "hold") held = reply;
        else if (params.itemId?.startsWith("switch")) race = reply;
        else if (params.threadId === other) reply({ worktree: null });
        else if (params.itemId && params.itemId === latestCommand)
          reply({ worktree: { path: params.itemId === "next-in-flight" ? twin : linked, branch, source: "command" } });
        else reply({ worktree: { path: root, branch: "main", source: "session" } });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await row(parent).waitFor();
    assert.deepEqual(reads, []);
    await row(parent).click();
    if (phone) {
      await expect(page.locator('[data-item-id="saved"]')).toBeAttached();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      assert.deepEqual(reads, []);
      await page.locator("#session-details-toggle").click();
    }
    await expect(status).toBeVisible();
    await expect(status).toHaveText("Worktree · " + root + " · main");
    const firstRead = { threadId: parent, turnId: "now", itemId: "saved" };
    const visibleReads = [firstRead];
    assert.deepEqual(reads, [firstRead]);
    if (phone) {
      const count = reads.length, details = page.locator("#session-details-toggle");
      await details.click();
      await details.click();
      await expect(status).toBeVisible();
      assert.equal(reads.length, count);
      await details.click();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      assert.equal(reads.length, count);
      await details.click();
      await expect.poll(() => reads.length).toBe(count + 1);
      visibleReads.push(firstRead);
    }
    await expect(page.locator('[data-item-id="old-item"]')).toBeAttached();
    notice("item/completed", { threadId: parent, turnId: "old", item: { ...cmd("old-item", twin), status: "completed" } });
    await expect(status).toHaveAttribute("title", "Worktree · " + root + " · main");
    await expect(page.locator("#thread-location")).toHaveText(root + "/src");
    await message.fill("Keep my draft");
    const sendItem = (method, item) => {
      if (method === "item/started") latestCommand = item.id;
      notice(method, { threadId: parent, turnId: "now", item });
    };
    sendItem("item/started", cmd("hold", twin));
    await expect.poll(() => Boolean(held)).toBe(true);
    sendItem("item/started", cmd("go", linked));
    await expect(status).toHaveText("Command worktree · " + linked + " · detached HEAD");
    await expect(status.getByRole("button", {name: /Copy Git branch/})).toHaveCount(0);
    if (!phone) {
      const visible = await status.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return ["topic", "detached HEAD"].every(word => {
          const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
          for (let part = text.nextNode(); part; part = text.nextNode()) {
            const start = part.data.indexOf(word);
            if (start < 0) continue;
            const range = new Range();
            range.setStart(part, start);
            range.setEnd(part, start + word.length);
            const box = range.getBoundingClientRect();
            return box.width > 0 && box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
          }
          return false;
        });
      });
      assert(visible, "The checkout name and detached HEAD should fit inside the header");
    }
    held({ worktree: { path: twin, branch: "other", source: "command" } });
    sendItem("item/completed", { ...cmd("hold", twin), status: "completed" });
    sendItem("item/started", cmd("same", linked));
    notice("item/commandExecution/outputDelta", { threadId: parent, turnId: "now", itemId: "same", delta: "one" });
    await expect(page.locator('[data-item-id="same"]')).toBeAttached();
    await expect(status).toHaveText("Command worktree · " + linked + " · detached HEAD");
    assert.deepEqual(reads, [
      ...visibleReads, { threadId: parent, turnId: "now", itemId: "hold" },
      { threadId: parent, turnId: "now", itemId: "go" },
    ]);
    await expect(message).toHaveValue("Keep my draft");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    branch = "new-topic";
    notice("turn/completed", { threadId: parent, turn: { id: "now", items: [], status: "completed" } });
    await expect(status).toHaveText("Command worktree · " + linked + " · new-topic");
    assert.deepEqual(reads.at(-1), { threadId: parent, turnId: "now", itemId: "same" });
    const focus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
    busy = true;
    await focus();
    await expect(status).toBeHidden();
    await focus();
    await expect(status).toHaveText("Command worktree · " + linked + " · new-topic");
    const report = page.getByRole("dialog", { name: "Session status" });
    const openReport = async () => {
      await page.locator("#session-runtime").click();
      await report.getByRole("tab", { name: "Details" }).click();
    };
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async value => { window.worktreeCopy = value; } },
    }));
    const pathButton = status.getByRole("button", { name: "Copy worktree path" });
    const beforeCopy = reads.length;
    await expect(pathButton).toBeVisible();
    await expect(pathButton).toHaveAccessibleName(`Copy worktree path ${linked}`);
    await expect(pathButton).toHaveAttribute("title", linked);
    await pathButton.press("Enter");
    assert.equal(await page.evaluate(() => window.worktreeCopy), linked);
    const branchButton = status.getByRole("button", { name: "Copy Git branch new-topic", exact: true });
    await branchButton.press("Enter");
    assert.equal(await page.evaluate(() => window.worktreeCopy), "new-topic");
    assert.equal(reads.length, beforeCopy);
    await expect(message).toHaveValue("Keep my draft");
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("Unavailable"); }; });
    const fallback = page.getByRole("dialog", { name: "Clipboard unavailable" });
    await branchButton.click();
    await expect(fallback.getByRole("textbox")).toHaveValue("new-topic");
    branch = "renamed";
    await focus();
    await expect(status.getByRole("button", { name: "Copy Git branch renamed" })).toBeVisible();
    await expect(fallback).toBeHidden();
    branch = "new-topic";
    await focus();
    await expect(branchButton).toBeVisible();
    await pathButton.click();
    await expect(fallback.getByRole("textbox")).toHaveValue(linked);
    sendItem("item/started", cmd("switch-in-flight", twin));
    await expect.poll(() => Boolean(race)).toBe(true);
    await expect(fallback).toBeHidden();
    await page.evaluate(() => { navigator.clipboard.writeText = async value => { window.worktreeCopy = value; }; });
    sendItem("item/started", cmd("next-in-flight", twin));
    await expect(page.locator('[data-item-id="next-in-flight"]')).toBeAttached();
    race({ worktree: { path: root, branch: "main", source: "session" } });
    race = undefined;
    await expect.poll(() => reads.at(-1)?.itemId).toBe("next-in-flight");
    await expect(status).toHaveText("Command worktree · " + twin + " · new-topic");
    sendItem("item/started", cmd("return", linked));
    await expect(status).toHaveText("Command worktree · " + linked + " · new-topic");
    const beforeReport = reads.length;
    await openReport();
    await report.getByRole("button", { name: "Copy Command worktree", exact: true }).click();
    assert.equal(await page.evaluate(() => window.worktreeCopy), linked);
    await report.getByRole("button", { name: "Copy Worktree branch", exact: true }).click();
    assert.equal(await page.evaluate(() => window.worktreeCopy), "new-topic");
    assert.equal(reads.length, beforeReport);
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("Unavailable"); }; });
    await report.getByRole("button", { name: "Copy report", exact: true }).click();
    const manual = report.getByRole("textbox", { name: "Report to copy" });
    assert((await manual.inputValue()).includes("Command worktree: " + linked + "\nWorktree branch: new-topic"));
    branch = "reviewed"; await focus();
    await expect(report.locator("dd").filter({has: page.getByRole("button", {name: "Copy Worktree branch", exact: true})})).toHaveText("reviewed");
    await expect(manual).toHaveCount(0);
    await report.getByRole("button", { name: "Close", exact: true }).click();
    const changeScope = (cwd, environments) =>
      notice("thread/settings/updated", { threadId: parent, threadSettings: { cwd, environments } });
    for (const ids of [["away"], ["local", "away"]]) {
      const count = reads.length;
      changeScope(root + "/src", ids.map(environmentId => ({ environmentId, cwd: root + "/src" })));
      await expect(status).toBeHidden();
      await focus();
      assert.equal(reads.length, count);
      changeScope(root + "/src", [{ environmentId: "local", cwd: root + "/src" }]);
      await expect(status).toHaveText("Worktree · " + root + " · main");
      assert.deepEqual(reads.at(-1), { threadId: parent });
    }
    changeScope(root + "/tests", [{ environmentId: "local", cwd: root + "/tests" }]);
    await expect(page.locator("#thread-location")).toHaveText(root + "/tests");
    sendItem("item/completed", { ...cmd("hold", twin), status: "completed" });
    await expect(status).toHaveText("Worktree · " + root + " · main");
    assert.deepEqual(reads.at(-1), { threadId: parent });
    const prefs = { colorScheme: "system", palette: "github", activityGroups: "auto" };
    const profile = phone ? "mobileHeader" : "desktopHeader";
    notice("web/preferences/changed", { ...prefs, [profile]: { directory: false } });
    await expect(status).toBeHidden();
    await expect(page.locator("#thread-location")).toBeHidden();
    sendItem("item/started", cmd("switch", twin));
    await expect(page.locator('[data-item-id="switch"]')).toBeAttached();
    assert.equal(race, undefined);
    const pwd = page.getByRole("dialog", { name: "Working directory" });
    await message.fill("/pwd");
    await message.press("Control+Enter");
    await expect(pwd.getByText(root + "/tests", { exact: true })).toBeVisible();
    await expect.poll(() => Boolean(race)).toBe(true);
    race({ worktree: { path: twin, branch: null, source: "command" } });
    await expect(pwd.getByText("Command worktree", { exact: true })).toBeVisible();
    await expect(pwd.getByText(twin, { exact: true })).toBeVisible();
    await expect(pwd.getByText("detached HEAD", { exact: true })).toBeVisible();
    const afterPwd = reads.length;
    await pwd.getByRole("button", { name: "Close" }).click();
    await openReport();
    await expect(report.getByRole("button", { name: "Copy Command worktree", exact: true })).toBeVisible();
    assert.equal(reads.length, afterPwd);
    await expect(status).toBeHidden();
    const manualPath = report.getByRole("textbox", { name: "Command worktree to copy" });
    await report.getByRole("button", { name: "Copy Command worktree", exact: true }).click();
    await expect(manualPath).toHaveValue(twin);
    changeScope(root + "/tests", [{ environmentId: "remote", cwd: root + "/tests" }]);
    await expect(manualPath).toHaveCount(0);
    await expect(report.getByRole("button", { name: "Copy Worktree branch", exact: true })).toHaveCount(0);
    await report.getByRole("button", { name: "Close", exact: true }).click();
    changeScope(root + "/tests", [{ environmentId: "local", cwd: root + "/tests" }]);
    race = undefined;
    sendItem("item/started", cmd("switch-next", twin));
    await expect(page.locator('[data-item-id="switch-next"]')).toBeAttached();
    assert.equal(race, undefined);
    notice("web/preferences/changed", prefs);
    await expect.poll(() => Boolean(race)).toBe(true);
    if (phone) await page.locator("#back").click();
    const beforeSwitch = reads.length;
    await row(other).click();
    if (phone) {
      await expect(page.locator("#thread-location")).toHaveText(root + "/src");
      assert.equal(reads.length, beforeSwitch);
      await page.locator("#session-details-toggle").click();
    }
    await expect.poll(() => reads.at(-1)?.threadId).toBe(other);
    race({ worktree: { path: twin, branch: "other", source: "command" } });
    await expect(status).toBeHidden();
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try { for (const phone of [false, true]) await check(browser, phone); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
