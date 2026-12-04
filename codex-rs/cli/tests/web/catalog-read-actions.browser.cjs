const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [report, draft, agent] = [1, 2, 3].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);
const rows = [report, draft, agent].map((id, i) => ({
  id,
  name: ["Report", "Draft", "Worker"][i],
  cwd: "/workspace",
  source: "cli",
  status: { type: "idle" },
  historyMode: "paginated",
}));

async function verify(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const p = await ctx.newPage();
    const writes = [],
      resumes = [];
    const receipts = {
      [report]: {
        firstUnread: { type: "turn", turnId: "end" },
        revision: "one",
      },
      [draft]: { firstUnread: null, revision: "two" },
    };
    let peer,
      rev = 0,
      conflict = false;
    const receipt = (threadId, value) => {
      receipts[threadId] = value;
      peer.send(
        JSON.stringify({
          method: "thread/readState/changed",
          params: { threadId, readState: value },
        }),
      );
    };
    await fixture(
      rows.map((t) => t.id),
      (q) => {
        const { id, method, params } = q;
        peer = q.peer;
        const reply = (result) => peer.send(JSON.stringify({ id, result }));
        if (method === "thread/list")
          reply({
            data: params.sourceKinds?.length || params.sectionId ? [] : rows,
            nextCursor: null,
            readStates: receipts,
          });
        else if (method === "thread/resume" || method === "thread/read") {
          if (method === "thread/resume") resumes.push(params.threadId);
          reply({
            thread: rows.find((t) => t.id === params.threadId),
            initialTurnsPage: {
              data: [
                {
                  id: "end",
                  status: "completed",
                  items: [
                    {
                      id: "answer",
                      type: "agentMessage",
                      phase: "final_answer",
                      text: "Saved result",
                    },
                  ],
                },
              ],
              nextCursor: null,
            },
            readState: receipts[params.threadId],
          });
        } else if (
          ["thread/readState/update", "web/catalog/readState/update"].includes(
            method,
          )
        ) {
          writes.push({ method, ...params });
          const tid = params.threadId;
          if (conflict) {
            conflict = false;
            receipts[tid] = { ...receipts[tid], revision: "newer" };
          }
          if (params.expectedRevision !== receipts[tid].revision) {
            peer.send(
              JSON.stringify({
                id,
                error: {
                  code: -32600,
                  message: "Read state changed",
                  data: {
                    reason: "readStateConflict",
                    readState: receipts[tid],
                  },
                },
              }),
            );
          } else {
            receipt(tid, {
              firstUnread:
                params.operation.type === "unread"
                  ? { type: "threadStart" }
                  : null,
              revision: `set-${++rev}`,
            });
            reply({ readState: receipts[tid] });
          }
        } else return false;
        return true;
      },
    )(p);
    const row = (id) => p.locator(`.session-row[data-thread-id="${id}"]`);
    const dot = (id) => row(id).locator(".unread-dot");
    const menu = p.locator("#row-menu");
    async function show(id) {
      if (mobile) await p.locator(`#session-entry-${id} .row-more`).tap();
      else await row(id).click({ button: "right" });
      await menu.waitFor();
    }
    const action = async (id, name) => {
      await show(id);
      await menu.getByRole("menuitem", { name, exact: true }).click();
    };
    await p.goto(`${origin}/#token=test`);
    await dot(report).waitFor();
    await show(agent);
    assert.equal(
      await menu.getByRole("menuitem", { name: /Mark as/ }).count(),
      0,
    );
    await p.keyboard.press("Escape");
    await action(report, "Mark as read");
    await dot(report).waitFor({ state: "detached" });
    await action(report, "Mark as unread");
    await dot(report).waitFor();
    assert.deepEqual(
      writes.map((q) => [
        q.method,
        q.threadId,
        q.operation.type,
        q.expectedRevision,
      ]),
      [
        ["web/catalog/readState/update", report, "read", "one"],
        ["web/catalog/readState/update", report, "unread", "set-1"],
      ],
    );
    assert.deepEqual(resumes, []);
    assert.equal(new URL(p.url()).searchParams.get("thread"), null);
    await show(report);
    receipt(report, {
      firstUnread: { type: "turn", turnId: "later" },
      revision: "latest",
    });
    await p.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    await menu
      .getByRole("menuitem", { name: "Mark as read", exact: true })
      .click();
    await p
      .locator("#notice")
      .filter({ hasText: "Read state changed" })
      .waitFor();
    assert.equal(writes.length, 2);
    await dot(report).waitFor();
    conflict = true;
    await action(report, "Mark as read");
    await p.waitForFunction(() =>
      document
        .querySelector("#notice")
        ?.innerText.includes("Reopen the session menu"),
    );
    await dot(report).waitFor();
    assert.equal(writes.length, 3);
    await action(report, "Mark as read");
    await dot(report).waitFor({ state: "detached" });
    assert.equal(writes.at(-1).expectedRevision, "newer");
    if (!mobile) {
      await row(draft).click();
      await p.locator("#messages").getByText("Saved result").waitFor();
      await action(draft, "Mark as unread");
      await dot(draft).waitFor();
      await p.evaluate(() => {
        window.dispatchEvent(new Event("focus"));
        return new Promise((r) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
        );
      });
      assert.equal(
        writes.filter((q) => q.method === "thread/readState/update").length,
        0,
      );
      assert.equal(await row(draft).getAttribute("aria-current"), "true");
      assert.deepEqual(resumes, [draft]);
    }
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const mobile of [false, true]) await verify(b, mobile);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
