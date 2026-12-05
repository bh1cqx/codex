const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC",
  "base64",
);
const file = (name, data = png) => ({
  name,
  mimeType: "image/png",
  buffer: data,
});
const imageUrl = (bytes) => `data:image/png;base64,${bytes.toString("base64")}`;
const row = (p, id) => p.locator(`.session-row[data-thread-id="${id}"]`);
const count = (p, n) =>
  p.waitForFunction(
    (n) =>
      +document.querySelector('[data-filter="drafts"] .count').textContent ===
      n,
    n,
  );

async function run(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 840 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const sent = [],
      requests = [];
    await fixture(ids, ({ peer, id, method, params }) => {
      requests.push(params);
      if (method !== "turn/start") return false;
      sent.push(params);
      peer.send(JSON.stringify({ id, result: {} }));
      return true;
    })(ctx);
    await ctx.addInitScript(() => {
      const read = Storage.prototype.getItem,
        write = Storage.prototype.setItem;
      window.imageIO = { reads: 0, writes: 0 };
      Storage.prototype.getItem = function (key) {
        if (key.startsWith("codex-attachment-body:")) imageIO.reads++;
        return read.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (
          window.tightQuota &&
          key.startsWith("codex-draft:") &&
          Object.keys(this).some((key) =>
            key.startsWith("codex-attachment-body:"),
          )
        )
          throw new DOMException("Quota reached", "QuotaExceededError");
        if (key.startsWith("codex-attachment-body:")) {
          imageIO.writes++;
          if (
            window.failImageWrites ||
            (window.tightQuota &&
              Object.keys(this).some((key) => key.startsWith("codex-draft:")))
          )
            throw new DOMException("Quota reached", "QuotaExceededError");
        }
        return write.call(this, key, value);
      };
    });
    const p = await ctx.newPage(),
      field = p.locator("#message"),
      uploads = p.locator("#image-files"),
      list = p.locator("#attachments");
    p.setDefaultTimeout(5000);
    await p.goto(`${origin}/?thread=${ids[0]}#token=test`);
    await p.locator("#attach-image:enabled").waitFor();
    await field.fill("Caption");
    const second = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYmXYGAANnAcxNoEmEAAAAAElFTkSuQmCC",
      "base64",
    );
    await uploads.setInputFiles([
      file("first.png"),
      file("second.png", second),
    ]);
    await list.locator("img").nth(1).waitFor();
    assert.equal(await p.evaluate(() => imageIO.writes), 2);
    await field.press("End");
    await field.pressSequentially(" edited");
    assert.equal(await p.evaluate(() => imageIO.writes), 2);
    await p.locator("#back").click();
    await row(p, ids[1]).click();
    await p.locator("#attach-image:enabled").waitFor();
    await uploads.setInputFiles(file("solo.png"));
    await list.locator("img").waitFor();
    await p.locator("#back").click();
    await p.reload();
    await count(p, 2);
    assert.equal(await p.evaluate(() => imageIO.reads), 0);
    const mixed = row(p, ids[0]).locator(".snippet");
    const imageOnly = row(p, ids[1]).locator(".snippet");
    const drafts = () =>
      mobile
        ? p.locator("#more-filters").selectOption("drafts")
        : p.locator('[data-filter="drafts"]').click();
    const withFiles = p.getByRole("button", {
      name: "With attachments",
      exact: true,
    });
    assert(await withFiles.isHidden());
    await drafts();
    await mixed.getByText("Caption edited", { exact: true }).waitFor();
    assert.equal(await withFiles.getAttribute("aria-pressed"), "false");
    await (mobile ? withFiles.tap() : withFiles.click());
    await count(p, 2);
    assert.match(await mixed.innerText(), /first\.png\s*\+\s*1/);
    await imageOnly.getByText("solo.png", { exact: true }).waitFor();
    const query = p.locator("#query");
    await query.fill("tion edit");
    await imageOnly.waitFor({ state: "detached" });
    await mixed
      .locator("mark")
      .getByText("tion edit", { exact: true })
      .waitFor();
    await query.fill("second");
    await row(p, ids[1]).waitFor({ state: "detached" });
    await mixed.locator("mark").getByText("second", { exact: true }).waitFor();
    assert((await mixed.textContent()).includes("second.png"));
    await query.fill("");
    await imageOnly.waitFor();
    assert.equal(await p.evaluate(() => imageIO.reads), 0);
    const wire = JSON.stringify(requests);
    for (const value of [
      "second",
      "tion edit",
      "first.png",
      "solo.png",
      "Caption edited",
      imageUrl(png),
    ])
      assert(!wire.includes(value), value);
    const fresh = await ctx.newPage();
    await fresh.goto(`${origin}/#token=test`);
    await row(fresh, ids[0]).waitFor();
    await count(fresh, 0);
    assert.equal(
      await fresh.locator('[data-filter="all"]').getAttribute("aria-pressed"),
      "true",
    );
    await fresh.close();
    await row(p, ids[1]).click();
    await field.fill("Keep this note");
    await list.getByRole("button", { name: "Remove solo.png" }).click();
    await count(p, 1);
    await uploads.setInputFiles(file("solo.png"));
    await list.locator("img").waitFor();
    await count(p, 2);
    await list.getByRole("button", { name: "Remove solo.png" }).click();
    await p.reload();
    await count(p, 1);
    assert.equal(await list.locator("li").count(), 0);
    await p.locator("#back").click();
    await mixed.waitFor();
    assert.equal(await withFiles.getAttribute("aria-pressed"), "true");
    assert.equal(await imageOnly.count(), 0);
    await p.locator('[data-filter="all"]').click();
    await row(p, ids[1]).waitFor();
    await drafts();
    await imageOnly.getByText("Keep this note", { exact: true }).waitFor();
    assert.equal(await withFiles.getAttribute("aria-pressed"), "false");
    await row(p, ids[1]).click();
    await field.fill("");
    await p.locator("#back").click();
    await row(p, ids[0]).click();
    await list.locator("img").nth(1).waitFor();
    await list
      .locator("img")
      .evaluateAll((images) =>
        Promise.all(images.map((image) => image.decode())),
      );
    assert.deepEqual(await list.locator(".attachment-name").allTextContents(), [
      "first.png",
      "second.png",
    ]);
    assert.equal(await field.inputValue(), "Caption edited");
    const remove = (name) =>
      list.getByRole("button", { name: `Remove ${name}`, exact: true });
    const undo = p.getByRole("button", {
      name: "Undo removal of first.png",
      exact: true,
    });
    await remove("first.png").click();
    await undo.waitFor({ timeout: 2500 });
    await p.locator("#back").click();
    await mixed.getByText("second.png", { exact: true }).waitFor();
    assert(!(await mixed.textContent()).includes("first.png"));
    await p.locator('[data-filter="all"]').click();
    await row(p, ids[1]).waitFor();
    assert(!(await mixed.textContent()).includes("second.png"));
    await row(p, ids[1]).click();
    assert(!(await undo.isVisible()));
    await p.locator("#back").click();
    await row(p, ids[0]).click();
    await undo.waitFor();
    await p.waitForFunction(
      () => !document.getElementById("undo-attachment").disabled,
    );
    await field.focus();
    const unchanged = await field.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          keyCode: 229,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert(unchanged, "Attachment undo must leave an IME boundary key alone");
    assert.equal(await list.locator("img").count(), 1);
    if (mobile) await undo.tap();
    else await field.press("Control+z");
    await list.locator("img").nth(1).waitFor();
    assert.deepEqual(
      await list
        .locator("img")
        .evaluateAll((images) => images.map((i) => i.src)),
      [imageUrl(png), imageUrl(second)],
    );
    await remove("first.png").click();
    await field.press("End");
    await field.pressSequentially("!");
    await field.press("Control+z");
    assert.equal(await field.inputValue(), "Caption edited");
    assert.equal(await list.locator("img").count(), 1);
    await undo.click();
    await uploads.setInputFiles(file("third.png"));
    await remove("third.png").waitFor();
    await list.locator("img").nth(2).waitFor();
    await remove("third.png").click();
    await p
      .getByRole("button", { name: "Undo removal of third.png" })
      .waitFor();
    assert.equal(sent.length, 0);
    await p.locator("#send").click();
    await count(p, 0);
    assert(
      !(await p.getByRole("button", { name: /^Undo removal/ }).isVisible()),
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0].threadId, ids[0]);
    assert.deepEqual(
      sent[0].input
        .filter((part) => part.type === "image")
        .map((part) => part.url),
      [imageUrl(png), imageUrl(second)],
    );
    await p.reload();
    await row(p, ids[0]).waitFor({ state: "attached" });
    assert.equal(await list.locator("li").count(), 0);
    await count(p, 0);
    assert.deepEqual(
      await p.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith("codex-attachment"),
        ),
      ),
      [],
    );

    await p.locator("#attach-image:enabled").waitFor();
    await p.evaluate(() => (window.failImageWrites = true));
    await uploads.setInputFiles(file("too-large.png"));
    await list.getByText("Reattach after reload").waitFor();
    await p.locator("#send:enabled").waitFor();
    await p.reload();
    const missing = list.getByRole("button", {
      name: "Reattach too-large.png",
    });
    await missing.waitFor();
    assert(await p.locator("#send").isDisabled());
    const [chooser] = await Promise.all([
      p.waitForEvent("filechooser"),
      missing.click(),
    ]);
    await chooser.setFiles(file("picked-again.png"));
    await list
      .getByRole("button", { name: "Remove picked-again.png" })
      .waitFor();
    await list.locator("img").waitFor();
    await p.reload();
    await list
      .getByRole("button", { name: "Remove picked-again.png" })
      .waitFor();
    await p.locator("#send:enabled").waitFor();
    assert.equal(await list.locator("li").count(), 1);
    assert.equal(sent.length, 1);
    await p.evaluate(() => (window.tightQuota = true));
    const writes = await p.evaluate(() => imageIO.writes);
    await field.pressSequentially("Prioritize the caption");
    await list.getByText("Reattach after reload").waitFor();
    assert.equal(await p.evaluate(() => imageIO.writes), writes);
    await p.reload();
    await list
      .getByRole("button", { name: "Reattach picked-again.png" })
      .waitFor();
    assert.equal(await field.inputValue(), "Prioritize the caption");
    assert(await p.locator("#send").isDisabled());
    await p.locator("#back").click();
    await drafts();
    await withFiles.click();
    await row(p, ids[0]).click();
    await list.getByRole("button", { name: "Remove picked-again.png" }).click();
    await p.locator("#back").click();
    await p.locator("#workspace.reading").waitFor({ state: "hidden" });
    assert(await withFiles.evaluate((el) => el === document.activeElement));
    await p.keyboard.press("Space");
    await mixed.getByText("Prioritize the caption", { exact: true }).waitFor();
    await row(p, ids[0]).click();
    await p.locator("#send:enabled").waitFor();
    await p.evaluate(() => {
      Storage.prototype.setItem = function () {
        throw new DOMException("Storage disabled", "SecurityError");
      };
    });
    await uploads.setInputFiles(file("in-memory.png"));
    await list.getByText("Reattach after reload").waitFor();
    await p.locator("#send").click();
    await count(p, 0);
    assert.equal(sent.length, 2);
    assert.equal(
      sent[1].input.find((part) => part.type === "image").url,
      imageUrl(png),
    );
    await p.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (blob) {
        window.finishImageRead = () => read.call(this, blob);
      };
    });
    await uploads.setInputFiles(file("still-reading.png"));
    await p.waitForFunction(() => typeof window.finishImageRead === "function");
    await remove("still-reading.png").click();
    await p.evaluate(() => window.finishImageRead());
    await p
      .getByRole("button", { name: "Undo removal of still-reading.png" })
      .click();
    await list.locator("img").waitFor();
    assert.equal(await list.locator("img").getAttribute("src"), imageUrl(png));
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await run(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
