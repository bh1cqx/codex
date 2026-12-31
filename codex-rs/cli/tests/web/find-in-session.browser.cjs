const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const sessions = Array.from({ length: 3 }, (_, i) => ({
  id: `57200000-0000-4000-a000-${String(i + 1).padStart(12, "0")}`,
  name: i === 2 ? "Sketchbook" : "Paper notebook",
  cwd: "/atelier",
  source: "cli",
  updatedAt: 200 - i,
  status: { type: "notLoaded" },
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
const [first, target, other] = sessions;
const needle = "CeRuLeAn";
const detail = [
  "... the paper sample includes cerulean under flat light",
  "... the second sample is cerulean with gold edge",
];
const turn = (id, text) => ({
  id,
  status: "completed",
  items: [
    { id: "answer-" + id, type: "agentMessage", phase: "final_answer", text },
  ],
});
const latest = turn("recent", "İstanbul neutral answer. Later i.");
const passage =
  "warehouse coupons returns parcels forecasts reserves receipts invoices quotas sensors charges suppliers surveys delivery apparel service catalog stories shipping balances testing packing across distribution centers and store inventory ledgers";
const older = turn(
  "older",
  [
    "Cerulean paper.",
    "```text",
    ...Array.from({ length: 68 }, (_, i) => `Sample ${i}`),
    `${"field ".repeat(60)}CERULEAN match`,
    "```",
    ':codex-followup[Inspect sample]{prompt="check the private notes"} A third cerULEan match.',
    "",
    "Earlier notes for the review. ".repeat(125),
    "",
    passage,
    "",
    "Additional detail below the match. ".repeat(45),
  ].join("\n"),
);
async function explicitOpen(browser, probePage) {
  const advertised = probePage !== undefined;
  const page = await browser.newPage();
  const calls = [];
  try {
    await fixture([target.id], ({ id, method, peer }) => {
      calls.push(method);
      let result;
      if (method === "initialize") result = { userAgent: "test/0.180.0", webCatalogOccurrenceSearch: advertised };
      else if (method === "thread/search")
        result = { data: [{ thread: target, snippet: "A cerulean sample" }], nextCursor: null };
      else if (method === "web/catalog/searchOccurrences") result = probePage;
      else if (method === "thread/resume")
        result = { thread: target, initialTurnsPage: { data: [latest], nextCursor: null } };
      else if (method === "thread/searchOccurrences") result = { data: [], nextCursor: null };
      else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#switch-session").click();
    const dialog = page.locator("#navigator[open]");
    await dialog.locator("#navigator-search").fill("cerulean");
    if (advertised) {
      await dialog.getByRole("button", { name: `Find matches in ${target.name}` }).click();
      await dialog.getByText("This server checks messages after you open the session. Choose Open and search.").waitFor();
    }
    const open = dialog.getByRole("button", { name: `Open and search ${target.name}` });
    await open.waitFor();
    if (probePage?.nextCursor) {
      await dialog.locator("#navigator-search").fill("paper");
      await dialog.getByRole("button", { name: `Find matches in ${target.name}` }).waitFor();
      await dialog.locator("#navigator-search").fill("cerulean");
      await open.waitFor();
    }
    assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    assert.equal(calls.includes("thread/resume"), false);
    assert.equal(calls.filter(m => m === "web/catalog/searchOccurrences").length, Number(advertised));
    await open.click();
    await dialog.getByText("The session matched the catalog search. No visible message contains these words.").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("thread"), target.id);
    assert.equal(calls.filter(m => m === "thread/searchOccurrences").length, 1);
  } finally {
    await page.close();
  }
}
async function check(browser, phone) {
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 820 },
    hasTouch: phone,
    isMobile: phone,
  });
  p.setDefaultTimeout(6000);
  const calls = [];
  let pending,
    hold = false,
    holdOccurrence = false,
    firstProbeError = false,
    failThirdPage = true,
    offline = false,
    savedPeer;
  try {
    await fixture(
      sessions.map((r) => r.id),
      ({ id, method, params, peer }) => {
        savedPeer = peer;
        calls.push({ method, params });
        const send = (result) => peer.send(JSON.stringify({ id, result }));
        if (method === "initialize" && offline) peer.close();
        else if (method === "initialize")
          send({ webCatalogOccurrenceSearch: true, userAgent: phone ? "test/0.178.0" : "test/0.174.0", webItemTypes: phone });
        else if (method === "web/preferences/get" && phone)
          send({
            colorScheme: "light",
            palette: "github",
            mobileFontSizes: { reply: 24 },
          });
        else if (method === "thread/list")
          send({
            data:
              params.sourceKinds.length || params.sectionId || params.archived
                ? []
                : sessions,
            nextCursor: null,
          });
        else if (method === "thread/search")
          send({
            data: [first, target].map((thread, i) => ({
              thread,
              snippet: detail[i],
            })),
            nextCursor: null,
          });
        else if (method === "thread/resume") {
          const thread = sessions.find((r) => r.id === params.threadId);
          const complete = () =>
            send({
              thread,
              initialTurnsPage: { data: [latest], nextCursor: null },
            });
          if (hold && thread.id === target.id) {
            pending = complete;
            hold = false;
          } else complete();
        } else if (method === "thread/items/read") {
          assert.equal(params.deferImages, phone ? true : undefined);
          assert.equal(params.webItemTypes, phone ? true : undefined);
          const item = older.items[0];
          send({ data: [{ turnId: older.id, item: phone ? { id: item.id, type: item.type } : item }] });
        } else if (method === "thread/searchOccurrences" || method === "web/catalog/searchOccurrences") {
          if (params.threadId === first.id) {
            if (firstProbeError && method === "web/catalog/searchOccurrences") {
              peer.send(JSON.stringify({ id, error: { code: -32000, message: "Search is temporarily unavailable." } }));
            } else send({ data: [], nextCursor: null });
            return true;
          }
          if (params.role === "assistant" && !params.cursor) {
            send({
              data: [{ turnId: "old-prompt", itemId: "question", role: "user" }],
              nextCursor: "first-answer",
            });
            return true;
          }
          if (params.cursor === "third") {
            send({ data: [], nextCursor: "third-answer" });
            return true;
          }
          if (params.cursor === "third-answer" && failThirdPage) {
            failThirdPage = false;
            peer.send(
              JSON.stringify({
                id,
                error: { code: -32000, message: "Temporary page read failure" },
              }),
            );
            return true;
          }
          if (params.cursor === "fourth") {
            send({ data: [], nextCursor: phone ? "fourth" : "second" });
            return true;
          }
          const index = params.cursor === "third-answer" ? 2 : params.cursor === "second" ? 1 : 0;
          const message = older.items[0];
          const lookingForPassage = params.searchTerm === passage;
          const match = [
            ...message.text.matchAll(
              lookingForPassage ? new RegExp(passage, "g") : /cerulean/gi,
            ),
          ][index];
          const respond = () =>
            send({
              data: [
                {
                  turnId: older.id,
                  itemId: message.id,
                  snippet: message.text,
                  snippetMatchRange: {
                    start: match.index,
                    end: match.index + match[0].length,
                  },
                  turnCursor: "owner-bound-anchor",
                },
              ],
              nextCursor: lookingForPassage
                ? null
                : ["second", "third", "fourth"][index],
            });
          if (holdOccurrence) {
            pending = respond;
            holdOccurrence = false;
          } else respond();
        } else if (method === "thread/turns/list")
          send({
            data: params.cursor === "owner-bound-anchor" ? [older] : [],
            nextCursor: null,
          });
        else return false;
        return true;
      },
    )(p);
    const press = (el) => (phone ? el.tap() : el.click());
    const chooser = p.locator("#navigator[open]"),
      search = chooser.locator("#navigator-search");
    const more = chooser.getByRole("button", {
      name: "More matches",
      exact: true,
    });
    const query = p.locator("#query");
    const targetButton = () =>
      chooser
        .getByRole("button", {
          name: "Find matches in Paper notebook",
          exact: true,
        })
        .nth(1);
    const resumeIds = () =>
      calls
        .filter((q) => q.method === "thread/resume")
        .map((q) => q.params.threadId);
    const occurrences = () =>
      calls.filter((q) => q.method === "thread/searchOccurrences" || q.method === "web/catalog/searchOccurrences");
    const options = chooser.locator("#navigator-list .navigator-option");
    async function global() {
      await press(p.locator("#switch-session"));
      await search.fill(needle);
      await targetButton().waitFor();
    }
    await p.goto(origin + "/#token=test");
    await press(p.locator(`.session-row[data-thread-id="${other.id}"]`));
    await p.locator("#message").fill("Unsent source draft");
    await press(p.locator("#back"));
    await p.locator("#workspace:not(.reading)").waitFor();
    await query.fill(needle);
    await press(p.locator("#search-all-sessions"));
    await targetButton().waitFor();
    assert.equal(
      await targetButton().getAttribute("aria-description"),
      detail[1],
    );
    assert.equal(
      await chooser.locator("#navigator-list").getAttribute("role"),
      "grid",
    );
    const part = options.nth(1).locator(".option-name small");
    assert.equal(await part.locator("mark").innerText(), "cerulean");
    if (phone) {
      const geometry = await part.evaluate((el) => {
        const box = el.getBoundingClientRect(),
          m = el.querySelector("mark"),
          tail = m.nextSibling,
          range = document.createRange();
        range.setStart(tail, 0);
        range.setEnd(tail, tail.textContent.indexOf("edge") + 4);
        const end = range.getBoundingClientRect();
        const sat = el
          .closest(".navigator-result")
          .querySelector("button.find-in-result")
          .getBoundingClientRect();
        return {
          width: box.width,
          endVisible: end.right <= box.right + 1,
          below: sat.top >= box.bottom - 1,
          height: sat.height,
        };
      });
      assert(
        geometry.width >= 225 &&
          geometry.endVisible &&
          geometry.below &&
          geometry.height >= 44,
        JSON.stringify(geometry),
      );
    }
    // Ordinary Enter opens the selected session. Finding matches in that same session reuses it.
    await search.press("Enter");
    await p
      .locator("#conversation-title")
      .filter({ hasText: first.name })
      .waitFor();
    assert.equal(new URL(p.url()).searchParams.get("thread"), first.id);
    assert.equal(occurrences().length, 0);
    await p.locator("#message").fill("A second draft");
    await global();
    const before = resumeIds().length;
    const catalogPages = calls.filter(q => q.method === "thread/search").length;
    await press(
      chooser
        .getByRole("button", { name: "Find matches in Paper notebook" })
        .first(),
    );
    await chooser.getByText("The session matched the catalog search. No visible message contains these words.").waitFor();
    assert(await targetButton().isVisible());
    assert.equal(calls.filter(q => q.method === "thread/search").length, catalogPages);
    assert.equal(resumeIds().length, before);
    assert.equal(occurrences().at(-1).params.threadId, first.id);
    await search.press("Escape");
    await global();
    hold = true;
    if (phone) await targetButton().tap();
    else {
      await search.press("ArrowDown");
      await search.press("Tab");
      if (await chooser.locator("#navigator-sort").evaluate(node => node === document.activeElement))
        await p.keyboard.press("Tab");
      assert(await chooser.getByLabel("Author", { exact: true }).evaluate(node => node === document.activeElement));
      await p.keyboard.press("Tab");
      assert(
        await targetButton().evaluate((n) => n === document.activeElement),
      );
      await p.keyboard.press("Enter");
    }
    await chooser
      .getByText(`Opening ${target.name}…`, { exact: true })
      .waitFor();
    assert.equal(occurrences().length, 2);
    assert.equal(occurrences().at(-1).method, "web/catalog/searchOccurrences");
    for (let i = 0; !pending && i < 80; i++) await p.waitForTimeout(20);
    assert(pending);
    pending();
    pending = null;
    await chooser
      .getByText("Search this conversation", { exact: true })
      .waitFor();
    assert.equal(await search.inputValue(), needle);
    assert(await search.evaluate((n) => n === document.activeElement));
    await more.waitFor();
    assert.deepEqual(occurrences().at(-1).params, {
      threadId: target.id,
      searchTerm: needle,
      cursor: null,
      limit: 25,
    });
    const author = chooser.locator("#navigator-author select");
    await author.selectOption("agentMessage");
    await options.first().waitFor();
    assert.deepEqual(occurrences().slice(-2).map((q) => q.params.cursor), [null, "first-answer"]);
    const firstResult = await options.first().elementHandle();
    await press(more);
    await options.nth(1).waitFor();
    assert(await firstResult.evaluate(node => node.isConnected && node.getAttribute("aria-selected") === "true"));
    await press(options.nth(1));
    await chooser.waitFor({ state: "hidden" });
    const match = p.locator(
      `[data-turn-id="${older.id}"][data-item-id="${older.items[0].id}"]`,
    );
    await match.waitFor();
    assert(await match.evaluate((n) => n === document.activeElement));
    const highlighted = await p.evaluate(
      () =>
        CSS.highlights &&
        Array.from(CSS.highlights.get("conversation-find") ?? [], (range) =>
          range.toString(),
        ),
    );
    if (highlighted && (await p.evaluate(() => !!RegExp.escape))) {
      assert.deepEqual(highlighted, ["CERULEAN"]);
      const visible = await match.evaluate((message) => {
        const [range] = CSS.highlights.get("conversation-find");
        const hit = range.getBoundingClientRect();
        return [
          message.querySelector("pre"),
          message.closest("#history"),
        ].every((pane) => {
          const box = pane.getBoundingClientRect();
          const left = box.left + pane.clientLeft;
          const top = box.top + pane.clientTop;
          return (
            hit.left >= left - 1 &&
            hit.right <= left + pane.clientWidth + 1 &&
            hit.top >= top - 1 &&
            hit.bottom <= top + pane.clientHeight + 1
          );
        });
      });
      assert(
        visible,
        "The selected occurrence is clipped by its code block or transcript",
      );
    }
    assert(
      calls.some(
        (q) =>
          q.method === "thread/turns/list" &&
          q.params.cursor === "owner-bound-anchor" &&
          q.params.limit === 1,
      ),
    );
    const searches = occurrences().length;
    const authorReads = () =>
      calls.filter((q) => q.method === "thread/items/read").length;
    const reads = authorReads();
    await press(p.locator("#thread-actions"));
    await press(p.getByRole("menuitem", { name: "Turn outline" }));
    await p.getByRole("dialog", { name: "Turn outline" }).waitFor();
    await p.keyboard.press("Escape");
    await chooser.waitFor({ state: "hidden" });
    await press(p.locator("#find-prompt"));
    assert.equal(await search.inputValue(), needle);
    assert.equal(await author.inputValue(), "agentMessage");
    assert.equal(await options.count(), 2);
    assert(!(await options.nth(1).textContent()).includes("private notes"));
    assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
    assert.equal(occurrences().length, searches);
    assert.equal(authorReads(), reads);
    const note = chooser.getByRole("status");
    const retry = chooser.getByRole("button", { name: "Retry more matches" });
    await press(more);
    await note.filter({ hasText: "Temporary page read failure" }).waitFor();
    assert.deepEqual(await options.locator("mark").allTextContents(), [
      "Cerulean",
      "CERULEAN",
    ]);
    assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
    if (!phone)
      assert(await retry.evaluate((el) => el === document.activeElement));
    await press(options.nth(1));
    await chooser.waitFor({ state: "hidden" });
    await press(p.locator("#find-prompt"));
    await note.filter({ hasText: "Temporary page read failure" }).waitFor();
    await press(retry);
    await options.nth(2).waitFor();
    assert.deepEqual(
      occurrences().slice(searches).map((q) => q.params.cursor),
      ["third", "third-answer", "third-answer"],
    );
    assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
    assert.equal(await options.nth(2).locator("mark").textContent(), "cerULEan");
    assert(!(await options.nth(2).textContent()).includes("private notes"));
    await press(more);
    const stopped = note.filter({ hasText: "pointed back to a previous page" });
    await stopped.waitFor();
    assert(await chooser.locator("#navigator-more").isHidden());
    assert.deepEqual(await options.locator("mark").allTextContents(), [
      "Cerulean",
      "CERULEAN",
      "cerULEan",
    ]);
    assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
    await press(options.nth(2));
    await chooser.waitFor({ state: "hidden" });
    await press(p.locator("#find-prompt"));
    await stopped.waitFor();
    assert(await chooser.locator("#navigator-more").isHidden());
    assert.equal(await options.nth(2).getAttribute("aria-selected"), "true");
    await search.pressSequentially("fresh");
    assert.equal(await search.inputValue(), "fresh");
    await search.fill("");
    await search.press("Escape");
    await press(p.locator("#find-prompt"));
    assert.equal(await search.inputValue(), "");
    assert.equal(await author.inputValue(), "all");
    if (phone) {
      await search.fill(passage);
      await options.locator("mark").filter({ hasText: passage }).waitFor();
      await press(options.first());
      await chooser.waitFor({ state: "hidden" });
      const fit = await match.evaluate((message) => {
        const [range] = CSS.highlights.get("conversation-find");
        const hit = range.getBoundingClientRect();
        const history = message.closest("#history");
        const top = history.getBoundingClientRect().top + history.clientTop;
        return {
          text: range.toString(),
          lines: range.getClientRects().length,
          height: hit.height,
          viewport: history.clientHeight,
          visible:
            hit.top >= top - 1 && hit.bottom <= top + history.clientHeight + 1,
        };
      });
      assert.equal(fit.text, passage);
      assert(
        fit.lines > 1 &&
          fit.height > fit.viewport / 2 &&
          fit.height < fit.viewport,
      );
      assert(
        fit.visible,
        "The last line of the wrapped search result is clipped",
      );
    } else await search.press("Escape");
    await press(p.locator("#back"));
    await p.locator("#workspace:not(.reading)").waitFor();
    assert.equal(await query.inputValue(), needle);
    await query.fill("");
    await press(p.locator(`.session-row[data-thread-id="${other.id}"]`));
    assert.equal(
      await p.locator("#message").inputValue(),
      "Unsent source draft",
    );
    const draft = p.locator("#message");
    await draft.evaluate(el => el.setSelectionRange(2, 7));
    const beforeMiss = calls.length;
    await global();
    const source = chooser.locator(`.find-in-result[data-session="${first.id}"]`);
    await press(source);
    await chooser.getByText("The session matched the catalog search. No visible message contains these words.").waitFor();
    firstProbeError = true;
    await press(source);
    await chooser.getByText("Could not check messages. Search is temporarily unavailable.").waitFor();
    firstProbeError = false;
    assert.equal(new URL(p.url()).searchParams.get("thread"), other.id);
    assert.equal(await draft.inputValue(), "Unsent source draft");
    assert.deepEqual(await draft.evaluate(el => [el.selectionStart, el.selectionEnd]), [2, 7]);
    assert.deepEqual(calls.slice(beforeMiss).filter(q =>
      q.method === "thread/resume" || q.method.endsWith("readState/update")), []);
    await search.press("Escape");
    for (const cancel of ["escape", "back", "occurrence-escape", "account"]) {
      await global();
      const n = occurrences().length;
      const resumes = resumeIds().length;
      if (cancel === "occurrence-escape") holdOccurrence = true;
      else hold = true;
      await press(targetButton());
      if (cancel === "occurrence-escape")
        await chooser
          .getByText(`Checking messages in ${target.name}…`, { exact: true })
          .waitFor();
      else
        await chooser
          .getByText(`Opening ${target.name}…`, { exact: true })
          .waitFor();
      for (let i = 0; !pending && i < 80; i++) await p.waitForTimeout(20);
      assert(pending);
      if (cancel === "escape" || cancel === "occurrence-escape") await search.press("Escape");
      else if (cancel === "account")
        savedPeer.send(
          JSON.stringify({ method: "account/updated", params: {} }),
        );
      else await p.goBack();
      await chooser.waitFor({ state: "hidden" });
      pending();
      pending = null;
      await p.waitForTimeout(260);
      assert.equal(occurrences().length, n + 1);
      if (cancel === "occurrence-escape") {
        assert.equal(resumeIds().length, resumes);
        assert.equal(new URL(p.url()).searchParams.get("thread"), other.id);
      }
      assert(await chooser.isHidden());
      if (cancel === "escape") {
        await press(p.locator("#back"));
        await p.locator("#workspace:not(.reading)").waitFor();
        await press(p.locator(`.session-row[data-thread-id="${other.id}"]`));
      } else if (cancel !== "account")
        await p
          .locator("#conversation-title")
          .filter({ hasText: other.name })
          .waitFor();
    }
    await press(p.locator("#back"));
    await p.locator("#workspace:not(.reading)").waitFor();
    await press(p.locator(`.session-row[data-thread-id="${other.id}"]`));
    await p
      .locator("#messages")
      .getByText(latest.items[0].text, { exact: true })
      .waitFor();
    await press(p.locator("#find-prompt"));
    await search.fill(needle);
    await options.first().waitFor();
    assert.equal(
      await options.first().locator("strong").textContent(),
      older.items[0].text,
    );
    offline = true;
    await savedPeer.close();
    await p.waitForFunction(
      () =>
        document.getElementById("connection").dataset.state === "disconnected",
    );
    const scopedReads = occurrences().length;
    await chooser
      .getByText("Offline · No matches in loaded messages.")
      .waitFor();
    assert.equal(await options.count(), 0);
    assert(await chooser.locator("#navigator-more").isHidden());
    await press(chooser.getByRole("button", { name: "Turn outline" }));
    await chooser.getByRole("heading", { name: "Turn outline" }).waitFor();
    assert.equal(await search.inputValue(), needle);
    await search.fill("");
    await options.first().waitFor();
    await p.keyboard.press("Escape");
    await chooser.waitFor({ state: "hidden" });
    assert(await p.locator("#find-prompt").evaluate((el) => document.activeElement === el));
    assert.equal(occurrences().length, scopedReads);
    await press(p.locator("#find-prompt"));
    await search.fill("neutral");
    await options.getByText(latest.items[0].text, { exact: true }).waitFor();
    assert.equal(await options.locator("mark").textContent(), "neutral");
    await search.fill("i");
    await options.getByText(latest.items[0].text, { exact: true }).first().waitFor();
    assert.deepEqual(await options.locator("mark").allTextContents(), ["İ", "i"]);
    if (phone) await press(options.first());
    else await search.press("Enter");
    await chooser.waitFor({ state: "hidden" });
    assert.equal(
      await p.evaluate(() => document.activeElement.dataset.itemId),
      latest.items[0].id,
    );
    const offlineRanges = await p.evaluate(() =>
      Array.from(CSS.highlights?.get("conversation-find") ?? [], (r) =>
        r.toString(),
      ),
    );
    if (await p.evaluate(() => !!CSS.highlights))
      assert.deepEqual(offlineRanges, ["İ"]);
    assert.equal(occurrences().length, scopedReads);
    offline = false;
    await p.waitForFunction(
      () => document.getElementById("connection").dataset.state === "connected",
    );
    await press(p.locator("#find-prompt"));
    await search.fill(needle);
    await options.first().waitFor();
    await press(options.first());
    await chooser.waitFor({ state: "hidden" });
    await press(p.locator("#find-prompt"));
    assert.equal(await search.inputValue(), needle);
    const readsBeforeReconnect = occurrences().length;
    await savedPeer.close();
    await chooser.waitFor({ state: "hidden" });
    await p.waitForFunction(
      () => document.getElementById("connection").dataset.state === "connected",
    );
    assert.equal(occurrences().length, readsBeforeReconnect);
    assert.equal(calls.filter((q) => q.method === "turn/start").length, 0);
  } finally {
    await p.close();
  }
}
async function repeatedAttempts(browser) {
  const page = await browser.newPage();
  const owner = { ...first, historyMode: "legacy" };
  const repeated = (text) => {
    const entry = turn("reused", text);
    entry.items.push({
      type: "userMessage", id: "steer",
      content: [{ type: "text", text: text.replace("Cobalt", "Retry") }],
    });
    return entry;
  };
  const earlier = repeated("Cobalt from the earlier attempt.");
  const later = repeated("Cobalt from the later attempt.");
  let peer;
  try {
    await fixture([owner.id], ({ id, method, peer: socket }) => {
      if (method === "thread/searchOccurrences") {
        socket.send(JSON.stringify({ id, error: { code: -32601, message: "Method not found" } }));
        return true;
      }
      if (method !== "thread/resume" && method !== "thread/read") return false;
      peer = socket;
      socket.send(JSON.stringify({ id, result: {
        thread: owner, initialTurnsPage: { data: [later, earlier], nextCursor: null },
      } }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    const popup = page.locator("#navigator[open]");
    const open = page.locator("#find-prompt");
    const search = popup.locator("#navigator-search");
    const expected = earlier.items[0].text;
    const results = popup.getByRole("option");
    await page.locator("#messages").getByText(expected, { exact: true }).waitFor();
    await open.click();
    await search.fill("Cobalt");
    await results.filter({ hasText: expected }).waitFor();
    async function attempt(text) {
      const next = repeated(text);
      for (const [method, status] of [["turn/started", "inProgress"], ["turn/completed", "completed"]]) {
        peer.send(JSON.stringify({ method, params: { threadId: owner.id, turn: { ...next, status } } }));
      }
      await page.locator("#messages").getByText(text, { exact: true }).waitFor();
    }
    async function checkFocus() {
      await popup.waitFor({ state: "hidden" });
      assert.equal(await page.locator("#messages .message:focus .rich").innerText(), expected);
      assert(await page.evaluate(() => {
        if (!CSS.highlights) return true;
        const [range] = CSS.highlights.get("conversation-find") ?? [];
        return range?.toString() === "Cobalt" && document.activeElement.contains(range.startContainer);
      }));
    }
    await attempt("Cobalt from the third attempt.");
    await results.filter({ hasText: expected }).click();
    await checkFocus();
    const openOutline = async () => {
      await page.locator("#thread-actions").click();
      await page.getByRole("menuitem", { name: "Turn outline" }).click();
    };
    await openOutline();
    await search.fill("retry");
    const prompt = results.filter({ hasText: "earlier attempt" });
    await prompt.click();
    await popup.waitFor({ state: "hidden" });
    await attempt("Cobalt from another attempt.");
    await openOutline();
    assert.equal(await search.inputValue(), "retry");
    assert.equal(await prompt.getAttribute("aria-selected"), "true");
    await search.press("Escape");
    await popup.waitFor({ state: "hidden" });
    await attempt("Cobalt from the fourth attempt.");
    await open.click();
    assert.equal(await search.inputValue(), "Cobalt");
    assert.equal(await popup.locator('[aria-selected="true"] strong').innerText(), expected);
    await search.press("Enter");
    await checkFocus();
    const attemptId = await page.locator("#messages .message:focus").getAttribute("data-turn-id");
    assert.notEqual(attemptId, "reused");
    const escapedId = await page.evaluate(id => CSS.escape(id), attemptId);
    const recap = page.locator(`.turn-recap[data-turn-id=${escapedId}]`);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async value => { window.copiedId = value; } },
    }));
    await recap.getByRole("button", { name: "Copy turn ID" }).click();
    assert.equal(await page.evaluate(() => window.copiedId), "reused");
    const action = recap.getByRole("button", { name: "Search this turn" });
    await action.click();
    await search.fill("Cobalt");
    await results.filter({ hasText: expected }).waitFor();
    assert.equal(await popup.locator(".navigator-option").count(), 1);
  } finally {
    await page.close();
  }
}

async function savedLegacyAttempts(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const owner = { ...first, historyMode: "legacy" };
  const reply = "Cobalt tide. COBALT reef.";
  const attempts = ["First buoy", "Middle buoy", "Recent buoy"].map((label) => ({
    ...turn("reused", reply),
    startedAt: 1,
    items: [
      { id: "opening", type: "userMessage", content: [{ type: "text", text: label }] },
      { id: "answer", type: "agentMessage", phase: "final_answer", text: reply },
    ],
  }));
  const landing = turn("landing", "Weather log");
  const submerged = ["North drift", "South drift"].map(label => ({
    ...turn("submerged", "Quartz glint."),
    items: [
      { id: "opening", type: "userMessage", content: [{ type: "text", text: label }] },
      { id: "answer", type: "agentMessage", phase: "final_answer", text: "Quartz glint." },
    ],
  }));
  const followup = turn("chart", 'Salt. :codex-followup[SALT label]{prompt="hidden salt"} After salt.');
  const shore = turn("shore", 'Map. :codex-followup[Read log]{prompt="Trace the earlier passage near the crossing markers."} A **shorebird** landed.');
  const prompt = "Keep [amberdock](https://example.com/amberdock) then amberdock.";
  const dock = { ...turn("dock", ""), items: [{ id: "dock-prompt", type: "userMessage", content: [{ type: "text", text: prompt }] }] };
  const entry = 'Values [**A &amp; B**](https://example.org/forecast_(one) "notes").';
  const titled = { ...turn("values", ""), items: [{ id: "titled-prompt", type: "userMessage", content: [{ type: "text", text: entry }] }] };
  const entries = new Map([
    [dock.id, { text: "Keep amberdock then amberdock.", edits: [
      { start: prompt.indexOf("["), end: prompt.indexOf("amberdock"), text: "" },
      { start: prompt.indexOf("]"), end: prompt.indexOf(")") + 1, text: "" },
    ] }],
    [titled.id, { text: "Values A & B.", edits: [
      { start: entry.indexOf("["), end: entry.indexOf("A &"), text: "" },
      { start: entry.indexOf("&amp;"), end: entry.indexOf("&amp;") + 5, text: "&" },
      { start: entry.indexOf("**]"), end: entry.lastIndexOf(")") + 1, text: "" },
    ] }],
  ]);
  const records = [...attempts, ...submerged, followup, shore, dock, titled];
  const filler = Array.from({ length: 40 }, (_, n) => turn(`entry-${n}`, "Observations from the crossing. ".repeat(20)));
  const history = [...submerged, followup, shore, dock, titled, attempts[0], attempts[1], ...filler, landing, attempts[2]];
  const calls = [];
  function turnsPage(params) {
    const ordered = params.sortDirection === "asc" ? history : history.toReversed();
    const anchor = t => records.includes(t) ? `at-${records.indexOf(t)}` : t.id;
    const start = params.cursor ? ordered.findIndex(t => anchor(t) === params.cursor.replace(/^after:/, "")) +
      Number(params.cursor.startsWith("after:")) : 0;
    assert(start >= 0);
    const page = ordered.slice(start, start + params.limit);
    return {
      data: params.itemsView === "notLoaded" ? page.map(t => ({ ...t, items: [], itemsView: "notLoaded" })) : page,
      backwardsCursor: page.length ? anchor(page[0]) : null,
      nextCursor: start + page.length < ordered.length ? `after:${anchor(page.at(-1))}` : null,
    };
  }
  try {
    await fixture([owner.id], ({ id, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webSavedOpening: true, webUserSearchEdits: true });
      else if (method === "thread/resume" || method === "thread/read") {
        send({
          thread: params.includeTurns ? { ...owner, turns: history } : owner,
          ...(params.initialTurnsPage && { initialTurnsPage: turnsPage(params.initialTurnsPage) }),
        });
      } else if (method === "thread/searchOccurrences") {
        calls.push(params);
        const hits = records.flatMap((t, n) => {
          const item = t.items.at(-1);
          const role = item.type === "userMessage" ? "user" : "assistant";
          if (params.role !== role) return [];
          const text = role === "user" ? entries.get(t.id).text : item.text.replaceAll("**", "");
          return Array.from(text.matchAll(new RegExp(params.searchTerm, "gi")), match => {
            const clip = Math.max(0, match.index - 49);
            const start = match.index - clip + (clip ? 4 : 0);
            return {
              turnId: t.id, itemId: item.id, role, turnCursor: `at-${n}`,
              snippet: (clip ? "... " : "") + text.slice(clip),
              snippetMatchRange: { start, end: start + match[0].length },
            };
          });
        });
        send(params.searchTerm === "cobalt" && !params.cursor
          ? { data: hits.slice(0, 3), nextCursor: "second" } : { data: params.cursor ? hits.slice(3) : hits, nextCursor: null });
      } else if (method === "thread/turns/list") {
        const result = turnsPage(params);
        if (params.webUserSearchItem) result.data = result.data.map(t => ({
          ...t, items: t.items.map(item => item.id === params.webUserSearchItem
            ? { ...item, webUserSearchEdits: entries.get(t.id).edits } : item),
        }));
        send(result);
      }
      else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    await page.locator("#messages").getByText("Recent buoy", { exact: true }).waitFor();
    assert.equal(await page.locator("#messages").getByText("South drift", { exact: true }).count(), 0);
    const open = page.locator("#find-prompt"), dialog = page.locator("#navigator[open]");
    const query = dialog.locator("#navigator-search"), author = dialog.locator("#navigator-author select");
    const rows = dialog.locator("#navigator-list").getByRole("option");
    await open.click();
    await author.selectOption("agentMessage");
    await query.fill("cobalt");
    await rows.nth(2).waitFor();
    await dialog.getByRole("button", { name: "More matches" }).click();
    await rows.nth(5).waitFor();
    assert.deepEqual(await rows.locator("mark").allTextContents(), ["Cobalt", "COBALT", "Cobalt", "COBALT", "Cobalt", "COBALT"]);
    for (const index of [3, 0, 5]) {
      await rows.nth(index).click();
      await dialog.waitFor({ state: "hidden" });
      const focus = page.locator("#messages .message:focus");
      const [prompt, marked] = await focus.evaluate(article => {
        const opening = [...document.querySelectorAll('#messages [data-item-id="opening"]')]
          .find(node => node.dataset.turnId === article.dataset.turnId);
        const [match] = CSS.highlights.get("conversation-find") ?? [];
        if (!match || !article.contains(match.startContainer)) return [];
        return [opening?.textContent, match.toString()];
      });
      assert(prompt?.includes(attempts[Math.floor(index / 2)].items[0].content[0].text));
      assert.equal(marked, index % 2 ? "COBALT" : "Cobalt");
      await open.click();
      assert.equal(await author.inputValue(), "agentMessage");
      assert.equal(await rows.nth(index).getAttribute("aria-selected"), "true");
      assert.deepEqual(calls.map(call => call.cursor), [null, "second"]);
    }
    attempts[0].items[1].text = "Cobalt was inserted. " + reply;
    await rows.first().click();
    await dialog.getByText("This search result changed. Search again.").waitFor();
    assert.deepEqual(await page.evaluate(() => [...(CSS.highlights.get("conversation-find") ?? [])].map(r => r.toString())), []);
    await dialog.getByRole("button", { name: "Search again" }).click();
    await rows.first().filter({ hasText: "was inserted" }).waitFor();
    assert.equal(await query.inputValue(), "cobalt");
    assert.equal(await author.inputValue(), "agentMessage");
    await query.fill("shorebird");
    await rows.filter({ hasText: "shorebird" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("conversation-find")].map(r => r.toString())), ["shorebird"]);
    await open.click();
    await query.fill("salt");
    await rows.nth(3).waitFor();
    await rows.nth(2).click();
    await dialog.getByText("The saved reply is open. Choose a visible match.").waitFor();
    assert.deepEqual(await rows.locator("mark").allTextContents(), ["Salt", "SALT", "salt"]);
    assert(!(await rows.allTextContents()).some(row => row.includes("hidden")));
    await rows.nth(2).click();
    await dialog.waitFor({ state: "hidden" });
    await open.click();
    await query.fill("quartz");
    await rows.nth(1).waitFor();
    await rows.nth(1).click();
    await dialog.waitFor({ state: "hidden" });
    const south = page.locator('#messages article.user[data-item-id="opening"]').filter({ hasText: "South drift" });
    await south.waitFor();
    const url = new URL(page.url());
    url.hash = "";
    url.searchParams.set("focusTurn", landing.id);
    await page.locator("#query").fill(url.href);
    await page.locator("#catalog-lookup").press("Enter");
    await page.locator(".linked-session-result").press("Enter");
    await page.locator('[data-turn-start="landing"][data-catchup-target]').waitFor();
    await south.waitFor({ state: "detached" });
    await page.goBack();
    await south.waitFor();
    assert.equal(await page.locator('#messages article.user[data-item-id="opening"]').filter({ hasText: "North drift" }).count(), 0);
    await open.click();
    await author.selectOption("userMessage");
    await query.fill("amberdock");
    for (const [index, offset] of [[0, prompt.indexOf("amberdock")], [1, prompt.lastIndexOf("amberdock")]]) {
      await rows.nth(index).click();
      await dialog.waitFor({ state: "hidden" });
      const at = await page.evaluate(() => [...CSS.highlights.get("conversation-find")][0].startOffset);
      assert.equal(at, offset);
      await open.click();
    }
    await query.fill("amberdock then");
    await rows.first().click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("conversation-find")].map(r => r.toString())), ["amberdock", " then"]);
    await open.click();
    await query.fill("A & B");
    await rows.first().click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("conversation-find")].map(r => r.toString())), ["A &amp; B"]);
  } finally {
    await page.close();
  }
}

async function reopenOfflineSearch(browser) {
  const page = await browser.newPage();
  const owner = { ...first, historyMode: "legacy" };
  const earlier = turn("first", "Amber" + " in the first sample.".padEnd(99, ".") + "e\u0301");
  const left = "👩🏽‍💻" + "a".repeat(39), right = "b".repeat(99) + "🇯🇵";
  const pair = left + "Amber" + right + " " + left + "**amber**" + right + ". ";
  const later = turn("second", pair.repeat(13) + "[Map](hiddenOnly).");
  const literal = "Lilac    glass";
  const formatted = turn("whitespace", "## " + literal + " and Lilac    **glass**\n\n~~~\n" + literal + "\n~~~");
  formatted.items.unshift({ id: "space-prompt", type: "userMessage", content: [{ type: "text", text: literal }] });
  const list = turn("list", "- Lilac   **glass**");
  let peer, offline = false;
  try {
    await fixture([owner.id], ({ id, method, peer: socket }) => {
      if (offline && method === "initialize") {
        socket.close();
        return true;
      }
      if (method !== "thread/resume" && method !== "thread/read") return false;
      peer = socket;
      socket.send(JSON.stringify({ id, result: {
        thread: owner, initialTurnsPage: { data: [later, earlier, formatted, list], nextCursor: null },
      } }));
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    await page.locator("#messages").getByText(earlier.items[0].text).waitFor();
    offline = true;
    await peer.close();
    await page.waitForFunction(() => document.querySelector("#connection").dataset.state === "disconnected");
    const open = page.locator("#find-prompt"), dialog = page.locator("#navigator[open]");
    const query = dialog.locator("#navigator-search"), author = dialog.locator("#navigator-author select");
    const results = dialog.locator("#navigator-list").getByRole("option");
    const heading = page.locator('[data-item-id="answer-whitespace"] .rich h4');
    const turnSearch = page.locator('.turn-recap[data-turn-id="whitespace"]').getByRole("button", { name: "Search this turn" });
    for (const [trigger, count] of [[turnSearch, 2], [open, 3]]) {
      await heading.evaluate(h => {
        const first = h.firstChild, last = h.querySelector("strong").firstChild;
        getSelection().setBaseAndExtent(first, first.data.lastIndexOf("Lilac"), last, last.length);
      });
      await trigger.click();
      assert.equal(await query.inputValue(), "Lilac glass");
      await results.nth(count - 1).waitFor();
      assert.equal(await results.count(), count);
      await results.filter({ hasText: "and Lilac glass" }).nth(1).click();
      await dialog.waitFor({ state: "hidden" });
      assert(await heading.evaluate((h, raw) => {
        const [range] = CSS.highlights.get("conversation-find");
        return range.toString() === raw && range.startContainer === h.firstChild &&
          range.startOffset === h.firstChild.data.lastIndexOf("Lilac") &&
          range.endContainer === h.querySelector("strong").firstChild && range.endOffset === "glass".length;
      }, literal));
    }
    for (const [role, selector] of [["userMessage", '[data-item-id="space-prompt"] p.plain'],
      ["agentMessage", '[data-item-id="answer-whitespace"] pre']]) {
      await open.click();
      await query.fill(literal);
      await author.selectOption(role);
      assert.equal(await results.count(), 1);
      await results.first().click();
      await dialog.waitFor({ state: "hidden" });
      assert(await page.locator(selector).evaluate((block, raw) => {
        const [range] = CSS.highlights.get("conversation-find");
        return block.contains(range.commonAncestorContainer) && range.toString() === raw;
      }, literal));
    }
    await open.click();
    await author.selectOption("agentMessage");
    await query.fill("hiddenOnly");
    await dialog.getByText("Offline · No matches in loaded messages.").waitFor();
    const refreshed = await query.evaluate(input => {
      const body = document.querySelector('[data-item-id="answer-first"] > .rich p');
      const original = body.firstChild.data;
      function search(value) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return document.querySelectorAll("#navigator-list .navigator-option").length;
      }
      body.firstChild.data = "Revised Straße.";
      const revised = search("revised strasse");
      const lower = String.prototype.toLowerCase;
      let folds = 0, refined;
      String.prototype.toLowerCase = function () {
        if (String(this) === "Revised Straße.") folds++;
        return lower.call(this);
      };
      try { refined = search("strasse."); } finally { String.prototype.toLowerCase = lower; }
      body.hidden = true;
      const hidden = search("Revised");
      body.hidden = false;
      body.replaceChildren(document.createTextNode(original));
      return [revised, refined, folds, hidden, search("Revised")];
    });
    assert.deepEqual(refreshed, [1, 1, 0, 0, 0]);
    await page.locator('[data-item-id="answer-second"] > .rich').evaluate(body => {
      const source = body.textContent;
      window.messageSegmentCalls = 0;
      const segment = Intl.Segmenter.prototype.segment;
      Intl.Segmenter.prototype.segment = function (text) {
        if (text === source) window.messageSegmentCalls++;
        return segment.call(this, text);
      };
    });
    await query.fill("Amber");
    await results.nth(24).waitFor();
    assert.equal(await results.count(), 25);
    const firstOption = await results.first().elementHandle();
    await dialog.getByRole("button", { name: "More matches" }).click();
    await results.nth(26).waitFor();
    assert(await firstOption.evaluate(node => node.isConnected));
    assert.equal(await results.nth(25).locator("strong").textContent(), "…" + left + "amber" + right + "…");
    const calls = await page.evaluate(() => window.messageSegmentCalls);
    assert(calls <= 1, `Segmented the same message ${calls} times`);
    await results.nth(25).click();
    await dialog.waitFor({ state: "hidden" });
    const last = page.locator('#messages .message[data-item-id="answer-second"] strong').last();
    assert(await last.evaluate(node => {
      const [range] = CSS.highlights.get("conversation-find");
      return range.toString() === "amber" && node.contains(range.startContainer);
    }));
    await open.click();
    assert.equal(await results.count(), 27);
    assert.equal(await results.nth(25).getAttribute("aria-selected"), "true");
    const layout = () => results.nth(25).evaluate(row => getComputedStyle(row).contentVisibility);
    assert.equal(await layout(), "auto");
    await query.press("PageUp");
    assert.equal(await layout(), "visible");
    const active = await query.getAttribute("aria-activedescendant");
    assert.equal(await dialog.locator('[aria-selected="true"]').getAttribute("id"), active);
    assert.notEqual(active, await results.nth(25).getAttribute("id"));
    await dialog.getByRole("option").filter({ hasText: earlier.items[0].text }).click();
    await dialog.waitFor({ state: "hidden" });
    await open.click();
    assert.equal(await query.inputValue(), "Amber");
    assert.equal(await author.inputValue(), "agentMessage");
    assert.equal(await dialog.locator('[aria-selected="true"] strong').innerText(), earlier.items[0].text);
    await query.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#messages .message:focus").getAttribute("data-turn-id"), earlier.id);
    const branch = page.locator('#messages [data-item-id="answer-second"] > .rich');
    await branch.evaluate(body => {
      const p = document.createElement("p");
      p.innerHTML = '<span>Glazed <strong>clay</strong></span><span hidden>private dye</span>' +
        '<button>Dismiss</button><span> fins</span>';
      body.append(p, Object.assign(document.createElement("p"), { textContent: "shine" }));
    });
    await open.click();
    await query.fill("glazed clay fins shine");
    await results.first().waitFor();
    assert.match(await results.first().innerText(), /Glazed clay fins shine/);
    await query.fill("private dye");
    await dialog.getByText("Offline · No matches in loaded messages.").waitFor();
    offline = false;
    await page.waitForFunction(() => document.querySelector("#connection").dataset.state === "connected");
    await open.click();
    assert.equal(await query.inputValue(), "");
  } finally {
    await page.close();
  }
}

async function selectionFromHeader(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 390 : 1360, height: 820 },
    isMobile: phone,
    hasTouch: phone,
  });
  const owner = sessions[0], second = sessions[1];
  const prompt = "File the silver birch sample.";
  const term = "Cedar sample stays";
  const answer = "Cedar **sample** stays cool. Cedar **sample** stays dry. A chalk  \nlantern by the umber\u00a0inlet.\n\n## Amber    glass";
  const visibleAnswer = "Cedar sample stays cool. Cedar sample stays dry. A chalk lantern by the umber inlet. Amber glass";
  const completed = {
    id: "selected-turn",
    status: "completed",
    items: [
      { id: "selected-prompt", type: "userMessage", content: [{ type: "text", text: prompt }] },
      { id: "selected-reply", type: "agentMessage", phase: "final_answer", text: answer },
    ],
  };
  const other = {
    ...completed,
    id: "other-turn",
    items: [{ id: "other-reply", type: "agentMessage", phase: "final_answer", text: "Blue atlas entry." }],
  };
  const deferredResume = Promise.withResolvers();
  const calls = [];
  const dialog = page.locator("#navigator[open]");
  const field = dialog.locator("#navigator-search");
  const open = page.getByRole("button", { name: "Search this conversation", exact: true });
  const activate = (node) => phone ? node.tap() : node.click();
  try {
    await fixture([], ({ id, method, params, peer }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.177.0" });
      else if (method === "thread/list")
        send({ data: params.archived || params.sectionId || params.sourceKinds?.length ? [] : [owner, second], nextCursor: null });
      else if (method === "thread/resume" || method === "thread/read") {
        const changed = params.threadId === second.id;
        const finish = () => send({
          thread: changed ? second : owner,
          initialTurnsPage: { data: [changed ? other : completed], nextCursor: null },
        });
        if (changed && method === "thread/resume") deferredResume.resolve(finish);
        else finish();
      } else if (method === "thread/searchOccurrences") {
        calls.push(params);
        if (params.threadId === second.id) {
          assert.equal(params.searchTerm, "Blue atlas");
          send({ data: [{
            turnId: other.id, itemId: other.items[0].id, snippet: other.items[0].text,
            turnCursor: "current-other", snippetMatchRange: { start: 0, end: 10 },
          }], nextCursor: null });
          return true;
        }
        assert.equal(params.threadId, owner.id);
        const inPrompt = prompt.includes(params.searchTerm);
        const text = inPrompt ? prompt : visibleAnswer;
        const itemId = inPrompt ? "selected-prompt" : "selected-reply";
        const positions = [];
        for (let i = text.indexOf(params.searchTerm); i >= 0; i = text.indexOf(params.searchTerm, i + params.searchTerm.length)) {
          positions.push({ turnId: completed.id, itemId, snippet: text, turnCursor: "current", snippetMatchRange: { start: i, end: i + params.searchTerm.length } });
        }
        send({ data: positions, nextCursor: null });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    const reply = page.locator('[data-item-id="selected-reply"] .rich p');
    await reply.waitFor();
    const heading = page.getByRole("heading", { name: "Amber glass", exact: true });
    const selectHeading = () => heading.evaluate(h => {
      const text = h.firstChild;
      getSelection().setBaseAndExtent(text, 0, text, text.length);
    });
    const turnSearch = page.getByRole("button", { name: "Search this turn", exact: true });
    for (const [trigger, turnId] of [[open, undefined], [turnSearch, completed.id]]) {
      await selectHeading();
      await activate(trigger);
      await dialog.locator(".navigator-option").first().waitFor();
      assert.equal(await field.inputValue(), "Amber glass");
      assert.equal(calls.at(-1).searchTerm, "Amber glass");
      assert.equal(calls.at(-1).turnId, turnId);
      await dialog.locator(".navigator-option").first().click();
      await dialog.waitFor({ state: "hidden" });
      assert(await heading.evaluate(h => {
        const [range] = CSS.highlights.get("conversation-find");
        return h.contains(range.commonAncestorContainer) && range.toString() === h.textContent;
      }));
      await activate(trigger);
      await field.press("Escape");

      await selectHeading();
      await heading.evaluate((h, replace) => {
        document.addEventListener("pointerup", () => {
          // The visible words survive an edit or replacement between press and click.
          if (replace) h.firstChild.replaceWith(h.firstChild.cloneNode());
          else h.firstChild.insertData(5, " ");
          const text = h.firstChild;
          getSelection().setBaseAndExtent(text, 0, text, text.length);
        }, { once: true });
      }, Boolean(turnId));
      await activate(trigger);
      assert.equal(await field.inputValue(), "");
      await field.press("Escape");
    }
    if (!phone) await page.locator("#history").focus();
    await reply.evaluate((p) => {
      // Include the second strong span and the adjacent plain text on both sides.
      const strong = p.querySelectorAll("strong")[1];
      const before = strong.previousSibling;
      const after = strong.nextSibling;
      const r = new Range();
      r.setStart(before, before.textContent.lastIndexOf("Cedar"));
      r.setEnd(after, " stays".length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(r);
    });
    assert.equal(await page.evaluate(() => getSelection().toString()), term);
    if (phone) await activate(open);
    else await page.keyboard.press("Control+f");
    await field.waitFor();
    assert.equal(await field.inputValue(), term);
    await page.waitForFunction(() => document.querySelectorAll("#navigator .navigator-option").length === 2);
    assert.equal(calls.at(-1).searchTerm, term);
    await activate(dialog.locator(".navigator-option").first());
    await dialog.waitFor({ state: "hidden" });
    await page.evaluate(() => getSelection().removeAllRanges());
    await activate(open);
    assert.equal(await field.inputValue(), term);
    await field.press("Escape");
    const body = page.locator('[data-item-id="selected-prompt"] .rich p');
    await body.evaluate((p) => {
      const r = new Range(), node = p.firstChild, i = node.textContent.indexOf("silver");
      r.setStart(node, i);
      r.setEnd(node, i + "silver birch".length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(r);
    });
    await activate(open);
    await dialog.locator(".navigator-option").first().waitFor();
    assert.equal(await field.inputValue(), "silver birch");
    assert.equal(calls.at(-1).searchTerm, "silver birch");
    await field.press("Escape");
    await page.locator("#message").fill("A private draft");
    await page.locator("#message").evaluate(input => input.setSelectionRange(2, 9));
    await activate(open);
    await field.waitFor();
    assert.equal(await field.inputValue(), "");
    await field.press("Escape");

    for (const [query, expected] of [["umber inlet", "umber\u00a0inlet"], ["chalk lantern", "chalk  \nlantern"]]) {
      await activate(open);
      await field.fill(query);
      await activate(dialog.locator(".navigator-option").filter({ hasText: query }));
      await dialog.waitFor({ state: "hidden" });
      assert.deepEqual(await page.evaluate(() => [...CSS.highlights.get("conversation-find")].map(r => r.toString())), [expected]);
    }

    if (!phone) {
      // A pointer pressed on the first conversation must not open search in the second.
      await open.scrollIntoViewIfNeeded();
      const box = await open.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.evaluate((id) => {
        const url = new URL(location.href);
        url.searchParams.set("thread", id);
        history.pushState({}, "", url);
        dispatchEvent(new PopStateEvent("popstate"));
      }, second.id);
      (await deferredResume.promise)();
      await page.locator('[data-item-id="other-reply"] .rich').waitFor();
      await open.press("Enter");
      await field.fill("Blue atlas");
      await dialog.locator(".navigator-option").first().waitFor();
      await field.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      const searches = calls.length;
      await page.mouse.up();
      assert(await dialog.isHidden());
      await activate(open);
      assert.equal(await field.inputValue(), "Blue atlas");
      assert.equal(calls.length, searches);
    }
  } finally {
    await page.close();
  }
}

async function scopedTurnSearch(browser, phone) {
  const context = await browser.newContext({
    viewport: { width: phone ? 390 : 1240, height: 830 }, hasTouch: phone, isMobile: phone,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const owner = first;
  const selectedTurn = { ...turn("target", "Amber target reply"), items: [
    { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Amber target prompt" }] },
    { type: "agentMessage", id: "answer", text: "Amber target reply" },
  ] };
  const otherTurn = turn("elsewhere", "Amber outside this turn");
  const hit = (t, itemId, snippet, role) => ({
    turnId: t.id, itemId, turnCursor: "at-" + t.id, snippet, role, snippetMatchRange: { start: 0, end: 5 },
  });
  const outside = hit(otherTurn, otherTurn.items[0].id, otherTurn.items[0].text, "assistant");
  const prompt = hit(selectedTurn, "prompt", "Amber target prompt", "user");
  const answer = hit(selectedTurn, "answer", "Amber target reply", "assistant");
  const requests = [];
  let socket, fail = true, incorrectReceipt = false, foreignInConfirmedPage = false, unknownTurnField = false, offline = false;
  try {
    await fixture([owner.id], ({ id, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (offline && method === "initialize") { peer.close(); return true; }
      if (method === "thread/read" || method === "thread/resume") {
        socket = peer;
        send({ thread: owner, initialTurnsPage: { data: [otherTurn, selectedTurn], nextCursor: null } });
      } else if (method === "thread/searchOccurrences") {
        requests.push({ ...params });
        if (unknownTurnField && params.turnId) {
          peer.send(JSON.stringify({ id, error: { code: phone ? -32600 : -32602, message: "Invalid params: unknown field `turnId`, expected searchTerm or cursor" } }));
        } else if (foreignInConfirmedPage) send({ appliedTurnId: "target", data: [answer, outside], nextCursor: "bad-next" });
        else if (incorrectReceipt) send({ appliedTurnId: "elsewhere", data: [outside], nextCursor: null });
        else if (params.role === "user") send({ appliedTurnId: "target", data: [prompt], nextCursor: null });
        else if (!params.cursor) send({ data: [outside], nextCursor: "skip" });
        else if (params.cursor === "skip") send({ data: [outside, answer], nextCursor: "more" });
        else if (fail) {
          fail = false;
          peer.send(JSON.stringify({ id, error: { code: -32000, message: "Temporarily unreadable page" } }));
        } else send({ data: [prompt, outside], nextCursor: null });
      } else return false;
      return true;
    })(page);
    const activate = node => phone ? node.tap() : node.click();
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    const find = id => page.locator(`.turn-recap[data-turn-id="${id}"]`).getByRole("button", { name: "Search this turn" });
    const dialog = page.locator("#navigator"), input = dialog.locator("#navigator-search");
    const results = dialog.locator(".navigator-option");
    const selectWord = (item, word) => page.locator(`article[data-item-id="${item}"] .rich p`).first().evaluate((p, word) => {
      const text = p.firstChild, start = text.textContent.indexOf(word);
      const range = new Range();
      range.setStart(text, start);
      range.setEnd(text, start + word.length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }, word);
    await selectWord(otherTurn.items[0].id, "outside");
    await activate(find("target"));
    assert.equal(await input.inputValue(), "");
    assert.equal(requests.length, 0);
    await input.press("Escape");
    await selectWord("answer", "Amber");
    await activate(find("target"));
    await results.filter({ hasText: "target reply" }).waitFor();
    assert.equal(await input.inputValue(), "Amber");
    assert.equal(requests[0].searchTerm, "Amber");
    assert(requests.every(p => p.turnId === "target"));
    await input.press("Escape");
    requests.length = 0;
    await page.evaluate(() => getSelection().removeAllRanges());
    await activate(find("target"));
    await dialog.getByRole("heading", { name: "Search this turn" }).waitFor();
    // Enter requests the pending query immediately; a second press before its reply cannot start it again.
    const submissions = await input.evaluate(field => {
      const send = WebSocket.prototype.send, sent = [];
      WebSocket.prototype.send = function(frame) {
        const request = JSON.parse(frame);
        if (request.method === "thread/searchOccurrences") sent.push(request.params.searchTerm);
        return send.call(this, frame);
      };
      try {
        field.value = "Amber";
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "r" }));
        const enter = (isComposing = false) => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }));
        field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        enter();
        enter(true);
        if (sent.length) return ["IME submitted"];
        field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        enter();
        enter();
        return sent;
      } finally { WebSocket.prototype.send = send; }
    });
    assert.deepEqual(submissions, ["Amber"]);
    await results.filter({ hasText: "target reply" }).waitFor();
    assert.equal(await results.count(), 1);
    assert.deepEqual(requests.map(p => [p.turnId, p.cursor]), [["target", null], ["target", "skip"]]);
    await activate(dialog.getByRole("button", { name: "More matches" }));
    await activate(dialog.getByRole("button", { name: "Retry more matches" }));
    await results.filter({ hasText: "target prompt" }).waitFor();
    assert.equal(await results.count(), 2);
    assert.equal(await results.filter({ hasText: "outside" }).count(), 0);
    const author = dialog.locator("#navigator-author select");
    await author.selectOption("userMessage");
    await dialog.getByText("Amber target prompt", { exact: true }).waitFor();
    const option = await results.first().elementHandle();
    await activate(results.filter({ hasText: "target prompt" }));
    await dialog.waitFor({ state: "hidden" });
    await activate(find("target"));
    assert.equal(await input.inputValue(), "Amber");
    assert.equal(await author.inputValue(), "userMessage");
    assert.equal(await results.count(), 1);
    assert(await option.evaluate(node => node.isConnected && node.getAttribute("aria-selected") === "true"));
    incorrectReceipt = true;
    await author.selectOption("all");
    await dialog.getByText(/invalid turn search page/).waitFor();
    assert(!await option.evaluate(node => node.isConnected));
    assert.equal(await results.filter({ hasText: "outside" }).count(), 0);
    await dialog.getByRole("button", { name: "Search again" }).waitFor();
    assert(requests.every(p => p.turnId === "target"));
    incorrectReceipt = false;
    foreignInConfirmedPage = true;
    await activate(dialog.getByRole("button", { name: "Search again" }));
    await dialog.getByText(/invalid turn search page/).waitFor();
    assert.equal(await results.filter({ hasText: "outside" }).count(), 0);
    assert(!requests.some(p => p.cursor === "bad-next"));
    foreignInConfirmedPage = false;
    unknownTurnField = true;
    const fallback = requests.length;
    await activate(dialog.getByRole("button", { name: "Search again" }));
    await dialog.getByRole("button", { name: "More matches" }).waitFor();
    await activate(dialog.getByRole("button", { name: "More matches" }));
    await results.filter({ hasText: "target prompt" }).waitFor();
    assert.equal(await results.count(), 2);
    assert.equal(await results.filter({ hasText: "outside" }).count(), 0);
    assert.deepEqual(requests.slice(fallback).map(p => [p.turnId ?? null, p.cursor]), [
      ["target", null], [null, null], [null, "skip"], [null, "more"],
    ]);
    await input.press("Escape");
    const knownRequests = requests.length;
    offline = true;
    socket.close();
    await page.locator("#connection").filter({ hasText: /Reconnect|Offline/i }).waitFor();
    await activate(find("elsewhere"));
    await input.fill("Amber");
    await results.filter({ hasText: "outside this turn" }).waitFor();
    assert.equal(await results.count(), 1);
    assert.equal(requests.length, knownRequests);
  } finally {
    await context.close();
  }
}

async function literalOptions(browser, phone) {
  const context = await browser.newContext({ viewport: { width: phone ? 320 : 1240, height: 820 }, isMobile: phone, hasTouch: phone });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const owner = first, itemText = "aAA AA xAA _AA AAé AÁ Straße STRASSE strasse. xa-a-a.";
  const target = { ...turn("literal-turn", itemText), items: [
    { type: "userMessage", id: "q", content: [{ type: "text", text: "AA prompt" }] },
    { type: "agentMessage", id: "a", text: itemText, phase: "final_answer" },
  ] };
  const other = turn("other-turn", "AA elsewhere");
  let behavior = "confirmed";
  const calls = [];
  try {
    await fixture([owner.id], ({ id, method, params, peer }) => {
      const send = result => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/read" || method === "thread/resume") send({
        thread: owner, initialTurnsPage: { data: [other, target], nextCursor: null },
      });
      else if (method === "thread/searchOccurrences") {
        calls.push(params);
        const firstPage = params.cursor == null;
        if (behavior === "reject" && (params.caseSensitive || params.wholeWord)) {
          peer.send(JSON.stringify({ id, error: { code: -32602, message: "unknown field `caseSensitive`" } }));
          return true;
        }
        const fromQuery = params.searchTerm === "AA";
        const options = behavior === "confirmed" || (behavior === "later-unconfirmed" && firstPage);
        const appliedCase = !!params.caseSensitive && options, appliedWord = !!params.wholeWord && options;
        const positions = !fromQuery ? [] : appliedWord ? [4] : appliedCase ? [1, 4, 8, 12, 15, 19] : [0, 4, 8, 12, 15, 19];
        const hit = (turnId, itemId, snippet, start, role) => ({ turnId, itemId, snippet, role, turnCursor: "at-" + turnId, snippetMatchRange: { start, end: start + 2 } });
        let hits = [
          ...positions.map(i => hit(target.id, "a", itemText, i, "assistant")),
          ...(fromQuery ? [hit(target.id, "q", "AA prompt", 0, "user"), hit(other.id, other.items[0].id, "AA elsewhere", 0, "assistant")] : []),
        ].filter(h => (!params.turnId || h.turnId === params.turnId) && (!params.role || h.role === params.role));
        const nextCursor = firstPage && hits.length > 1 ? "second-page" : null;
        hits = firstPage ? hits.slice(0, 1) : hits.slice(1);
        send({ data: hits, nextCursor, ...(params.turnId && { appliedTurnId: params.turnId }),
          ...(appliedCase && { appliedCaseSensitive: true }), ...(appliedWord && { appliedWholeWord: true }) });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/?thread=" + owner.id + "#token=test");
    const activate = n => phone ? n.tap() : n.click();
    const control = page.locator('.turn-recap[data-turn-id="literal-turn"]').getByRole("button", { name: "Search this turn" });
    const dialog = page.locator("#navigator"), field = dialog.locator("#navigator-search"), rows = dialog.locator(".navigator-option");
    const exact = dialog.getByRole("checkbox", { name: "Match case" }), words = dialog.getByRole("checkbox", { name: "Whole words" });
    const author = dialog.locator("#navigator-author select"), more = dialog.getByRole("button", { name: "More matches" });
    await activate(control);
    assert.equal(await exact.isChecked(), false);
    assert.equal(await words.isChecked(), false);
    await field.evaluate(input => {
      // Hold the typing debounce while dispatching a second edit and a paste.
      const timeout = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) =>
        timeout(callback, delay === 160 ? 60_000 : delay, ...args);
      try {
        for (const [inputType, value] of [["insertText", "a"], ["insertText", "ab"], ["insertFromPaste", "pasted"]]) {
          input.value = value;
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
        }
      } finally {
        window.setTimeout = timeout;
      }
    });
    await dialog.getByText("No matching messages.", { exact: true }).waitFor();
    assert.deepEqual(calls.map(call => call.searchTerm), ["pasted"]);
    await field.fill("");
    await author.selectOption("agentMessage");
    await activate(exact);
    if (phone) assert(await words.evaluate(n => n.parentElement.getBoundingClientRect().height >= 44));
    await field.fill("AA");
    await rows.first().waitFor();
    assert.equal(calls.at(-1).caseSensitive, true);
    assert.equal(calls.at(-1).wholeWord, undefined);
    await page.evaluate(text => {
      const includes = String.prototype.includes;
      let checks = 0;
      String.prototype.includes = function (term, position) {
        if (term === ":codex-followup[" && String(this) === text) checks++;
        return includes.call(this, term, position);
      };
      window.finishFollowupChecks = () => {
        String.prototype.includes = includes;
        return checks;
      };
    }, itemText);
    await activate(more);
    await rows.nth(5).waitFor();
    assert.equal(await page.evaluate(() => window.finishFollowupChecks()), 1);
    await activate(rows.first());
    await dialog.waitFor({ state: "hidden" });
    const position = await page.evaluate(() => [...CSS.highlights.get("conversation-find")][0].startOffset);
    assert.equal(position, 1);
    await activate(control);
    assert(await exact.isChecked()); assert.equal(await author.inputValue(), "agentMessage");
    assert.equal(await rows.count(), 6);
    await activate(words);
    await dialog.getByText(itemText, { exact: true }).first().waitFor();
    await page.waitForFunction(() => document.querySelectorAll("#navigator-list .navigator-option").length === 1);
    assert.equal(calls.at(-1).wholeWord, true);
    behavior = "old";
    await activate(words);
    await dialog.getByText(/cannot confirm these matching options/).waitFor();
    await rows.nth(5).waitFor();
    await activate(rows.first());
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("conversation-find")][0].startOffset), 1);
    await activate(control);
    behavior = "reject";
    await activate(words);
    await dialog.getByText(/cannot confirm these matching options/).waitFor();
    await page.waitForFunction(() => document.querySelectorAll("#navigator-list .navigator-option").length === 1);
    await field.fill("a-a");
    await rows.first().waitFor();
    assert.equal(await rows.locator("mark").innerText(), "a-a");
    await activate(rows.first());
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => [...CSS.highlights.get("conversation-find")][0].startOffset), itemText.lastIndexOf("a-a"));
    await activate(control);
    behavior = "later-unconfirmed";
    await activate(words);
    await field.fill("AA");
    await more.waitFor();
    await activate(more);
    await dialog.getByText(/cannot confirm these matching options/).waitFor();
    await rows.nth(5).waitFor();
    assert.equal(await rows.count(), 6);
    assert(!await rows.filter({ hasText: "elsewhere" }).count());
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const page of [undefined, null, { data: [], nextCursor: "later" }]) await explicitOpen(browser, page);
    await savedLegacyAttempts(browser);
    await repeatedAttempts(browser);
    await reopenOfflineSearch(browser);
    for (const phone of [false, true]) {
      await literalOptions(browser, phone);
      await scopedTurnSearch(browser, phone);
      await check(browser, phone);
      await selectionFromHeader(browser, phone);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
