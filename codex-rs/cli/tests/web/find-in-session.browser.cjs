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
    savedPeer;
  try {
    await fixture(
      sessions.map((r) => r.id),
      ({ id, method, params, peer }) => {
        savedPeer = peer;
        calls.push({ method, params });
        const send = (result) => peer.send(JSON.stringify({ id, result }));
        if (method === "initialize") send({ userAgent: "test/0.174.0" });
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
          send({ data: [{ turnId: older.id, item: older.items[0] }] });
        } else if (method === "thread/searchOccurrences") {
          if (params.threadId === first.id) {
            send({ data: [], nextCursor: null });
            return true;
          }
          const index = params.cursor === "third" ? 2 : params.cursor ? 1 : 0;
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
                : ["second", "third", null][index],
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
      calls.filter((q) => q.method === "thread/searchOccurrences");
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
    await press(
      chooser
        .getByRole("button", { name: "Find matches in Paper notebook" })
        .first(),
    );
    await chooser.getByText("No matching messages.", { exact: true }).waitFor();
    assert.equal(resumeIds().length, before);
    assert.equal(occurrences().at(-1).params.threadId, first.id);
    await search.press("Escape");
    await global();
    hold = true;
    if (phone) await targetButton().tap();
    else {
      await search.press("ArrowDown");
      await search.press("Tab");
      if (!(await targetButton().evaluate((n) => n === document.activeElement)))
        await p.keyboard.press("Tab");
      assert(
        await targetButton().evaluate((n) => n === document.activeElement),
      );
      await p.keyboard.press("Enter");
    }
    await chooser
      .getByText(`Opening ${target.name}…`, { exact: true })
      .waitFor();
    assert.equal(occurrences().length, 1);
    for (let i = 0; !pending && i < 80; i++) await p.waitForTimeout(20);
    assert(pending);
    pending();
    pending = null;
    await chooser
      .getByText("Search this conversation", { exact: true })
      .waitFor();
    assert.equal(await search.inputValue(), needle);
    assert(await search.evaluate((n) => n === document.activeElement));
    await chooser
      .getByRole("button", { name: "More matches", exact: true })
      .waitFor();
    assert.deepEqual(occurrences().at(-1).params, {
      threadId: target.id,
      searchTerm: needle,
      cursor: null,
      limit: 25,
    });
    const author = chooser.locator("#navigator-author select");
    await author.selectOption("agentMessage");
    await press(
      chooser.getByRole("button", { name: "More matches", exact: true }),
    );
    await options.nth(1).waitFor();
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
    await press(
      chooser.getByRole("button", { name: "More matches", exact: true }),
    );
    await options.nth(2).waitFor();
    assert.equal(occurrences().at(-1).params.cursor, "third");
    assert.equal(await options.nth(2).locator("mark").textContent(), "cerULEan");
    assert(!(await options.nth(2).textContent()).includes("private notes"));
    await press(options.nth(2));
    await chooser.waitFor({ state: "hidden" });
    await press(p.locator("#find-prompt"));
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
    for (const cancel of ["escape", "back", "occurrence-back", "account"]) {
      await global();
      const n = occurrences().length;
      if (cancel === "occurrence-back") holdOccurrence = true;
      else hold = true;
      await press(targetButton());
      if (cancel === "occurrence-back")
        await chooser
          .getByText("Searching conversation…", { exact: true })
          .waitFor();
      else
        await chooser
          .getByText(`Opening ${target.name}…`, { exact: true })
          .waitFor();
      for (let i = 0; !pending && i < 80; i++) await p.waitForTimeout(20);
      assert(pending);
      if (cancel === "escape") await search.press("Escape");
      else if (cancel === "account")
        savedPeer.send(
          JSON.stringify({ method: "account/updated", params: {} }),
        );
      else await p.goBack();
      await chooser.waitFor({ state: "hidden" });
      pending();
      pending = null;
      await p.waitForTimeout(260);
      assert.equal(
        occurrences().length,
        n + Number(cancel === "occurrence-back"),
      );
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
    await options.getByText(latest.items[0].text, { exact: true }).waitFor();
    assert.equal(await options.locator("mark").textContent(), "İ");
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
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await check(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
