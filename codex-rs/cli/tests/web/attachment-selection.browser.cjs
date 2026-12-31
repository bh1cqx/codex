const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");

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
      assert.deepEqual(names, [abandonFirst ? "second.png" : "first.png", "notes.docx", "small.png", "README"]);
      assert.deepEqual(reads.map(row => row.name).sort(),
        abandonFirst ? ["first.png", "second.png", "small.png"] : ["first.png", "small.png"]);
      assert(peakReads <= 4);
    } finally { await page.close(); }
  }
}

module.exports = { measureSelection };
if (require.main === module) (async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { await verify(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
