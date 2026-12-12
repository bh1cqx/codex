const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const ids = [1, 2, 3, 4, 5, 6].map(
  (n) => `00000000-0000-4000-8000-00000000000${n}`,
);
const [report, draft, agent, guide, notes, outside] = ids;
const rows = ids.map((id, i) => ({
  id,
  name: ["Report", "Draft", "Worker", "Guide", "Notes", "Other sample"][i],
  updatedAt: 1800000000 - i,
  cwd: "/workspace",
  source: "cli",
  status: { type: "idle" },
  historyMode: "paginated",
}));

async function verify(browser, mobile, previewOnly = false) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(6500);
    const writes = [],
      resumes = [];
    const receipts = {
      [report]: {
        firstUnread: { type: "turn", turnId: "end" },
        revision: "one",
      },
      [draft]: { firstUnread: null, revision: "two" },
      [guide]: { firstUnread: { type: "threadStart" }, revision: "guide-1" },
      [notes]: { firstUnread: { type: "threadStart" }, revision: "notes-1" },
      [outside]: { firstUnread: null, revision: "other-1" },
    };
    let peer,
      rev = 0,
      conflict = false,
      failNotes = false,
      pinnedId;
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
        if (method === "initialize") reply({ userAgent: "codex/0.174.0" });
        else if (method === "thread/list")
          reply({
            data: params.sourceKinds?.length
              ? []
              : params.sectionId
                ? rows.filter((row) => row.id === pinnedId)
                : rows,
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
          if (failNotes && tid === notes) {
            failNotes = false;
            peer.send(
              JSON.stringify({
                id,
                error: { code: -32000, message: "Temporary sample failure" },
              }),
            );
            return true;
          }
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
    if (previewOnly) {
      if (mobile) await p.locator("#more-filters").selectOption("unread");
      else await p.locator('#filters [data-filter="unread"]').click();
      if (mobile) {
        await show(report);
        await menu.getByRole("menuitem", { name: "Preview session", exact: true }).tap();
      } else await row(report).press("p");
      const preview = p.getByRole("dialog", { name: "Session preview" });
      const previewMark = preview.getByRole("button", { name: "Mark as read", exact: true });
      const jump = preview.getByRole("button", { name: "Open at first unread", exact: true });
      await jump.focus();
      await p.keyboard.down("Space");
      receipt(report, { firstUnread: { type: "turn", turnId: "middle" }, revision: "moved" });
      await p.waitForFunction(() => document.querySelector("#catalog-preview-mark").receipt?.revision === "moved");
      await p.keyboard.up("Space");
      assert(await preview.isVisible());
      assert.deepEqual(resumes, []);
      await jump.dispatchEvent("pointerdown");
      await jump.dispatchEvent("pointercancel");
      await jump.evaluate((button) => button.click());
      assert(await preview.isVisible());
      assert.deepEqual(resumes, []);
      await previewMark.focus();
      await p.keyboard.down("Space");
      receipt(report, { firstUnread: { type: "turn", turnId: "later" }, revision: "new-activity" });
      await p.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await p.keyboard.up("Space");
      assert.equal(writes.length, 0);
      const originalOrder = await p.locator("#session-list .session-row").evaluateAll(
        (items) => items.map((item) => item.dataset.threadId),
      );
      await previewMark.focus();
      await p.keyboard.down("Enter");
      await dot(report).waitFor({ state: "detached" });
      await preview.locator("#catalog-preview-position").getByText("1 of 2").waitFor();
      assert.equal(await preview.locator("#catalog-preview-title").innerText(), rows.find((r) => r.id === originalOrder[1]).name);
      assert(await previewMark.evaluate((el) => document.activeElement === el));
      await p.keyboard.down("Enter");
      await p.keyboard.up("Enter");
      assert.deepEqual(writes.map((w) => [w.method, w.threadId, w.expectedRevision]), [
        ["web/catalog/readState/update", report, "new-activity"],
      ]);
      return;
    }
    await action(report, "Preview session");
    const openUnread = p.locator("#catalog-preview-unread");
    await openUnread.focus();
    receipt(report, { firstUnread: null, revision: "read-elsewhere" });
    await openUnread.waitFor({ state: "hidden" });
    assert(await p.locator("#catalog-preview-mark").evaluate((button) => document.activeElement === button));
    assert.deepEqual(writes, []);
    assert.deepEqual(resumes, []);
    await p.keyboard.press("Escape");
    receipt(report, { firstUnread: { type: "turn", turnId: "end" }, revision: "one" });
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
    await p.getByRole("button", { name: "Dismiss notice" }).click();

    const select = async (wanted) => {
      if (mobile) {
        await p.locator("#select-sessions").tap();
        for (const id of wanted) await row(id).tap();
      } else {
        await row(wanted[0]).focus();
        await p.keyboard.press("Escape");
        for (let i = 1; i < wanted.length; i++)
          await p.keyboard.press("Shift+ArrowDown");
      }
      assert.deepEqual(await selected(), wanted.toSorted());
    };
    const selected = () =>
      p
        .locator(".session-row[data-selected]")
        .evaluateAll((elements) =>
          elements.map((e) => e.dataset.threadId).sort(),
        );
    const more = (id) => p.locator(`#session-entry-${id} .row-more`);
    const groupedMenu = async (id) => {
      if (mobile) await more(id).tap();
      else await row(id).press("Shift+F10");
      await menu.waitFor();
    };
    const choice = (name) => menu.getByRole("menuitem", { name, exact: true });
    const activate = async (element) =>
      mobile ? element.tap() : element.press("Enter");
    const read = choice("Mark as read"),
      unread = choice("Mark as unread");
    const group = [report, draft, agent, guide, notes];
    const search = p.locator("#query");
    await search.fill("/workspace");
    receipt(report, {
      firstUnread: { type: "threadStart" },
      revision: "report-1",
    });
    await dot(report).waitFor();
    await select(group);
    await activate(p.locator("#selection-actions"));
    await menu.waitFor();
    assert(
      (await read.isVisible()) && (await unread.isVisible()),
      "mixed read receipts should expose both actions",
    );
    // The selection toolbar stays in place when pinning a row rebuilds its menu.
    receipt(report, {
      firstUnread: { type: "turn", turnId: "later" },
      revision: "report-2",
    });
    pinnedId = report;
    const sectionId = await p
      .locator('meta[name="codex-pinned-section"]')
      .getAttribute("content");
    peer.send(
      JSON.stringify({
        method: "thread/section/changed",
        params: { threadId: report, sectionId },
      }),
    );
    await choice("Unpin").waitFor();
    const start = writes.length;
    failNotes = true;
    await activate(read);
    const dialog = p.locator("#dialog[open]"),
      issues = dialog.locator(".batch-sessions");
    await issues.getByText(/Report.*Read state changed/).waitFor();
    await issues.getByText(/Worker.*unavailable/i).waitFor();
    await issues.getByText(/Notes.*Temporary sample failure/).waitFor();
    await dialog.getByText(/1 skipped.*3 failed/).waitFor();
    const requests = () =>
      writes
        .slice(start)
        .map(({ method, threadId, expectedRevision, operation }) => [
          method,
          threadId,
          expectedRevision,
          operation.type,
        ]);
    const expected = (id, revision, type = "read") => [
      "web/catalog/readState/update",
      id,
      revision,
      type,
    ];
    assert.deepEqual(requests(), [
      expected(guide, "guide-1"),
      expected(notes, "notes-1"),
    ]);
    await activate(
      dialog.getByRole("button", { name: "Retry failed", exact: true }),
    );
    await dot(notes).waitFor({ state: "detached" });
    assert.deepEqual(requests(), [
      expected(guide, "guide-1"),
      expected(notes, "notes-1"),
      expected(notes, "notes-1"),
    ]);
    assert(await dot(report).isVisible());
    assert.deepEqual(await selected(), group.toSorted());
    assert.equal(await search.inputValue(), "/workspace");
    const clear = p.locator("#clear-session-selection");
    await activate(clear);
    await select([guide, notes]);
    await groupedMenu(notes);
    assert(!(await read.count()) && (await unread.isVisible()));
    const guideRevision = receipts[guide].revision,
      notesRevision = receipts[notes].revision;
    await activate(unread);
    await dot(guide).waitFor();
    await dot(notes).waitFor();
    assert.deepEqual(requests().slice(3), [
      expected(guide, guideRevision, "unread"),
      expected(notes, notesRevision, "unread"),
    ]);
    const trigger = mobile ? more(notes) : row(notes);
    assert(await trigger.evaluate((el) => el === document.activeElement));
    await groupedMenu(notes);
    assert((await read.isVisible()) && !(await unread.count()));
    await p.keyboard.press("Escape");
    await activate(clear);
    await search.fill("");
    assert.deepEqual(resumes, []);
    assert.equal(new URL(p.url()).searchParams.get("thread"), null);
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
    for (const mobile of [false, true]) {
      await verify(b, mobile);
      await verify(b, mobile, true);
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
