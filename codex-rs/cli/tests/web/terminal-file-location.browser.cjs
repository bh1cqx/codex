const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, touch) {
  const page = await browser.newPage({ viewport: { width: touch ? 320 : 1200, height: touch ? 400 : 800 }, isMobile: touch, hasTouch: touch });
  page.setDefaultTimeout(8000);
  const hit = button => touch ? button.tap() : button.click();
  const requests = [], writes = [], turns = [];
  let socket;
  try {
    await fixture(["00000000-0000-4000-8000-000000000001"], ({ peer, method, id, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "web/terminal/open") {
        socket = peer;
        reply({ cwd: "/project", shell: "sh", fileHost: "build-host" });
        const inline = "prefix ".repeat(14) + "\x1b]7;file:///left\x07src/left.rs:2 \x1b]7;file:///right\x07src/right.rs:3";
        const sample = ["/project/raw%20# name.txt:2-3", "src/a.rs:2", "one", "\x1b]7;file://build-host/project/other%20folder\x07src/a.rs:2", "two", inline, "https://example.invalid/a.rs:2", "$ pending"];
        peer.send(JSON.stringify({ method: "web/terminal/output", params: { data: Buffer.from(sample.join("\r\n")).toString("base64") } }));
      } else if (method === "web/terminal/resize") reply({});
      else if (method === "web/terminal/write") { writes.push(params.data); reply({}); }
      else {
        if (["turn/start", "turn/steer", "thread/resume"].includes(method)) turns.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/local-file/preview", route => {
      const request = route.request();
      assert.equal(request.method(), "POST");
      assert.equal(request.headers().authorization, "Bearer test");
      const path = request.postDataJSON().path;
      requests.push(path);
      const text = "Header\n" + path + "\nFooter\n";
      return route.fulfill({ json: { kind: "text", name: path.split("/").at(-1), path, text, size: text.length, truncated: false } });
    });
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    await hit(page.getByRole("button", { name: "Toggle workspace terminal" }));
    const panel = page.locator("#workspace-terminal");
    await expect(panel.locator(".xterm-rows")).toContainText("$ pending");
    await hit(panel.getByRole("button", { name: "Read terminal output" }));
    const reader = page.getByRole("dialog", { name: "Terminal output", exact: true });
    const field = reader.getByRole("textbox"), open = reader.getByRole("button", { name: "Open file", exact: true });
    const chooser = page.getByRole("dialog", { name: "Open relative file" });
    const folder = chooser.getByRole("textbox"), submit = chooser.getByRole("button", { name: "Open file" });
    const file = page.locator("#file-preview");
    const original = await field.inputValue();
    async function select(text, after = "") {
      await field.focus();
      await field.evaluate((el, { text, after }) => {
        const start = el.value.indexOf(text + after);
        if (start < 0) throw Error("Missing output sample");
        el.setSelectionRange(start, start + text.length);
      }, { text, after });
    }
    async function back() {
      await hit(page.locator("#file-preview-close"));
      await expect(file).toBeHidden();
      await expect(reader).toBeVisible();
      await expect(field).toHaveValue(original);
    }
    await expect(open).toBeHidden();
    await select("https://example.invalid/a.rs:2");
    await expect(open).toBeHidden();
    const absolute = "/project/raw%20# name.txt:2-3", rel = "src/a.rs:2";
    await select(absolute);
    await expect(open).toBeVisible();
    await open.dispatchEvent("pointerdown", { isPrimary: true, button: 0, pointerType: "mouse" });
    await select(rel, "\none");
    await open.dispatchEvent("click", { detail: 1 });
    await expect(chooser).toBeHidden();
    assert.deepEqual(requests, []);
    await select(absolute);
    await hit(open);
    await expect(file.locator('[data-line-target="2"]')).toHaveText("/project/raw%20# name.txt\nFooter");
    await back();
    assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), absolute);
    await select(rel, "\none");
    await hit(open);
    await expect(folder).toHaveValue("/project");
    await folder.fill("unrooted");
    await expect(submit).toBeDisabled();
    await folder.fill("/chosen base");
    await folder.press("Enter");
    await expect(file.locator('[data-line-target="2"]')).toHaveText("/chosen base/src/a.rs");
    await back();
    await select(rel, "\ntwo");
    await hit(open);
    await expect(folder).toHaveValue("/project/other folder");
    await hit(submit);
    await expect(file.locator('[data-line-target="2"]')).toHaveText("/project/other folder/src/a.rs");
    await back();
    for (const [reference, base] of [["src/left.rs:2", "/left"], ["src/right.rs:3", "/right"]]) {
      await select(reference);
      await hit(open);
      await expect(folder).toHaveValue(base);
      await hit(chooser.getByRole("button", { name: "Cancel" }));
    }
    await select(rel, "\none");
    await hit(open);
    await expect(folder).toHaveValue("/chosen base");
    const before = requests.slice();
    socket.send(JSON.stringify({ method: "web/terminal/accountChanged", params: {} }));
    await expect(chooser).toBeHidden();
    await expect(reader).toBeHidden();
    await expect(page.locator("#terminal-file-folder")).toHaveValue("");
    await expect(page.locator("#terminal-file-location")).toBeEmpty();
    await page.locator("#terminal-file-open").evaluate(button => button.click());
    assert.deepEqual(requests, before);
    assert.deepEqual(requests, ["/project/raw%20# name.txt", "/chosen base/src/a.rs", "/project/other folder/src/a.rs"]);
    assert.deepEqual(writes, []);
    assert.deepEqual(turns, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const touch of [false, true]) await check(browser, touch); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
