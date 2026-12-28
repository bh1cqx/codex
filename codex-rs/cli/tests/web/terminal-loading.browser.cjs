const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
async function check(browser, mode) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
  const draft = page.locator("#message"), launch = page.locator("#toggle-workspace-terminal");
  const release = Promise.withResolvers();
  const shells = [], writes = [], assets = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/xterm") && path.endsWith(".js")) assets.push(path);
  });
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
      if (mode === "session" && loads === 1) {
        await route.abort("internetdisconnected");
        return;
      }
      await release.promise;
      await route.fallback();
    });
    await page.goto(origin + "/?thread=" + ids[0] + "#token=test");
    await expect(draft).toBeEnabled();
    assert.equal(loads, 0);
    assert.deepEqual(assets, []);
    const controls = page.locator("#workspace-terminal > *, #terminal-name-dialog");
    await expect(controls).toHaveCount(0);
    if (mode === "account") {
      await page.locator("#thread-actions").click();
      await page.getByRole("menuitem", { name: "New terminal here", exact: true }).click();
      await expect.poll(() => loads).toBe(1);
      accountChanged = true;
      socket.send(JSON.stringify({ method: "account/updated", params: {} }));
      await refreshed.promise;
    } else if (mode === "draft") {
      await draft.fill("Draft text");
      await draft.focus();
      await page.keyboard.press("Control+Backquote");
      await expect.poll(() => loads).toBe(1);
      await expect.poll(() => assets.toSorted())
        .toEqual(["/xterm-fit.js", "/xterm.js"]);
      assert.deepEqual(shells, []);
      await page.keyboard.type(" typed before");
      await draft.press("ArrowLeft");
      release.resolve();
      const field = page.locator(".xterm-helper-textarea");
      await expect(field).toHaveCount(1);
      await expect(draft).toBeFocused();
      const caret = await draft.evaluate(node => node.selectionStart);
      assert.equal(caret, "Draft text typed before".length - 1);
      await page.keyboard.type(" later");
      await expect(draft).toHaveValue("Draft text typed befor latere");
      assert.deepEqual(writes, []);
      assert.equal(shells.length, 1);
      assert.deepEqual(assets.toSorted(), ["/xterm-fit.js", "/xterm.js"]);
      return;
    } else {
      await draft.fill("/terminal here");
      await draft.press("Control+Enter");
      await expect(page.locator("#notice")).toBeVisible();
      await expect(draft).toHaveValue("/terminal here");
      await draft.press("Control+Enter");
      await expect.poll(() => loads).toBe(mode === "session" ? 2 : 1);
      await page.locator("#back").click();
      await page.locator(`.session-row[data-thread-id="${ids[1]}"]`).click();
      await expect(page.locator("#conversation-title")).toHaveText("Fixture 1");
    }
    release.resolve();
    await page.waitForFunction(() => !!customElements.get("xterm-stylesheet"));
    await expect(page.locator("#workspace-terminal")).toBeHidden();
    await expect(controls).toHaveCount(0);
    assert.deepEqual(shells, []);
    if (mode === "account") {
      await expect(launch).toHaveAttribute("aria-expanded", "false");
      return;
    }
    await draft.fill("/terminal here");
    await draft.press("Control+Enter");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(page.locator("#terminal-name-dialog")).toHaveCount(1);
    await page.keyboard.type("pwd");
    await expect.poll(() => writes.join("")).toBe("pwd");
    assert.deepEqual(shells.map(open => open.threadId), [ids[1]]);
    assert.equal(loads, 2);
    await page.locator("#terminal-hide").click();
    await expect(draft).toBeFocused();
    await launch.click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(page.locator("#terminal-name-dialog")).toHaveCount(1);
    assert.equal(shells.length, 1);
  } finally {
    release.resolve();
    await page.close();
  }
}
async function terminalStyles(browser) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 }, hasTouch: true });
  const launch = page.locator("#toggle-workspace-terminal");
  const draft = page.locator("#message"), panel = page.locator("#workspace-terminal");
  const release = Promise.withResolvers();
  let styles = 0, shells = 0;
  try {
    await fixture(ids, ({ id, method, peer }) => {
      if (method !== "web/terminal/open") return false;
      shells++;
      peer.send(JSON.stringify({ id, result: { cwd: "/project", shell: "sh" } }));
      return true;
    })(page);
    await page.route(origin + "/style.css?panel=terminal", async route => {
      if (++styles === 1) return route.fulfill({ contentType: "text/html", body: "<title>Sign in</title>" });
      await release.promise;
      await route.fallback();
    });
    await page.goto(origin + "/?thread=" + ids[0] + "#token=test");
    await draft.fill("Keep my draft");
    await expect(page.locator("#terminal-dock")).toBeHidden();
    assert.equal(styles, 0);
    await expect(launch).toHaveCSS("min-width", "44px");
    await expect(launch).toHaveCSS("min-height", "44px");
    await launch.click();
    await expect(page.locator("#notice")).toContainText("Could not load the terminal styles");
    await launch.click();
    await expect.poll(() => styles).toBe(2);
    await expect(panel).toBeHidden();
    assert.equal(shells, 0);
    release.resolve();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(page.locator(".terminal-toolbar")).toHaveCSS("display", "flex");
    await expect(page.locator(".xterm-helper-textarea")).toHaveCSS("position", "absolute");
    await page.locator("#terminal-hide").click();
    await expect(draft).toHaveValue("Keep my draft");
    await launch.click();
    await expect(panel).toBeVisible();
    assert.deepEqual({ styles, shells }, { styles: 2, shells: 1 });
  } finally {
    release.resolve();
    await page.close();
  }
}
async function rolledForward(browser) {
  const page = await browser.newPage();
  let shells = 0, documents = 0, reloads = 0;
  try {
    await fixture(ids, ({ id, method, peer }) => {
      if (method !== "web/terminal/open") return false;
      shells++;
      peer.send(JSON.stringify({ id, result: { cwd: "/project", shell: "sh" } }));
      return true;
    })(page);
    await page.route("**/workspace-terminal.js", route => route.fulfill({
      contentType: "text/javascript",
      body: 'export { installWorkspaceTerminal } from "./workspace-terminal.js?old";',
    }));
    page.on("request", request => {
      if (request.isNavigationRequest()) documents++;
      if (new URL(request.url()).pathname.endsWith("/workspace-terminal.js") &&
          new URL(request.url()).searchParams.has("retry")) reloads++;
    });
    await page.goto(origin + "/?thread=" + ids[0] + "#token=test");
    const draft = page.locator("#message");
    await draft.fill("keep this draft");
    await page.locator("#toggle-workspace-terminal").click();
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await page.locator("#terminal-hide").click();
    await expect(draft).toHaveValue("keep this draft");
    assert.deepEqual({ shells, documents, reloads }, { shells: 1, documents: 1, reloads: 1 });
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const mode of ["session", "account", "draft"]) await check(browser, mode);
    await rolledForward(browser);
    await terminalStyles(browser);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
