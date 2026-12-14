const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
  const hit = el => touch ? el.tap() : el.click();
  const panel = page.locator("#workspace-terminal"), picker = page.locator("#terminal-switch-dialog");
  const search = picker.getByRole("combobox", { name: "Search terminals" });
  const state = picker.getByRole("button", { name: /^Terminal state/ });
  const menu = picker.getByRole("menu", { name: "Terminal state" });
  const choice = name => menu.getByRole("menuitemradio", { name, exact: true });
  const options = picker.getByRole("option"), reader = page.locator("#terminal-output-dialog");
  const sockets = [], writes = [], errors = [];
  const newShell = panel.getByRole("button", { name: "New terminal", exact: true });
  function start(n) {
    const { peer, id } = sockets[n - 1];
    peer.send(JSON.stringify({ id, result: { shell: "sh", cwd: "/project" } }));
    peer.send(JSON.stringify({ method: "web/terminal/output", params: {
      data: Buffer.from("\x1b]2;Same report\x07output from number " + n).toString("base64"),
    } }));
  }
  function finish(n) {
    sockets[n - 1].peer.send(JSON.stringify({ method: "web/terminal/exit", params: { exitCode: 0 } }));
  }
  async function filter(name) {
    await hit(state);
    const item = choice(name), box = await item.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
    if (touch) assert(box.height >= 44);
    await hit(item);
    await expect(state).toBeFocused();
    await expect(state).toContainText(name);
    await expect(menu).toBeHidden();
  }
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, id, method, params }) => {
      if (method === "web/terminal/open") {
        sockets.push({ peer, id });
        if (sockets.length < 3) start(sockets.length);
      } else if (method === "web/terminal/resize" || method === "web/terminal/write") {
        if (method.endsWith("/write")) writes.push(params.data);
        peer.send(JSON.stringify({ id, result: {} }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    await expect(panel.locator("#terminal-directory")).toHaveText("/project");
    await hit(panel.getByRole("button", { name: "Maximize terminal panel" }));
    finish(1);
    await expect(panel.locator("#terminal-tabs option").first()).toContainText("closed");
    await hit(newShell);
    await expect(panel.locator("#terminal-tabs option").nth(1)).toContainText("Same report");
    await hit(newShell);
    await expect.poll(() => sockets.length).toBe(3);
    const trigger = panel.getByRole("button", { name: "Search terminals", exact: true });
    await hit(trigger);
    await expect(search).toBeFocused();
    await expect(options).toHaveCount(3);
    await expect(options.filter({ hasText: "Starting" })).toHaveCount(1);
    await filter("Running");
    await expect(options).toHaveCount(1);
    await expect(options).toContainText("Terminal 2");
    start(3);
    await expect(options).toHaveCount(2);

    await search.fill("#1");
    await expect(options).toHaveCount(0);
    await expect(picker.getByRole("status")).toHaveText("No matching running terminals");
    await filter("Closed");
    await expect(options).toHaveCount(1);
    await expect(options).toContainText("Terminal 1");
    await hit(state);
    await expect(choice("Closed")).toBeFocused();
    await expect(choice("Closed")).toHaveAttribute("aria-checked", "true");
    await choice("Closed").press("Escape");
    await expect(menu).toBeHidden();
    await expect(picker).toBeVisible();
    await expect(state).toBeFocused();

    await search.fill("Same report");
    await hit(picker.getByRole("button", { name: "Read output", exact: true }));
    await hit(options);
    await expect(reader.getByRole("textbox")).toHaveValue("output from number 1");
    finish(2);
    await hit(reader.getByRole("button", { name: "Close", exact: true }));
    await expect(search).toBeFocused();
    await expect(options).toHaveCount(2);
    await expect(state).toContainText("Closed");
    await expect(search).toHaveValue("Same report");

    await hit(state);
    await choice("Closed").press("ArrowUp");
    await expect(choice("Running")).toBeFocused();
    await choice("Running").press("Enter");
    await expect(options).toHaveCount(1);
    await expect(options).toContainText("Terminal 3");
    await search.focus();
    await page.keyboard.down("Enter");
    finish(3);
    await expect(options).toHaveCount(0);
    await page.keyboard.up("Enter");
    await expect(reader).toBeHidden();
    await expect(picker).toBeVisible();
    await filter("All states");
    await expect(options).toHaveCount(3);
    await filter("Closed");
    await search.press("Escape");
    await expect(picker).toBeHidden();
    await hit(trigger);
    await expect(state).toContainText("All states");
    await expect(search).toHaveValue("");
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const [width, height, touch] of [[1200, 800, false], [320, 400, true], [568, 320, true]]) await check(browser, width, height, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
