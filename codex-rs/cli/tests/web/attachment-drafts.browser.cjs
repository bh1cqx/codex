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
    let socket;
    await fixture(ids, ({ peer, id, method, params }) => {
      socket = peer;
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
    await p.evaluate(async () => {
      const { TabAttachmentDrafts } = await import("/attachment-drafts.js");
      const isVolatile = TabAttachmentDrafts.prototype.isVolatile;
      window.attachmentChecks = 0;
      TabAttachmentDrafts.prototype.isVolatile = function (file) {
        window.attachmentChecks++;
        return isVolatile.call(this, file);
      };
    });
    socket.send(JSON.stringify({ method: "thread/name/updated", params: { threadId: ids[0], threadName: "Renamed fixture" } }));
    await p.locator("#conversation-title").getByText("Renamed fixture", { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => window.attachmentChecks), 0, "a session rename must reuse the attached file rows");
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
    await p.locator("#message:enabled").waitFor();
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
async function verifyFileUploads(browser) {
  const page = await browser.newPage();
  const uploads = [], turns = [];
  let hold, held, reject;
  try {
    await fixture(ids, ({ peer, id, method, params }) => {
      if (method === "web/promptAttachment/upload") {
        uploads.push(params);
        const reply = () => peer.send(JSON.stringify(reject
          ? { id, error: { code: -32000, message: "Upload unavailable" } }
          : { id, result: { path: "/attachments/fixture/" + params.name } }));
        if (hold) held = reply;
        else reply();
      } else if (method === "turn/start") {
        turns.push(params);
        peer.send(JSON.stringify({ id, result: {} }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + ids[0] + "#token=test");
    const picker = page.locator("#image-files"), attachments = page.locator("#attachments"),
      send = page.locator("#send"), name = "Quarterly notes.docx", bytes = Buffer.from([80, 75, 3, 4, 0, 255]),
      word = { name, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: bytes };
    const ready = () => page.waitForFunction(() => !document.getElementById("send").disabled);
    await page.getByRole("button", { name: "Attach files" }).waitFor();
    assert.equal(await picker.getAttribute("accept"), null);
    const oversized = { name: "Large archive.zip", mimeType: "application/zip", buffer: Buffer.alloc(12 * 1024 * 1024) };
    const almost = { ...oversized, name: 'Résumé "appendix".zip', buffer: oversized.buffer.subarray(48) };
    await picker.setInputFiles([oversized, word]);
    await page.locator("#notice").getByText(/Large archive\.zip/).waitFor();
    await attachments.getByText(name, { exact: true }).waitFor({ timeout: 3000 });
    assert.deepEqual(await attachments.locator(".attachment-name").allTextContents(), [name]);
    await picker.setInputFiles(almost);
    await page.locator("#notice").getByText(/Résumé "appendix"\.zip/).waitFor();
    assert.deepEqual(await attachments.locator(".attachment-name").allTextContents(), [name]);
    await ready();
    await page.reload();
    await attachments.getByText(name, { exact: true }).waitFor();
    assert.equal(await attachments.locator("img").count(), 0);
    assert.equal(uploads.length, 0);
    reject = true;
    await send.click();
    await page.locator("#notice").getByText("Upload unavailable").waitFor();
    assert.equal(turns.length, 0);
    await attachments.getByText(name, { exact: true }).waitFor();
    reject = false;
    const extra = await page.evaluate(() => {
      const results = [];
      for (const [event, name, bytes] of [["drop", "binary", [0, 128, 255]], ["paste", "empty", []]]) {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(bytes)], name, { type: "text/html" }));
        const target = document.querySelector(event === "paste" ? "#message" : "#composer");
        const e = new Event(event, { bubbles: true, cancelable: true });
        Object.defineProperty(e, event === "paste" ? "clipboardData" : "dataTransfer", { value: data });
        results.push(target.dispatchEvent(e));
      }
      return results;
    });
    assert.deepEqual(extra, [false, false]);
    await ready();
    await send.click();
    await attachments.waitFor({ state: "hidden" });
    await page.waitForFunction(() => !sessionStorage.getItem("codex-pending-side-drafts"));
    const names = [name, "binary", "empty"];
    assert.deepEqual(uploads.slice(1), names.map((name, i) => ({
      threadId: ids[0], name, dataBase64: [bytes, Buffer.from([0, 128, 255]), Buffer.alloc(0)][i].toString("base64"),
    })));
    assert.deepEqual(turns[0].input, names.map(name => ({
      type: "text", text: "Attached file " + JSON.stringify("/attachments/fixture/" + name), text_elements: [],
    })));

    await picker.setInputFiles(word);
    await ready();
    hold = true;
    await send.click();
    await attachments.waitFor({ state: "hidden" });
    await page.locator("#back").click();
    await row(page, ids[1]).click();
    await page.locator("#attach-image:enabled").waitFor();
    assert.equal(typeof held, "function");
    held();
    await page.locator("#notice").getByText(/session changed before delivery/i).waitFor();
    assert.equal(await attachments.locator("li").count(), 0);
    assert.equal(turns.length, 1);
    await page.locator("#back").click();
    await row(page, ids[0]).click();
    await attachments.getByText(name, { exact: true }).waitFor();
    await page.reload();
    await attachments.getByText(name, { exact: true }).waitFor();
    await ready();
  } finally {
    await page.close();
  }
}
async function pendingBatch(browser) {
  const page = await browser.newPage();
  try {
    await fixture(ids)(page);
    await page.addInitScript(() => {
      const slice = File.prototype.slice;
      File.prototype.slice = function (start, end, ...rest) {
        const blob = slice.call(this, start, end, ...rest);
        if (end === 12 && this.name === "slow.docx") {
          const header = blob.arrayBuffer.bind(blob);
          blob.arrayBuffer = () => new Promise(resolve => {
            window.finishRead = () => resolve(header());
          });
        }
        if (end === 12 && this.name === "broken.bin")
          blob.arrayBuffer = async () => { throw new Error("Reading broken.bin failed."); };
        return blob;
      };
    });
    await page.goto(`${origin}/?thread=${ids[0]}#token=test`);
    await page.locator("#attach-image:enabled").waitFor();
    const list = page.locator("#attachments"), picker = page.locator("#image-files");
    const doc = name => file(name, Buffer.from([0xff, 42]));
    await picker.setInputFiles([doc("slow.docx"), file("plot.png"), doc("broken.bin"), doc("notes")]);
    await list.getByText("plot.png", {exact:true}).waitFor();
    await list.getByText("notes", {exact:true}).waitFor();
    await page.getByText("Reading broken.bin failed.", {exact:true}).waitFor();
    assert(await page.locator("#send").isDisabled());
    await list.getByRole("button", {name:"Remove slow.docx"}).click();
    await page.locator("#send:enabled").waitFor();
    await picker.setInputFiles(doc("later.bin"));
    await list.getByText("later.bin", {exact:true}).waitFor();
    await page.evaluate(() => finishRead());
    await page.locator("#undo-attachment").click();
    await page.locator("#send:enabled").waitFor();
    const names = ["slow.docx", "plot.png", "notes", "later.bin"];
    assert.deepEqual(await list.locator(".attachment-name").allTextContents(), names);
    await page.reload();
    await page.locator("#send:enabled").waitFor();
    assert.deepEqual(await list.locator(".attachment-name").allTextContents(), names);

    await picker.setInputFiles([doc("slow.docx"), doc("keep.bin")]);
    await list.getByText("keep.bin", {exact:true}).waitFor();
    await page.reload();
    await list.getByRole("button", {name:"Reattach slow.docx"}).waitFor();
    assert(await page.locator("#send").isDisabled());
    assert.deepEqual((await list.locator(".attachment-name").allTextContents()).slice(-2), [
      "Reattach slow.docx", "keep.bin",
    ]);
  } finally { await page.close(); }
}
async function largeDraftFiles(browser) {
  const ctx = await browser.newContext(), page = await ctx.newPage(), id = ids[0];
  const bytes = Buffer.alloc(8 * 1024 * 1024, Buffer.from([0, 255, 42])), name = "Large collection.bin";
  let block = true, uploads = 0, starts = 0, firstUpload;
  const uploading = new Promise(resolve => { firstUpload = resolve; });
  try {
    await fixture(ids, ({ peer, id: request, method, params }) => {
      if (method === "web/promptAttachment/upload") {
        assert.equal(params.threadId, id);
        const expected = params.name === name ? bytes : bytes.subarray(0, 1024 * 1024);
        assert([name, "Collected notes.docx"].includes(params.name));
        assert(Buffer.from(params.dataBase64, "base64").equals(expected));
        uploads++;
        firstUpload();
        if (!block) peer.send(JSON.stringify({ id: request, result: { path: "/attachments/file.bin" } }));
      } else if (method === "turn/start") {
        starts++;
        peer.send(JSON.stringify({ id: request, result: {} }));
      } else return false;
      return true;
    })(ctx);
    await ctx.addInitScript(() => {
      const put = Storage.prototype.setItem;
      window.largeWrites = [];
      Storage.prototype.setItem = function (key, value) {
        if (value.length > 1024 * 1024) window.largeWrites.push(key);
        return put.call(this, key, value);
      };
      window.storedFileCount = () => new Promise((resolve, reject) => {
        const open = indexedDB.open("ccx-draft-files");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result, count = db.transaction("files").objectStore("files").count();
          count.onsuccess = () => resolve(count.result);
          db.close();
        };
      });
    });
    const address = origin + "/?thread=" + id + "#token=test";
    await page.goto(address);
    const files = page.locator("#image-files"), send = page.locator("#send"), list = page.locator("#attachments");
    const ready = () => page.waitForFunction(() => !document.getElementById("send").disabled &&
      !document.querySelector(".attachment-temporary"));
    const count = n => page.waitForFunction(async n => await window.storedFileCount() === n, n);
    await page.locator("#attach-image:enabled").waitFor();
    await files.setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
    await ready();
    await count(1);
    assert.deepEqual(await page.evaluate(() => largeWrites), []);
    const fresh = await ctx.newPage();
    await fresh.goto(address);
    await fresh.locator("#attach-image:enabled").waitFor();
    assert.equal(await fresh.locator("#attachments li").count(), 0);
    await fresh.close();
    const opened = ctx.waitForEvent("page");
    await page.evaluate(url => { window.open(url, "_blank"); }, address);
    const copy = await opened;
    await copy.locator("#send:enabled").waitFor();
    assert.notEqual(await page.evaluate(() => sessionStorage.getItem("ccx-draft-tab")),
      await copy.evaluate(() => sessionStorage.getItem("ccx-draft-tab")));
    await count(2);
    await page.reload();
    await ready();
    assert.equal(uploads, 0);
    await send.click();
    await page.waitForFunction(() => !!sessionStorage.getItem("codex-pending-side-drafts"));
    await list.waitFor({ state: "hidden" });
    await uploading;
    await count(2);
    await page.reload();
    const recovery = page.locator("#side-draft-recovery");
    await page.waitForFunction(() => !document.getElementById("side-draft-recovery").hidden ||
      (!document.getElementById("send").disabled && document.querySelector("#attachments li")));
    block = false;
    if (await recovery.isVisible()) {
      await recovery.locator("summary").click();
      await recovery.getByRole("button", { name: "Add to draft" }).click();
    }
    await ready();
    assert.deepEqual(await page.evaluate(() => largeWrites), []);
    await send.click();
    await page.waitForFunction(() => !sessionStorage.getItem("codex-pending-side-drafts"));
    await count(1);
    assert.equal(starts, 1);
    await copy.reload();
    await copy.waitForFunction(() => !document.getElementById("send").disabled);
    await copy.locator("#attachments").getByRole("button", { name: "Remove " + name }).click();
    await count(0);
    await copy.close();
    await files.setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
    await ready();
    await count(1);
    await list.getByRole("button", { name: "Remove " + name }).click();
    await count(0);

    await page.addInitScript(() => {
      Object.defineProperty(window, "indexedDB", { configurable: true, value: undefined });
    });
    await page.reload();
    await page.locator("#attach-image:enabled").waitFor();
    await files.setInputFiles({ name: "Small note.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
    await ready();
    await page.reload();
    await ready();
    await list.getByRole("button", { name: "Remove Small note.txt" }).click();
    const medium = { name: "Collected notes.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: bytes.subarray(0, 1024 * 1024) };
    const savedBodies = () => page.evaluate(() => Object.keys(sessionStorage).filter(k => k.includes("codex-attachment-body:")).length);
    await files.setInputFiles(medium);
    await ready();
    assert.equal(await savedBodies(), 1);
    await page.reload();
    await ready();
    await send.click();
    await page.waitForFunction(() => !sessionStorage.getItem("codex-pending-side-drafts"));
    assert.equal(starts, 2);
    assert.equal(await savedBodies(), 0);
    await files.setInputFiles(medium);
    await ready();
    await list.getByRole("button", { name: "Remove " + medium.name }).click();
    assert.equal(await savedBodies(), 0);
    await files.setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
    await list.getByText("Reattach after reload", { exact: true }).waitFor();
    await page.reload();
    await list.getByRole("button", { name: "Reattach " + name }).waitFor();
    assert(await send.isDisabled());
  } finally { await ctx.close(); }
}
async function recoverSubmittedDocuments(browser, fullStorage = false) {
  const ctx = await browser.newContext(), page = await ctx.newPage(), thread = ids[0];
  const names = Array.from({ length: 12 }, (_, i) => i === 0 ? "Roadmap.docx" : i === 1 ? "LICENSE" : `Notes ${i}.dat`);
  const files = names.map((name, i) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.alloc(i === 1 ? 0 : 192 * 1024, i + 1) }));
  let hold = true, submitted = 0;
  let started;
  const uploading = new Promise(resolve => { started = resolve; });
  try {
    await fixture([thread], ({ peer, id, method, params }) => {
      if (method === "web/promptAttachment/upload") {
        assert.equal(params.threadId, thread);
        const file = files.find(file => file.name === params.name);
        assert(file && file.buffer.equals(Buffer.from(params.dataBase64, "base64")));
        started();
        if (!hold) peer.send(JSON.stringify({ id, result: { path: "/files/" + file.name } }));
      } else if (method === "turn/start") {
        assert.deepEqual(params.input.map(part => part.text), ["Read the files.", ...names.map(name => "Attached file " + JSON.stringify("/files/" + name))]);
        submitted++;
        peer.send(JSON.stringify({ id, result: {} }));
      } else return false;
      return true;
    })(ctx);
    await page.addInitScript(() => Object.defineProperty(window, "indexedDB", { configurable: true, value: undefined }));
    await page.goto(origin + "/?thread=" + thread + "#token=test");
    const editor = page.locator("#message"), list = page.locator("#attachments"), send = page.locator("#send");
    await page.locator("#attach-image:enabled").waitFor();
    await editor.fill("Read the files.");
    await page.locator("#image-files").setInputFiles(files);
    await page.locator("#send:enabled").waitFor();
    if (fullStorage) await page.evaluate(() => {
      const storage = Storage.prototype.setItem;
      const count = () => Object.keys(sessionStorage).filter(key => key.startsWith("codex-attachment-body:")).length;
      const limit = count() - 1;
      Storage.prototype.setItem = function(key, value) {
        if ((key === "codex-pending-side-drafts" && count() > limit) ||
            (key.startsWith("codex-attachment-body:") && this.getItem(key) === null && count() >= limit))
          throw new DOMException("Quota reached", "QuotaExceededError");
        return storage.call(this, key, value);
      };
    });
    await send.click();
    await uploading;
    const saved = await page.evaluate(() => ({
      receipt: sessionStorage.getItem("codex-pending-side-drafts"),
      files: Object.keys(sessionStorage).filter(key => key.startsWith("codex-attachment-body:")).length,
    }));
    assert.equal(saved.files, files.length);
    if (fullStorage) {
      assert.equal(saved.receipt, null);
      assert(await editor.evaluate(node => node.readOnly));
    } else {
      assert.deepEqual(JSON.parse(saved.receipt)[0].images.map(file => file.storedPart?.name), names);
      assert(!saved.receipt.includes("base64,"));
    }
    await page.reload();
    const recovery = page.locator("#side-draft-recovery");
    await page.waitForFunction(() => !document.getElementById("side-draft-recovery").hidden ||
      (!document.getElementById("send").disabled && document.querySelector("#attachments li")));
    if (await recovery.isVisible()) {
      await recovery.locator("summary").click();
      await recovery.getByRole("button", { name: "Add to draft" }).click();
    }
    await page.locator("#send:enabled").waitFor();
    assert.deepEqual(await list.locator(".attachment-name").allTextContents(), names);
    assert.equal(await editor.inputValue(), "Read the files.");
    hold = false;
    await send.click();
    await page.waitForFunction(() => !sessionStorage.getItem("codex-pending-side-drafts"));
    assert.equal(submitted, 1);
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith("codex-attachment-body:")).length), 0);
  } finally { await ctx.close(); }
}
async function draftFileRetention(browser) {
  const page = await browser.newPage();
  try {
    await fixture([])(page);
    await page.route(origin + "/draft-test", route => route.fulfill({ contentType: "text/html", body: "" }));
    await page.goto(origin + "/draft-test");
    const result = await page.evaluate(async () => {
      const { TabAttachmentDrafts } = await import("/attachment-drafts.js");
      let done, ack = () => done(), files = new TabAttachmentDrafts(ack, "owner-a:");
      const body = { id: "one", name: "large.bin", part: { type: "file", name: "large.bin", blob: new Blob(["data"]) }, size: 0 };
      const update = async file => {
        const changed = new Promise(resolve => { done = resolve; });
        files.set("thread-a", [file]);
        await changed;
      };
      const put = IDBObjectStore.prototype.put, writes = [];
      IDBObjectStore.prototype.put = function (value, key) {
        writes.push(value.bytes instanceof Blob ? "blob" : "buffer");
        return put.call(this, value, key);
      };
      await update(body);
      IDBObjectStore.prototype.put = put;
      const open = indexedDB.open("ccx-draft-files");
      const db = await new Promise(resolve => { open.onsuccess = () => resolve(open.result); });
      const refs = sessionStorage.getItem("owner-a:codex-attachments:thread-a");
      const key = [sessionStorage.getItem("ccx-draft-tab"), "owner-a:", "thread-a", body.id];
      let legacyRestored;
      const written = db.transaction("files", "readwrite");
      written.objectStore("files").put({ bytes: Uint8Array.of(0, 255).buffer, expires: Date.now() + 60_000 }, key);
      await new Promise((resolve, reject) => {
        written.oncomplete = resolve;
        written.onabort = () => reject(written.error);
      });
      const ready = new Promise(resolve => { legacyRestored = resolve; });
      const reopening = new TabAttachmentDrafts(legacyRestored, "owner-a:");
      const [legacyFile] = reopening.get("thread-a");
      reopening.set("thread-a", []);
      reopening.set("thread-a", [legacyFile]);
      await ready;
      const legacy = [...new Uint8Array(await legacyFile.part.blob.arrayBuffer())];
      async function copy(scope, thread) {
        sessionStorage.setItem(scope + "codex-attachments:" + thread, refs);
        let ready;
        const changed = new Promise(resolve => { ready = resolve; });
        const [file] = new TabAttachmentDrafts(ready, scope).get(thread);
        await changed;
        return Boolean(file.missingInput);
      }
      const missingAfterUndo = await copy("owner-a:", "thread-a");
      const otherAccount = await copy("owner-b:", "thread-a"), otherSession = await copy("owner-a:", "thread-b");
      const tx = db.transaction("files", "readwrite"), store = tx.objectStore("files");
      for (let n = 0; n < 63; n++)
        store.put({ bytes: new ArrayBuffer(0), expires: Date.now() + 60_000 }, ["other", n]);
      store.put({ bytes: new ArrayBuffer(0), expires: Date.now() - 1 }, ["expired"]);
      await new Promise(resolve => { tx.oncomplete = resolve; });
      let filled;
      const changed = new Promise(resolve => { done = resolve; });
      const second = { ...body, id: "second" };
      files.set("thread-a", [body, second]);
      await changed;
      filled = !files.isVolatile(second) && !!sessionStorage.getItem("owner-a:codex-attachment-body:thread-a:second");
      const count = db.transaction("files").objectStore("files").count();
      const size = await new Promise(resolve => { count.onsuccess = () => resolve(count.result); });
      db.close();
      return { writes, legacy, missingAfterUndo, otherAccount, otherSession, filled, size };
    });
    const { writes, ...retained } = result;
    assert(writes.length === 1 || writes.length === 2);
    assert.deepEqual(writes, ["blob", "buffer"].slice(0, writes.length));
    assert.deepEqual(retained, { legacy: [0, 255], missingAfterUndo: false, otherAccount: true, otherSession: true, filled: true, size: 64 });
  } finally { await page.close(); }
}
async function batchedDraftWrites(browser) {
  const page = await browser.newPage();
  try {
    await fixture([])(page);
    await page.route(origin + "/draft-test", route => route.fulfill({ contentType: "text/html", body: "" }));
    await page.goto(origin + "/draft-test");
    const result = await page.evaluate(async () => {
      const { TabAttachmentDrafts } = await import("/attachment-drafts.js");
      const files = [1, 2, 3].map(i => ({ id: String(i), name: "Note " + i,
        part: { type: "file", name: "Note " + i, blob: new Blob([Uint8Array.of(i)]) }, size: 0 }));
      const commits = new Set(), store = IDBObjectStore.prototype, put = store.put;
      store.put = function (...args) {
        const tx = this.transaction;
        tx.addEventListener("complete", () => commits.add(tx), { once: true });
        return put.apply(this, args);
      };
      let changed;
      const drafts = new TabAttachmentDrafts(() => changed());
      const settle = async entries => {
        const saved = new Promise(resolve => {
          changed = () => { if (entries.every(file => !drafts.isSaving(file))) resolve(); };
        });
        drafts.set("thread", entries);
        await saved;
      };
      try {
        await settle(files);
        const open = indexedDB.open("ccx-draft-files");
        const db = await new Promise(resolve => { open.onsuccess = () => resolve(open.result); });
        const first = commits.size;
        const tx = db.transaction("files", "readwrite");
        for (let i = 0; i < 60; i++) tx.objectStore("files").put({ bytes: new ArrayBuffer(0),
          expires: Date.now() + 60000 }, ["other-tab", i]);
        await new Promise(resolve => { tx.oncomplete = resolve; });
        commits.clear();
        // One free slot, two new files and an overwrite in the same transaction.
        const extra = [4, 5, 6].map((i, n) => ({ ...files[0], id: n === 1 ? "1" : String(i),
          part: { ...files[0].part, blob: new Blob([Uint8Array.of(i)]) } }));
        const entries = [...files.slice(1), ...extra];
        await settle(entries);
        store.put = put;
        const count = db.transaction("files").objectStore("files").count();
        const size = await new Promise(resolve => { count.onsuccess = () => resolve(count.result); });
        const second = commits.size;
        db.close();
        let ready;
        const restored = new TabAttachmentDrafts(() => ready());
        const loaded = new Promise(resolve => { ready = resolve; });
        const rows = restored.get("thread");
        await loaded;
        const values = await Promise.all(rows.map(async file => {
          if (file.part.blob) return new Uint8Array(await file.part.blob.arrayBuffer())[0];
          return atob(file.part.url.split(",")[1]).charCodeAt(0);
        }));
        return { first, second, size, values, fallback: Boolean(rows.at(-1).part.url) };
      } finally { store.put = put; }
    });
    assert.deepEqual(result, { first: 1, second: 1, size: 64, values: [2, 3, 4, 5, 6], fallback: true });
  } finally { await page.close(); }
}
async function readAttachmentReferences(browser) {
  const page = await browser.newPage();
  try {
    await fixture([])(page);
    await page.route(origin + "/draft-test", route => route.fulfill({ contentType: "text/html", body: "" }));
    await page.goto(origin + "/draft-test");
    const result = await page.evaluate(async () => {
      const { TabAttachmentDrafts } = await import("/attachment-drafts.js");
      const scope = "codex-owner:example:", prefix = scope + "codex-attachments:";
      const file = [{ id: "one", name: "Project.png", part: { type: "image" }, body: true }];
      sessionStorage.setItem(prefix + "first", JSON.stringify(file));
      sessionStorage.setItem(prefix + "second", JSON.stringify(file));
      sessionStorage.setItem(prefix + "broken", "{");
      sessionStorage.setItem("codex-attachments:other", JSON.stringify(file));
      const get = Storage.prototype.getItem, parse = JSON.parse;
      const parsed = [];
      JSON.parse = function (text, ...rest) {
        parsed.push(text);
        return parse.call(this, text, ...rest);
      };
      const [first, second] = Object.keys(sessionStorage)
        .filter(key => key === prefix + "first" || key === prefix + "second")
        .map(key => key.slice(prefix.length));
      const drafts = new TabAttachmentDrafts(() => {}, scope);
      const initial = parsed.length;
      const names = drafts.names(second);
      const present = drafts.has(second);
      const inspected = parsed.length;
      const keys = [...drafts.keys()];
      const total = parsed.length;
      JSON.parse = parse;

      const body = "data:image/png;base64,AAAA";
      const bodyKey = thread => scope + "codex-attachment-body:" + thread + ":one";
      sessionStorage.setItem(bodyKey(first), body);
      sessionStorage.setItem(bodyKey(second), body);
      const put = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "caption" && get.call(this, bodyKey(first)) &&
            get.call(this, bodyKey(second)))
          throw new DOMException("Full", "QuotaExceededError");
        return put.call(this, key, value);
      };
      drafts.saveValue("caption", "Saved caption");
      const firstBody = get.call(sessionStorage, bodyKey(first));
      const remaining = new TabAttachmentDrafts(() => {}, scope).get(second)[0].part.url;

      const recovered = new TabAttachmentDrafts(() => {}, scope);
      Storage.prototype.getItem = function (key) {
        if (key === prefix + second) throw new DOMException("Unavailable", "SecurityError");
        return get.call(this, key);
      };
      const added = { id: "new", name: "New.png", part: { type: "localImage", path: "/new.png" } };
      const append = [...recovered.get(second), added];
      recovered.has(second);
      recovered.set(second, append);
      Storage.prototype.getItem = get;
      const reloaded = new TabAttachmentDrafts(() => {}, scope).names(second);
      return { initial, inspected, total, names, present, keys, order: [first, second], firstBody, remaining, body, reloaded };
    });
    assert.equal(result.initial, 0);
    assert.equal(result.inspected, 1);
    assert.equal(result.total, 3);
    assert.deepEqual(result.names, ["Project.png"]);
    assert.equal(result.present, true);
    assert.deepEqual(result.keys, result.order);
    assert.equal(result.firstBody, null);
    assert.equal(result.remaining, result.body);
    assert.deepEqual(result.reloaded, ["Project.png", "New.png"]);
  } finally {
    await page.close();
  }
}
async function saveTextUnderQuota(browser) {
  const page = await browser.newPage();
  try {
    await fixture([])(page);
    await page.route(origin + "/draft-test", route => route.fulfill({ contentType: "text/html", body: "" }));
    await page.goto(origin + "/draft-test");
    const result = await page.evaluate(async () => {
      const { TabAttachmentDrafts } = await import("/attachment-drafts.js");
      const ref = (id, body) => ({ id, name: id, part: { type: "file", name: id }, body });
      const key = id => "codex-attachment-body:other:" + id;
      const data = "data:application/octet-stream;base64,AP8=";
      let changed;
      const saved = new Promise(resolve => { changed = resolve; });
      const initial = new TabAttachmentDrafts(() => changed());
      initial.set("other", [{ id: "indexed", name: "indexed", size: 0,
        part: { type: "file", name: "indexed", blob: new Blob(["indexed bytes"]) } }]);
      await saved;
      sessionStorage.setItem("codex-attachments:other", JSON.stringify([
        ref("indexed", "indexed"), ref("small", true), ref("fallback", "indexed"),
      ]));
      for (const id of ["small", "fallback"]) sessionStorage.setItem(key(id), data);
      const get = IDBObjectStore.prototype.get, put = Storage.prototype.setItem, reads = [], transactions = new Set();
      let failRead = true, failure;
      IDBObjectStore.prototype.get = function (id) {
        reads.push(id.at(-1));
        transactions.add(this.transaction);
        if (id.at(-1) === "fallback" && failRead) {
          failRead = false;
          const request = this.add(null, [...id.slice(0, -1), "indexed"]);
          request.addEventListener("error", () => { failure = request.error.name; });
          return request;
        }
        return get.call(this, id);
      };
      Storage.prototype.setItem = function (id, value) {
        if (id === "caption" && ["small", "fallback"].some(file => this.getItem(key(file))))
          throw new DOMException("Full", "QuotaExceededError");
        return put.call(this, id, value);
      };
      let retained = true;
      const drafts = new TabAttachmentDrafts(() => changed(), "", (_, id) => retained && id === "fallback");
      const wrote = drafts.saveValue("caption", "Remember this");
      await new Promise(resolve => setTimeout(resolve, 0));
      const quotaReads = reads.slice(), held = [...drafts.volatileFiles()].map(({ file }) => file.id);
      let files;
      const restored = new Promise(resolve => { changed = () => {
        if (files?.every(file => file.part || file.missingInput)) resolve();
      }; });
      files = drafts.get("other");
      drafts.set("other", files.filter(file => file.id !== "fallback"));
      const queued = { id: "fallback", storedPart: { type: "file", name: "fallback" } };
      await drafts.restoreFiles("other", [queued]);
      changed();
      await restored;
      const contents = [await files[0].part.blob.text(), files[1].part.url, files[2].part.url];
      drafts.flushEvicted();
      const flushed = ["small", "fallback"].every(id => sessionStorage.getItem(key(id)) === data);
      retained = false;
      drafts.releaseFile("other", queued);
      return { wrote, quotaReads, held, contents, data, reads, failure, transactions: transactions.size, flushed, queued: queued.part.url,
        released: !sessionStorage.getItem(key("fallback")), volatile: drafts.hasVolatileFiles() };
    });
    assert(result.wrote && result.flushed && result.released && !result.volatile);
    assert.deepEqual(result.quotaReads, []);
    assert.deepEqual(result.held, ["small", "fallback"]);
    assert.deepEqual(result.contents, ["indexed bytes", result.data, result.data]);
    assert.deepEqual(result.reads, ["indexed", "fallback", "fallback"]);
    assert.equal(result.transactions, 2);
    assert.equal(result.failure, "ConstraintError");
    assert.equal(result.queued, result.data);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await pendingBatch(browser);
    await draftFileRetention(browser);
    await batchedDraftWrites(browser);
    await largeDraftFiles(browser);
    await recoverSubmittedDocuments(browser);
    await recoverSubmittedDocuments(browser, true);
    await verifyFileUploads(browser);
    await readAttachmentReferences(browser);
    await saveTextUnderQuota(browser);
    for (const mobile of [false, true]) await run(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
