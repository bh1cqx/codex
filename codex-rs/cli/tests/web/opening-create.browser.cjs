const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const thread = "00000000-0000-4000-8000-000000000001";
const created = "00000000-0000-4000-8000-000000000002";
const cwd = "/work/typed\\notes ";

async function verify(browser, mode) {
  const phone = mode === "touch";
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1100, height: 800 }, isMobile: phone, hasTouch: phone,
  });
  const app = Promise.withResolvers(), init = Promise.withResolvers(), create = Promise.withResolvers();
  let peer;
  const writes = [], errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await fixture([thread], msg => {
    peer = msg.peer;
    const reply = result => msg.peer.send(JSON.stringify({ id: msg.id, result }));
    if (msg.method === "initialize") {
      init.promise.then(() => reply({ webSavedOpening: true, webCatalogBoot: true }));
    } else if (msg.method === "thread/start") {
      writes.push(msg.params);
      create.promise.then(() => reply({ thread: {
        id: created, name: "New session", cwd: msg.params.cwd, canAcceptDirectInput: true,
        status: { type: "idle" }, historyMode: "paginated",
      } }));
    } else return false;
    return true;
  })(page);
  await page.route("**/app.js", async route => { await app.promise; await route.fallback(); });
  const start = page.locator("#new-session"), dialog = page.getByRole("dialog", { name: "New session" });
  const field = dialog.getByRole("textbox", { name: "Working directory (optional)" });
  const submit = dialog.getByRole("button", { name: "Create session" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  try {
    if (!["slow-host", "app-first"].includes(mode)) init.resolve();
    if (mode === "app-first") app.resolve();
    await page.goto(origin + "/#token=fixture", { waitUntil: "commit" });
    if (mode === "app-first") await page.waitForFunction(() => typeof document.getElementById("refresh").onclick === "function");
    await expect(start).toBeEnabled();
    if (phone) await start.tap(); else await start.press("Enter");
    await expect(field).toBeFocused();
    await field.fill(cwd);
    await field.press("Enter");
    await expect(submit).toBeDisabled();
    assert.equal(writes.length, 0);
    if (mode === "cancel" || mode === "escape") {
      if (mode === "cancel") await cancel.click(); else await field.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(start).toBeFocused();
    } else if (mode === "account") {
      peer.send(JSON.stringify({ method: "account/updated", params: {} }));
      await expect(dialog).toBeHidden();
    } else if (mode === "route") {
      await page.evaluate(() => {
        history.pushState(null, "", "?thread=00000000-0000-4000-8000-000000000001" + location.hash);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect(dialog).toBeHidden();
    } else if (mode === "disconnect") {
      peer.close();
      await expect(dialog).toBeHidden();
    } else {
      await dialog.getByText("Advanced options").click();
      await dialog.getByRole("combobox", { name: "Reasoning summaries" }).selectOption("concise");
      await field.focus();
      await field.evaluate(node => {
        window.earlyField = node;
        node.setSelectionRange(2, 7, "backward");
      });
      if (mode === "focus-cancel") await cancel.focus();
    }
    app.resolve();
    if (mode === "slow-host") {
      await page.waitForFunction(() => typeof document.getElementById("refresh").onclick === "function");
      await expect(field).toHaveValue(cwd);
      await expect(submit).toBeDisabled();
    }
    init.resolve();
    await expect(page.locator("#connection-label")).toHaveText("Connected");
    if (["cancel", "escape", "route", "account", "disconnect"].includes(mode)) {
      await expect(dialog).toBeHidden();
    } else {
      await expect(submit).toBeEnabled();
      await expect(dialog.getByRole("button", { name: "Browse folders" })).toBeVisible();
      await expect(mode === "focus-cancel" ? cancel : field).toBeFocused();
      assert.deepEqual(await field.evaluate(node =>
        [node === window.earlyField, node.value, node.selectionStart, node.selectionEnd, node.selectionDirection]),
        [true, cwd, 2, 7, "backward"]);
      if (mode === "focus-cancel") await cancel.press("Enter");
      else if (mode === "account-ready") peer.send(JSON.stringify({ method: "account/updated", params: {} }));
      else {
        if (mode === "disconnect-ready") {
          const first = peer;
          peer.close();
          await expect.poll(() => peer !== first).toBe(true);
          await expect(page.locator("#connection-label")).toHaveText("Connected");
          await expect(field).toHaveValue(cwd);
          assert(await field.evaluate(node => node === window.earlyField));
        }
        await expect(dialog.getByRole("combobox", { name: "Reasoning summaries" })).toHaveValue("concise");
        await submit.click();
        await expect.poll(() => writes.length).toBe(1);
        await submit.evaluate(button => button.form.requestSubmit());
        assert.equal(writes.length, 1);
        assert.equal(writes[0].cwd, cwd);
        create.resolve();
      }
      await expect(dialog).toBeHidden();
    }
    assert.equal(writes.length, ["create", "touch", "slow-host", "app-first", "disconnect-ready"].includes(mode) ? 1 : 0);
    assert.deepEqual(errors, []);
  } catch (error) {
    throw new Error(mode, { cause: error });
  } finally {
    init.resolve(); app.resolve(); create.resolve();
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? webkit : chromium;
  const browser = await engine.launch();
  try {
    for (const mode of ["create", "touch", "slow-host", "app-first", "focus-cancel", "escape", "cancel", "account", "route", "disconnect", "account-ready", "disconnect-ready"])
      await verify(browser, mode);
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
