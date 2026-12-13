const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const folders = ["/project/One", "/project/Two"];

async function verify(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const panel = page.locator("#workspace-terminal"), tabs = panel.locator("#terminal-tabs");
  const pane = n => panel.locator("#terminal-pane-" + n);
  const field = n => pane(n).locator(".xterm-helper-textarea");
  const row = id => page.locator("#session-entry-" + id + " .session-row");
  const hit = button => touch ? button.tap() : button.click();
  const relaunch = panel.getByRole("button", { name: "Relaunch terminal" });
  const status = panel.getByRole("status").filter({ hasText: /exited|unavailable|disconnected/ });
  const shells = [], turns = [], errors = [];
  let failOpen = false, releaseOpen;
  function notify(shell, method, params) {
    shell.peer.send(JSON.stringify({ method: "web/terminal/" + method, params }));
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture(ids, ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        const shell = { peer, owner: params.threadId, input: [] };
        shells.push(shell);
        assert.deepEqual(Object.keys(params).sort(), shell.owner ? ["cols", "rows", "threadId"] : ["cols", "rows"]);
        assert(!shell.owner || ids.includes(shell.owner));
        const opened = () => reply({ shell: "sh", cwd: folders[ids.indexOf(shell.owner)] || "/console" });
        if (failOpen) peer.send(JSON.stringify({ id, error: { code: -32000, message: "Directory unavailable." } }));
        else if (shells.length === 4) releaseOpen = opened;
        else opened();
      } else if (method === "web/terminal/write") {
        shells.find(s => s.peer === peer).input.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else if (method === "web/terminal/resize") reply({});
      else {
        if (["turn/start", "turn/steer", "thread/queue/add"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    if (touch) await hit(page.getByRole("button", { name: "Select sessions", exact: true }));
    for (const id of ids) {
      if (touch) await hit(row(id));
      else await row(id).click({ modifiers: ["Control"] });
    }
    await hit(page.locator("#selection-actions"));
    await hit(page.getByRole("menuitem", { name: "Open split terminals" }));
    await expect(panel.locator("#terminal-directory")).toHaveText(folders[0]);
    await expect.poll(() => shells.length).toBe(2);
    const first = shells.find(s => s.owner === ids[0]), second = shells.find(s => s.owner === ids[1]);
    await expect(relaunch).toBeHidden();
    notify(first, "output", { data: Buffer.from("Earlier shell output\r\n").toString("base64") });
    await hit(pane(2).locator(".terminal-pane-name"));
    await field(2).press("b");
    notify(first, "exit", { exitCode: 7 });
    await expect(tabs.locator('option[value="1"]')).toContainText("(closed)");
    await expect(relaunch).toBeHidden();
    await hit(pane(1).locator(".terminal-pane-name"));
    await expect(status).toContainText("code 7");
    await expect(relaunch).toBeVisible();
    if (touch) {
      assert((await relaunch.boundingBox()).height >= 44);
      await hit(panel.getByRole("button", { name: "Find in terminal" }));
      const query = panel.getByRole("searchbox");
      await query.fill("Earlier shell output");
      await expect(panel.locator("#terminal-find-count")).toHaveText("1 of 1");
      await expect(relaunch).toBeInViewport();
      assert((await query.boundingBox()).width >= 40);
    }
    failOpen = true;
    if (touch) await hit(relaunch);
    else {
      await relaunch.focus();
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      assert.equal(shells.length, 2);
      await page.keyboard.up("Enter");
    }
    await expect(status).toHaveText("Directory unavailable.");
    await expect(pane(3)).toHaveAttribute("data-pane", "first");
    await expect(pane(2)).toHaveAttribute("data-pane", "second");
    assert.equal(shells[2].owner, first.owner);
    assert.deepEqual(shells[2].input, []);
    failOpen = false;

    // Keep a collapsed pair in the same order while its replacement opens.
    await hit(panel.locator("#terminal-split"));
    await hit(relaunch);
    await expect.poll(() => typeof releaseOpen).toBe("function");
    await expect(relaunch).toBeHidden();
    await field(4).press("r");
    await hit(panel.locator("#terminal-split"));
    await expect(pane(4)).toHaveAttribute("data-pane", "first");
    await expect(pane(2)).toHaveAttribute("data-pane", "second");
    await hit(pane(2).locator(".terminal-pane-name"));
    releaseOpen();
    await expect.poll(() => shells[3].input.join("")).toBe("r");
    await expect(field(2)).toBeFocused();
    await field(2).press("c");
    await expect.poll(() => second.input.join("")).toBe("bc");
    assert.equal(shells[3].owner, first.owner);
    await expect(tabs.locator('option[value="4"]')).toContainText("Fixture 0");

    await tabs.selectOption("1");
    await expect(pane(1).locator(".xterm-rows")).toContainText("Earlier shell output");
    await expect(status).toContainText("code 7");
    await hit(panel.getByRole("button", { name: "New terminal", exact: true }));
    await expect(panel.locator("#terminal-directory")).toHaveText("/console");
    shells[4].peer.close();
    await expect(status).toContainText("disconnected");
    await hit(relaunch);
    await expect(field(6)).toBeFocused();
    await expect(panel.locator("#terminal-directory")).toHaveText("/console");
    await expect(relaunch).toBeHidden();
    assert.equal(shells[4].owner, undefined);
    assert.equal(shells[5].owner, undefined);
    assert.equal(shells.length, 6);
    assert.deepEqual(turns, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const layout of [[1280, 800, false], [390, 780, true], [568, 320, true], [320, 360, true]]) {
      await verify(browser, ...layout);
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
