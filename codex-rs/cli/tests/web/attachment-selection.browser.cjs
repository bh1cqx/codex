const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");

const large = 7 * 1024 * 1024;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC", "base64");

async function measureSelection(page, abandonFirst = false) {
  await page.locator("#attach-image:enabled").waitFor();
  await page.evaluate(() => {
    const slices = new WeakMap(), slice = File.prototype.slice, read = FileReader.prototype.readAsDataURL;
    window.imageReads = [];
    let active = 0;
    window.peakReads = 0;
    const begin = () => { window.peakReads = Math.max(window.peakReads, ++active); };
    File.prototype.slice = function (...args) {
      const blob = slice.apply(this, args);
      slices.set(blob, this.name);
      if (args[1] === 12) {
        const header = blob.arrayBuffer.bind(blob);
        blob.arrayBuffer = async () => {
          begin();
          try { return await header(); } finally { active--; }
        };
      }
      return blob;
    };
    FileReader.prototype.readAsDataURL = function (blob) {
      const name = slices.get(blob);
      begin();
      this.addEventListener("loadend", () => active--, { once: true });
      if (name && blob.type.startsWith("image/")) imageReads.push({ name, bytes: blob.size });
      if (name === "first.png") window.releaseFirst = () => read.call(this, blob);
      else read.call(this, blob);
    };
  });
  const padded = Buffer.alloc(large);
  png.copy(padded);
  const image = name => ({ name, mimeType: "image/png", buffer: padded });
  await page.locator("#image-files").setInputFiles([image("first.png"), image("second.png")]);
  await page.waitForFunction(() => typeof window.releaseFirst === "function");
  await page.evaluate(({ header, large }) => {
    const zeros = new Blob([new Uint8Array(large - header.length)]), signature = Uint8Array.from(header);
    const drop = new DataTransfer(), paste = new DataTransfer();
    for (let i = 0; i < 4; i++) drop.items.add(new File([signature, zeros], `drop-${i}.png`));
    drop.items.add(new File([new Uint8Array([80, 75, 3, 4, 0, 255])], "notes.docx"));
    paste.items.add(new File([signature], "small.png"));
    paste.items.add(new File(["notes"], "README"));
    for (const [type, data] of [["drop", drop], ["paste", paste]]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, type === "drop" ? "dataTransfer" : "clipboardData", { value: data });
      document.querySelector(type === "drop" ? "#composer" : "#message").dispatchEvent(event);
    }
  }, { header: [...png], large });
  const files = page.locator("#attachments .attachment-name");
  await page.locator("#attachments").getByText("notes.docx", { exact: true }).waitFor();
  await page.locator("#attachments").getByText("README", { exact: true }).waitFor();
  const beforeRelease = await files.allTextContents();
  if (abandonFirst) {
    await page.getByRole("button", { name: "Remove first.png" }).click();
    await page.locator("#attachments").getByText("second.png", { exact: true }).waitFor();
  }
  await page.evaluate(() => releaseFirst());
  await page.locator("#send:enabled").waitFor();
  return { beforeRelease, names: await files.allTextContents(), ...await page.evaluate(() => ({ reads: imageReads, peakReads })) };
}

async function verify(browser) {
  const { fixture, origin } = require("./row-actions.browser.cjs"), id = "00000000-0000-4000-8000-000000000001";
  for (const abandonFirst of [false, true]) {
    const page = await browser.newPage();
    try {
      await fixture([id])(page);
      await page.goto(origin + "/?thread=" + id + "#token=test");
      const { beforeRelease, names, reads, peakReads } = await measureSelection(page, abandonFirst);
      assert(beforeRelease.includes("Reading first.png…"));
      assert.deepEqual(names, [
        ...(abandonFirst ? [] : ["first.png"]), "second.png", "drop-0.png", "drop-1.png",
        "drop-2.png", "drop-3.png", "notes.docx", "small.png", "README",
      ]);
      assert.deepEqual(reads.map(row => row.name).sort(),
        abandonFirst ? ["first.png", "second.png", "small.png"] : ["first.png", "small.png"]);
      assert(peakReads <= 4);
    } finally { await page.close(); }
  }
}

async function ordinaryFiles(browser, binary) {
  const { fixture, origin } = require("./row-actions.browser.cjs");
  const page = await browser.newPage(), thread = "00000000-0000-4000-8000-000000000001";
  const names = ["Meeting notes.docx", "LICENSE", "boundary.bin"];
  const bytes = [Buffer.from([80, 75, 3, 4, 0, 255]), Buffer.alloc(0), Buffer.alloc(256 * 1024, 0xa5)];
  let sendBinary = binary;
  const uploads = [], turns = [];
  try {
    await page.addInitScript(() => {
      const read = FileReader.prototype.readAsDataURL;
      window.documentReads = [];
      FileReader.prototype.readAsDataURL = function (blob) {
        if (blob.type === "application/octet-stream") documentReads.push(blob.size);
        return read.call(this, blob);
      };
    });
    if (binary) await page.addInitScript(() => {
      if (sessionStorage.getItem("ccx-draft-tab")) return;
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (...args) {
        const request = open.apply(this, args);
        if (args[0] === "ccx-draft-files") request.addEventListener("success", event => {
          event.stopImmediatePropagation();
          window.releaseDraftWrites = () => request.onsuccess.call(request, event);
        }, { once: true });
        return request;
      };
    });
    await fixture([thread], ({ peer, id, method, params }) => {
      if (method === "initialize") peer.send(JSON.stringify({ id, result: { webSavedOpening: true, webBinaryPromptFiles: sendBinary } }));
      else if (method === "web/promptAttachment/upload") {
        uploads.push({ name: params.name, bytes: Buffer.from(params.dataBase64, "base64") });
        peer.send(JSON.stringify({ id, result: { path: "/files/" + params.name } }));
      } else if (method === "turn/start") {
        turns.push(params.input);
        peer.send(JSON.stringify({ id, result: {} }));
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + thread + "#token=test");
    await page.locator("#attach-image:enabled").waitFor();
    await page.locator("#image-files").setInputFiles(names.map((name, i) => ({
      name, mimeType: "application/octet-stream", buffer: bytes[i],
    })));
    const ready = () => page.waitForFunction(() => !document.getElementById("send").disabled &&
      !document.querySelector("#attachments .attachment-temporary"));
    if (binary) {
      await page.waitForFunction(() => typeof window.releaseDraftWrites === "function");
      await expect(page.locator("#attachments .attachment-temporary").first()).toHaveText("Saving draft…");
      await page.locator("#message").fill("Still typing");
      await expect(page.locator("#send")).toBeDisabled();
      await page.locator("#message").fill("");
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await page.evaluate(() => {
        const frame = window.requestAnimationFrame.bind(window);
        const pending = [];
        window.requestAnimationFrame = paint => pending.push(paint);
        window.resumeDraftFrames = () => {
          window.requestAnimationFrame = frame;
          pending.forEach(frame);
          return pending.length;
        };
        releaseDraftWrites();
      });
      await page.waitForFunction(() => !document.getElementById("send").disabled &&
        !document.querySelector("#attachments .attachment-temporary"), undefined, { polling: 20, timeout: 5000 });
      assert(await page.evaluate(() => resumeDraftFrames()) > 0);
    }
    await ready();
    assert.deepEqual(await page.locator("#attachments .attachment-name").allTextContents(), names);
    assert.deepEqual(await page.evaluate(() => documentReads.sort((a, b) => a - b)), binary ? [] : [0, 6, 256 * 1024]);
    assert.equal(uploads.length, 0);
    sendBinary = false;
    await page.reload();
    await ready();
    await page.locator("#send").click();
    await expect.poll(() => turns.map(input => input.map(part => part.text))).toEqual([
      names.map(name => "Attached file " + JSON.stringify("/files/" + name)),
    ]);
    assert.deepEqual(names.map(name => uploads.find(file => file.name === name)?.bytes), bytes);
    assert.equal(uploads.length, names.length);
    assert.deepEqual(await page.evaluate(() => documentReads.sort((a, b) => a - b)), binary ? [0, 6, 256 * 1024] : []);
  } finally { await page.close(); }
}

async function largeFiles(browser, width) {
  const { fixture, origin } = require("./row-actions.browser.cjs");
  const thread = "00000000-0000-4000-8000-000000000001";
  const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: width < 600, hasTouch: width < 600 });
  const names = ["README", "Long proposal.docx", "Diagram.png"];
  const bytes = [Buffer.from([0, 255]), Buffer.alloc(13 * 1024 * 1024, 85), Buffer.alloc(13 * 1024 * 1024)];
  bytes[1].write("PK\x03\x04");
  png.copy(bytes[2]);
  let binary = true;
  const uploads = [], turns = [];
  try {
    await page.addInitScript(() => {
      window.encodedFiles = [];
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        encodedFiles.push(file.size);
        return read.call(this, file);
      };
    });
    await fixture([thread], ({ peer, id, method, params }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ webSavedOpening: true, webBinaryPromptFiles: binary });
      else if (method === "web/promptAttachment/upload") {
        uploads.push(params.name);
        reply({ path: "/upload/" + params.name });
      } else if (method === "turn/start") {
        turns.push(params.input);
        reply({});
      } else return false;
      return true;
    })({
      route: (...args) => page.route(...args),
      routeWebSocket: (url, install) => page.routeWebSocket(url, peer => install({
        send: data => peer.send(data),
        onMessage: receive => peer.onMessage(frame => {
          if (!Buffer.isBuffer(frame)) return receive(frame);
          const end = frame.indexOf(10);
          const header = JSON.parse(frame.subarray(0, end));
          assert.equal(header.threadId, thread);
          assert(frame.subarray(end + 1).equals(bytes[names.indexOf(header.name)]));
          uploads.push(header.name);
          peer.send(JSON.stringify({ id: header.id, result: { path: "/upload/" + header.name } }));
        }),
      })),
    });
    await page.goto(origin + "/?thread=" + thread + "#token=test");
    await page.locator("#attach-image:enabled").waitFor();
    await page.locator("#image-files").setInputFiles(names.map((name, i) => ({
      name, mimeType: "application/octet-stream", buffer: bytes[i],
    })));
    const ready = () => page.waitForFunction(() => !document.getElementById("send").disabled &&
      !document.querySelector(".attachment-temporary"));
    await ready();
    const files = page.locator("#attachments .attachment-name");
    await expect(files).toHaveText(names);
    assert.equal(await page.locator("#attachments img").count(), 0);
    assert.deepEqual(await page.evaluate(() => encodedFiles), []);
    binary = false;
    await page.reload();
    await ready();
    await page.locator("#send").click();
    await page.getByText(/Long proposal\.docx.*exceeds the 16 MiB encoded upload limit/).waitFor();
    await expect(files).toHaveText(names);
    assert.deepEqual(await page.evaluate(() => encodedFiles), []);
    assert.deepEqual(uploads, []);
    assert.deepEqual(turns, []);
    binary = true;
    await page.reload();
    await ready();
    await page.locator("#send").click();
    await expect.poll(() => turns.map(input => input.map(part => part.text))).toEqual([
      names.map(name => "Attached file " + JSON.stringify("/upload/" + name)),
    ]);
    assert.deepEqual(uploads.sort(), [...names].sort());
    assert.deepEqual(await page.evaluate(() => encodedFiles), []);

    const medium = { mimeType: "image/png", buffer: bytes[2].subarray(0, large) };
    const picker = page.locator("#image-files");
    await picker.setInputFiles({ ...medium, name: "First.png" });
    await page.locator("#attachments img").waitFor();
    await page.getByRole("button", { name: "Remove First.png" }).click();
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        if (file.type === "image/png") window.resumeImage = () => read.call(this, file);
        else read.call(this, file);
      };
    });
    await picker.setInputFiles({ ...medium, name: "Second.png" });
    await page.waitForFunction(() => typeof window.resumeImage === "function");
    await page.locator("#undo-attachment").click();
    await page.evaluate(() => resumeImage());
    await expect(files).toHaveText(["First.png", "Second.png"]);
    await expect(page.locator("#attachments img")).toHaveCount(1);
    assert.equal(await page.locator("#attachments li").nth(1).locator("img").count(), 0);
  } finally { await page.close(); }
}

module.exports = { measureSelection };
if (require.main === module) (async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    await verify(browser);
    for (const binary of [false, true]) await ordinaryFiles(browser, binary);
    for (const width of [1200, 390]) await largeFiles(browser, width);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
