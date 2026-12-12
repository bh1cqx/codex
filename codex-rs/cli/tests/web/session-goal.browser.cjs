const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = [
  "00000000-0000-4000-8000-000000000051",
  "00000000-0000-4000-8000-000000000052",
];
async function check(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    let socket;
    const reads = [];
    const title =
      "Review [the checklist](https://example.org/checklist), including saved sessions and a complete end-to-end walkthrough.";
    const wire = (who, status = "active") => ({
      threadId: who,
      objective: title,
      status,
      tokenBudget: 12000,
      tokensUsed: 0,
      timeUsedSeconds: 65,
      createdAt: 1,
      updatedAt: 2,
    });
    await fixture(ids, ({ peer, id, method, params }) => {
      socket = peer;
      const result = (body) => peer.send(JSON.stringify({ id, result: body }));
      if (method === "thread/resume")
        result({
          thread: {
            id: params.threadId,
            name: params.threadId,
            canAcceptDirectInput: true,
            historyMode: "paginated",
            status: { type: "idle" },
            cwd: "/sample",
          },
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "thread/goal/get") {
        reads.push(params.threadId);
        result({ goal: params.threadId === ids[0] ? wire(ids[0]) : null });
      } else return false;
      return true;
    })(p);
    const update = (g) =>
      socket.send(
        JSON.stringify({
          method: "thread/goal/updated",
          params: { threadId: g.threadId, turnId: null, goal: g },
        }),
      );
    const clear = (who) =>
      socket.send(
        JSON.stringify({
          method: "thread/goal/cleared",
          params: { threadId: who },
        }),
      );
    const hit = (n) => (mobile ? n.tap() : n.click());
    await p.goto(origin + "/#token=test");
    const rows = p.locator(".session-row");
    await rows.first().waitFor();
    const panel = p.locator("#session-goal"),
      summary = panel.locator("summary");
    assert(!(await panel.isVisible()));
    assert.equal(reads.length, 0);
    await hit(p.locator(`[data-thread-id="${ids[0]}"]`).first());
    await panel.waitFor();
    assert.equal(await panel.getAttribute("open"), null);
    await summary.getByText("Active", { exact: true }).waitFor();
    const g = await summary.evaluate((el) => {
      const b = el.getBoundingClientRect(),
        v = el.querySelector("#goal-preview");
      return {
        h: b.height,
        overflow: document.documentElement.scrollWidth - innerWidth,
        ellipsis: getComputedStyle(v).textOverflow,
        clipped: v.scrollWidth > v.clientWidth,
      };
    });
    assert(g.h <= 36 && g.h >= 26);
    assert.equal(g.overflow, 0);
    if (mobile) assert(g.clipped && g.ellipsis === "ellipsis");
    if (mobile) await summary.tap();
    else {
      await summary.focus();
      await p.keyboard.press("Enter");
    }
    const link = panel.getByRole("link", { name: "the checklist" });
    await link.waitFor();
    assert.equal(
      await link.getAttribute("href"),
      "https://example.org/checklist",
    );
    assert.equal(
      await panel.locator("#goal-usage").innerText(),
      "0 of 12,000 tokens · 1m 5s elapsed",
    );
    for (const [key, label] of [
      ["paused", "Paused"],
      ["blocked", "Blocked"],
      ["budgetLimited", "Budget limited"],
      ["usageLimited", "Usage limited"],
      ["complete", "Complete"],
    ]) {
      update({
        ...wire(ids[0], key),
        tokenBudget: null,
        tokensUsed: 130,
        timeUsedSeconds: 0,
      });
      await summary.getByText(label, { exact: true }).waitFor();
      assert(await panel.evaluate((el) => el.open));
      await panel
        .getByText("130 tokens used · 0s elapsed", { exact: true })
        .waitFor();
    }
    update({
      ...wire(ids[0]),
      tokenBudget: null,
      tokensUsed: null,
      timeUsedSeconds: null,
    });
    await panel.locator("#goal-usage").waitFor({ state: "hidden" });
    clear(ids[1]);
    assert(await panel.isVisible());
    clear(ids[0]);
    await panel.waitFor({ state: "hidden" });
    await hit(p.locator("#back"));
    await hit(p.locator(`[data-thread-id="${ids[1]}"]`).first());
    await p.waitForFunction(
      (id) => document.querySelector("#conversation-title").textContent === id,
      ids[1],
    );
    assert(!(await panel.isVisible()));
    update(wire(ids[0]));
    assert(!(await panel.isVisible()));
    update(wire(ids[1], "blocked"));
    await panel.waitFor();
    assert(await panel.evaluate((el) => !el.open));
    assert.deepEqual(reads, ids);
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await check(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
