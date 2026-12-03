const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const [main, other, saved, created, temp, foreign] = [1, 2, 3, 4, 5, 6].map(
  (i) => `00000000-0000-4000-8000-00000000000${i}`,
);
const user = (id, text) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text }],
});
const reply = (id, text) => ({ type: "agentMessage", id, text });
const completed = (id, q, a) => ({
  id,
  status: "completed",
  items: [user(id + "-q", q), reply(id + "-a", a)],
});
const row = (p, id) => p.locator(`.session-row[data-thread-id="${id}"]`);
const input = (p) => p.locator("#message");
const chooser = (p) => p.locator("#side-conversations");
const goMain = (p) =>
  p.getByRole("button", { name: "Back to main", exact: true });

function backend(acceptsSideInput = true) {
  const rows = [main, other, saved, created, temp].map((id, i) => ({
    id,
    name: [
      "Parent example",
      "Other example",
      "Existing side",
      "New side",
      "Temporary side",
    ][i],
    cwd: "/workspace/sample",
    updatedAt: 10 - i,
    canAcceptDirectInput: id !== saved || acceptsSideInput,
    status: { type: "idle" },
    historyMode: id === other || id === temp ? "legacy" : "paginated",
    ...(id === saved || id === created
      ? {
          attachedToThreadId: main,
          forkedFromId: main,
          threadSource: "tui_side_chat",
        }
      : {}),
    ...(id === temp ? { ephemeral: true, forkedFromId: other } : {}),
  }));
  const turns = new Map([
    [main, [completed("parent", "Parent question", "Parent reference only")]],
    [
      other,
      [completed("other-parent", "Other parent prompt", "Other parent answer")],
    ],
    [
      saved,
      [completed("saved-side", "Saved side prompt", "Saved side response")],
    ],
    [created, []],
    [temp, []],
  ]);
  const savedIds = [saved],
    opened = [],
    sends = [],
    rpc = [],
    temps = new Set(),
    peers = new Set();
  const self = {
    savedIds,
    opened,
    sends,
    rpc,
    fail: false,
    startTemporaryTurn() {
      const turn = { id: "in-flight", status: "inProgress", items: [] };
      turns.get(temp).push(turn);
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "turn/started",
            params: { threadId: temp, turn },
          }),
        );
    },
    status(threadId, status) {
      rows.find((r) => r.id === threadId).status = status;
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "thread/status/changed",
            params: { threadId, status },
          }),
        );
    },
    handle({ id, peer, method, params }) {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => {
          peers.delete(peer);
          temps.delete(peer);
        });
      }
      rpc.push({ method, params, peer });
      const tid = params?.threadId,
        record = rows.find((r) => r.id === tid);
      let result, error;
      if (method === "thread/list")
        result = {
          data:
            params.sectionId || params.sourceKinds?.length
              ? []
              : rows.slice(0, 2),
          nextCursor: null,
        };
      else if (method === "thread/read") result = { thread: record };
      else if (method === "thread/name/set") {
        record.name = params.name;
        for (const socket of peers)
          socket.send(
            JSON.stringify({
              method: "thread/name/updated",
              params: { threadId: tid, threadName: params.name },
            }),
          );
        result = {};
      } else if (method === "thread/resume") {
        result = {
          thread: record,
          initialTurnsPage: {
            data: turns.get(tid).toReversed(),
            nextCursor: null,
          },
        };
      } else if (method === "web/sideConversation/list") {
        result = {
          storage: tid === main ? "attached" : "temporary",
          chats: (tid === main ? savedIds : temps.has(peer) ? [temp] : []).map(
            (id) => ({
              id,
              name: rows.find((r) => r.id === id).name,
              preview: "Earlier note",
            }),
          ),
        };
      } else if (method === "web/sideConversation/open") {
        opened.push(params);
        const requested = params.sideThreadId;
        if (self.fail)
          error = "Side fixture could not prepare the new conversation";
        else if (
          requested &&
          (tid === main
            ? !savedIds.includes(requested)
            : requested !== temp || !temps.has(peer))
        )
          error = "Side conversation unavailable for this parent";
        else {
          const child =
            requested ||
            (tid === main
              ? params.mode === "new"
                ? created
                : savedIds.at(-1)
              : temp);
          if (tid === main && !savedIds.includes(child)) savedIds.push(child);
          if (tid === other && !temps.has(peer)) {
            temps.add(peer);
            turns.set(temp, []);
          }
          result = {
            threadId: child,
            storage: tid === main ? "attached" : "temporary",
          };
        }
      } else if (method === "turn/start") {
        const text = params.input.find((i) => i.type === "text").text;
        const next = completed(
          "sent-" + sends.length,
          text,
          "Reply to " + text,
        );
        sends.push({ tid, text });
        turns.get(tid).push(next);
        result = { turn: { ...next, status: "inProgress", items: [] } };
        peer.send(JSON.stringify({ id, result }));
        peer.send(
          JSON.stringify({
            method: "turn/started",
            params: {
              threadId: tid,
              turn: { ...next, status: "inProgress", items: [] },
            },
          }),
        );
        peer.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: tid, turn: next },
          }),
        );
        return true;
      } else if (method === "thread/queue/add") {
        result = {
          queuedSubmission: {
            id: params.clientUserMessageId,
            input: params.input,
          },
        };
      } else return false;
      peer.send(
        JSON.stringify(
          error
            ? { id, error: { code: -32000, message: error } }
            : { id, result },
        ),
      );
      return true;
    },
  };
  return self;
}
async function route(p, parent, side) {
  await p.waitForFunction(
    ([id, side]) => {
      const q = new URL(location.href).searchParams;
      return q.get("thread") === id && q.get("side") === side;
    },
    [parent, side],
  );
}
async function send(p, text) {
  const box = input(p);
  await box.fill(text);
  await box.press("Control+Enter");
}
async function body(p, text) {
  await p.locator("#messages").getByText(text, { exact: true }).waitFor();
}
async function side(p, id, text) {
  await route(p, main, id);
  await p.locator("#side-context").waitFor();
  assert(
    (await input(p).getAttribute("placeholder")).includes("side conversation"),
  );
  if (text) await body(p, text);
  assert.equal(
    await p
      .locator("#messages")
      .getByText("Parent reference only", { exact: true })
      .count(),
    0,
  );
}
async function check(browser, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1360, height: mobile ? 710 : 840 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  try {
    const api = backend(),
      p = await ctx.newPage();
    await fixture([main, other], api.handle)(ctx);
    const click = (n) => (mobile ? n.tap() : n.click());
    await p.goto(`${origin}/?thread=${main}#token=test`);
    await body(p, "Parent reference only");
    await input(p).fill("Unsent parent draft");
    await click(chooser(p));
    await p.locator("#side-chooser").waitFor();
    const bounds = await p.locator("#side-chooser").boundingBox();
    assert(
      bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= p.viewportSize().width + 1 &&
        bounds.y + bounds.height <= p.viewportSize().height + 1,
    );
    assert.equal(await p.locator("dialog[open]").count(), 0);
    await p.locator("#new-side").waitFor();
    await click(p.locator(`#side-chat-list [data-side-id="${saved}"]`));
    await side(p, saved, "Saved side response");
    const pencil = p.locator("#rename-title");
    await click(pencil);
    const rename = p.getByRole("dialog", {
      name: "Rename session",
      exact: true,
    });
    assert.equal(
      await rename.getByRole("textbox").inputValue(),
      "Existing side",
    );
    await rename.getByRole("textbox").fill("Clarifications");
    await click(rename.getByRole("button", { name: "Save name", exact: true }));
    await p
      .locator("#conversation-title")
      .getByText("Clarifications", { exact: true })
      .waitFor();
    assert.deepEqual(
      api.rpc
        .filter((r) => r.method === "thread/name/set")
        .map((r) => r.params),
      [{ threadId: saved, name: "Clarifications" }],
    );
    await input(p).fill("Unsent side draft");
    await click(goMain(p));
    await route(p, main, null);
    await body(p, "Parent reference only");
    assert.equal(await input(p).inputValue(), "Unsent parent draft");
    await p.goBack();
    await side(p, saved, "Saved side response");
    assert.equal(await input(p).inputValue(), "Unsent side draft");
    await p.goForward();
    await route(p, main, null);
    await body(p, "Parent reference only");
    await input(p).press("Control+/");
    await side(p, saved, "Saved side response");
    await input(p).press("Control+/");
    await route(p, main, null);
    await body(p, "Parent reference only");
    await send(p, "/side");
    await side(p, saved, "Saved side response");
    assert.equal(await input(p).inputValue(), "Unsent side draft");
    await send(p, "Only saved side gets this");
    await body(p, "Reply to Only saved side gets this");
    await p.reload();
    await side(p, saved, "Reply to Only saved side gets this");
    await click(goMain(p));
    await body(p, "Parent reference only");
    api.status(main, { type: "active", activeFlags: [] });
    await p
      .locator("#turn-state-label")
      .getByText("Working", { exact: true })
      .waitFor();
    await send(p, "/btw Independent offshoot");
    await side(p, created, "Reply to Independent offshoot");
    assert.equal(
      api.sends.find((s) => s.text === "Independent offshoot").tid,
      created,
    );
    await send(p, "Second offshoot turn");
    await body(p, "Reply to Second offshoot turn");
    await send(p, "/btw Nested question");
    await p
      .getByText("Return to the main session to use /btw.", { exact: true })
      .first()
      .waitFor();
    assert(
      !api.opened.some((q) => q.threadId === created || q.threadId === saved),
    );
    await click(p.getByRole("button", { name: "Dismiss notice" }));
    assert.deepEqual(
      api.sends.map((s) => s.tid),
      [saved, created, created],
    );
    assert.equal(
      api.rpc.filter(
        (r) => r.method === "turn/interrupt" || r.method === "turn/steer",
      ).length,
      0,
    );
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    if (!mobile) {
      const [popup] = await Promise.all([
        ctx.waitForEvent("page"),
        p.locator("#pop-out-session").click(),
      ]);
      await side(popup, created, "Reply to Second offshoot turn");
      assert.equal(new URL(popup.url()).searchParams.get("view"), "session");
      assert.equal(await popup.evaluate(() => opener), null);
      assert(!(await popup.locator("#catalog").isVisible()));
      await click(goMain(popup));
      await route(popup, main, null);
      await body(popup, "Parent reference only");
      await side(p, created, "Reply to Second offshoot turn");
      await popup.close();
    }
    await click(goMain(p));
    await body(p, "Parent reference only");
    api.status(main, { type: "idle" });
    api.fail = true;
    await send(p, "/side Keep failed request");
    await p
      .getByText("Side fixture could not prepare the new conversation", {
        exact: false,
      })
      .first()
      .waitFor();
    assert.equal(api.sends.length, 3);
    assert((await input(p).inputValue()).includes("Keep failed request"));
    api.fail = false;
    await p.goto(`${origin}/?thread=${main}&side=${foreign}#token=test`);
    await p
      .getByText("Side conversation unavailable for this parent", {
        exact: false,
      })
      .first()
      .waitFor();
    assert.equal(new URL(p.url()).searchParams.get("side"), foreign);
    assert(await p.locator("#send").isDisabled());
    assert.equal(api.sends.length, 3);
  } finally {
    await ctx.close();
  }
}
async function newFromChooser(browser) {
  const ctx = await browser.newContext();
  try {
    const api = backend(),
      p = await ctx.newPage();
    await fixture([main, other], api.handle)(p);
    await p.goto(`${origin}/?thread=${main}#token=test`);
    await body(p, "Parent reference only");
    await input(p).fill("Draft stays here");
    await chooser(p).click();
    await p.locator("#new-side").click();
    await side(p, created);
    assert.deepEqual(api.sends, []);
    assert.equal(await input(p).inputValue(), "");
    await goMain(p).click();
    await body(p, "Parent reference only");
    assert.equal(await input(p).inputValue(), "Draft stays here");
    await chooser(p).click();
    const options = p.locator("#side-chat-list button");
    assert.equal(await options.count(), 2);
    await p.keyboard.press("Escape");
    await p.locator("#side-chooser").waitFor({ state: "hidden" });
    assert(await chooser(p).evaluate((n) => n === document.activeElement));
  } finally {
    await ctx.close();
  }
}
async function readOnlySideTitle(browser) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage(),
      api = backend(false);
    await fixture([main, other], api.handle)(p);
    await p.goto(`${origin}/?thread=${main}&side=${saved}#token=test`);
    await side(p, saved, "Saved side response");
    assert(await input(p).isDisabled());
    assert(await p.locator("#rename-title").isDisabled());
    assert(!api.rpc.some((r) => r.method === "thread/name/set"));
  } finally {
    await ctx.close();
  }
}
async function temporary(browser) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage(),
      api = backend();
    await fixture([main, other], api.handle)(p);
    await p.goto(`${origin}/?thread=${other}#token=test`);
    await body(p, "Other parent answer");
    await send(p, "/btw Temporary note");
    await route(p, other, temp);
    await body(p, "Reply to Temporary note");
    assert(!(await p.locator("#rename-title").isVisible()));
    await goMain(p).click();
    await body(p, "Other parent answer");
    await send(p, "/btw Temporary continuation");
    await route(p, other, temp);
    await body(p, "Reply to Temporary continuation");
    await body(p, "Temporary note");
    assert.deepEqual(
      api.sends.map((s) => s.tid),
      [temp, temp],
    );
    await p.reload();
    await p
      .getByText("Side conversation unavailable for this parent", {
        exact: false,
      })
      .first()
      .waitFor();
    assert.equal(api.sends.length, 2);
    assert.equal(new URL(p.url()).searchParams.get("side"), temp);
  } finally {
    await ctx.close();
  }
}
async function recoverQueued(browser) {
  const ctx = await browser.newContext();
  try {
    const api = backend(),
      p = await ctx.newPage();
    await fixture([main, other], api.handle)(p);
    await p.goto(`${origin}/?thread=${other}#token=test`);
    await body(p, "Other parent answer");
    await input(p).fill("Unsent draft for main");
    await chooser(p).click();
    await p.locator("#new-side").click();
    await route(p, other, temp);
    api.startTemporaryTurn();
    await input(p).fill("Queued temporary-side draft");
    await p.locator("#queue-message").click();
    await p.waitForFunction(
      () => document.getElementById("message").value === "",
    );
    assert.equal(
      api.rpc.filter(
        (r) => r.method === "thread/queue/add" && r.params.threadId === temp,
      ).length,
      1,
    );
    const storage = await p.evaluate(() =>
      sessionStorage.getItem("codex-pending-side-drafts"),
    );
    assert(storage?.includes("Queued temporary-side draft"));
    await p.goto(`${origin}/?thread=${main}#token=test`);
    await body(p, "Parent reference only");
    const recovery = p.locator("#side-draft-recovery");
    assert(!(await recovery.isVisible()), "Recovery is scoped to its main");
    await p.goto(`${origin}/?thread=${other}#token=test`);
    await body(p, "Other parent answer");
    await recovery.waitFor();
    if (!(await recovery.evaluate((n) => n.open)))
      await recovery.locator("summary").click();
    const draft = p
      .locator(`#side-draft-list li[data-side-id="${temp}"]`)
      .filter({ hasText: "Queued temporary-side draft" });
    await draft.waitFor();
    assert.equal(await input(p).inputValue(), "Unsent draft for main");
    assert.deepEqual(api.sends, [], "Showing a recovered draft must not send");
    await draft
      .getByRole("button", { name: "Use in side chat", exact: true })
      .click();
    await route(p, other, temp);
    await p.waitForFunction(() =>
      document
        .getElementById("message")
        .value.includes("Queued temporary-side draft"),
    );
    assert.deepEqual(
      api.sends,
      [],
      "Restoring a draft leaves delivery to the user",
    );
    await input(p).press("Control+Enter");
    await body(p, "Reply to Queued temporary-side draft");
    assert.deepEqual(api.sends, [
      { tid: temp, text: "Queued temporary-side draft" },
    ]);
    await goMain(p).click();
    await body(p, "Other parent answer");
    assert.equal(await input(p).inputValue(), "Unsent draft for main");
  } finally {
    await ctx.close();
  }
}
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    for (const mobile of [false, true]) await check(b, mobile);
    await newFromChooser(b);
    await readOnlySideTitle(b);
    await temporary(b);
    await recoverQueued(b);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
