const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { expect } = require("playwright/test");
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

function backend(acceptsSideInput = true, roster = []) {
  const now = Math.floor(Date.now() / 1000);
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
    updatedAt: now - i,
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
  for (const chat of roster) {
    rows.push({ ...rows[2], ...chat });
    turns.set(chat.id, []);
  }
  const savedIds = [saved, ...roster.map((chat) => chat.id)],
    opened = [],
    sends = [],
    rpc = [],
    temps = new Set(),
    peers = new Set();
  const self = {
    turns,
    savedIds,
    opened,
    sends,
    rpc,
    fail: false,
    archiveError: null,
    announceSaved(child) {
      savedIds.push(child);
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "web/sideConversation/changed",
            params: { threadId: main },
          }),
        );
    },
    renameChat(child, name) {
      rows.find((row) => row.id === child).name = name;
      for (const peer of peers)
        peer.send(JSON.stringify({
          method: "thread/name/updated",
          params: { threadId: child, threadName: name },
        }));
    },
    announceArchive(child) {
      if (savedIds.includes(child)) savedIds.splice(savedIds.indexOf(child), 1);
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "thread/archived",
            params: { threadId: child },
          }),
        );
    },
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
      } else if (method === "web/sideConversation/recent") {
        result = { chats: rows.filter(chat =>
          (params.threadIds.includes(main) && savedIds.includes(chat.id)) ||
          (params.threadIds.includes(other) && chat.id === temp && temps.has(peer)),
        ).map(chat => ({
          parentId: chat.forkedFromId, id: chat.id, name: chat.name, preview: chat.preview || "",
          updatedAt: chat.updatedAt, active: chat.status.type === "active",
          storage: chat.id === temp ? "temporary" : "attached",
        })) };
      } else if (method === "web/sideConversation/availability") {
        result = {
          sideThreadId:
            tid === main
              ? (savedIds[0] ?? null)
              : temps.has(peer)
                ? temp
                : null,
        };
      } else if (method === "web/sideConversation/list") {
        result = {
          storage: tid === main ? "attached" : "temporary",
          chats: (tid === main ? savedIds : temps.has(peer) ? [temp] : []).map(
            (id) => ({
              id,
              name: rows.find((r) => r.id === id).name,
              preview: roster.find((chat) => chat.id === id)?.preview ?? "Earlier note",
            }),
          ),
        };
      } else if (method === "web/sideConversation/archive") {
        assert.deepEqual(Object.keys(params).sort(), [
          "sideThreadId",
          "threadId",
        ]);
        assert.equal(tid, main);
        if (!savedIds.includes(params.sideThreadId))
          error = "Unknown test side";
        else if (self.archiveError) error = self.archiveError;
        else {
          self.announceArchive(params.sideThreadId);
          if (self.holdArchiveReply) {
            self.holdArchiveReply(() => peer.send(JSON.stringify({ id, result: {} })));
            return true;
          }
          result = {};
        }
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
    await p.locator("#side-conversations[data-has-chats]").waitFor();
    assert.equal(
      await chooser(p).getAttribute("aria-description"),
      "Side chats available",
    );
    assert.equal(await chooser(p).getAttribute("aria-expanded"), "false");
    assert.equal(
      api.rpc.filter((r) => r.method === "web/sideConversation/list").length,
      0,
    );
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
    await click(chooser(p));
    const sideOption = p.locator(`#side-chat-list [data-side-id="${saved}"]`);
    await sideOption.waitFor();
    await input(p).fill("Unsent side draft");
    await sideOption.locator(".draft-marker").waitFor();
    await input(p).fill("");
    await sideOption.locator(".draft-marker").waitFor({ state: "detached" });
    await input(p).fill("Unsent side draft");
    await click(p.locator("#close-side-chooser"));
    await click(goMain(p));
    await route(p, main, null);
    await body(p, "Parent reference only");
    assert.equal(await input(p).inputValue(), "Unsent parent draft");
    await click(chooser(p));
    await p.locator(`#side-chat-list [data-side-id="${saved}"] .draft-marker`).waitFor();
    await click(chooser(p));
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
async function externalSideAvailability(browser) {
  const p = await browser.newPage();
  try {
    const api = backend();
    await p.clock.install();
    await fixture([main, other], api.handle)(p);
    await p.goto(`${origin}/?thread=${main}#token=test`);
    await p.locator("#side-conversations[data-has-chats]").waitFor();
    await chooser(p).click();
    const options = p.locator("#side-chat-list button[data-side-id]");
    await p.locator(`#side-chat-list [data-side-id="${saved}"]`).waitFor();
    api.announceSaved(created);
    await p.locator(`#side-chat-list [data-side-id="${created}"]`).waitFor();
    api.announceArchive(saved);
    await p
      .locator(`#side-chat-list [data-side-id="${saved}"]`)
      .waitFor({ state: "detached" });
    assert(
      await chooser(p).evaluate((button) =>
        button.hasAttribute("data-has-chats"),
      ),
    );
    api.announceArchive(created);
    await p.locator("#side-conversations:not([data-has-chats])").waitFor();
    assert.equal(await options.count(), 0);
    assert.equal(await chooser(p).getAttribute("aria-expanded"), "true");
    await chooser(p).click();
    // A native client can create a side without sending a browser notification.
    const fresh = "00000000-0000-4000-8000-000000000009";
    api.savedIds.push(fresh);
    await p.clock.fastForward(61_000);
    await p.locator("#side-conversations[data-has-chats]").waitFor();
    assert.equal(await chooser(p).getAttribute("aria-expanded"), "false");
  } finally {
    await p.close();
  }
}
async function workingSideFilter(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 1280, height: 820 }, isMobile: mobile, hasTouch: mobile,
  });
  const active = { type: "active", activeFlags: [] }, idle = { type: "idle" };
  const extra = "00000000-0000-4000-8000-000000000007";
  const api = backend(true, [
    { id: foreign, name: "Ridge profile", status: active },
    { id: extra, name: "Creek profile", status: active },
  ]);
  const chip = page.locator('#filters [data-filter="working"]');
  const count = chip.locator(".count");
  const picks = page.locator("#session-list .catalog-side-chat");
  const child = id => page.locator(`.catalog-side-chat[data-side-id="${id}"]`);
  try {
    await fixture([main, other], api.handle)(page);
    await page.goto(origin + "/#token=test");
    await expect(count).toHaveText("2");
    const resumeReads = () => api.rpc.filter(req => req.method === "thread/resume").length;
    const reads = resumeReads();
    await chip.click();
    await expect(row(page, main).locator(".pill")).toHaveText("Idle");
    await expect(picks).toHaveCount(2);
    await expect(child(saved)).toHaveCount(0);
    const query = page.locator("#query");
    await query.fill("Parent example");
    await expect(page.locator("#catalog-match-count")).toHaveAttribute("data-count", "2");
    await expect(row(page, main)).not.toHaveAttribute("data-query-result");
    await expect(page.locator(".catalog-side-chat[data-query-result]")).toHaveCount(2);
    await query.fill("Existing side");
    await expect(picks).toHaveCount(0);
    await query.fill("ridge");
    await expect(picks).toHaveCount(1);
    await expect(picks.first()).toHaveAttribute("data-side-id", foreign);
    await query.fill("");
    await child(extra).focus();
    api.status(foreign, idle);
    await expect(count).toHaveText("1");
    await expect(child(extra)).toBeFocused();
    api.status(main, active);
    await expect(count).toHaveText("2");
    await expect(row(page, main).locator(".pill")).toHaveText("Working");
    await expect(child(saved)).toHaveCount(0);
    api.status(main, idle);
    await expect(count).toHaveText("1");
    assert.equal(resumeReads(), reads);
    if (mobile) {
      await query.fill("Creek profile");
      await query.press("Enter");
    } else {
      const header = page.locator('#session-activity [data-scope="working"]');
      await expect(header.locator(".count")).toHaveText("1");
      await header.click();
      const finder = page.locator("#navigator");
      await expect(finder.getByRole("option")).toHaveCount(1);
      const choice = finder.getByRole("option");
      await expect(choice).toContainText("Creek profile");
      await expect(choice.locator('.pill[data-status="working"]')).toHaveCSS("background-color",
        await child(extra).locator(".pill").evaluate(el => getComputedStyle(el).backgroundColor));
      await finder.getByRole("combobox").press("Enter");
    }
    await side(page, extra);
    await expect(page.locator("#side-main-status")).toHaveText("Idle");
    assert.equal(api.opened.at(-1).sideThreadId, extra);
  } finally { await page.close(); }
}

async function recentSideHeader(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 320 : 1320, height: 770 }, isMobile: mobile, hasTouch: mobile,
  });
  try {
    const prompt = "Which result should the release notes include? ".repeat(4).trim();
    const chat = { id: foreign, name: null, preview: prompt, status: { type: "active" },
      updatedAt: Math.floor(Date.now() / 1000) - 60 };
    const api = backend(true, [chat]);
    await fixture([main, other], request => {
      if (request.method !== "thread/resume" || request.params.threadId !== foreign)
        return api.handle(request);
      const turns = Array.from({ length: 8 }, (_, i) => completed("later-" + i, "Later question " + i, "Later answer " + i));
      request.peer.send(JSON.stringify({ id: request.id, result: {
        thread: { ...chat, name: "Parent example", cwd: "/workspace/sample", historyMode: "paginated", attachedToThreadId: main },
        initialTurnsPage: { data: turns.toReversed(), nextCursor: "earlier" },
      } }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await body(page, "Parent reference only");
    const nav = page.getByRole("navigation", { name: "Recent side chats" });
    const working = nav.getByRole("button", { name: `${prompt} Active`, exact: true });
    const idle = nav.getByRole("button", { name: "Existing side", exact: true });
    await working.waitFor();
    assert.deepEqual(await nav.locator("button bdi").allTextContents(), [prompt, "Existing side"]);
    assert.equal(await nav.locator("[aria-current]").count(), 0);
    assert.equal(await page.locator("#side-chooser").isVisible(), false);
    assert(!api.rpc.some(r => r.method === "web/sideConversation/list"));
    if (mobile) {
      const box = await working.boundingBox();
      assert(box.width <= 320 && box.height >= 44);
      assert(await nav.evaluate(n => n.scrollWidth > n.clientWidth && document.documentElement.scrollWidth <= innerWidth + 1));
    }
    const open = target => mobile ? target.tap() : target.press("Enter");
    await input(page).fill("Parent draft");
    await open(working);
    await side(page, foreign);
    await nav.locator('[aria-current="page"]').getByText(prompt, { exact: true }).waitFor();
    await expect(page.locator("#conversation-title")).toHaveText(prompt);
    await expect(page).toHaveTitle(prompt + " · Codex");
    await input(page).fill("Release draft");
    await expect(input(page)).toBeFocused();
    await page.evaluate(() => {
      const schedule = window.requestAnimationFrame.bind(window);
      const frames = [];
      window.requestAnimationFrame = callback => frames.push(callback);
      window.resumeSidePaint = () => {
        window.requestAnimationFrame = schedule;
        frames.splice(0).forEach(schedule);
      };
    });
    await open(idle);
    await side(page, saved, "Saved side response");
    const parentName = page.locator("#side-main-name");
    const parentStatus = page.locator("#side-main-status");
    await parentName.evaluate(node => {
      getSelection().selectAllChildren(node);
      window.resumeSidePaint();
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    api.status(main, { type: "active", activeFlags: [] });
    await expect(parentStatus).toHaveText("Working");
    await expect(goMain(page)).toHaveAccessibleDescription("Parent example Working");
    assert.equal(await page.evaluate(() => getSelection().toString()), "Parent example");
    await parentStatus.evaluate(node => getSelection().selectAllChildren(node));
    api.renameChat(main, "Renamed parent");
    await expect(parentName).toHaveText("Renamed parent");
    await expect(parentName).toHaveAttribute("title", "Renamed parent");
    assert.equal(await page.evaluate(() => getSelection().toString()), "Working");
    api.status(main, { type: "idle" });
    await expect(parentStatus).toHaveText("Idle");
    await expect(parentStatus).toBeVisible();
    await expect(goMain(page)).toHaveAccessibleDescription("Renamed parent Idle");
    api.status(main, { type: "notLoaded" });
    await expect(parentStatus).toBeHidden();
    await expect(goMain(page)).toHaveAccessibleDescription("Renamed parent");
    api.status(main, { type: "idle" });
    await input(page).fill("Second draft");
    await open(working);
    await side(page, foreign);
    await nav.locator('[aria-current="page"]').getByText(prompt, { exact: true }).waitFor();
    assert.equal(await input(page).inputValue(), "Release draft");
    await open(goMain(page));
    await body(page, "Parent reference only");
    assert.equal(await input(page).inputValue(), "Parent draft");
    api.announceArchive(foreign);
    await nav.getByText(prompt, { exact: true }).waitFor({ state: "detached" });
    await idle.waitFor();
    assert.deepEqual(api.opened, [foreign, saved, foreign].map(sideThreadId =>
      ({ threadId: main, mode: "reuse", sideThreadId })));
    assert.deepEqual(api.sends, []);
    await open(page.locator("#back"));
    await open(page.locator("#switch-session"));
    const search = page.locator("#navigator-search");
    await search.fill(saved);
    await expect(page.locator(`#navigator-session-${saved}`)).toContainText("Recent side chat · Renamed parent");
    await search.press("Enter");
    await side(page, saved, "Saved side response");
    await expect(input(page)).toHaveValue("Second draft");
    await open(goMain(page));
    await expect(input(page)).toHaveValue("Parent draft");
    await open(page.locator("#back"));
    await open(row(page, other));
    await body(page, "Other parent answer");
    assert(await nav.isHidden());
  } finally {
    await page.close();
  }
}
async function heldRecentSide(browser, key, fallback) {
  const page = await browser.newPage();
  const chat = { id: foreign, name: "Running analysis", status: { type: "active" },
    updatedAt: Math.floor(Date.now() / 1000) - 60 };
  const api = backend(true, [chat]);
  try {
    if (fallback) await page.addInitScript(() => Object.defineProperty(Element.prototype, "moveBefore", { value: undefined }));
    await fixture([main, other], api.handle)(page);
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await input(page).fill("Parent draft");
    const nav = page.getByRole("navigation", { name: "Recent side chats" });
    const labels = nav.locator("button bdi");
    await expect(labels).toHaveText(["Running analysis", "Existing side"]);
    await nav.getByRole("button", { name: "Existing side", exact: true }).focus();
    await page.keyboard.down(key);
    api.status(saved, { type: "active", activeFlags: [] });
    await expect(labels).toHaveText(["Existing side", "Running analysis"]);
    await page.keyboard.up(key);
    await side(page, saved, "Saved side response");
    assert.deepEqual(api.opened.map(request => request.sideThreadId), [saved]);
    await goMain(page).click();
    await expect(input(page)).toHaveValue("Parent draft");
  } finally { await page.close(); }
}
async function distinguishRecentSideChats(browser, sharedTail) {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true });
  try {
    const name = "Review the session browser and directory picker ".repeat(8).trim() + " final";
    const chats = ["10000000-0000-4000-8000-000071a71a10", sharedTail ? "20000000-0000-4000-8000-000071a71a10" : "20000000-0000-4000-8000-000082b82b20"]
      .map(id => ({ id, name, status: { type: "active", activeFlags: [] } }));
    const api = backend(true, chats);
    await fixture([main, other], api.handle)(page);
    await page.goto(origin + "/#token=test");
    async function checkShortcut(button, tag) {
      const id = button.locator(".recent-side-id");
      await expect(id).toHaveText(" · " + tag);
      await button.scrollIntoViewIfNeeded();
      assert(await id.evaluate(el => {
        const range = new Range();
        range.selectNodeContents(el);
        const ink = range.getBoundingClientRect(), area = el.parentElement.getBoundingClientRect();
        return ink.width > 0 && ink.left >= area.left - 1 && ink.right <= area.right + 1;
      }));
      await expect(button).toHaveAttribute("title", name + " · " + tag);
    }
    const tag = sharedTail ? chats[0].id : chats[0].id.slice(-8);
    const button = page.locator(`.catalog-side-chat[data-side-id="${chats[0].id}"]`);
    await checkShortcut(button, tag);
    const badge = button.locator('.pill[data-status="working"]');
    await expect(badge).toBeVisible();
    const fill = await badge.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(fill, "rgba(0, 0, 0, 0)");
    const inactive = page.locator(`.catalog-side-chat[data-side-id="${saved}"]`);
    await expect(inactive).toBeVisible();
    await expect(inactive.locator(".pill")).toBeHidden();
    const query = page.locator("#query");
    await query.fill("final · " + tag);
    await expect(button.locator("mark")).toHaveText(["final", " · " + tag]);
    await query.fill("");
    await row(page, main).click();
    await body(page, "Parent reference only");
    const header = page.locator("#recent-side-chats button").filter({ hasText: tag });
    await checkShortcut(header, tag);
    await expect(header.locator(".pill")).toHaveCSS("background-color", fill);
    await header.tap();
    await side(page, chats[0].id);
    await expect(header).toHaveAttribute("aria-current", "page");
    api.renameChat(chats[1].id, "Separate review");
    await expect(page.locator("#recent-side-chats .recent-side-id")).toHaveCount(0);
  } finally { await page.close(); }
}
async function revealLinkedSide(browser, dir, reorder = false) {
  const page = await browser.newPage({ viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true });
  try {
    const now = Math.floor(Date.now() / 1000);
    const chats = Array.from({ length: 8 }, (_, i) => ({
      id: `10000000-0000-4000-8000-00000000000${i}`, name: "Review notes for worktree " + i,
      status: { type: "active" }, updatedAt: now - i,
    }));
    const api = backend(true, chats), target = chats.at(-1);
    const next = chats.at(-2);
    await fixture([main], request => {
      if (request.method === "thread/resume" && request.params.threadId === next.id) {
        setTimeout(() => api.handle(request), 200);
        return true;
      }
      return api.handle(request);
    })(page);
    await page.addInitScript(direction => {
      document.addEventListener("DOMContentLoaded", () => { document.documentElement.dir = direction; }, { once: true });
    }, dir);
    await page.goto(`${origin}/?thread=${main}&side=${target.id}#token=test`);
    await side(page, target.id);
    const nav = page.locator("#recent-side-chats");
    const visible = chat => page.waitForFunction(name => {
      const strip = document.getElementById("recent-side-chats"), selected = strip.querySelector('[aria-current="page"]');
      if (selected?.querySelector("bdi").textContent !== name || strip.scrollWidth <= strip.clientWidth) return false;
      const chip = selected.getBoundingClientRect(), box = strip.getBoundingClientRect();
      return chip.width > 0 && chip.left >= box.left - 1 && chip.right <= box.right + 1;
    }, chat.name);
    await visible(target);
    await input(page).fill("Side draft");
    if (reorder) {
      const originalTop = await page.locator("#history").evaluate(history => history.scrollTop);
      const chip = nav.locator('[aria-current="page"]');
      // A new turn keeps this chat active and can move it to the front.
      api.rpc.at(-1).peer.send(JSON.stringify({ method: "turn/started", params: {
        threadId: target.id, turn: { id: "ongoing-side", status: "inProgress", items: [] },
      } }));
      await expect(nav.locator("button bdi").first()).toHaveText(target.name);
      await visible(target);
      await expect(chip).toHaveAttribute("aria-current", "page");
      await expect(input(page)).toBeFocused();
      assert.equal(await input(page).inputValue(), "Side draft");
      assert.equal(await page.locator("#history").evaluate(history => history.scrollTop), originalTop);
      const sibling = nav.getByRole("button", { name: next.name + " Active", exact: true });
      await sibling.focus();
      await page.clock.setFixedTime(new Date((now + 60) * 1000));
      api.rpc.at(-1).peer.send(JSON.stringify({ method: "turn/started", params: {
        threadId: next.id, turn: { id: "sibling-work", status: "inProgress", items: [] },
      } }));
      await expect(nav.locator("button bdi").first()).toHaveText(next.name);
      await expect(sibling).toBeFocused();
      const rects = await sibling.evaluate(button => {
        const chip = button.getBoundingClientRect(), strip = button.parentElement.getBoundingClientRect();
        return [chip.left-strip.left, chip.right-strip.right];
      });
      assert(rects[0] >= -1 && rects[1] <= 1, "the focused sibling stays visible when its turn moves it");
      return;
    }
    await nav.evaluate(strip => { strip.scrollLeft = 0; });
    api.status(chats[0].id, { type: "idle" });
    await page.waitForFunction(count => document.querySelectorAll("#recent-side-chats button").length === count, chats.length - 1);
    assert.equal(await nav.evaluate(strip => strip.scrollLeft), 0);
    assert.equal(await input(page).inputValue(), "Side draft");
    assert(await input(page).evaluate(box => box === document.activeElement));
    const selected = nav.getByRole("button", { name: target.name + " Active", exact: true });
    const sibling = nav.getByRole("button", { name: next.name + " Active", exact: true });
    await selected.focus();
    await selected.press("Home");
    await expect(nav.locator("button").first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(selected).toBeFocused();
    await selected.press(dir === "rtl" ? "ArrowRight" : "ArrowLeft");
    await expect(sibling).toBeFocused();
    await expect(selected).toHaveAttribute("aria-current", "page");
    assert.equal(await input(page).inputValue(), "Side draft");
    await sibling.press("Enter");
    await side(page, next.id);
    await visible(next);
    await chooser(page).click();
    await page.locator(`#side-chat-list button[data-side-id="${target.id}"]`).click();
    await side(page, target.id);
    await visible(target);
  } finally {
    await page.close();
  }
}
async function openSavedSideInTab(browser) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 800 } });
  try {
    const api = backend();
    await fixture([main, other], api.handle)(context);
    const page = await context.newPage();
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await body(page, "Parent reference only");
    await input(page).fill("Keep my parent draft");
    const openFromChooser = async () => {
      await chooser(page).click();
      const row = page.locator(`#side-chat-list button[data-side-id="${saved}"]`);
      await row.focus();
      await row.press("Shift+F10");
      await page.locator("#side-row-menu").getByRole("menuitem", { name: "Open in new tab" }).press("Enter");
    };
    for (const open of [
      () => page.locator("#recent-side-chats button").filter({ hasText: "Existing side" }).locator("bdi").click({ button: "middle" }),
      () => page.locator(`.catalog-side-chat[data-side-id="${saved}"] bdi`).click({ button: "middle" }),
      () => page.locator("#recent-side-chats button").filter({ hasText: "Existing side" }).click({ modifiers: ["Control"] }),
      () => page.locator(`.catalog-side-chat[data-side-id="${saved}"]`).click({ modifiers: ["Meta"] }),
      () => page.locator("#recent-side-chats button").filter({ hasText: "Existing side" }).press("Control+Enter"),
      () => page.locator(`.catalog-side-chat[data-side-id="${saved}"]`).press("Meta+Enter"),
      openFromChooser,
      async () => {
        if (await page.locator("#side-chooser").isHidden()) await chooser(page).click();
        await page.locator(`#side-chat-list button[data-side-id="${saved}"]`).press("Meta+Enter");
      },
      async () => {
        if (await page.locator("#side-chooser").isHidden()) await chooser(page).click();
        await page.locator(`#side-chat-list button[data-side-id="${saved}"]`).click({ modifiers: ["Control"] });
      },
      async () => {
        if (await page.locator("#side-chooser").isHidden()) await chooser(page).click();
        await page.locator(`#side-chat-list button[data-side-id="${saved}"] .side-chat-title`).click({ button: "middle" });
      },
    ]) {
      const [tab] = await Promise.all([
        context.waitForEvent("page", { timeout: 8000 }),
        open(),
      ]);
      await side(tab, saved, "Saved side response");
      assert.equal(new URL(tab.url()).searchParams.get("view"), "session");
      assert.equal(await tab.evaluate(() => window.opener), null);
      assert.equal(await input(tab).inputValue(), "");
      await tab.close();
      await page.bringToFront();
      await route(page, main, null);
      assert.equal(await input(page).inputValue(), "Keep my parent draft");
    }
  } finally {
    await context.close();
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
    const options = p.locator("#side-chat-list button[data-side-id]");
    assert.equal(await options.count(), 2);
    await p.keyboard.press("Escape");
    await p.locator("#side-chooser").waitFor({ state: "hidden" });
    assert(await chooser(p).evaluate((n) => n === document.activeElement));
  } finally {
    await ctx.close();
  }
}
async function filterSideChats(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 320 : 1320, height: 770 }, hasTouch: phone, isMobile: phone,
  });
  const page = await context.newPage();
  const roster = Array.from({ length: 64 }, (_, i) => ({
    id: `00000000-0000-4000-9000-${String(i + 10).padStart(12, "0")}`,
    name: i === 6 ? null : i < 2 ? "Review notes" : `Report ${i}`,
    ...(i === 6 && {status: { type: "active", activeFlags: [] }}),
    preview: i === 6 ? "Check outstanding deductions." : "",
  }));
  const api = backend(true, roster);
  try {
    await fixture([main, other], api.handle)(page);
    await page.goto(`${origin}/?thread=${main}#token=test`);
    await body(page, "Parent reference only");
    await input(page).fill("Untouched main draft");
    if (phone) await chooser(page).tap();
    else await chooser(page).press("Enter");
    const search = page.getByRole("searchbox", { name: "Filter side chats", exact: true });
    const list = page.locator("#side-chat-list");
    await page.locator(`#side-chat-list [data-side-id="${roster[0].id}"]`).waitFor();
    assert.equal(await search.count(), 1);
    await search.waitFor();
    const active = list.locator(`button[data-side-id="${roster[6].id}"]`);
    await expect(active.locator('.pill[data-status="working"]')).toBeVisible();
    assert(await list.locator(`button[data-side-id="${roster[0].id}"]`).getByText("Active", { exact: true }).isHidden());
    const before = api.rpc.length;
    if (browser.browserType().name() === "chromium") {
      const ime = await context.newCDPSession(page);
      await search.fill("Review notes");
      const expected = [roster[0].id, roster[1].id];
      await search.evaluate(input => {
        input.select();
        window.sideImeEvents = [];
        for (const type of ["compositionstart", "compositionupdate", "compositionend", "input"])
          input.addEventListener(type, event => window.sideImeEvents.push({ type, trusted: event.isTrusted }));
      });
      await ime.send("Input.imeSetComposition", {text: "けん", selectionStart: 2, selectionEnd: 2});
      assert.deepEqual(await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId)), expected,
        "An actual IME composition must preserve the committed filter");
      await ime.send("Input.imeSetComposition", {text: "研", selectionStart: 1, selectionEnd: 1});
      assert.deepEqual(await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId)), expected);
      await ime.send("Input.insertText", {text: "deductions"});
      await list.getByRole("button", {name:"Check outstanding deductions. Active", exact:true}).waitFor();
      const events = await page.evaluate(() => window.sideImeEvents);
      assert(events.some(e => e.type === "compositionstart" && e.trusted));
      assert(events.some(e => e.type === "compositionupdate" && e.trusted));
      assert(events.some(e => e.type === "input" && e.trusted));
      assert(events.some(e => e.type === "compositionend"));
      assert.equal(api.opened.length, 0);
      await ime.detach();
    }
    await search.fill("Review notes");
    const originalMatches = await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId));
    assert.equal(originalMatches.length, 2);
    await search.focus();
    const compose = () => search.evaluate(input => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.value = "み";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: true }));
    });
    await compose();
    assert.deepEqual(await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId)), originalMatches,
      "Unconfirmed composition must preserve the committed side-chat results");
    await search.evaluate(input => {
      input.value = "Review notes";
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    assert.deepEqual(await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId)), originalMatches);
    await compose();
    api.renameChat(roster[0].id, "Another report");
    await list.locator(`[data-side-id="${roster[0].id}"]`).waitFor({ state: "detached" });
    assert.deepEqual(await list.locator("[data-side-id]").evaluateAll(nodes => nodes.map(n => n.dataset.sideId)), [roster[1].id]);
    await search.evaluate(input => {
      input.value = "deductions";
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: input.value }));
    });
    await list.getByRole("button", { name: "Check outstanding deductions. Active", exact: true }).waitFor();
    assert.equal(api.opened.length, 0);
    api.renameChat(roster[0].id, "Review notes");
    await search.fill("other parent only");
    await page.getByText("No matching side chats.", { exact: true }).waitFor();
    assert(await page.locator("#new-side").isEnabled());
    const insertions = await search.evaluate(field => new Promise(resolve => {
      const observer = new MutationObserver(records => {
        observer.disconnect();
        resolve(records.map(record => record.addedNodes.length));
      });
      observer.observe(document.getElementById("side-chat-list"), { childList: true });
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }));
    assert.deepEqual(insertions, [roster.length + 1]);
    await list.locator(".side-more").nth(-2).press("Tab");
    const lastChat = list.locator("[data-side-id]").last();
    await expect(lastChat).toBeFocused();
    await expect(lastChat).toBeInViewport();
    await search.fill("deductions");
    assert.equal(await list.locator("[data-side-id]").count(), 1);
    await list.getByRole("button", { name: "Check outstanding deductions. Active", exact: true }).waitFor();
    await search.fill("Review notes");
    const labels = await list.ariaSnapshot();
    for (const chat of roster.slice(0, 2)) assert(labels.includes(chat.id.slice(-8)));
    const focusedSide = () => page.evaluate(() => document.activeElement.dataset.sideId);
    if (!phone) {
      await search.press("ArrowDown");
      assert.equal(await focusedSide(), roster[0].id);
      await page.keyboard.press("ArrowDown");
      assert.equal(await focusedSide(), roster[1].id);
      await page.keyboard.press("Home");
      assert.equal(await focusedSide(), roster[0].id);
      await page.keyboard.press("End");
      assert.equal(await focusedSide(), roster[1].id);
      await page.keyboard.press("Tab");
      assert(await list.locator(".side-more").nth(1).evaluate((n) => n === document.activeElement));
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("ArrowUp");
      assert.equal(await focusedSide(), roster[0].id);
      await page.keyboard.press("ArrowUp");
      assert(await search.evaluate((n) => n === document.activeElement));
      assert.equal(api.opened.length, 0);
      await search.press("ArrowDown");
      await page.keyboard.press("End");
      api.renameChat(roster[1].id, "Different title");
      await page.waitForFunction(() => document.activeElement === document.getElementById("side-chat-filter"));
      await page.keyboard.press("Enter");
      assert.equal(await focusedSide(), roster[0].id);
      assert.equal(api.opened.length, 0, "Losing the focused match must not open its neighbor");
      api.renameChat(roster[1].id, "Review notes");
      await list.locator(`[data-side-id="${roster[1].id}"]`).waitFor();
      await page.keyboard.press("ArrowUp");
    }
    if (phone && browser.browserType().name() === "chromium") {
      const device = await context.newCDPSession(page);
      const resize = (height) => device.send("Emulation.setDeviceMetricsOverride", {
        width: 700, height, deviceScaleFactor: 1, mobile: true,
        displayFeature: { orientation: "horizontal", offset: 381, maskLength: 18 },
      });
      await resize(780);
      await page.locator('html[data-duo-segments="rows"]').waitFor();
      await search.tap();
      await resize(595);
      await page.waitForFunction(() => visualViewport.height === 595);
      const panel = page.locator("#side-chooser");
      const area = await panel.boundingBox();
      const x = area.x + area.width / 2;
      const start = Math.min(area.y + area.height, 595) - 4;
      const end = area.y + 8;
      await device.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: start }] });
      for (let step = 1; step <= 8; step++) {
        await device.send("Input.dispatchTouchEvent", {
          type: "touchMove", touchPoints: [{ x, y: start + (end - start) * step / 8 }],
        });
      }
      await device.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const second = list.locator(`[data-side-id="${roster[1].id}"]`);
      await page.waitForFunction((id) => {
        const n = document.querySelector(`#side-chat-list [data-side-id="${id}"]`);
        const box = n.getBoundingClientRect();
        return n.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }, roster[1].id, { timeout: 3000 });
      const box = await second.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await route(page, main, roster[1].id);
      assert.deepEqual(api.opened.map((r) => r.sideThreadId), [roster[1].id]);
      await device.send("Emulation.clearDeviceMetricsOverride");
      await page.setViewportSize({ width: 320, height: 770 });
      await device.detach();
    } else {
      await search.press("Enter");
      assert.equal(api.opened.length, 0);
      await search.fill(roster[1].id);
      assert(!api.rpc.slice(before).some(({ method }) =>
        method.startsWith("web/sideConversation/") ||
        ["thread/read", "thread/resume", "thread/turns/list", "thread/items/list"].includes(method),
      ));
      if (phone) await list.locator(`[data-side-id="${roster[1].id}"]`).tap();
      else await search.press("Enter");
    }
    await route(page, main, roster[1].id);
    assert.deepEqual(api.opened.map((r) => [r.threadId, r.sideThreadId]), [[main, roster[1].id]]);
    await goMain(page).click();
    await route(page, main, null);
    assert.equal(await input(page).inputValue(), "Untouched main draft");
    await chooser(page).click();
    await search.waitFor();
    assert.equal(await search.inputValue(), "");
    await search.fill(roster[1].id);
    await search.press("Enter");
    await route(page, main, roster[1].id);
    await chooser(page).click();
    await search.fill("Review notes");
    const current = list.locator('[aria-current="true"]');
    assert.equal(await current.getAttribute("data-side-id"), roster[1].id);
    await list.getByRole("button", { name: `Actions for Review notes, ID ${roster[1].id.slice(-8)}`, exact: true }).click();
    await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "Archive side conversation?" });
    assert((await confirm.innerText()).includes(roster[1].id));
    const archiveReply = Promise.withResolvers();
    api.holdArchiveReply = archiveReply.resolve;
    await confirm.getByRole("button", { name: "Archive", exact: true }).click();
    await list.locator(`[data-side-id="${roster[1].id}"]`).waitFor({ state: "detached" });
    (await archiveReply.promise)();
    await route(page, main, null);
    await body(page, "Parent reference only");
    await page.waitForFunction(() => document.activeElement === document.getElementById("side-chat-filter"));
    assert.equal(await current.count(), 0);
    assert.equal(await input(page).inputValue(), "Untouched main draft");
    assert.equal(await search.inputValue(), "Review notes");
    assert.equal(await list.locator("[data-side-id]").count(), 1);
    assert.equal(await list.locator("[data-side-id]").getAttribute("data-side-id"), roster[0].id);
    const opens = api.opened.length;
    await search.press("Enter");
    assert.equal(await focusedSide(), roster[0].id);
    assert.equal(api.opened.length, opens);
    assert.deepEqual(api.rpc.filter(({ method }) => method === "web/sideConversation/archive").map(({ params }) => params), [
      { threadId: main, sideThreadId: roster[1].id },
    ]);
  } finally {
    await context.close();
  }
}

async function openChooserWhileReturning(browser) {
  const page = await browser.newPage();
  try {
    const sibling = "00000000-0000-4000-8000-000000000007";
    const api = backend(true, [{ id: sibling, name: "Existing side" }]);
    let hold = false, resume, reads = 0;
    await fixture([main, other], q => {
      if (hold && q.method === "thread/resume" && q.params.threadId === main) {
        resume = () => { hold = false; api.handle(q); };
        return true;
      }
      if (q.method === "web/sideConversation/list") {
        reads++;
        if (hold) {
          q.peer.send(JSON.stringify({ id: q.id, error: { code: -32602, message: "Open the main conversation first." } }));
          return true;
        }
      }
      return api.handle(q);
    })(page);
    await page.goto(origin + "/?thread=" + main + "#token=fixture");
    await body(page, "Parent reference only");
    await input(page).fill("Parent draft");
    await page.locator("#recent-side-chats button").filter({ hasText: saved.slice(-8) }).click();
    await side(page, saved, "Saved side response");
    hold = true;
    await goMain(page).click();
    await expect.poll(() => Boolean(resume)).toBe(true);
    await chooser(page).click();
    await expect(page.locator("#side-list-status")).toHaveText("Loading side conversations…");
    assert.equal(reads, 0);
    await page.locator("#close-side-chooser").click();
    await chooser(page).click();
    await expect(page.locator("#side-list-status")).toHaveText("Loading side conversations…");
    resume();
    await expect(page.locator("#side-chat-list button[data-side-id]")).toHaveCount(2);
    assert.equal(reads, 1);
    await expect(input(page)).toHaveValue("Parent draft");
  } finally {
    await page.close();
  }
}
async function sideOwnerBeforePaint(browser) {
  const sibling = "00000000-0000-4000-9000-000000000020";
  const page = await browser.newPage();
  try {
    const api = backend(true, [{id: sibling, name: "Other review"}]);
    api.turns.set(sibling, [completed("second-turn", "Second side question", "Second side response")]);
    let resume, accept, reject;
    let requested = new Promise(resolve => { resume = resolve; });
    await page.addInitScript(() => {
      const paint = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = callback => {
        if (window.holdSideRender && callback.name === "render") {
          window.pendingSideRender = callback;
          return 1;
        }
        return paint(callback);
      };
    });
    await fixture([main, other], q => {
      if (q.method === "initialize") {
        q.peer.send(JSON.stringify({id:q.id,result:{userAgent:"codex/0.181.0",webSideResume:true}}));
        return true;
      }
      if (q.method === "web/sideConversation/resume") {
        const {threadId, sideThreadId} = q.params;
        const reply = () => {
          q.peer.send(JSON.stringify({method:"web/sideConversation/attaching",params:{threadId,sideThreadId,requestId:q.id}}));
          api.handle({...q,method:"thread/resume",params:{threadId:sideThreadId}});
        };
        if (sideThreadId === sibling) {
          accept = reply;
          reject = () => q.peer.send(JSON.stringify({id:q.id,error:{code:-32000,message:"Side chat unavailable."}}));
          resume();
        }
        else reply();
        return true;
      }
      return api.handle(q);
    })(page);
    await page.goto(origin + "/?thread=" + main + "#token=fixture");
    await body(page,"Parent reference only");
    const choices=page.locator("#recent-side-chats");
    await choices.getByRole("button",{name:/Existing side/}).click();
    await side(page,saved,"Saved side response");
    await input(page).fill("Keep in the first chat");
    await choices.getByRole("button",{name:/Other review/}).click();
    await requested;
    assert.equal(new URL(page.url()).searchParams.get("side"),saved);
    assert.equal(await input(page).inputValue(),"Keep in the first chat");
    assert(await page.locator("#messages").getByText("Saved side response",{exact:true}).isVisible());
    await page.evaluate(() => { window.holdSideRender = true; });
    accept();
    await route(page,main,sibling);
    // The visible owner and any writable composer must agree even before the scheduled render.
    const transition = await page.evaluate(() => ({
      draft:document.getElementById("message").value,
      interactive:!document.getElementById("message").disabled && !document.getElementById("message").readOnly,
      old:[...document.querySelectorAll("#messages article")].some(a=>a.checkVisibility({ visibilityProperty: true }) && a.textContent.includes("Saved side response")),
    }));
    assert(!transition.old, "the destination displayed the previous side's history");
    assert(transition.interactive, "a confirmed side should accept a draft before its scheduled render");
    assert.equal(transition.draft,"");
    await body(page,"Second side response");
    await send(page,"Send only to the second chat");
    await page.waitForFunction(() => !document.getElementById("message").value);
    await page.evaluate(() => {
      window.holdSideRender = false;
      if (window.pendingSideRender) requestAnimationFrame(window.pendingSideRender);
    });
    await body(page,"Send only to the second chat");
    assert.deepEqual(api.rpc.filter(x=>x.method==="turn/start").map(x=>x.params.threadId),[sibling]);
    await page.goBack();
    await side(page,saved,"Saved side response");
    assert.equal(await input(page).inputValue(),"Keep in the first chat");
    requested = new Promise(resolve => { resume = resolve; });
    await page.goForward();
    await requested;
    await route(page,main,sibling);
    assert(await input(page).isDisabled());
    assert.deepEqual(api.rpc.filter(x=>x.method==="turn/start").map(x=>x.params.threadId),[sibling]);
    reject();
    await route(page,main,saved);
    await body(page,"Saved side response");
    assert.equal(await input(page).inputValue(),"Keep in the first chat");
    assert(await input(page).isEnabled());
  } finally { await page.close(); }
}

async function sideChoiceBeforePaint(browser) {
  const target = { id: "00000000-0000-4000-9000-000000000010", name: "Ledger review" };
  const neighbor = { id: "00000000-0000-4000-9000-000000000011", name: "Other review" };
  for (const [input, update, expected] of [
    ["filter", "gone", false],
    ["filter", "ambiguous", false],
    ["filter", "retained", true],
    ["row", "gone", false],
    ["row", "retained", true],
    ["archive", "gone", false],
    ["archive", "retained", true],
  ]) {
    const page = await browser.newPage();
    try {
      const api = backend(true, [target, neighbor]);
      await page.addInitScript(() => {
        const paint = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (callback) => {
          if (window.holdSideRender && callback.name === "render") {
            window.pendingSideRender = callback;
            return 1;
          }
          return paint(callback);
        };
      });
      await fixture([main, other], api.handle)(page);
      await page.goto(`${origin}/?thread=${main}#token=test`);
      await body(page, "Parent reference only");
      await chooser(page).press("Enter");
      const filter = page.getByRole("searchbox", { name: "Filter side chats" });
      const row = page.locator(`#side-chat-list [data-side-id="${target.id}"]`);
      await filter.fill("Ledger");
      await row.waitFor();
      if (input === "row") await row.focus();
      if (input === "archive") {
        await row.locator("..").locator(".side-more").click();
        await page.locator("#side-row-menu").getByRole("menuitem", { name: "Archive", exact: true }).focus();
      }
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.evaluate(() => { window.holdSideRender = true; });
      if (input !== "filter") await page.keyboard.down("Space");
      const changed = update === "ambiguous" ? neighbor : target;
      api.renameChat(changed.id, update === "gone" ? "Different title" : "Ledger revised");
      await page.waitForFunction(() => Boolean(window.pendingSideRender));
      if (input === "filter") await filter.press("Enter");
      else await page.keyboard.up("Space");
      await page.evaluate(() => {
        window.holdSideRender = false;
        const render = window.pendingSideRender;
        window.pendingSideRender = null;
        render(performance.now());
      });
      if (input === "archive") {
        const dialog = page.getByRole("dialog", { name: "Archive side conversation?" });
        assert.equal(await dialog.isVisible(), expected);
        if (expected) await dialog.getByRole("button", { name: "Cancel" }).click();
      } else if (expected) await route(page, main, target.id);
      else await route(page, main, null);
      assert.deepEqual(api.rpc.filter(({ method }) => method === "web/sideConversation/open").map(({ params }) => params.sideThreadId), input !== "archive" && expected ? [target.id] : []);
      assert(!api.rpc.some(({ method }) => method === "web/sideConversation/archive"));
      if (input === "filter" && update === "ambiguous") {
        assert(await row.evaluate((el) => el === document.activeElement));
        assert.equal(await page.locator("#side-chat-list [data-side-id]").count(), 2);
      }
    } finally {
      await page.close();
    }
  }
}

async function openingSideLink(browser) {
  for (const mode of ["ready", "in flight", "read only", "wrong child", "legacy", "account", "archived", "route", "disconnect", "linked turn"]) {
    const ctx = await browser.newContext();
    let release, peer, answer;
    const gate = new Promise(ok => { release = ok; });
    const lookups = [];
    const supportsReply = mode !== "legacy" && mode !== "read only";
    const message = "Saved side response <em>in plain text</em>.";
    try {
      const page = await ctx.newPage(), api = backend(mode !== "read only");
      if (mode === "ready") await page.addInitScript(() => {
        const frame = requestAnimationFrame;
        window.requestAnimationFrame = callback =>
          frame.call(window, callback.name === "render" ? () => {} : callback);
      });
      await fixture([main, other], request => {
        const { id, method, params } = request;
        const send = result => request.peer.send(JSON.stringify({ id, result }));
        if (method === "initialize") {
          peer = request.peer;
          send({ webSideLinkOpen: mode !== "legacy", webSideOpeningReply: supportsReply });
          return true;
        }
        if (method === "web/catalog/linkedSide") {
          lookups.push(params);
          const preview = id === "web-boot-side" && supportsReply && mode !== "linked turn";
          assert.deepEqual(params, { threadId: main, sideThreadId: saved, forOpen: true, ...(preview && { preview: true }) });
          answer = () => send({ side: { id: mode === "wrong child" ? other : saved, attachedToThreadId: main,
            ...(preview && { message }),
            parentThread: { id: main, status: { type: "idle" }, canAcceptDirectInput: true } } });
          if (!((mode === "in flight" || mode === "archived") && lookups.length === 1)) answer();
          return true;
        }
        return api.handle(request);
      })(page);
      await page.route("**/app.js", async route => { await gate; await route.fallback(); });
      const focus = mode === "linked turn" ? "&focusTurn=saved-side" : "";
      await page.goto(origin + "/?thread=" + main + "&side=" + saved + focus + "#token=test", { waitUntil: "commit" });
      await expect.poll(() => Boolean(peer)).toBe(true);
      if (mode !== "legacy") await expect.poll(() => lookups.length).toBe(1);
      assert(!api.rpc.some(q => q.method === "thread/resume" || q.method === "web/sideConversation/open"));
      const opening = page.locator("#opening-message");
      if (["ready", "account", "route", "disconnect"].includes(mode)) {
        await expect(opening).toBeVisible();
        await expect(opening).toHaveText(message);
        await expect(opening.locator("em")).toHaveCount(0);
      } else await expect(opening).toBeHidden();
      if (mode === "disconnect") peer.close({ code: 1001 });
      if (mode === "route") await page.evaluate(id => history.replaceState(null, "", "?thread=" + id + location.hash), other);
      if (mode === "account") peer.send(JSON.stringify({ method: "account/updated", params: { reason: "login" } }));
      if (mode === "archived") {
        peer.send(JSON.stringify({ method: "thread/archived", params: { threadId: saved } }));
        answer();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
      if (["account", "archived", "route", "disconnect"].includes(mode)) {
        await expect(opening).toBeHidden();
        await expect(opening).toHaveText("");
      }
      release();
      if (mode === "in flight") {
        await page.locator("#connection-label").getByText("Connected", { exact: true }).waitFor();
        answer();
      }
      if (mode === "route") {
        await page.waitForFunction(id => new URL(location.href).searchParams.get("thread") === id &&
          !document.getElementById("message").disabled, other);
        assert(!api.rpc.some(q => q.method === "thread/resume" && q.params.threadId === saved));
      } else if (mode === "account" || mode === "archived") {
        await page.locator('#connection[data-state="connected"]').waitFor({ state: "attached" });
        await expect.poll(() => lookups.length).toBe(2);
        assert(!api.rpc.some(q => q.method === "thread/resume" && q.params.threadId === saved));
      } else {
        await side(page, saved, "Saved side response");
        assert.equal(await input(page).isDisabled(), mode === "read only");
        if (mode === "wrong child" || mode === "legacy") {
          assert(api.rpc.some(q => q.method === "web/sideConversation/open"));
          assert(api.rpc.some(q => q.method === "thread/resume" && q.params.threadId === main));
        }
        assert.equal(lookups.length, mode === "legacy" ? 0 : mode === "disconnect" ? 2 : 1);
      }
    } finally {
      release();
      await ctx.close();
    }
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
async function draftBeforeSideResume(browser) {
  for (const outcome of ["writable", "read only", "archived"]) {
    const page = await browser.newPage(), api = backend(outcome !== "read only");
    let confirm, resume;
    try {
      await page.addInitScript(() => {
        const frame = requestAnimationFrame;
        window.requestAnimationFrame = cb => frame.call(window, time => {
          if (window.holdSideFrames && cb.name === "render") window.sideRender = cb;
          else cb(time);
        });
      });
      await fixture([main, other], request => {
        const { id, peer, method, params } = request;
        const send = result => peer.send(JSON.stringify({ id, result }));
        if (method === "initialize") send({ webSideLinkOpen: true });
        else if (method === "web/catalog/linkedSide") {
          confirm = () => send({ side: { id: saved, attachedToThreadId: main,
            parentThread: { id: main, status: { type: "idle" }, canAcceptDirectInput: true } } });
        } else if (method === "thread/resume" && params.threadId === saved) {
          resume = () => api.handle(request);
        } else return api.handle(request);
        return true;
      })(page);
      await page.goto(`${origin}/?thread=${main}&side=${saved}#token=test`);
      await expect.poll(() => Boolean(confirm)).toBe(true);
      const message = input(page), attach = page.locator("#attach-image"), submit = page.locator("#send");
      await expect(message).toBeVisible();
      await expect(message).toBeDisabled();
      await expect(attach).toBeDisabled();
      await page.evaluate(() => { window.holdSideFrames = true; });
      confirm();
      await expect.poll(() => Boolean(resume)).toBe(true);
      await message.click();
      await page.keyboard.insertText("Keep this side draft");
      await expect(attach).toBeEnabled();
      await page.locator("#image-files").setInputFiles({
        name: "notes.csv", mimeType: "text/csv", buffer: Buffer.from("trail,visits\nCoast,3\n"),
      });
      const file = page.locator("#attachments").getByText("notes.csv", { exact: true });
      await file.waitFor();
      await message.press("Enter");
      await expect(submit).toBeDisabled();
      assert(!api.rpc.some(q => ["turn/start", "thread/queue/add", "web/promptAttachment/upload"].includes(q.method)));
      if (outcome === "archived") {
        api.announceArchive(saved);
        await expect(message).toBeDisabled();
        await expect(attach).toBeDisabled();
        resume();
        await page.evaluate(() => {
          window.holdSideFrames = false;
          if (window.sideRender) requestAnimationFrame(window.sideRender);
        });
        await expect(page.locator("#conversation-empty")).toContainText("was archived");
        await expect(submit).toBeDisabled();
        await expect(message).toHaveValue("Keep this side draft");
        continue;
      }
      resume();
      await body(page, "Saved side response");
      await expect(message).toHaveValue("Keep this side draft");
      await expect(file).toBeVisible();
      if (outcome === "writable") {
        await expect(submit).toBeEnabled();
        await expect(message).toBeFocused();
      } else {
        await expect(message).toBeDisabled();
        await expect(submit).toBeDisabled();
      }
    } finally {
      await page.close();
    }
  }
}
async function temporary(browser) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage(),
      api = backend();
    let attachedAvailable = false;
    await fixture([main, other], (request) => {
      if (attachedAvailable && request.method === "web/sideConversation/list" && request.params.threadId === other) {
        request.peer.send(JSON.stringify({ id: request.id, result: { storage: "attached", chats: [
          { id: temp, name: "Temporary side", preview: "" },
          { id: saved, name: "Also saved", preview: "" },
        ] } }));
        return true;
      }
      return api.handle(request);
    })(p);
    await p.goto(`${origin}/?thread=${other}#token=test`);
    await body(p, "Other parent answer");
    await send(p, "/btw Temporary note");
    await route(p, other, temp);
    await body(p, "Reply to Temporary note");
    const temporaryLink = p.locator("#recent-side-chats button").filter({ hasText: "Temporary side" });
    await temporaryLink.waitFor();
    await p.evaluate(() => { window.open = () => { window.openedTemporaryTab = true; }; });
    await temporaryLink.click({ button: "middle" });
    await temporaryLink.click({ modifiers: ["Control"] });
    await temporaryLink.press("Control+Enter");
    await chooser(p).click();
    await p.locator(`#side-chat-list button[data-side-id="${temp}"]`).click({ button: "middle" });
    await p.locator(`#side-chat-list button[data-side-id="${temp}"]`).click({ modifiers: ["Meta"] });
    await p.locator(`#side-chat-list button[data-side-id="${temp}"]`).press("Meta+Enter");
    assert(await p.locator("#side-chooser").isVisible());
    assert.equal(await p.evaluate(() => window.openedTemporaryTab), undefined);
    await p.locator("#close-side-chooser").click();
    assert.equal(await p.getByRole("button", { name: "Copy turn ID" }).count(), 0);
    await p.locator("#find-prompt").click();
    await p.locator("#navigator-search").fill("Temporary note");
    const reader = p.locator("#navigator");
    await reader.getByRole("button", { name: "Turn outline" }).click();
    await reader.getByRole("button", { name: "Count outcomes" }).click();
    await reader.locator("#navigator-outcome-counts").getByText(/^Loaded turns/).waitFor();
    assert(!api.rpc.some(request => request.method === "thread/turns/countByStatus"));
    await reader.getByRole("option", { name: /Temporary note/ }).click();
    await reader.waitFor({ state: "hidden" });
    await route(p, other, temp);
    assert(!(await p.locator("#messages").textContent()).includes("Other parent answer"));
    await chooser(p).click();
    await p.locator("#side-storage").waitFor();
    assert.equal(await p.locator("#side-chat-list .side-more").count(), 0);
    await p
      .locator(`#side-chat-list button[data-side-id="${temp}"]`)
      .press("Shift+F10");
    assert(!(await p.locator("#side-row-menu").isVisible()));
    await p.keyboard.press("Escape");
    assert(!(await p.locator("#rename-title").isVisible()));
    await goMain(p).click();
    await body(p, "Other parent answer");
    attachedAvailable = true;
    await chooser(p).click();
    await p.getByRole("button", { name: "Actions for Also saved" }).waitFor();
    const local = p.locator(`#side-chat-list button[data-side-id="${temp}"]`);
    assert.equal(await local.locator("..").locator(".side-more").count(), 0);
    await local.press("Shift+F10");
    assert(!(await p.locator("#side-row-menu").isVisible()));
    await p.keyboard.press("Escape");
    attachedAvailable = false;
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
async function temporaryReadingPosition(browser, mobile) {
  const page = await browser.newPage({
    viewport: { width: mobile ? 390 : 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  page.setDefaultTimeout(6500);
  try {
    const api = backend();
    const turns = Array.from({ length: 12 }, (_, i) =>
      completed(`side-${i}`, `Read section ${i}`, `Answer ${i}. `.repeat(90)),
    );
    let replay, heldQueue, sidePeer;
    const reply = (peer, id, result) =>
      peer.send(JSON.stringify({ id, result }));
    const sendTurns = (peer, items) => {
      for (const turn of items)
        peer.send(
          JSON.stringify({
            method: "turn/completed",
            params: { threadId: temp, turn },
          }),
        );
    };
    const historyReads = [];
    await fixture([other], (request) => {
      const { peer, id, method, params } = request;
      if (params?.threadId === temp) {
        if (["thread/turns/list", "thread/items/list"].includes(method))
          historyReads.push(method);
        if (method === "thread/resume") {
          sidePeer = peer;
          reply(peer, id, {
            thread: {
              id: temp,
              cwd: "/workspace/sample",
              ephemeral: true,
              forkedFromId: other,
            },
            initialTurnsPage: { data: [], nextCursor: null },
          });
          if (replay) {
            sendTurns(peer, turns.slice(0, 4));
            replay.resolve(() => sendTurns(peer, turns.slice(4)));
          } else sendTurns(peer, turns);
          return true;
        }
        if (method === "thread/queue/list" && heldQueue) {
          heldQueue.resolve(() =>
            reply(peer, id, { data: [], nextCursor: null }),
          );
          return true;
        }
      }
      return api.handle(request);
    })(page);
    await page.goto(`${origin}/?thread=${other}#token=test`);
    await chooser(page).click();
    await page.locator("#new-side").click();
    await route(page, other, temp);
    const answer = page.locator('[data-item-id="side-6-a"]');
    const history = page.locator("#history");
    const last = page.locator('[data-item-id="side-11-a"]');
    const inset = () =>
      answer.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          el.closest("#history").getBoundingClientRect().top,
      );
    const paint = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    const reopen = async () => {
      replay = Promise.withResolvers();
      heldQueue = Promise.withResolvers();
      await chooser(page).click();
      await page.locator(`#side-chat-list [data-side-id="${temp}"]`).click();
      await route(page, other, temp);
      return Promise.all([replay.promise, heldQueue.promise]);
    };
    const cases = [
      "return",
      "leave-before-anchor",
      "leave-after-anchor",
      "dialog",
      "latest",
    ];
    if (!mobile) cases.push("scroll");
    for (const action of cases) {
      await last.waitFor({ state: "attached" });
      await answer.evaluate((el) => {
        const scroller = el.closest("#history");
        scroller.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, deltaY: -100 }),
        );
        scroller.scrollTop +=
          el.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top -
          60;
      });
      await page.locator("#jump").waitFor();
      const before = await inset();
      await goMain(page).click();
      await route(page, other, null);
      let [releaseTurns, releaseQueue] = await reopen();
      await page
        .locator('[data-item-id="side-3-a"]')
        .waitFor({ state: "attached" });
      assert.equal(await answer.count(), 0);
      let scrolledTop;
      if (action.startsWith("leave-")) {
        if (action === "leave-after-anchor") {
          releaseTurns();
          await last.waitFor({ state: "attached" });
          await paint();
          assert(
            Math.abs((await inset()) - before) <= 2,
            "A replayed anchor should restore before its queue replies",
          );
        }
        // The previous queue reply may arrive after a new visit to the same child.
        if (mobile) await goMain(page).tap();
        else await goMain(page).click();
        await route(page, other, null);
        const staleQueue = releaseQueue;
        [releaseTurns, releaseQueue] = await reopen();
        staleQueue();
        await page
          .locator('[data-item-id="side-3-a"]')
          .waitFor({ state: "attached" });
        assert.equal(await answer.count(), 0);
      } else if (action === "dialog") {
        await page.locator("#find-prompt").click();
        await page.locator("#navigator[open]").waitFor();
      } else if (action === "scroll" || action === "latest") {
        const scrollEnd = history.evaluate(
          (el) =>
            new Promise((done) => {
              el.addEventListener("scrollend", () => done(el.scrollTop), {
                once: true,
              });
            }),
        );
        if (mobile) {
          await history.press("ArrowDown");
        } else {
          await history.hover();
          await page.mouse.wheel(0, 150);
        }
        scrolledTop = await scrollEnd;
        assert(
          scrolledTop > 0,
          "The navigation input must scroll the transcript",
        );
        if (action === "latest") {
          if (mobile) await page.locator("#jump").tap();
          else await page.locator("#jump").click();
        }
      }
      releaseTurns();
      releaseQueue();
      replay = heldQueue = null;
      await last.waitFor({ state: "attached" });
      await paint();
      if (action === "dialog") {
        await page.locator("#close-navigator").click();
        await page.locator("#navigator").waitFor({ state: "hidden" });
        await paint();
      }
      if (action === "scroll") {
        const top = await history.evaluate((el) => el.scrollTop);
        assert(
          Math.abs(top - scrolledTop) <= 2,
          "Replay overrode the newer wheel scroll",
        );
      } else if (action === "latest") {
        const gap = await history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        );
        assert(gap <= 1, "Latest must take precedence over the pending replay");
      } else {
        assert(
          Math.abs((await inset()) - before) <= 2,
          "Reopening the same temporary side moved the earlier reply",
        );
      }
    }
    const latest = page.locator("#jump");
    if (await latest.isVisible()) await latest.click();
    await goMain(page).click();
    await route(page, other, null);
    const [finishReplay, finishQueue] = await reopen();
    finishReplay();
    finishQueue();
    await last.waitFor({ state: "attached" });
    await paint();
    const title = page.locator("#conversation-title");
    const originalText = await title.evaluateHandle((h) => h.firstChild);
    await input(page).press("x");
    sendTurns(sidePeer, [completed("later", "Next section", "New reply")]);
    await page
      .locator('[data-item-id="later-a"]')
      .waitFor({ state: "attached" });
    await paint();
    assert(
      await title.evaluate(
        (heading, original) => heading.firstChild === original,
        originalText,
      ),
      "An unchanged heading was replaced while following the temporary side",
    );
    await originalText.dispose();
    const gap = await history.evaluate(
      (h) => h.scrollHeight - h.clientHeight - h.scrollTop,
    );
    assert(gap <= 1, "A new reply moved below the viewport");
    assert(await latest.isHidden());
    assert.equal(await input(page).inputValue(), "x");
    sidePeer.send(
      JSON.stringify({
        method: "thread/name/updated",
        params: { threadId: temp, threadName: "Revised side title" },
      }),
    );
    await page
      .getByRole("heading", { name: "Revised side title", exact: true })
      .waitFor();
    assert.deepEqual(historyReads, []);
  } finally {
    await page.close();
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
    // Restore before the next paint, so the first keystroke can submit the draft immediately.
    await draft
      .getByRole("button", { name: "Use in side chat", exact: true })
      .evaluate((button) => {
        const schedule = window.requestAnimationFrame.bind(window);
        const frames = [];
        window.requestAnimationFrame = (callback) =>
          schedule((time) => {
            if (window.restorePaint) frames.push(callback);
            else callback(time);
          });
        window.restorePaint = () => {
          window.restorePaint = null;
          window.requestAnimationFrame = schedule;
          frames.splice(0).forEach(schedule);
        };
        button.click();
      });
    await p.waitForFunction(
      () =>
        document.getElementById("message").value ===
        "Queued temporary-side draft",
      undefined,
      { polling: 10 },
    );
    assert.equal(new URL(p.url()).searchParams.get("side"), temp);
    assert(await input(p).isEnabled());
    assert(await p.locator("#send").isEnabled());
    assert.deepEqual(
      api.sends,
      [],
      "Restoring a draft leaves delivery to the user",
    );
    await input(p).press("Control+Enter");
    await p.evaluate(() => window.restorePaint());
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
async function checkArchive(browser, mobile, capture = async () => {}) {
  const ctx = await browser.newContext({
    viewport: { width: mobile ? 320 : 1280, height: mobile ? 760 : 820 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    const api = backend();
    api.savedIds.push(created);
    await fixture([main, other], api.handle)(ctx);
    const tabs = await Promise.all(
      Array.from({ length: 3 }, () => ctx.newPage()),
    );
    const [source, observer, sibling] = tabs;
    const selected = mobile ? created : saved;
    const who = (p, id) =>
      p.locator(`#side-chat-list button[data-side-id="${id}"]`);
    const picks = (p) => p.locator("#side-chat-list button[data-side-id]");
    const more = (p) =>
      p.getByRole("button", { name: "Actions for Existing side", exact: true });
    const showList = async (p) => {
      if (!(await p.locator("#side-chooser").isVisible()))
        await chooser(p).click();
      await p.locator("#side-chooser").waitFor();
    };
    const dialog = source.getByRole("dialog", {
      name: "Archive side conversation?",
      exact: true,
    });
    const menu = source.locator("#side-row-menu");
    const go = (p, child) =>
      p.goto(
        `${origin}/?thread=${main}${child ? `&side=${child}` : ""}#token=test`,
      );
    await Promise.all([
      go(source, selected),
      go(observer, saved),
      go(sibling, created),
    ]);
    await Promise.all([
      side(source, selected),
      side(observer, saved),
      side(sibling, created),
    ]);
    await input(sibling).fill("Unsent work in the sibling");
    await showList(source);
    await who(source, saved).waitFor();
    await who(source, created).waitFor();
    assert.equal(await picks(source).count(), 2);
    if (!mobile) {
      await who(source, saved).click({ button: "right" });
      await menu
        .getByRole("menuitem", { name: "Archive", exact: true })
        .waitFor();
      await capture(source, "menu");
      await source.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await who(source, saved).focus();
      await source.keyboard.press("Shift+F10");
    } else {
      const btn = more(source);
      const rect = await btn.boundingBox();
      assert(rect.width >= 44 && rect.height >= 44);
      await btn.tap();
      await capture(source, "menu");
    }
    const archive = menu.getByRole("menuitem", {
      name: "Archive",
      exact: true,
    });
    const confirm = dialog.getByRole("button", {
      name: "Archive",
      exact: true,
    });
    const requests = () =>
      api.rpc
        .filter((r) => r.method === "web/sideConversation/archive")
        .map((r) => r.params);
    await archive.click();
    await dialog.waitFor();
    assert((await dialog.innerText()).includes("Existing side"));
    assert(
      await dialog
        .getByRole("button", { name: "Cancel", exact: true })
        .evaluate((el) => document.activeElement === el),
    );
    await capture(source, "confirm");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    if (await source.locator("#side-chooser").isVisible()) {
      assert(
        (await who(source, saved).evaluate(
          (el) => el === document.activeElement,
        )) ||
          (await more(source).evaluate((el) => el === document.activeElement)),
        "Cancel restores focus to the targeted side chat",
      );
    }
    assert.deepEqual(requests(), []);
    await route(source, main, selected);
    await showList(source);
    await more(source).click();
    await archive.click();
    api.archiveError = "Sample storage busy. Try again.";
    await confirm.click();
    await dialog
      .getByText(api.archiveError, { exact: false })
      .first()
      .waitFor();
    assert.deepEqual(api.savedIds, [saved, created]);
    await route(observer, main, saved);
    api.archiveError = null;
    await confirm.click();
    await dialog.waitFor({ state: "hidden" });
    await route(source, main, mobile ? created : null);
    await route(observer, main, null);
    await body(observer, "Parent reference only");
    await side(sibling, created);
    assert.equal(
      await input(sibling).inputValue(),
      "Unsent work in the sibling",
    );
    await showList(source);
    await who(source, saved).waitFor({ state: "hidden" });
    await who(source, created).waitFor();
    await source.reload();
    await route(source, main, mobile ? created : null);
    if (mobile) await side(source, created);
    else await body(source, "Parent reference only");
    await showList(source);
    await who(source, created).waitFor();
    assert.equal(await picks(source).count(), 1);
    await source
      .getByRole("button", { name: "Actions for New side", exact: true })
      .click();
    await archive.click();
    await dialog.waitFor();
    api.announceArchive(created);
    await dialog.waitFor({ state: "hidden" });
    await route(sibling, main, null);
    await route(source, main, null);
    assert.deepEqual(
      requests(),
      Array(2).fill({ threadId: main, sideThreadId: saved }),
    );
    assert(
      !api.rpc.some((r) => r.method === "thread/archive"),
      "Only the verified side operation can archive a child",
    );
  } finally {
    await ctx.close();
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? {
            executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
          }
        : {},
    );
    try {
      for (const mobile of [false, true]) {
        await check(b, mobile);
        await recentSideHeader(b, mobile);
        await workingSideFilter(b, mobile);
        await checkArchive(b, mobile);
        await filterSideChats(b, mobile);
        await temporaryReadingPosition(b, mobile);
      }
      for (const key of ["Enter", "Space"]) {
        for (const fallback of [false, true]) await heldRecentSide(b, key, fallback);
      }
      for (const dir of ["ltr", "rtl"]) {
        await revealLinkedSide(b, dir);
        await revealLinkedSide(b, dir, true);
      }
      for (const sharedTail of [false, true]) await distinguishRecentSideChats(b, sharedTail);
      await openSavedSideInTab(b);
      await openChooserWhileReturning(b);
      await sideOwnerBeforePaint(b);
      await sideChoiceBeforePaint(b);
      await externalSideAvailability(b);
      await newFromChooser(b);
      await openingSideLink(b);
      await draftBeforeSideResume(b);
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
module.exports = { backend, checkArchive };
