const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
async function check(browser, accountChange) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
  const draft = page.locator("#message"), launch = page.locator("#toggle-workspace-terminal");
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const shells = [], writes = [];
  let loads = 0, accountChanged = false, socket;
  const refreshed = Promise.withResolvers();
  try {
    await fixture(ids, ({ id, method, params, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/resume") socket = peer;
      if (accountChanged && method === "thread/list") refreshed.resolve();
      if (method === "initialize") reply({ userAgent: "codex/0.177.4" });
      else if (method === "web/terminal/open") {
        shells.push(params);
        reply({ cwd: "/project", shell: "sh" });
      } else if (method === "web/terminal/write") {
        writes.push(Buffer.from(params.data, "base64").toString());
        reply({});
      } else return false;
      return true;
    })(page);
    await page.route("**/workspace-terminal.js", async route => {
      loads++;
      if (!accountChange && loads === 1) {
        await route.abort("internetdisconnected");
        return;
      }
      ready.resolve();
      await release.promise;
      await route.fallback();
    });
    await page.goto(origin + "/?thread=" + ids[0] + "#token=test");
    await expect(draft).toBeEnabled();
    assert.equal(loads, 0);
    if (accountChange) {
      await page.locator("#thread-actions").click();
      await page.getByRole("menuitem", { name: "New terminal here", exact: true }).click();
      await ready.promise;
      accountChanged = true;
      socket.send(JSON.stringify({ method: "account/updated", params: {} }));
      await refreshed.promise;
    } else {
      await draft.fill("/terminal here");
      await draft.press("Control+Enter");
      await expect(page.locator("#notice")).toBeVisible();
      await expect(draft).toHaveValue("/terminal here");
      await draft.press("Control+Enter");
      await ready.promise;
      await page.locator("#back").click();
      await page.locator(`.session-row[data-thread-id="${ids[1]}"]`).click();
      await expect(page.locator("#conversation-title")).toHaveText("Fixture 1");
    }
    release.resolve();
    await page.waitForFunction(() => !!customElements.get("xterm-stylesheet"));
    await expect(page.locator("#workspace-terminal")).toBeHidden();
    assert.deepEqual(shells, []);
    if (accountChange) {
      await expect(launch).toHaveAttribute("aria-expanded", "false");
      return;
    }
    await draft.fill("/terminal here");
    await draft.press("Control+Enter");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type("pwd");
    await expect.poll(() => writes.join("")).toBe("pwd");
    assert.deepEqual(shells.map(open => open.threadId), [ids[1]]);
    assert.equal(loads, 2);
    await page.locator("#terminal-hide").click();
    await expect(draft).toBeFocused();
    await launch.click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    assert.equal(shells.length, 1);
  } finally {
    release.resolve();
    await page.close();
  }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await check(browser, false);
    await check(browser, true);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
