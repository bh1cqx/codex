const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, expect, webkit } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const [first, other, side] = [1, 2, 3].map(i => `00000000-0000-4000-8000-00000000000${i}`);
const markdown = "# Codex conversation\n\nA saved café 🪴\n\n```js\n  const 完了 = true;\n```\n";

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1200, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(6000);
  const hit = (node) => phone ? node.tap() : node.click();
  const dialog = page.getByRole("dialog", { name: "Export conversation", exact: true });
  const download = dialog.getByRole("button", { name: "Download Markdown", exact: true });
  const copy = dialog.getByRole("button", { name: "Copy Markdown", exact: true });
  const prepare = dialog.getByRole("button", { name: "Prepare Markdown", exact: true });
  const limit = dialog.getByRole("spinbutton", { name: "Latest turns" });
  const field = page.locator("#message");
  const requests = [];
  let socket, submitted = 0, catalogReads = 0;

  async function menu(recent = "") {
    const before = requests.length;
    await hit(page.getByRole("button", { name: "Session actions", exact: true }));
    await hit(page.getByRole("menuitem", { name: "Export conversation", exact: true }));
    await expect(dialog).toBeVisible();
    await expect(limit).toHaveValue("");
    if (recent) await limit.fill(recent);
    assert.equal(requests.length, before);
    await hit(prepare);
  }
  async function pending(index, threadId, parentThreadId, lastTurns) {
    await expect.poll(() => requests.length).toBe(index + 1);
    const route = requests[index], request = route.request();
    assert.equal(request.method(), "POST");
    assert.equal(request.url(), origin + "/transcript/export");
    assert.equal(await request.headerValue("authorization"), "Bearer test");
    assert.match(await request.headerValue("content-type"), /^application\/json\b/);
    assert.deepEqual(request.postDataJSON(), { threadId, ...(parentThreadId && { parentThreadId }), ...(lastTurns && { lastTurns }) });
    await expect(download).toBeHidden();
    await expect(copy).toBeHidden();
    return route;
  }
  const send = (route, text) => route.fulfill({ contentType: "text/markdown; charset=utf-8", body: text });

  try {
    const nativeClipboard = browser.browserType().name() === "chromium";
    if (nativeClipboard)
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    else
      await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error("Clipboard unavailable")) },
      }));

    const host = backend(false);
    await fixture([first, other], (rpc) => {
      socket = rpc.peer;
      if (rpc.method === "turn/start") submitted++;
      if (rpc.method === "thread/list") catalogReads++;
      return host.handle(rpc);
    })(page);
    await page.route(origin + "/transcript/export", route => { requests.push(route); });
    await page.addInitScript(() => {
      const blob = Response.prototype.blob;
      Response.prototype.blob = async function () {
        const result = await blob.call(this);
        if (result.type.startsWith("text/markdown")) window.markdownResponse = result;
        return result;
      };
      const createURL = URL.createObjectURL;
      URL.createObjectURL = function (file) {
        if (file.type.startsWith("text/markdown")) window.markdownDownload = file;
        return createURL.call(URL, file);
      };
    });
    await page.goto(origin + "/?thread=" + first + "#token=test");
    await field.fill("Keep this draft");
    const turnAction = page.getByRole("button", { name: "Export this turn", exact: true });
    const scoped = page.getByRole("dialog", { name: "Export turn", exact: true });
    await hit(turnAction);
    await expect(scoped.getByRole("spinbutton")).toHaveCount(0);
    await expect.poll(() => requests.length).toBe(1);
    assert.deepEqual(requests[0].request().postDataJSON(), { threadId: first, turnId: "parent" });
    await send(requests[0], "All turns from an older host");
    await expect(scoped.getByRole("status")).toHaveText("This host could not confirm a single-turn export.");
    await expect(scoped.getByRole("button", { name: "Copy Markdown" })).toBeHidden();
    await hit(scoped.getByRole("button", { name: "Retry" }));
    await expect.poll(() => requests.length).toBe(2);
    const turnMarkdown = "# Codex conversation\n\nOnly the selected exchange.\n";
    await requests[1].fulfill({ contentType: "text/markdown", headers: { "X-Codex-Export-Scope": "turn" }, body: turnMarkdown });
    const [turnFile] = await Promise.all([
      page.waitForEvent("download"), hit(scoped.getByRole("button", { name: "Download Markdown" })),
    ]);
    assert.equal(turnFile.suggestedFilename(), `codex-session-${first}-turn-parent.md`);
    assert.equal(await readFile(await turnFile.path(), "utf8"), turnMarkdown);
    await expect(scoped).toBeHidden();
    requests.length = 0;
    await menu();
    await (await pending(0, first)).fulfill({ status: 503, json: { error: "Earlier turns are unavailable." } });
    await expect(dialog.getByText("Earlier turns are unavailable.", { exact: true })).toBeVisible();
    await hit(dialog.getByRole("button", { name: /retry/i }));
    await send(await pending(1, first), markdown);
    const [file] = await Promise.all([page.waitForEvent("download"), hit(download)]);
    assert.equal(file.suggestedFilename(), `codex-session-${first}.md`);
    assert.deepEqual(await readFile(await file.path()), Buffer.from(markdown));
    assert(await page.evaluate(() =>
      Boolean(window.markdownResponse) && window.markdownResponse === window.markdownDownload));
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue("Keep this draft");

    await field.fill("/export");
    await field.press("Enter");
    await limit.fill("0");
    await expect(prepare).toBeDisabled();
    await expect(dialog.getByRole("status")).toHaveText("Enter a positive whole number.");
    await limit.fill("1.5");
    await expect(prepare).toBeDisabled();
    await limit.fill("2");
    await expect(prepare).toBeEnabled();
    await limit.press("Enter");
    await send(await pending(2, first, undefined, 2), markdown);
    await hit(copy);
    if (nativeClipboard) {
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
      await expect(dialog).toBeHidden();
    } else {
      const fallback = page.getByRole("dialog", { name: "Clipboard unavailable", exact: true });
      await expect(fallback.getByRole("textbox")).toHaveValue(markdown);
      await hit(fallback.getByRole("button", { name: "Close", exact: true }));
    }

    await menu("3");
    const old = await pending(3, first, undefined, 3);
    await page.evaluate(({ first, side }) => {
      history.pushState(null, "", `?thread=${first}&side=${side}`);
      dispatchEvent(new PopStateEvent("popstate"));
    }, { first, side });
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Saved side response", { exact: true })).toBeVisible();
    await expect(field).toBeDisabled();
    await menu("1");
    const superseded = await pending(4, side, first, 1);
    await limit.fill("2");
    await hit(prepare);
    const current = await pending(5, side, first, 2);
    await send(old, "Superseded conversation");
    await send(superseded, "Superseded turn range");
    await send(current, "Saved report\n");
    const [report] = await Promise.all([page.waitForEvent("download"), hit(download)]);
    assert.equal(report.suggestedFilename(), `codex-session-${side}-last-2.md`);
    assert.equal(await readFile(await report.path(), "utf8"), "Saved report\n");
    await expect(dialog).toBeHidden();

    await page.evaluate(() => {
      window.copyWrites = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => { window.copyWrites++; } },
      });
      Blob.prototype.text = () => new Promise(resolve => { window.finishOldCopy = resolve; });
    });
    await menu();
    await send(await pending(6, side, first), "Background tab");
    await hit(copy);
    await page.waitForFunction(() => Boolean(window.finishOldCopy));
    await page.evaluate(async () => {
      document.hasFocus = () => false;
      window.finishOldCopy("Background tab");
      await Promise.resolve();
      delete document.hasFocus;
      delete window.finishOldCopy;
    });
    assert.equal(await page.evaluate(() => window.copyWrites), 0);
    await menu();
    await send(await pending(7, side, first), "Previous account");
    await hit(copy);
    await page.waitForFunction(() => Boolean(window.finishOldCopy));
    const reads = catalogReads;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect.poll(() => catalogReads).toBeGreaterThan(reads);
    await page.evaluate(() => window.finishOldCopy("Previous account"));
    assert.equal(await page.evaluate(() => window.copyWrites), 0);
    await page.goto(origin + "/?thread=" + first + "#token=test");
    await expect(page.getByText("Parent reference only", { exact: true })).toBeVisible();
    await menu();
    const priorAccount = await pending(8, first);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(dialog).toBeHidden();
    await send(priorAccount, "Previous account");
    assert.equal(requests.length, 9);
    assert.equal(submitted, 0);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
