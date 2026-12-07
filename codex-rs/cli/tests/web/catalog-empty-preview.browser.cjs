const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const emptyId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const failedId = "00000000-0000-4000-8000-000000000003";
const title = "Release checklist east";
const reply = "The report is ready.";

async function verify(browser) {
  const page = await browser.newPage({ viewport: { width: 761, height: 800 } });
  let socket;
  let received = false;
  const threads = [emptyId, otherId, failedId].map((id) => ({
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
        else if (params.threadId === otherId || received) {
          turns.push({ id: "turn", status: "completed" });
        }
        result = { data: turns, nextCursor: null };
      } else if (method === "thread/items/list") {
        result = {
          data:
            params.threadId === failedId
              ? []
              : [
                  {
                    turnId: "turn",
                    item: { type: "agentMessage", id: "message", text: reply },
                  },
                ],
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
        getComputedStyle(document.querySelector(".row-title")).fontSize ===
        "24px",
    );
    const populated = row(otherId);
    await populated.locator(".snippet").getByText(reply).waitFor();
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
