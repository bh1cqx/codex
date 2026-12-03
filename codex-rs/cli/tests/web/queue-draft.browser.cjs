const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEBoAAAAASUVORK5CYII=";
const text = (value) => ({ type: "text", text: value, text_elements: [] });
const item = (id, parts) => ({
  id,
  clientUserMessageId: `client-${id}`,
  input: parts,
});
const mention = {
  type: "mention",
  name: "sample-catalog",
  path: "app://sample-catalog",
};
const skill = {
  type: "skill",
  name: "review-sample",
  path: "/workspace/skills/review-sample/SKILL.md",
};
const firstPart = "  Use $review-sample to review the summary.  ";
const lastPart =
  "Include every recorded change, ".repeat(4) + "including the final one.  ";
const sourceText = firstPart + "\n\n" + lastPart;

function queueHost() {
  const rows = new Map([
      [first, []],
      [second, []],
    ]),
    peers = new Set(),
    deletions = [],
    added = [],
    turns = [];
  const changed = (threadId) => {
    for (const peer of peers)
      peer.send(
        JSON.stringify({
          method: "thread/queue/changed",
          params: { threadId },
        }),
      );
  };
  return {
    rows,
    deletions,
    added,
    turns,
    changed,
    handle({ peer, id, method, params }) {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const tid = params?.threadId;
      const result = (value) =>
        peer.send(JSON.stringify({ id, result: value }));
      if (method === "thread/resume") {
        result({
          thread: {
            id: tid,
            name: tid === first ? "Parser" : "Other session",
            cwd: "/workspace/example",
            status: { type: "active", activeFlags: [] },
            canAcceptDirectInput: true,
          },
          initialTurnsPage: {
            data: [{ id: `active-${tid}`, status: "inProgress", items: [] }],
            nextCursor: null,
          },
        });
      } else if (method === "skills/list")
        result({
          data: [
            {
              cwd: "/workspace/example",
              skills: [{ ...skill, enabled: true }],
            },
          ],
        });
      else if (method === "thread/queue/list")
        result({ data: rows.get(tid), nextCursor: null });
      else if (method === "thread/queue/delete") {
        // A second client may change the queue before this request returns.
        deletions.push({
          threadId: tid,
          id: params.queuedSubmissionId,
          respond(outcome) {
            if (outcome === true) {
              rows.set(
                tid,
                rows
                  .get(tid)
                  .filter((row) => row.id !== params.queuedSubmissionId),
              );
              changed(tid);
            }
            if (outcome === "error")
              peer.send(
                JSON.stringify({
                  id,
                  error: {
                    code: -32000,
                    message: "Could not remove queued message",
                  },
                }),
              );
            else result({ deleted: outcome });
          },
        });
      } else if (method === "thread/queue/add") {
        added.push(params);
        const entry = {
          id: `added-${added.length}`,
          clientUserMessageId: params.clientUserMessageId,
          input: params.input,
        };
        rows.get(tid).push(entry);
        result({ queuedSubmission: entry });
        changed(tid);
      } else if (method === "turn/start" || method === "turn/steer") {
        turns.push(method);
        result({});
      } else return false;
      return true;
    },
  };
}
const composer = (p) => p.locator("#message");
const activeQueue = (p) => p.locator("#queued");
async function showQueue(p) {
  const queue = activeQueue(p);
  await queue.waitFor();
  if (!(await queue.evaluate((n) => n.open)))
    await queue.locator("summary").click();
}
async function value(p, expected) {
  await p.waitForFunction(
    (s) => document.getElementById("message").value === s,
    expected,
    { timeout: 3500 },
  );
}
async function selectThread(p, tid, mobile) {
  if (mobile) await p.locator("#back").tap();
  await p.locator(`.session-row[data-thread-id="${tid}"]`).click();
  await p
    .locator("#conversation-title")
    .getByText(tid === first ? "Parser" : "Other session", { exact: true })
    .waitFor();
}
async function run(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: 760 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const h = queueHost(),
      p = await ctx.newPage();
    await fixture([first, second], h.handle)(p);
    h.rows
      .get(first)
      .push(
        item("a", [
          text(firstPart),
          text(""),
          text(lastPart),
          { type: "image", url: png },
          mention,
          skill,
        ]),
      );
    await p.goto(`${origin}/?thread=${first}#token=test`);
    await showQueue(p);
    const click = (n) => (mobile ? n.tap() : n.click());
    const remove = () =>
      p
        .locator("#queued-list")
        .getByRole("button", { name: /Remove/ })
        .first();
    async function removeAndHold(index) {
      await showQueue(p);
      await click(remove());
      await p.waitForFunction(
        () => !!document.querySelector("#queued-list button:disabled"),
      );
      assert.equal(h.deletions.length, index + 1);
      return h.deletions[index];
    }
    const firstRemoval = await removeAndHold(0);
    assert.deepEqual([firstRemoval.threadId, firstRemoval.id], [first, "a"]);
    await remove().evaluate((n) => n.click());
    assert.equal(h.deletions.length, 1);
    await value(p, "");
    assert.equal(await p.locator("#attachments li").count(), 0);
    firstRemoval.respond(true);
    await value(p, sourceText);
    await p.locator("#attachments li").nth(2).waitFor();
    await activeQueue(p).waitFor({ state: "hidden" });
    const edited = sourceText + "\nKeep this edit.";
    await composer(p).fill(edited);
    await click(p.locator("#queue-message"));
    await value(p, "");
    await showQueue(p);
    assert.equal(h.added.length, 1);
    assert.equal(h.added[0].threadId, first);
    assert.deepEqual(
      h.added[0].input
        .filter((part) => part.type === "text")
        .map((part) => part.text),
      [edited],
    );
    assert.deepEqual(
      h.added[0].input.filter((part) => part.type !== "text"),
      [{ type: "image", url: png }, mention, skill],
    );
    assert.deepEqual(h.turns, []);
    assert.equal(await p.locator("#attachments li").count(), 0);

    await composer(p).fill("A first draft");
    const moving = await removeAndHold(1);
    await composer(p).fill("A newer draft while removing");
    await selectThread(p, second, mobile);
    await composer(p).fill("Belongs to the other session");
    moving.respond(true);
    await value(p, "Belongs to the other session");
    assert.equal(await p.locator("#attachments li").count(), 0);
    await selectThread(p, first, mobile);
    const restored = "A newer draft while removing\n\n" + edited;
    await value(p, restored);
    await p.locator("#attachments li").nth(2).waitFor();
    await selectThread(p, second, mobile);
    await value(p, "Belongs to the other session");
    h.rows.get(second).push(item("b", [text("Keep queued until confirmed")]));
    h.changed(second);
    const failed = await removeAndHold(2);
    failed.respond("error");
    await p.locator("#notice").waitFor();
    await value(p, "Belongs to the other session");
    await click(p.getByRole("button", { name: "Dismiss notice" }));
    await remove().waitFor();
    const taken = await removeAndHold(3);
    h.rows.set(second, []);
    h.changed(second);
    await activeQueue(p).waitFor({ state: "hidden" });
    taken.respond(false);
    await value(p, "Belongs to the other session");
    await selectThread(p, first, mobile);
    await value(p, restored);
    assert.equal(await p.locator("#attachments li").count(), 3);
    await selectThread(p, second, mobile);
    await composer(p).fill("");
    const pathText = "/docs/index.md needs an update";
    h.rows.get(second).push(item("slash", [text(pathText)]));
    h.changed(second);
    const pathRemoval = await removeAndHold(4);
    pathRemoval.respond(true);
    await value(p, pathText);
    await click(p.locator("#queue-message"));
    await value(p, "");
    await showQueue(p);
    assert.equal(h.added[1].threadId, second);
    assert.deepEqual(
      h.added[1].input.map((v) => v.text),
      [pathText],
    );
    assert.deepEqual(h.turns, []);
    assert.equal(h.added.length, 2);
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await run(browser, mobile);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
