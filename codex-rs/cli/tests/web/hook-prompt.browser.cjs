const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const threadId = "00000000-0000-4000-8000-000000000001";
const literal =
  '<hook_prompt hook_run_id="sample">A quoted prompt.</hook_prompt>';
const fragments = [
  {
    text: "  Keep the indentation.\n    <mark>**literal** & code</mark>\n",
    hookRunId: "one",
  },
  { text: " \t ", hookRunId: "two" },
  { text: "sample".repeat(80), hookRunId: "run-".repeat(30) },
];
const hook = { id: "stop-message", type: "hookPrompt", fragments };
const empty = { id: "empty", type: "hookPrompt", fragments: [] };

async function verify(browser, width, font) {
  const touch = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  try {
    const turn = {
      id: "synthetic-turn",
      status: "inProgress",
      itemsView: "full",
      items: [
        {
          id: "literal",
          type: "userMessage",
          content: [{ type: "text", text: literal }],
        },
      ],
    };
    let peer;
    await fixture([threadId], (rpc) => {
      const send = (result) =>
        rpc.peer.send(JSON.stringify({ id: rpc.id, result }));
      if (rpc.method === "web/preferences/get") {
        const sizes = font ? { other: font } : {};
        send({
          colorScheme: "system",
          palette: "github",
          desktopFontSizes: sizes,
          mobileFontSizes: sizes,
        });
      } else if (rpc.method === "thread/resume") {
        peer = rpc.peer;
        send({
          thread: {
            id: threadId,
            name: "Hook sample",
            status: { type: "active" },
          },
          initialTurnsPage: { data: [turn], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${threadId}#token=test`);
    const messages = page.locator("#messages");
    const prompt = messages.locator('article[data-item-id="literal"] .plain');
    await prompt.waitFor();
    const notify = (method, item) =>
      peer.send(
        JSON.stringify({
          method,
          params: { threadId, turnId: turn.id, item },
        }),
      );
    notify("item/started", hook);
    notify("item/completed", hook);
    notify("item/completed", empty);
    const row = messages.locator('details[data-item-id="stop-message"]');
    const summary = row.locator(":scope > summary");
    for (const saved of [false, true]) {
      if (saved) {
        turn.items.push(hook, empty);
        await page.reload();
      }
      await summary.waitFor();
      assert.equal(await prompt.textContent(), literal);
      assert.equal(await row.count(), 1);
      assert.equal(await row.getAttribute("data-turn-id"), turn.id);
      assert.equal(await summary.innerText(), "Hook prompt");
      assert.equal(await row.locator(".tool-content").count(), 0);
      assert.equal(
        await row.evaluate((n) => n.closest(".activity-group")),
        null,
      );
      if (touch) {
        assert((await summary.boundingBox()).height >= 44);
        await summary.tap();
      } else await summary.press("Enter");
      const runs = row.locator(".tool-content dl");
      await runs.waitFor();
      assert.deepEqual(
        await runs.getByRole("term").allTextContents(),
        fragments.map((f) => "Run " + f.hookRunId),
      );
      assert.deepEqual(
        await runs.getByRole("definition").allTextContents(),
        fragments.map((f) => f.text),
      );
      assert.equal(await runs.locator("mark,b,strong,a,img,pre").count(), 0);
      const copied = await runs
        .getByRole("definition")
        .first()
        .evaluate((n) => {
          const range = new Range();
          range.selectNodeContents(n.firstChild);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          const data = new DataTransfer();
          const event = new Event("copy", { bubbles: true, cancelable: true });
          Object.defineProperty(event, "clipboardData", { value: data });
          n.dispatchEvent(event);
          selection.removeAllRanges();
          return data.getData("text/plain");
        });
      assert.equal(copied, fragments[0].text);
      const layout = await runs.evaluate((list) => ({
        fits: [list, ...list.children].every(
          (n) => n.scrollWidth <= n.clientWidth + 1,
        ),
        viewport: document.documentElement.scrollWidth <= innerWidth + 1,
        font: getComputedStyle(list.querySelector("dd")).fontSize,
      }));
      assert(layout.fits && layout.viewport);
      if (font) assert.equal(layout.font, font + "px");
      const blank = messages.locator('details[data-item-id="empty"]');
      await blank.locator("summary").click();
      await blank.getByText("No prompt text.", { exact: true }).waitFor();
    }
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [320, 1360])
      for (const font of [null, 24]) await verify(browser, width, font);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
