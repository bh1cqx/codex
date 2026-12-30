const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const emptyId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const failedId = "00000000-0000-4000-8000-000000000003";
const shortId = "00000000-0000-4000-8000-000000000004";
const outcome =
  "Checkout validation passed. The invoices are ready for rollout.";
const title = "Release checklist east";
const reply = "The report is ready.";

async function verify(browser) {
  const page = await browser.newPage({ viewport: { width: 761, height: 800 } });
  let socket;
  let received = false;
  const threads = [emptyId, otherId, failedId, shortId].map((id) => ({
    id,
    name: id === emptyId ? title : "Another session",
    status: { type: "idle" },
    cwd: "/studio/reports",
    historyMode: "paginated",
    updatedAt: 5,
  }));
  try {
    await fixture([], ({ id, peer, method, params }) => {
      socket = peer;
      let result;
      if (method === "web/preferences/get") {
        result = {
          colorScheme: "light",
          palette: "github",
          desktopFontSizes: { other: 24 },
          mobileFontSizes: { other: 24 },
        };
      } else if (method === "thread/list") {
        result = {
          data:
            params.archived || params.sectionId || params.sourceKinds?.length
              ? []
              : threads,
          nextCursor: null,
        };
      } else if (method === "thread/turns/list") {
        const turns = [];
        if (params.threadId === failedId)
          turns.push({ id: "turn", status: "failed" });
        else if (params.threadId !== emptyId || received) {
          turns.push({ id: "turn", status: "completed" });
        }
        result = { data: turns, nextCursor: null };
      } else if (method === "thread/items/list") {
        const messages =
          params.threadId === shortId
            ? ["Go?", "Yes."]
            : params.threadId === otherId
              ? ["Compare the two checkout runs before rollout.", outcome]
              : [null, reply];
        const [prompt, answer] = messages;
        const items = [{ type: "agentMessage", id: "message", text: answer }];
        if (prompt)
          items.push({
            type: "userMessage",
            id: "prompt",
            content: [{ type: "text", text: prompt }],
          });
        result = {
          data:
            params.threadId === failedId
              ? []
              : items.map((item) => ({ turnId: "turn", item })),
          nextCursor: null,
        };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/#token=sample`);
    const row = (id) => page.locator(`.session-row[data-thread-id="${id}"]`);
    const empty = row(emptyId);
    await empty.waitFor();
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector(".row-project")).fontSize ===
        "24px",
    );
    const populated = row(otherId);
    await populated.locator(".snippet").getByText(outcome).waitFor();
    for (const role of ["user", "agent"]) {
      const label = populated.locator(`.snippet-line.${role} b`);
      assert(
        await label.evaluate(
          (el) => getComputedStyle(el).color === getComputedStyle(el.parentElement).color,
        ),
      );
    }
    const name = empty.locator(".row-title");
    assert(
      await name.evaluate((n) => {
        const text = document.createRange();
        text.selectNodeContents(n.querySelector("bdi"));
        return (
          text.getBoundingClientRect().right <=
          n.getBoundingClientRect().right + 1
        );
      }),
      "The full name fits across the empty preview column",
    );
    const box = (node, selector) => node.locator(selector).boundingBox();
    const filledWidth = (await box(populated, ".identity")).width;
    assert((await box(empty, ".identity")).width > filledWidth + 50);
    const failed = row(failedId);
    await failed.getByText("Last turn failed", { exact: true }).waitFor();
    assert.equal((await box(failed, ".identity")).width, filledWidth);
    assert.equal(
      (await box(empty, ".row-time")).x,
      (await box(populated, ".row-time")).x,
    );
    assert.equal(
      (await box(empty, ".pill")).x,
      (await box(populated, ".pill")).x,
    );

    await page.locator("#query").fill("checklist");
    await empty.locator(".row-title mark").getByText("checklist").waitFor();
    await page.locator("#query").fill("");
    await empty.focus();
    received = true;
    threads[0].status = { type: "active", activeFlags: [] };
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: { threadId: emptyId, status: threads[0].status },
      }),
    );
    await empty.locator(".snippet").getByText(reply).waitFor();
    assert.equal((await box(empty, ".identity")).width, filledWidth);
    assert(await empty.evaluate((n) => n === document.activeElement));

    await page.setViewportSize({ width: 320, height: 840 });
    await page.waitForFunction((id) => {
      const list = document.getElementById("session-list");
      const sample = list.querySelector(`[data-thread-id="${id}"] .snippet`);
      return (
        list.hasAttribute("data-stacked-directory") &&
        getComputedStyle(sample).display === "flex"
      );
    }, otherId);
    const promptBox = await box(populated, ".snippet-line.user");
    const responseBox = await box(populated, ".snippet-line.agent");
    assert(responseBox.y >= promptBox.y + promptBox.height - 1);
    assert(
      Math.abs(responseBox.width - (await box(populated, ".snippet")).width) <
        1,
    );
    assert(
      await populated.locator(".snippet-line.agent").evaluate((line) => {
        const text = line.querySelector("bdi").firstChild;
        const word = "passed";
        const start = text.textContent.indexOf(word);
        const range = new Range();
        range.setStart(text, start);
        range.setEnd(text, start + word.length);
        const glyphs = range.getBoundingClientRect();
        const bounds = line.getBoundingClientRect();
        return (
          glyphs.left >= bounds.left - 1 &&
          glyphs.right <= bounds.right + 1 &&
          glyphs.bottom <= bounds.bottom + 1 &&
          bounds.height <= 2 * parseFloat(getComputedStyle(line).lineHeight) + 1
        );
      }),
      "The outcome is visible within two lines at the largest text size",
    );
    const brief = row(shortId);
    assert.equal((await box(brief, ".user")).y, (await box(brief, ".agent")).y);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    await verify(browser);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
