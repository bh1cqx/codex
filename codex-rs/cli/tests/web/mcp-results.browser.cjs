const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const first = "Two measurements\n12 and 24";
const last = "The chart shows both samples.";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4MzMNAAQAAcw+Mn8tAAAAAElFTkSuQmCC";
const opaque = Buffer.from("fixture media bytes").toString("base64");
const structured = { samples: [12, 24] };
const call = {
  id: "chart",
  type: "mcpToolCall",
  server: "reports",
  tool: "chart",
  status: "completed",
  arguments: { period: "morning" },
  result: {
    content: [
      { type: "text", text: first },
      {
        type: "image",
        mimeType: "IMAGE/PNG",
        data: `DATA:IMAGE/PNG;BASE64,${png}`,
      },
      { type: "audio", mimeType: "audio/wav", data: opaque },
      { type: "image", mimeType: "image/svg+xml", data: opaque },
      { type: "text", text: last },
    ],
    structuredContent: structured,
  },
};

async function check(browser, touch) {
  const context = await browser.newContext({
    viewport: { width: touch ? 320 : 1360, height: 844 },
    hasTouch: touch,
    isMobile: touch,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await fixture([threadId], ({ method, peer, id }) => {
      if (method !== "thread/resume") return false;
      peer.send(
        JSON.stringify({
          id,
          result: {
            thread: { id: threadId, name: "Chart", status: { type: "idle" } },
            initialTurnsPage: {
              data: [{ id: "finished", status: "completed", items: [call] }],
              nextCursor: null,
            },
          },
        }),
      );
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const row = page.locator('details[data-item-id="chart"]');
    const summary = row.locator("summary");
    await summary.waitFor();
    assert.equal(await row.locator("img").count(), 0);
    if (touch) await summary.tap();
    else await summary.click();
    const body = row.locator(".tool-content");
    await body.waitFor();
    const text = await body.innerText();
    assert(text.includes(first), "MCP text blocks must preserve real newlines");
    assert(text.includes(last));
    assert(!text.includes(png) && !text.includes(opaque));

    const image = body.getByRole("img");
    assert.equal(await image.count(), 1);
    const lines = await image.evaluate(async (img) => {
      await img.decode();
      const range = new Range();
      range.selectNodeContents(img.closest(".tool-content"));
      range.setEndBefore(img);
      return { before: range.toString(), width: img.naturalWidth };
    });
    assert.equal(lines.width, 1);
    assert(lines.before.includes(first) && !lines.before.includes(last));
    assert.match(text.slice(text.indexOf(first), text.indexOf(last)), /audio/i);
    assert.match(text.slice(text.indexOf(first), text.indexOf(last)), /image/i);
    const fields = body.locator("pre").filter({ hasText: '"samples"' });
    const selected = await fields.evaluate((pre) => {
      const range = new Range();
      range.selectNodeContents(pre);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return getSelection().toString();
    });
    assert.deepEqual(JSON.parse(selected), structured);
    if (!touch && browser.browserType().name() === "chromium") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.keyboard.press("Control+c");
      await page.waitForFunction(
        async (s) => (await navigator.clipboard.readText()) === s,
        selected,
      );
    }
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await check(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
