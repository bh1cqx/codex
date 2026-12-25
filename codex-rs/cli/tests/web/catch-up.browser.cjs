// Run with Playwright. The native messages and session IDs are local fixtures.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const first = "11111111-1111-7111-8111-111111111111",
  second = "22222222-2222-7222-8222-222222222222";
const third = "33333333-3333-7333-8333-333333333333";
async function visits(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  try {
    const requests = [];
    await fixture([first, second, third], ({ method }) => {
      requests.push(method);
      return false;
    })(ctx);
    const page = await ctx.newPage();
    await page.goto(`${origin}/#token=test`);
    const open = (id) =>
      page.locator(`.session-row[data-thread-id="${id}"]`).click();
    const switcher = () => page.locator("#switch-session").click();
    await open(first);
    await page.waitForFunction(
      () => !document.querySelector("#conversation").hidden,
    );
    await switcher();
    await page.locator(".navigator-here").waitFor();
    assert.equal(await page.locator("#navigator-previous").isVisible(), false);
    await page.locator("#close-navigator").click();
    await open(second);
    await switcher();
    await page.locator("#navigator-previous").click();
    await page.waitForURL(`**thread=${first}*`);
    await page.reload();
    await switcher();
    await page.locator("#navigator-previous").waitFor();
    assert.equal(
      await page.locator("#navigator-previous").getAttribute("title"),
      "Fixture 1",
    );
    assert.equal(
      await page
        .locator("#navigator-list [role=option]")
        .filter({ hasText: "Open here" })
        .count(),
      1,
    );
    await page.locator("#close-navigator").click();
    await open(second);
    await page.waitForURL(`**thread=${second}*`);
    await open(third);
    await page.waitForURL(`**thread=${third}*`);
    await switcher();
    const options = page.locator("#navigator-list [role=option]");
    const order = () =>
      options.evaluateAll((nodes) => nodes.map((node) => node.id));
    const base = await order();
    const recent = page.getByRole("button", { name: "Recently opened first" });
    const beforeSort = requests.length;
    await recent.click();
    assert.equal(await recent.getAttribute("aria-pressed"), "true");
    assert.deepEqual(
      await order(),
      [second, first, third].map((id) => `navigator-session-${id}`),
    );
    await recent.click();
    assert.deepEqual(await order(), base);
    assert.deepEqual(
      requests
        .slice(beforeSort)
        .filter((method) =>
          ["thread/list", "thread/search", "thread/resume"].includes(method),
        ),
      [],
    );
    await recent.click();
    await page.locator("#navigator-search").press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForURL(`**thread=${first}*`);
    await switcher();
    assert.equal(await recent.getAttribute("aria-pressed"), "false");
    await page.setViewportSize({ width: 320, height: 740 });
    const query = page.locator("#navigator-search");
    await query.evaluate((field) =>
      field.parentElement.style.setProperty("--other-font-size", "24px"),
    );
    const field = await query.boundingBox();
    const button = await recent.boundingBox();
    assert(button.y >= field.y + field.height);
    assert.equal(
      field.width,
      (await page.locator(".navigator-query").boundingBox()).width,
    );
    const fresh = await ctx.newPage();
    await fresh.goto(`${origin}/#token=test`);
    await fresh.locator("#switch-session").click();
    assert.equal(await fresh.locator("#navigator-previous").isVisible(), false);
  } finally {
    await ctx.close();
  }
}
const user = (id, text) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text }],
});
const agent = (id, text) => ({
  id,
  type: "agentMessage",
  text,
  phase: "final_answer",
});
async function conversation(
  browser,
  width,
  legacy = false,
  threadStart = false,
) {
  const ctx = await browser.newContext({
    viewport: { width, height: 820 },
    isMobile: width < 600,
    hasTouch: width < 600,
  });
  try {
    const turns = Array.from({ length: 18 }, (_, n) => ({
      id: `turn-${n}`,
      status: "completed",
      items: [
        user(`u${n}`, `Prompt ${n}`),
        agent(
          `a${n}`,
          `Discussion ${n}. ` + "Recorded conversation text. ".repeat(50),
        ),
      ],
    }));
    turns[1].items[1].text =
      'An old assistant Needle answer. :codex-followup[Review **details**]{prompt="A hidden Needle payload"}';
    turns[3].items[0] = user("u3", "A user Needle prompt.");
    const retryId = "12345678-1234-4123-8123-123456789012";
    turns[0].items[0].content[0].text += "\nEarlier outline entry";
    turns.at(-1).items[0].content[0].text +=
      ` ${"context ".repeat(25)}First.[Limit]+? 🪺\nNext line detail. Boundary`;
    turns
      .at(-1)
      .items.splice(
        1,
        0,
        user(
          "steer-17",
          "Across logs; Copper.[Case]+7 appears only in this follow-up.",
        ),
        user("steer-repeat", "Another Copper.[Case]+7 reference."),
        {
          ...user(
            "retry",
            `[Codex stream retry ${retryId}]\nStop unless the local recovery hook admits this retry.`,
          ),
          clientId: retryId,
        },
      );
    turns.at(-1).items.at(-1).text =
      'Choice. :codex-followup[Inspect **café**]{prompt="hiddenOnly Inspect café"}. Then Inspect café.';
    const thread = {
      id: first,
      name: "Archive project",
      updatedAt: 1,
      status: { type: "idle" },
      historyMode: legacy ? "legacy" : "paginated",
      source: "cli",
      cwd: "/project",
    };
    const receipt = {
      firstUnread: threadStart
        ? { type: "threadStart" }
        : { type: "turn", turnId: "turn-2" },
      revision: "2",
    };
    const calls = [];
    await fixture([first], ({ peer, id, method, params }) => {
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      calls.push({ method, params });
      if (method === "thread/list")
        send({
          data: params.sourceKinds.length || params.sectionId ? [] : [thread],
          readStates: { [first]: receipt },
        });
      else if (method === "thread/read") send({ thread, readState: receipt });
      else if (method === "thread/resume")
        send({
          thread,
          readState: receipt,
          initialTurnsPage: { data: [turns.at(-1)], nextCursor: "before-17" },
        });
      else if (method === "thread/turns/list") {
        const sorted =
          params.sortDirection === "asc" ? [...turns] : turns.toReversed();
        let offset = 0;
        if (params.cursor?.startsWith("before-"))
          offset = turns.length - Number(params.cursor.slice(7));
        if (params.cursor?.startsWith("at-"))
          offset = turns.length - 1 - Number(params.cursor.slice(3));
        const data = sorted.slice(offset, offset + params.limit);
        send({
          data:
            params.itemsView === "notLoaded"
              ? data.map((t) => ({ ...t, items: [] }))
              : data,
          nextCursor:
            offset + data.length < sorted.length
              ? `before-${turns.length - (offset + data.length)}`
              : null,
        });
      } else if (method === "thread/items/list")
        send({
          data: turns
            .find((t) => t.id === params.turnId)
            .items.toReversed()
            .map((item) => ({ turnId: params.turnId, item })),
        });
      else if (method === "thread/searchOccurrences") {
        if (legacy) {
          peer.send(JSON.stringify({ id, error: { code: -32601, message: "Method not found" } }));
          return true;
        }
        const hit = (i, idx) => {
          const t = turns[i],
            item = t.items[idx],
            snippet = item.text || item.content[0].text;
          const at = snippet.indexOf("Needle");
          return {
            turnId: t.id,
            itemId: item.id,
            snippet,
            snippetMatchRange: { start: at, end: at + 6 },
            turnCursor: `at-${i}`,
          };
        };
        if (
          ["inspect café", "hiddenonly"].includes(
            params.searchTerm.toLowerCase(),
          )
        ) {
          const hit = {
            turnId: "turn-17",
            itemId: "a17",
            turnCursor: "at-17",
            snippet: "… hiddenOnly Inspect café",
            snippetMatchRange: { start: 2, end: 12 },
          };
          const hidden = params.searchTerm.toLowerCase() === "hiddenonly";
          send({
            data: hidden || !params.cursor ? [hit] : [hit, hit],
            nextCursor: hidden || params.cursor ? null : "visible-two",
          });
          return true;
        }
        const v = params.searchTerm.toLowerCase() === "needle";
        send({
          data: v ? [params.cursor ? hit(3, 0) : hit(1, 1)] : [],
          nextCursor: v && !params.cursor ? "next" : null,
        });
      } else if (method === "thread/items/read")
        send({
          data: turns
            .find((t) => t.id === params.turnId)
            .items.filter((i) => params.itemIds.includes(i.id))
            .map((item) => ({ turnId: params.turnId, item })),
        });
      else if (method === "thread/readState/update")
        send({ readState: { revision: "3", firstUnread: null } });
      else return false;
      return true;
    })(ctx);
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(`${origin}/#token=test`);
    const row = p.locator(`.session-row[data-thread-id="${first}"]`);
    await row.click({ button: "right" });
    await p.getByRole("menuitem", { name: "Open at first unread" }).click();
    await p
      .locator(
        `[data-turn-start="${threadStart ? "turn-0" : "turn-2"}"][data-catchup-target]`,
      )
      .waitFor({ state: "attached" });
    assert.equal(
      await p.locator(".history-first-unread").textContent(),
      "First unread",
    );
    await p.locator("#find-prompt").click();
    if (!legacy) {
      const field = p.locator("#navigator-search"),
        results = p.locator("#navigator-list");
      await field.fill("hiddenOnly");
      await p
        .locator("#navigator-empty")
        .filter({ hasText: "No matching messages" })
        .waitFor();
      await field.fill("Inspect café");
      await results
        .locator("mark")
        .filter({ hasText: "Inspect café" })
        .waitFor();
      await p.locator("#navigator-more").click();
      await p.waitForFunction(
        () => document.querySelectorAll("#navigator-list mark").length === 2,
      );
      assert(!(await results.innerText()).includes("hiddenOnly"));
    }
    await p.locator("#navigator-search").fill("Needle");
    if (legacy) {
      await p.getByText("Searching loaded turns.", { exact: false }).waitFor();
      while (
        !(await p
          .locator("#navigator-list [role=option]")
          .filter({ hasText: "old assistant" })
          .count()) &&
        (await p.locator("#navigator-more").isVisible())
      )
        await p.locator("#navigator-more").click();
    } else {
      await p.locator("#navigator-list mark").first().waitFor();
      assert.equal(
        await p.locator("#navigator-list mark").first().textContent(),
        "Needle",
      );
      await p.locator("#navigator-more").click();
      await p.locator("#navigator-list").getByText("A user").waitFor();
      await p.locator("#navigator-author select").selectOption("agentMessage");
    }
    const answer = p
      .locator("#navigator-list [role=option]")
      .filter({ hasText: "old assistant" })
      .first();
    if (legacy) {
      assert((await answer.innerText()).includes("Review details"));
      assert(!(await answer.innerText()).includes("payload"));
    }
    await answer.click();
    await p
      .locator(
        '[data-turn-id="turn-1"][data-item-id="a1"][data-catchup-target]',
      )
      .waitFor();
    assert.equal(await p.locator("#navigator").isVisible(), false);
    assert.equal(await p.locator('[data-item-id="a17"]').count(), 1);
    if (!legacy)
      assert(
        calls.some(
          (q) =>
            q.method === "thread/turns/list" &&
            q.params.cursor === "at-1" &&
            q.params.limit === 1,
        ),
      );
    else assert.equal(calls.filter((q) => q.method === "thread/searchOccurrences").length, 1);
    await p.locator("#open-turn-outline").click();
    const outline = p.locator("#navigator");
    const query = outline.getByRole("combobox", { name: "Turn outline", exact: true });
    const options = outline.getByRole("listbox").getByRole("option");
    const matches = async (typed, expected) => {
      await query.fill(typed);
      await options
        .locator("mark")
        .filter({ hasText: expected })
        .first()
        .waitFor();
      assert.equal(await options.count(), 1);
      assert.equal(await options.locator("mark").first().innerText(), expected);
    };
    await matches("first.[limit]+?", "First.[Limit]+?");
    await matches("next LINE detail", "Next line detail");
    for (const missing of ["Boundary Across", retryId]) {
      await query.fill(missing);
      await outline.getByText("No matching turns.", { exact: false }).waitFor();
      assert.equal(await options.count(), 0);
    }
    await matches("copper.[case]+7", "Copper.[Case]+7");
    if (width < 600) await options.first().tap();
    else await query.press("Enter");
    const followUp = p.locator(
      '[data-turn-id="turn-17"][data-item-id="steer-17"][data-catchup-target]',
    );
    await followUp.waitFor();
    assert(await followUp.evaluate((node) => document.activeElement === node));
    await p.locator("#open-turn-outline").click();
    await query.fill("Earlier outline entry");
    const more = outline.getByRole("button", { name: "Load earlier turns" });
    while (!(await options.count()) && (await more.isVisible()))
      await more.click();
    await matches("earlier outline ENTRY", "Earlier outline entry");
    await query.fill("");
    await options.filter({ hasText: "Prompt 17" }).click();
    assert.equal(
      await p
        .locator('[data-turn-start="turn-17"][data-catchup-target]')
        .count(),
      1,
    );
    await p.locator("#open-turn-outline").click();
    await query.fill("Prompt 17");
    await options.first().click();
    const start = p.locator('[data-turn-start="turn-17"][data-catchup-target]');
    await start.waitFor({ state: "attached" });
    assert(await start.evaluate((node) => document.activeElement === node));
    const openOutline = async () => {
      if (width < 600) {
        await p.locator("#thread-actions").tap();
        await p.getByRole("menuitem", { name: "Turn outline" }).tap();
      } else await p.locator("#open-turn-outline").press("Enter");
      await outline.waitFor();
    };
    await openOutline();
    await query.fill("pRoMpT 1");
    const chosen = options.filter({ hasText: "Prompt 14" });
    if (width < 600) await chosen.tap();
    else {
      for (let i = 0; i < 3; i++) await query.press("ArrowDown");
      await query.press("Enter");
    }
    await p.locator('[data-turn-start="turn-14"][data-catchup-target]').waitFor({ state: "attached" });
    await openOutline();
    assert.equal(await query.inputValue(), "pRoMpT 1");
    assert.equal(await chosen.getAttribute("aria-selected"), "true");
    await query.press("ArrowDown");
    await query.press("Enter");
    await p.locator('[data-turn-start="turn-13"][data-catchup-target]').waitFor({ state: "attached" });
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
}

if (require.main === module)
  (async () => {
    const b = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      await visits(b);
      await conversation(b, 1280);
      await conversation(b, 360);
      await conversation(b, 360, true);
      await conversation(b, 1280, false, true);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
