const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const context = await browser.newContext();
    await fixture([])(context);
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(pages.map((page) => page.goto(`${origin}/device-pins.js`)));
    const scope = "a".repeat(64);
    const ids = [1, 2].map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
    const read = (key) => pages[0].evaluate(async (scope) =>
      (await import("/device-pins.js")).readDevicePins(scope), key);
    assert.deepEqual(await read(scope), []);
    const writes = await Promise.all(pages.map((page, i) =>
      page.evaluate(async ([scope, id]) =>
        (await import("/device-pins.js")).editDevicePins(scope, (pins) => [...pins, id]),
      [scope, ids[i]])));
    assert.deepEqual(writes.map((pins) => pins.length).sort(), [1, 2]);
    const ordered = await read(scope);
    assert.deepEqual([...ordered].sort(), ids);
    assert.deepEqual(await read("b".repeat(64)), []);
    const edit = (mode, key = scope) => pages[1].evaluate(async ([scope, mode]) =>
      (await import("/device-pins.js")).editDevicePins(scope, (pins) => {
        if (mode === "stale") throw new Error("The pin order changed.");
        if (mode === "duplicate") return [...pins, pins[0]];
        if (mode === "clear") return [];
        return pins.reverse();
      }), [key, mode]);
    await assert.rejects(edit("stale"), /The pin order changed/);
    await assert.rejects(edit("duplicate"), /device pin list is invalid/);
    assert.deepEqual(await read(scope), ordered);
    assert.deepEqual(await edit("reverse"), ordered.reverse());
    await pages[0].reload();
    assert.deepEqual(await read(scope), ordered);
    await assert.rejects(read(""), /device pin owner is unavailable/);

    const corrupt = "b".repeat(64);
    await pages[1].evaluate((scope) => new Promise((resolve, reject) => {
      const opening = indexedDB.open("codex-device-pins", 1);
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const tx = opening.result.transaction("pins", "readwrite");
        opening.result.close();
        tx.objectStore("pins").put(["invalid"], scope);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      };
    }), corrupt);
    await assert.rejects(read(corrupt), /device pin list is invalid/);
    await assert.rejects(edit("clear", corrupt), /device pin list is invalid/);
    await assert.rejects(read(corrupt), /device pin list is invalid/);
    assert.deepEqual(await edit("clear"), []);
    assert.deepEqual(await read(scope), []);
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
