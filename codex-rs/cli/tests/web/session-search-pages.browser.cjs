const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    hasTouch: phone,
    isMobile: phone,
  });
  page.setDefaultTimeout(5000);
  const local = "00000000-0000-4000-8000-000000000001";
  const opaque = "page+/=two";
  const exactQuery = "İstanbul   çeşme";
  const prefix = "مرحبا " + "notebook ".repeat(7);
  const snippet = `${prefix}İstanbul çeşme: blue ink.`;
  const requests = [];
  const savedIds = new Map(),
    canceled = [];
  let retry = false,
    delayed,
    accountReply,
    pendingActive,
    pendingArchive,
    activations = 0,
    socket;
  const rows = (...ids) =>
    ids.map((id) => ({
      thread: {
        id,
        name: `Fixture ${id}`,
        cwd: "/example",
        status: { type: "idle" },
      },
      snippet: `Indexed text from ${id}`,
    }));
  try {
    await fixture([local], ({ peer, id, method, params }) => {
      if (["thread/resume", "thread/unarchive"].includes(method)) activations++;
      if (method === "thread/list" && params.archived) {
        const send = () =>
          peer.send(
            JSON.stringify({
              id,
              result: {
                data: [{ id: "archived-note", name: `Archive ${exactQuery}` }],
                nextCursor: null,
              },
            }),
          );
        if (pendingArchive) pendingArchive(send);
        else send();
        return true;
      }
      if (method === "initialize") {
        peer.send(
          JSON.stringify({ id, result: { userAgent: "codex/0.174.0" } }),
        );
        return true;
      }
      if (method === "thread/search/cancel") {
        canceled.push(params.requestId);
        peer.send(JSON.stringify({ id, result: {} }));
        return true;
      }
      if (method !== "thread/search") return false;
      socket = peer;
      requests.push(params);
      savedIds.set(params.searchTerm, id);
      assert.equal(params.currentAccountOnly, true);
      assert.equal(params.limit, 25);
      const send = (data, nextCursor = null) =>
        peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (params.searchTerm === exactQuery && pendingActive) {
        pendingActive(() => send(rows("obsolete active")));
        return true;
      }
      if (params.searchTerm === exactQuery)
        send([
          { ...rows("notebook")[0], snippet },
          { ...rows("notes")[0], snippet: "A saved excerpt without the term" },
        ]);
      else if (params.searchTerm === "replacement") send(rows("replacement"));
      else if (params.searchTerm === "wait" && params.cursor)
        delayed = () => send(rows("obsolete"));
      else if (params.searchTerm === "account" && params.cursor)
        accountReply = () => send(rows("old-account"));
      else if (!params.cursor)
        send(
          [
            ...rows(local, "first", "first"),
            { thread: { id: "side", attachedToThreadId: local } },
          ],
          opaque,
        );
      else if (params.cursor === opaque && !retry) {
        retry = true;
        peer.send(
          JSON.stringify({
            id,
            error: { code: -32000, message: "Temporary read error" },
          }),
        );
      } else if (params.cursor === opaque)
        send(rows("first", "second", "second"), "third");
      else if (params.cursor === "third") send(rows("third"), opaque);
      else throw Error("Unexpected search cursor");
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.locator(".session-row").first().waitFor();
    await page.locator("#switch-session").click();
    const dialog = page.locator("#navigator[open]");
    const input = dialog.locator("#navigator-search");
    const results = dialog.locator("#navigator-list .navigator-option");
    const more = dialog.getByRole("button", { name: "More matches" });
    const note = dialog.locator("#navigator-empty");
    await input.fill("fixture");
    await more.waitFor();
    assert.equal(await results.count(), 2);
    assert.deepEqual(
      requests.map((q) => q.cursor),
      [undefined],
    );
    await input.press("ArrowDown");
    if (phone) await more.tap();
    else await more.click();
    await note.filter({ hasText: "Temporary read error" }).waitFor();
    assert.equal(await results.count(), 2);
    await dialog.getByRole("button", { name: "Retry more matches" }).click();
    await results.filter({ hasText: "Indexed text from second" }).waitFor();
    assert.equal(await results.count(), 3);
    assert(
      (await results
        .filter({ hasText: "Indexed text from first" })
        .getAttribute("aria-selected")) === "true",
    );
    await more.click();
    await note.filter({ hasText: "repeated search cursor" }).waitFor();
    assert.equal(await results.count(), 4);
    assert(!(await more.isVisible()));
    assert.deepEqual(
      requests.map((q) => q.cursor),
      [undefined, opaque, opaque, "third"],
    );

    await input.fill("wait");
    await more.click();
    await input.fill("replacement");
    await results
      .filter({ hasText: "Fixture replacement" })
      .locator("small mark")
      .waitFor();
    assert(delayed);
    assert(canceled.includes(savedIds.get("wait")));
    delayed();
    assert(!(await results.filter({ hasText: "obsolete" }).count()));
    await input.fill("account");
    await more.click();
    await page.waitForFunction(
      () => document.getElementById("navigator-more").disabled,
    );
    assert(accountReply);
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    accountReply();
    await dialog.waitFor({ state: "hidden" });
    await page.locator("#switch-session").click();
    assert(!(await results.filter({ hasText: "old-account" }).count()));
    await input.fill("replacement");
    await results
      .filter({ hasText: "Fixture replacement" })
      .locator("small mark")
      .waitFor();
    assert(!(await more.isVisible()));
    await input.fill(`  ${exactQuery}  `);
    const notebook = results.filter({ hasText: "Fixture notebook" });
    const detail = notebook.locator(".option-name small");
    const mark = detail.locator("mark");
    await mark.waitFor();
    assert.equal(requests.at(-1).searchTerm, exactQuery);
    assert.equal(await mark.textContent(), "İstanbul çeşme");
    assert.equal(await detail.getAttribute("title"), snippet);
    assert.equal(
      await detail.evaluate((n) => getComputedStyle(n).direction),
      "rtl",
    );
    assert(
      await mark.evaluate((n) => {
        const hit = n.getBoundingClientRect();
        const clip = n.closest("small").getBoundingClientRect();
        return (
          hit.width > 0 &&
          hit.left >= clip.left - 1 &&
          hit.right <= clip.right + 1
        );
      }),
    );
    const plain = results
      .filter({ hasText: "Fixture notes" })
      .locator("small")
      .first();
    assert.equal(await plain.textContent(), "A saved excerpt without the term");
    assert.equal(await plain.locator("mark").count(), 0);
    await input.fill("");
    const activeRequest = new Promise((resolve) => {
      pendingActive = resolve;
    });
    const raw = `  ${exactQuery}  `,
      edited = "  replacement  ";
    await input.fill(raw);
    const oldActive = await activeRequest;
    const archive = dialog.locator("#navigator-archive");
    const toggle = () => (phone ? archive.tap() : archive.press("Enter"));
    await toggle();
    assert.equal(await input.inputValue(), raw);
    assert(await input.evaluate((el) => el === document.activeElement));
    const archived = dialog.getByRole("gridcell", {
      name: /Restore and open Archive İstanbul/,
    });
    await archived.locator("mark").waitFor();
    assert.equal(await archived.locator("mark").textContent(), exactQuery);
    assert(canceled.includes(savedIds.get(exactQuery)));
    oldActive();
    const settle = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    await settle();
    assert.equal(await results.count(), 1);
    assert(await archived.isVisible());
    const archiveRequest = new Promise((resolve) => {
      pendingArchive = resolve;
    });
    await input.fill(edited);
    const oldArchive = await archiveRequest;
    await toggle();
    assert.equal(await input.inputValue(), edited);
    assert(await input.evaluate((el) => el === document.activeElement));
    await results.filter({ hasText: "Fixture replacement" }).waitFor();
    oldArchive();
    await settle();
    assert.equal(await results.count(), 1);
    assert.match(await results.innerText(), /Fixture replacement/);
    assert.equal(activations, 0);
    await toggle();
    pendingArchive = null;
    const archivedMessages = new Promise((resolve) => {
      pendingActive = resolve;
    });
    await input.fill(raw);
    await dialog.locator("#navigator-archive-messages").click();
    const oldMessages = await archivedMessages;
    assert.equal(requests.at(-1).archived, true);
    await input.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await settle();
    assert(canceled.includes(savedIds.get(exactQuery)));
    oldMessages();
    await page.locator("#switch-session").click();
    assert.equal(await input.inputValue(), "");
    assert.equal(await archive.getAttribute("aria-pressed"), "false");
    await input.fill("replacement");
    await results.filter({ hasText: "Fixture replacement" }).waitFor();
    await socket.close();
    await dialog.waitFor({ state: "hidden" });
  } finally {
    await page.close();
  }
}
async function verifySort(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    hasTouch: phone,
    isMobile: phone,
    timezoneId: "UTC",
  });
  page.setDefaultTimeout(5000);
  const stamp = (n) => Date.UTC(2025, 0, n) / 1000;
  const thread = (id, createdAt, updatedAt, recencyAt) => ({
    id,
    name: `Report ${id}`,
    cwd: "/project",
    createdAt: createdAt && stamp(createdAt),
    updatedAt: updatedAt && stamp(updatedAt),
    recencyAt: recencyAt && stamp(recencyAt),
    status: { type: "idle" },
  });
  const a = thread("A", 2, 4, 5),
    b = thread("B", 10, 12, 2),
    c = thread("C", 7, 9),
    d = thread("D", 1, 6),
    e = thread("E", 17, 20),
    undated = thread("Undated");
  a.id = "abcd0000-0000-4000-8000-000000000001";
  let savedA = { ...a };
  let pending,
    legacy = false;
  const calls = [];
  try {
    await fixture([a.id, b.id], ({ peer, method, params, id }) => {
      const reply = (data, nextCursor = null) =>
        peer.send(JSON.stringify({ id, result: { data, nextCursor } }));
      if (method === "thread/list") {
        reply(
          params.archived || params.sourceKinds?.length
            ? []
            : params.sectionId
              ? [b]
              : [a, b],
        );
      } else if (method === "thread/search") {
        calls.push([params.sortKey, params.cursor]);
        const hits = (...threads) =>
          threads.map((thread) => ({ thread, snippet: "Indexed result" }));
        if (params.sortKey === "created_at") {
          if (legacy)
            peer.send(
              JSON.stringify({
                id,
                error: {
                  code: -32602,
                  message: "Unrecognized created_at sort key",
                },
              }),
            );
          else if (params.cursor) reply(hits(c, undated));
          else reply(hits(e, b), "created-next");
        } else if (params.cursor)
          pending = () => reply(hits(thread("Obsolete", 30, 30)));
        else reply(hits(c, savedA, d, undated), "recent-next");
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    const mainRows = page.locator("#session-list .session-row");
    await mainRows.first().waitFor();
    const hit = (control) => (phone ? control.tap() : control.click());
    const catalogIds = () =>
      mainRows.evaluateAll((nodes) => nodes.map((n) => n.dataset.threadId));
    const before = await catalogIds();
    await page.locator("#switch-session").click();
    const box = page.locator("#navigator"),
      search = box.locator("#navigator-search"),
      sort = box.locator("#navigator-sort"),
      more = box.getByRole("button", { name: "More matches" });
    const results = box.locator("#navigator-list .navigator-option");
    const chosen = () =>
      results.locator(
        'xpath=self::*[@aria-selected="true"]/descendant::strong',
      );
    const ordering = async (ids) =>
      page.waitForFunction(
        (ids) =>
          JSON.stringify(
            [
              ...document.querySelectorAll(
                "#navigator-list .option-name strong",
              ),
            ].map((n) => n.textContent),
          ) === JSON.stringify(ids.map((id) => `Report ${id}`)),
        ids,
      );
    assert(await sort.isHidden());
    await search.fill("report");
    await ordering(["C", "D", "A", "B", "Undated"]);
    assert.equal(
      await results.first().locator("time").getAttribute("datetime"),
      new Date(stamp(9) * 1000).toISOString(),
    );
    assert.equal(
      await results
        .filter({ hasText: "Report Undated" })
        .locator("time")
        .count(),
      0,
    );
    for (let i = 0; i < 5 && (await chosen().innerText()) !== "Report C"; i++)
      await search.press("ArrowUp");
    assert.equal(await chosen().innerText(), "Report C");
    await hit(more);
    await page.waitForFunction(
      () => document.getElementById("navigator-more").disabled,
    );
    assert(pending);
    await hit(sort);
    await ordering(["E", "B", "A"]);
    assert.equal(await sort.innerText(), "Created");
    pending();
    await hit(more);
    await ordering(["E", "B", "C", "A", "Undated"]);
    assert.equal(await chosen().innerText(), "Report C");
    assert.equal(
      await results
        .filter({ hasText: "Report C" })
        .locator("time")
        .getAttribute("datetime"),
      new Date(stamp(7) * 1000).toISOString(),
    );
    assert.deepEqual(calls, [
      ["recency_at", undefined],
      ["recency_at", "recent-next"],
      ["created_at", undefined],
      ["created_at", "created-next"],
    ]);
    await hit(sort);
    await ordering(["C", "D", "A", "B", "Undated"]);
    legacy = true;
    await hit(sort);
    assert.equal(await sort.innerText(), "Relevance");
    await hit(sort);
    await box
      .getByRole("status")
      .filter({ hasText: "rejected creation-time search" })
      .waitFor();
    await ordering(["C", "D", "A", "B", "Undated"]);
    assert.equal(await sort.innerText(), "Last active");
    assert.equal(await chosen().innerText(), "Report C");
    assert.deepEqual(calls.slice(-2), [
      ["created_at", undefined],
      ["recency_at", undefined],
    ]);
    const refresh = () =>
      page.locator("#refresh").evaluate((button) => button.click());
    const firstTimestamp = (day) =>
      page.waitForFunction(
        (iso) =>
          document.querySelector("#navigator-list time")?.dateTime === iso,
        new Date(stamp(day) * 1000).toISOString(),
      );
    const lookupCount = calls.length;
    a.recencyAt = stamp(15);
    b.recencyAt = undefined;
    b.updatedAt = stamp(11);
    await refresh();
    await ordering(["A", "B", "C", "D", "Undated"]);
    assert.equal(await chosen().innerText(), "Report C");
    assert.equal(calls.length, lookupCount);
    // A keyboard choice on the first page supersedes the offscreen result.
    legacy = false;
    await hit(sort);
    assert.equal(await sort.innerText(), "Relevance");
    await hit(sort);
    await ordering(["E", "B", "A"]);
    await search.press(
      (await chosen().innerText()) === "Report E" ? "ArrowDown" : "ArrowUp",
    );
    const choice = await chosen().innerText();
    await hit(more);
    await ordering(["E", "B", "C", "A", "Undated"]);
    assert.equal(await chosen().innerText(), choice);
    await hit(sort);
    await ordering(["A", "B", "C", "D", "Undated"]);
    savedA.recencyAt = stamp(18);
    await search.fill("report a");
    await firstTimestamp(18);
    savedA = { ...a, recencyAt: undefined, updatedAt: stamp(24) };
    await search.fill("report");
    await ordering(["A", "B", "C", "D", "Undated"]);
    await firstTimestamp(15);
    const viewport = page.viewportSize();
    if (phone) await page.setViewportSize({ ...viewport, height: 360 });
    await search.focus();
    const inputPosition = async () => {
      const bounds = await box.boundingBox();
      assert(
        bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize().height + 1,
        "The session switcher must fit the current viewport",
      );
      return (await search.boundingBox()).y;
    };
    const searchTop = await inputPosition();
    await search.fill(a.id);
    await results.first().getByText(`Exact ID · ${a.id}`).waitFor();
    assert(
      Math.abs((await inputPosition()) - searchTop) < 1,
      "Narrowing the session search must keep the input in place",
    );
    assert(await search.evaluate((input) => document.activeElement === input));
    if (phone) await page.setViewportSize(viewport);
    a.recencyAt = stamp(21);
    await refresh();
    await firstTimestamp(21);
    assert.equal(await chosen().innerText(), "Report A");
    await box.locator("#navigator-archive").click();
    assert(await sort.isVisible());
    await page.keyboard.press("Escape");
    assert.deepEqual(await catalogIds(), before);
    if (!phone) {
      await page.locator('#session-activity [data-scope="working"]').click();
      await search.fill("report");
      assert(await sort.isHidden());
      await page.keyboard.press("Escape");
    }
  } finally {
    await page.close();
  }
}
async function verifyArchive(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1100, height: 750 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const directory = "/drawings/Álbum [A]+";
  const sessions = Array.from({ length: 502 }, (_, i) => ({
    id: `abcd0000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: i < 2 ? "Shared notes" : null,
    preview: i === 32 ? "Older sketch" : `Notebook ${i + 1}`,
    cwd: i < 2 ? directory : "/drafts",
  }));
  const last = sessions.slice(-2);
  const model = "Orbit.7+[D]",
    branch = "feature/Sketch+[B]",
    provider = "Harbor+[2]";
  for (const [i, row] of last.entries())
    Object.assign(row, {
      name: "Restored sketches",
      cwd: i ? "/team/illustrations" : "/personal/illustrations",
      model,
      gitInfo: { branch },
      modelProvider: provider,
    });
  const target = last[1];
  sessions[2].model = "OrbitX777D";
  sessions[2].gitInfo = { branch: "feature/SketchhhB" };
  sessions[2].modelProvider = "Harborr2";
  sessions[0].modelProvider = directory;
  sessions[32].model = sessions[32].preview;
  sessions[5].model = target.id;
  sessions[3].name = `Snapshot of ${target.id}`;
  sessions[4].cwd = `/logs/${target.id}`;
  const calls = [];
  try {
    await fixture([], ({ peer, id, method, params }) => {
      calls.push({ method, params });
      let result;
      if (method === "thread/list" && params.archived) {
        assert.equal(params.currentAccountOnly, true);
        assert.equal(params.useStateDbOnly, true);
        assert(!Object.hasOwn(params, "searchTerm"));
        const start = params.cursor ? Number(params.cursor.split(":")[1]) : 0;
        const data = sessions.slice(start, start + params.limit);
        result = {
          data,
          nextCursor:
            start + data.length < sessions.length
              ? `archive:${start + data.length}`
              : null,
        };
      } else if (method === "thread/unarchive" || method === "thread/resume") {
        const thread = sessions.find((t) => t.id === params.threadId);
        result = { thread, initialTurnsPage: { data: [], nextCursor: null } };
      } else return false;
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.locator("#switch-session").click();
    const dialog = page.locator("#navigator[open]");
    const input = dialog.locator("#navigator-search"),
      results = dialog.getByRole("gridcell", { name: /^Restore and open / });
    await dialog.locator("#navigator-archive").click();
    await results.nth(24).waitFor();
    assert.equal(await results.count(), 25);
    const [a, b] = await Promise.all(
      [0, 1].map((i) => results.nth(i).innerText()),
    );
    assert.notEqual(
      a,
      b,
      "Rows with the same title and directory must remain distinguishable",
    );
    for (const i of [0, 1]) {
      const name = await results.nth(i).getAttribute("aria-label");
      assert(name.includes(directory) && name.includes(sessions[i].id));
    }
    await dialog
      .getByRole("button", { name: "Load more archived sessions" })
      .click();
    await results.nth(32).waitFor();
    assert.deepEqual(
      calls
        .filter((c) => c.params?.archived)
        .map((c) => [c.params.limit, c.params.cursor]),
      [
        [25, null],
        [25, "archive:25"],
      ],
    );
    await input.fill("older SKETCH");
    await results.getByText("Older sketch", { exact: true }).waitFor();
    assert.equal(
      await results.locator("strong mark").innerText(),
      "Older sketch",
    );
    assert.equal(await results.locator("small mark").count(), 0);
    assert.equal(await results.count(), 1);
    await input.fill("napshot of");
    await results.getByText("napshot of", { exact: true }).waitFor();
    assert.equal(await results.count(), 1);
    await input.fill("áLBUM [a]+");
    await results
      .nth(1)
      .locator("mark")
      .getByText("Álbum [A]+", { exact: true })
      .waitFor();
    assert.equal(await results.count(), 2);
    assert.deepEqual(await results.nth(0).locator("mark").allTextContents(), [
      "Álbum [A]+",
    ]);
    await input.press("Home");
    await input.press("ArrowDown");
    assert(
      (
        await dialog
          .getByRole("gridcell", { selected: true })
          .getAttribute("aria-label")
      ).includes(sessions[1].id),
    );
    const moreArchive = dialog.getByRole("button", {
      name: "Search more archived sessions",
    });
    for (const [label, value] of [
      ["Model", model],
      ["Provider", provider],
      ["Branch", branch],
    ]) {
      const start = calls.length;
      await input.fill(value.toLowerCase());
      await dialog
        .getByText("No matches on these pages.", { exact: true })
        .waitFor();
      assert.equal(await results.count(), 0);
      if (phone) await moreArchive.tap();
      else await moreArchive.press("Enter");
      await moreArchive.waitFor({ state: "hidden" });
      assert.equal(
        await results.count(),
        last.length,
        `Archived search should find both ${label} matches beyond the page budget`,
      );
      assert.deepEqual(
        calls
          .slice(start)
          .filter((c) => c.params?.archived)
          .map((c) => c.params.cursor),
        [null, ...[100, 200, 300, 400, 500].map((i) => `archive:${i}`)],
      );
      for (const row of last) {
        const option = results.filter({ hasText: row.id });
        assert.equal(await option.locator("mark").innerText(), value);
        const name = await option.getAttribute("aria-label");
        assert(
          name.includes(row.cwd) &&
            name.includes(row.id) &&
            name.includes(label),
        );
        assert((await option.innerText()).includes(row.cwd));
      }
      if (label === "Model" && process.env.ARCHIVE_SEARCH_SCREENSHOTS)
        await page.screenshot({
          path: `${process.env.ARCHIVE_SEARCH_SCREENSHOTS}/${phone ? 320 : 1100}-archive.png`,
        });
    }
    assert(
      !calls.some((c) =>
        [
          "thread/unarchive",
          "thread/resume",
          "thread/read",
          "thread/turns/list",
          "thread/items/list",
          "thread/search",
        ].includes(c.method),
      ),
    );
    const beforeId = calls.length;
    await input.fill(target.id.toUpperCase());
    await moreArchive.waitFor();
    if (phone) await moreArchive.tap();
    else await moreArchive.press("Enter");
    await results
      .locator("mark")
      .getByText(target.id, { exact: true })
      .waitFor();
    assert.equal(await results.count(), 1);
    assert.deepEqual(
      calls
        .slice(beforeId)
        .filter((c) => c.params?.archived)
        .map((c) => c.params.cursor),
      [null, ...[100, 200, 300, 400, 500].map((i) => `archive:${i}`)],
    );
    await input.press("Enter");
    await page.waitForURL(
      (url) => url.searchParams.get("thread") === target.id,
    );
    assert.deepEqual(
      calls
        .filter((c) => c.method === "thread/unarchive")
        .map((c) => c.params.threadId),
      [target.id],
    );
  } finally {
    await page.close();
  }
}
if (require.main === module)
  (async () => {
    const browser = await (
      process.argv.includes("--webkit") ? webkit : chromium
    ).launch();
    try {
      for (const phone of [false, true]) {
        await verifyArchive(browser, phone);
        await verify(browser, phone);
        await verifySort(browser, phone);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
