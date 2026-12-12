const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const title = "דוח 42 (v2)";
const prompt = "راجع الملف 42!";
const reply = "שלום `build:42` [מדריך](https://example.org/docs)!";
const rendered = "שלום build:42 מדריך!";

async function check(browser, width) {
  const context = await browser.newContext({
    viewport: { width, height: 750 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  try {
    const page = await context.newPage();
    const items = [
      {
        id: "prompt",
        type: "userMessage",
        content: [{ type: "text", text: prompt }],
      },
      {
        id: "reply",
        type: "agentMessage",
        text: `${reply}\n\nEnglish 42.\n\n\`\`\`sh\nprintf '%s' 42\n\`\`\``,
      },
    ];
    const thread = {
      id,
      name: title,
      cwd: "/project",
      updatedAt: 1,
      status: { type: "idle" },
      historyMode: "paginated",
    };
    const turn = { id: "turn", status: "completed", items };
    await fixture([id], ({ peer, id: seq, method, params }) => {
      let result;
      if (method === "thread/list")
        result = {
          data: params.sectionId || params.sourceKinds?.length ? [] : [thread],
          nextCursor: null,
        };
      else if (method === "thread/resume")
        result = {
          thread,
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      else if (method === "thread/turns/list")
        result = { data: [turn], nextCursor: null };
      else return false;
      peer.send(JSON.stringify({ id: seq, result }));
      return true;
    })(context);
    await page.goto(origin + "/#token=test");
    const row = page.locator(".session-row").first();
    await row.waitFor();
    const dir = (el) => getComputedStyle(el).direction;
    await page.locator("#switch-session").click();
    assert.equal(
      await page.locator("#navigator-list strong").first().evaluate(dir),
      "rtl",
    );
    await page.locator("#navigator-search").press("Escape");
    await row.click();
    const answer = page.locator('[data-item-id="reply"]');
    const paragraph = answer.locator(".rich p").first();
    await paragraph.waitFor();
    assert.equal(await paragraph.evaluate(dir), "rtl");
    assert.equal(await answer.locator(".rich p").nth(1).evaluate(dir), "ltr");
    assert.equal(
      await page.locator(".user-content .plain").evaluate(dir),
      "rtl",
    );
    assert.equal(
      await page.locator("#conversation-title").evaluate(dir),
      "rtl",
    );
    assert.equal(await paragraph.locator("code").evaluate(dir), "ltr");
    assert.equal(await answer.locator("pre").evaluate(dir), "ltr");
    const result = await paragraph.evaluate((p) => {
      const rectangle = (node, start, end) => {
        const range = new Range();
        range.setStart(node, start);
        range.setEnd(node, end);
        return range.getBoundingClientRect();
      };
      const first = rectangle(p.firstChild, 0, 1);
      const last = rectangle(
        p.lastChild,
        p.lastChild.length - 1,
        p.lastChild.length,
      );
      const range = new Range();
      range.selectNodeContents(p);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return { first: first.x, last: last.x, selected: selection.toString() };
    });
    assert(
      result.last < result.first,
      "Final punctuation belongs to the left of the Hebrew sentence",
    );
    assert.equal(result.selected, rendered);
    assert.equal(
      await paragraph.getByRole("link").getAttribute("href"),
      "https://example.org/docs",
    );
    await page.locator("#back").click();
    await page.locator("#query").fill("דוח");
    assert.equal(await row.locator(".row-title mark").innerText(), "דוח");
    assert.equal(await row.locator(".row-title bdi").evaluate(dir), "rtl");
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
