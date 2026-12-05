const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    hasTouch: phone,
    isMobile: phone,
  });
  p.setDefaultTimeout(6500);
  const rows = Array.from({ length: 128 }, (_, i) => ({
    id: `aa010100-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `Report ${i + 1}`,
    cwd: i % 2 ? "/red" : "/blue",
    source: "cli",
    updatedAt: 1800000000 - i,
    status: { type: "notLoaded" },
    historyMode: "paginated",
  }));
  const [first, second] = rows.slice(121, 123),
    last = rows[126],
    pinned = rows[0],
    red = rows[10];
  const unread = new Set([first.id, second.id, last.id, pinned.id]),
    rev = new Map(),
    receipts = (ids) =>
      Object.fromEntries(
        ids.map((r) => [
          r.id,
          {
            revision: String(rev.get(r.id) ?? 1),
            firstUnread: unread.has(r.id) ? { type: "threadStart" } : null,
          },
        ]),
      );
  let socket,
    oldOwner = false,
    hold = false,
    held,
    missing = false;
  const lists = [],
    reads = [],
    writes = [];
  try {
    await fixture([], ({ peer, id, method, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "sample/0.174.0" });
      else if (method === "web/preferences/get")
        send({
          palette: "aurora",
          colorScheme: "dark",
          sessionColors: { [first.id]: "red", [red.id]: "red" },
        });
      else if (method === "thread/list") {
        assert.equal(params.currentAccountOnly, true);
        const scan =
          params.archived === false &&
          !params.includedThreadIds &&
          params.limit === 25;
        if (scan) lists.push(params);
        const records = (oldOwner ? [rows[2]] : rows).filter(
          (r) =>
            (!params.sectionId || r === pinned) &&
            !params.archived &&
            (!params.sourceKinds.length ||
              params.sourceKinds.includes(r.source)) &&
            (!params.cwd || params.cwd === r.cwd) &&
            (!params.includedThreadIds ||
              params.includedThreadIds.includes(r.id)),
        );
        const start = Number(params.cursor) || 0,
          end = start + params.limit,
          data = records.slice(start, end),
          result = {
            data,
            nextCursor: end < records.length ? String(end) : null,
            readStates: missing && scan ? null : receipts(data),
          };
        if (hold && scan) held = () => send(result);
        else send(result);
      } else if (method === "thread/turns/list") {
        reads.push(params.threadId);
        send({ data: [], nextCursor: null });
      } else if (
        [
          "thread/resume",
          "thread/readState/update",
          "web/catalog/readState/update",
          "turn/start",
        ].includes(method)
      ) {
        writes.push(method);
        return false;
      } else return false;
      return true;
    })(p);
    const selectUnread = () =>
      phone
        ? p.locator("#more-filters").selectOption("unread")
        : p.locator('[data-filter="unread"]').press("Enter");
    const use = (el) => (phone ? el.tap() : el.press("Enter")),
      panel = p.locator("#catalog-unread-search"),
      button = (label) =>
        panel.getByRole("button", { name: label, exact: true }),
      hit = (r) =>
        p.locator(`#session-list .session-row[data-thread-id="${r.id}"]`),
      count = p.locator('[data-filter="unread"] .count');
    const mark = (r, state) => {
      if (state) unread.add(r.id);
      else unread.delete(r.id);
      rev.set(r.id, (rev.get(r.id) ?? 1) + 1);
      socket.send(
        JSON.stringify({
          method: "thread/readState/changed",
          params: { threadId: r.id, readState: receipts([r])[r.id] },
        }),
      );
    };
    await p.goto(origin + "/#token=test");
    await hit(pinned).waitFor();
    await selectUnread();
    await button("Find older unread").waitFor();
    assert.deepEqual(lists, []);
    assert.equal(await count.textContent(), "1");
    assert(await p.locator("#more-sessions").isHidden());
    hold = true;
    await use(button("Find older unread"));
    await button("Stop searching").waitFor();
    await use(button("Stop searching"));
    await button("Continue search").waitFor();
    assert(held);
    held();
    hold = false;
    missing = true;
    await use(button("Continue search"));
    await button("Retry unread search").waitFor();
    await panel.getByText("Saved read receipts are unavailable.").waitFor();
    await p.locator("#more-sessions").waitFor();
    missing = false;
    await use(button("Retry unread search"));
    await button("Find more unread").waitFor();
    await hit(first).waitFor();
    await hit(second).waitFor();
    assert(await hit(last).isHidden());
    assert.equal(await p.locator("#session-list .session-row").count(), 3);
    assert.deepEqual(
      lists.filter((v) => v.cursor).map((v) => v.cursor),
      ["25", "50", "75", "100"],
    );
    await use(button("Find more unread"));
    await hit(last).waitFor();
    await button("Find more unread").waitFor();
    await use(button("Find more unread"));
    await button("Search again").waitFor();
    assert.equal(await count.textContent(), "4");
    mark(first, false);
    await hit(first).waitFor({ state: "hidden" });
    await p.waitForFunction(
      () =>
        document.querySelector("[data-filter=unread] .count").textContent ===
        "3",
    );
    await use(p.locator("#refresh"));
    await hit(second).waitFor();
    assert(!reads.some((id) => rows.slice(25).some((r) => r.id === id)));
    await use(p.locator("#filter-directory"));
    await use(p.getByRole("button", { name: "/red", exact: true }));
    await hit(second).waitFor({ state: "hidden" });
    await use(p.locator("#clear-directory"));
    await hit(second).waitFor();
    hold = true;
    await use(button("Find older unread"));
    await button("Stop searching").waitFor();
    assert(held);
    const late = held;
    oldOwner = true;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await hit(rows[2]).waitFor();
    late();
    await p.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    assert(await hit(second).isHidden());
    assert.equal(await count.textContent(), "0");
    assert.deepEqual(writes, []);
  } finally {
    await p.close();
  }
}
(async () => {
  const b = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(b, phone);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
