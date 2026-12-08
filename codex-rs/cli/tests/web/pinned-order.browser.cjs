const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const {
  fixture,
  origin,
  scrollDuringNextRename,
} = require("./row-actions.browser.cjs");
const sessionIds = (count) =>
  Array.from(
    { length: count },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  );
const ids = sessionIds(5);
const [a, b, c, d, loose] = ids;
const row = (page, id) => page.locator(`.session-row[data-thread-id="${id}"]`);
const entry = (page, id) => row(page, id).locator("xpath=ancestor::li[1]");
const pin = (p, id) => entry(p, id).locator(".row-pin");
function host(catalog = ids) {
  const rows = catalog.map((id, i) => ({
    id,
    name: [
      "North report",
      "Private notes",
      "South report",
      "West report",
      "Other report",
    ][i] ?? `Report ${i + 1}`,
    cwd: "/workspace",
    source: "cli",
    updatedAt: 1700000000 + i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  let pins = catalog.slice(0, -1);
  let delayed;
  const writes = [],
    peers = new Set();
  return {
    writes,
    moveBefore(id, target, sectionId) {
      pins = pins.filter((pin) => pin !== id);
      pins.splice(pins.indexOf(target), 0, id);
      for (const peer of peers)
        peer.send(JSON.stringify({
          method: "thread/section/changed", params: { threadId: id, sectionId },
        }));
    },
    holdMove() {
      return new Promise((resolve) => (delayed = resolve));
    },
    rename(id, name) {
      rows.find((row) => row.id === id).name = name;
      for (const peer of peers)
        peer.send(
          JSON.stringify({
            method: "thread/name/updated",
            params: { threadId: id, threadName: name },
          }),
        );
    },
    setup: fixture(catalog, ({ peer, id, method, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/list") {
        const kinds = params.sourceKinds ?? [];
        const ordered = params.sectionId
          ? pins.map((k) => rows.find((r) => r.id === k))
          : rows;
        const matches = ordered.filter(
          (r) => !kinds.length || kinds.includes(r.source),
        );
        const start = Number(params.cursor ?? 0),
          end = start + params.limit;
        reply({
          data: matches.slice(start, end),
          nextCursor: end < matches.length ? String(end) : null,
        });
      } else if (method === "thread/section/move") {
        writes.push(params);
        function confirm() {
          pins = pins.filter((k) => k !== params.threadId);
          if (params.sectionId) {
            const i =
              params.beforeThreadId == null
                ? pins.length
                : pins.indexOf(params.beforeThreadId);
            assert(i >= 0, "beforeThreadId is a pinned session");
            pins.splice(i, 0, params.threadId);
          }
          reply({});
          for (const ws of peers)
            ws.send(
              JSON.stringify({
                method: "thread/section/changed",
                params: {
                  threadId: params.threadId,
                  sectionId: params.sectionId,
                },
              }),
            );
        }
        if (delayed) {
          delayed(confirm);
          delayed = null;
        } else confirm();
      } else if (method === "thread/resume") {
        reply({
          thread: rows.find((r) => r.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    }),
  };
}
async function order(p, expected) {
  await p.waitForFunction((want) => {
    const seen = [
      ...document.querySelectorAll('.row-pin[aria-pressed="true"]'),
    ].map(
      (el) => el.closest("li").querySelector(".session-row").dataset.threadId,
    );
    return String(seen) === String(want);
  }, expected);
}
async function drag(
  page,
  from,
  to,
  placement,
  touch,
  finish = "drop",
  whileDragging,
) {
  const bounds = await page.waitForFunction(
    ([from, to]) => {
      const start = document.getElementById(`session-entry-${from}`)
        ?.querySelector(".row-pin")?.getBoundingClientRect();
      const target = document.getElementById(`session-entry-${to}`)
        ?.getBoundingClientRect();
      if (start?.width && start.height && target?.width && target.height)
        return { start: start.toJSON(), target: target.toJSON() };
    },
    [from, to],
  );
  const { start, target } = await bounds.jsonValue();
  await bounds.dispose();
  const x = start.x + start.width / 2,
    y = start.y + start.height / 2,
    dest =
      finish === "outside"
        ? 12
        : target.y + target.height * (placement === "before" ? 0.25 : 0.75);
  let cdp;
  async function pointer(kind, at) {
    if (touch) {
      cdp ??= await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", {
        type: kind,
        touchPoints:
          kind === "touchEnd" || kind === "touchCancel"
            ? []
            : [{ x, y: at, id: 1 }],
      });
    } else if (kind === "touchStart") {
      await page.mouse.move(x, y);
      await page.mouse.down();
    } else if (kind === "touchMove") {
      await page.mouse.move(x, at);
    } else await page.mouse.up();
  }
  try {
    await pointer("touchStart", y);
    for (let step = 1; step <= 8; step++)
      await pointer("touchMove", y + ((dest - y) * step) / 8);
    if (to !== loose && finish !== "outside") {
      assert(
        await entry(page, from).evaluate((n) =>
          n.hasAttribute("data-pin-dragging"),
        ),
      );
      await page.waitForFunction(
        ([id, placement]) =>
          document
            .querySelector(`.session-row[data-thread-id="${id}"]`)
            .closest("li").dataset.pinDrop === placement,
        [to, placement],
      );
      if (whileDragging) await whileDragging();
    }
    if (finish === "escape") await page.keyboard.press("Escape");
    await pointer(finish === "cancel" ? "touchCancel" : "touchEnd", dest);
  } finally {
    await cdp?.detach();
  }
  await page.waitForFunction(
    () => !document.querySelector("[data-pin-dragging],[data-pin-drop]"),
  );
}
async function keyboardVisibility(browser, mobile) {
  const catalog = sessionIds(41);
  const source = host(catalog);
  const p = await browser.newPage({
    viewport: { width: mobile ? 320 : 1360, height: mobile ? 680 : 760 },
    hasTouch: mobile,
    isMobile: mobile,
  });
  try {
    await source.setup(p);
    const url = mobile ? origin : `${origin}/?thread=${catalog.at(-1)}`;
    await p.goto(url + "#token=test");
    const expected = catalog.slice(0, -1);
    await order(p, expected);
    // Move into the part of the catalog that uses content-visibility.
    const id = expected[24];
    const sectionId = await p
      .locator('meta[name="codex-pinned-section"]')
      .getAttribute("content");
    for (const [step, changeFocus] of [
      [1, false],
      [-1, false],
      [1, true],
    ]) {
      await p.evaluate(
        ([id, step]) => {
          const handle = document.getElementById(`session-entry-${id}`)
            .querySelector(".row-pin");
          handle.focus();
          const pane = document.getElementById("catalog");
          const area = pane.getBoundingClientRect();
          const box = handle.getBoundingClientRect();
          pane.scrollTop += step > 0
            ? box.bottom - area.bottom + 2
            : box.top - area.top - 2;
        },
        [id, step],
      );
      const sent = source.holdMove();
      await p.keyboard.press(step > 0 ? "Alt+ArrowDown" : "Alt+ArrowUp");
      const confirm = await sent;
      const i = expected.indexOf(id);
      expected.splice(i, 1);
      expected.splice(i + step, 0, id);
      assert.deepEqual(source.writes.at(-1), {
        threadId: id,
        sectionId,
        beforeThreadId: expected[i + step + 1],
      });
      const other = p.locator(mobile ? "#query" : "#message");
      if (changeFocus) await other.focus();
      confirm();
      await order(p, expected);
      if (changeFocus) {
        assert(await other.evaluate((el) => el === document.activeElement));
      } else {
        await assert.doesNotReject(
          p.waitForFunction(
            (id) => {
              const handle = document.getElementById(`session-entry-${id}`)
                .querySelector(".row-pin");
              const pane = document.getElementById("catalog").getBoundingClientRect();
              const box = handle.getBoundingClientRect();
              return (
                handle === document.activeElement &&
                box.top >= pane.top - 1 &&
                box.bottom <= pane.bottom + 1
              );
            },
            id,
            { timeout: 5000 },
          ),
          "The confirmed keyboard move must keep the pin in view",
        );
      }
    }
    assert.equal(source.writes.length, 3);
  } finally {
    await p.close();
  }
}
async function endpoints(browser, phone) {
  const catalog = sessionIds(49),
    pins = catalog.slice(0, -1),
    source = host(catalog);
  const p = await browser.newPage({
    viewport: { width: phone ? 320 : 1280, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  p.setDefaultTimeout(5000);
  const first = pins[0],
    last = pins.at(-1),
    menu = p.locator("#row-menu");
  const actions = async (id) => {
    const trigger = phone ? entry(p, id).locator(".row-more") : row(p, id);
    await trigger.evaluate((n) => n.scrollIntoView({ block: "center" }));
    await p.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
        ),
    );
    if (phone) await trigger.tap();
    else await trigger.press("Shift+F10");
    await menu.waitFor();
  };
  const action = (name) => menu.getByRole("menuitem", { name, exact: true });
  const top = action("Move to top of Pinned"),
    bottom = action("Move to bottom of Pinned");
  const choose = (loc) => (phone ? loc.tap() : loc.press("Enter"));
  try {
    await source.setup(p);
    await p.goto(
      origin + "/" + (phone ? "" : "?thread=" + catalog.at(-1)) + "#token=test",
    );
    await order(p, pins);
    const section = await p
      .locator('meta[name="codex-pinned-section"]')
      .getAttribute("content");
    // Reserve room below the last pin so the controlled opener can stay centered.
    await p.locator("#session-list").evaluate((list) => {
      const pane = document.getElementById("catalog");
      list.style.paddingBottom = `${pane.clientHeight / 2}px`;
    });
    // The browser can finish scrolling the opener as the first menu command takes focus.
    await p.evaluate(() => {
      const catalog = document.getElementById("catalog");
      const menu = document.getElementById("row-menu");
      menu.addEventListener(
        "focusin",
        () => { catalog.scrollTop -= 14; },
        { once: true },
      );
    });
    await actions(last);
    await p.evaluate(() => new Promise((done) => {
      requestAnimationFrame(() => requestAnimationFrame(done));
    }));
    assert(await menu.isVisible(), "Opening focus should keep the pin menu visible");
    const pinIsVisible = () =>
      row(p, last).evaluate((node) => {
        const pane = document.getElementById("catalog").getBoundingClientRect();
        const opener = node.getBoundingClientRect();
        return opener.bottom > pane.top && opener.top < pane.bottom;
      });
    assert(await pinIsVisible(), "The opened pin should be visible");
    const oldRow = await row(p, last).elementHandle();
    const delta = await oldRow.evaluate((row) => {
      const pane = document.getElementById("catalog").getBoundingClientRect();
      const opener = row.getBoundingClientRect();
      return opener.top + opener.height / 2 > pane.top + pane.height / 2
        ? 13
        : -13;
    });
    const start = await scrollDuringNextRename(entry(p, last), delta);
    source.rename(last, "Renamed while open");
    await row(p, last)
      .locator(".row-title bdi")
      .getByText("Renamed while open", { exact: true })
      .waitFor();
    assert(await oldRow.evaluate((node) => node.isConnected));
    assert.notEqual(
      await p.locator("#catalog").evaluate((el) => el.scrollTop),
      start,
    );
    assert(await pinIsVisible(), "The compensation should leave the pin visible");
    assert(
      await menu.isVisible(),
      "Scroll compensation during a rename should keep the menu",
    );
    await entry(p, pins.at(-3)).evaluate((above) => {
      document.getElementById("catalog").style.overflowAnchor = "none";
      above.style.paddingBottom = "22px";
    });
    source.rename(last, "Updated monthly report");
    await row(p, last)
      .locator(".row-title bdi")
      .getByText("Updated monthly report", { exact: true })
      .waitFor();
    assert(await oldRow.evaluate((node) => node.isConnected));
    assert(await pinIsVisible(), "The growing row should leave the pin visible");
    assert(await menu.isVisible(), "A visible pin should keep its menu through layout");
    assert.equal(
      await menu.getAttribute("aria-label"),
      "Actions for Updated monthly report",
    );

    assert.equal(await bottom.count(), 0);
    await choose(top);
    await order(p, [last, ...pins.slice(0, -1)]);
    assert.deepEqual(source.writes, [
      { threadId: last, sectionId: section, beforeThreadId: first },
    ]);
    const focus = phone ? entry(p, last).locator(".row-more") : row(p, last);
    await p.waitForFunction((id) => {
      const n = document.activeElement,
        b = n.getBoundingClientRect(),
        v = document.getElementById("catalog").getBoundingClientRect();
      return (
        n.closest(".session-entry")?.id === "session-entry-" + id &&
        b.top >= v.top - 1 &&
        b.bottom <= v.bottom + 1
      );
    }, last);
    assert(await focus.evaluate((n) => n === document.activeElement));
    await actions(last);
    assert.equal(await top.count(), 0);
    await choose(bottom);
    await order(p, pins);
    assert.deepEqual(source.writes.at(-1), {
      threadId: last,
      sectionId: section,
    });
    await p.waitForFunction(() => {
      const el = document.activeElement,
        r = el.getBoundingClientRect();
      return el.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      );
    });
    await actions(pins[1]);
    assert.equal(await top.count(), 0);
    assert(await action("Move up in Pinned").isVisible());
    await p.keyboard.press("Escape");
    // The first filtered match can still have pinned sessions above and below it.
    source.rename(pins[15], "My narrow match one");
    source.rename(pins[20], "My narrow match two");
    await p.locator("#query").fill("My narrow match");
    await order(p, [pins[15], pins[20]]);
    await actions(pins[20]);
    assert(await action("Move up in Pinned").isVisible());
    assert(await top.isVisible());
    await p.keyboard.press("Escape");
    await p.locator("#query").fill("My narrow match two");
    await order(p, [pins[20]]);
    await actions(pins[20]);
    assert((await top.isVisible()) && (await bottom.isVisible()));
    assert.equal(await action("Move up in Pinned").count(), 0);
    await choose(top);
    await menu.waitFor({ state: "hidden" });
    await p.locator("#query").fill("");
    await order(p, [pins[20], ...pins.filter((id) => id !== pins[20])]);
    assert.deepEqual(source.writes.at(-1), {
      threadId: pins[20],
      sectionId: section,
      beforeThreadId: first,
    });
    await actions(pins[20]);
    const sent = source.holdMove();
    await choose(bottom);
    const confirm = await sent;
    const other = p.locator(phone ? "#query" : "#message");
    await other.focus();
    confirm();
    await order(p, [...pins.filter((id) => id !== pins[20]), pins[20]]);
    assert(await other.evaluate((n) => n === document.activeElement));
    assert.equal(source.writes.length, 4);

    const from = pins[20], destination = pins[12];
    source.rename(pins[11], "Settlement review");
    source.rename(destination, "Settlement review");
    const query = p.locator("#query");
    await query.fill("My narrow match two");
    await order(p, [from]);
    const before = action("Move before session…");
    const dialog = p.getByRole("dialog", { name: "Move before session" });
    const search = dialog.getByRole("searchbox", {
      name: "Find a pinned session",
    });
    const opener = phone ? entry(p, from).locator(".row-more") : row(p, from);
    await actions(from);
    assert.equal(
      await before.count(), 1, "A filtered pin can choose a hidden destination",
    );
    await choose(before);
    await search.fill("Settlement review");
    const matches = dialog.getByRole("button", { name: /Settlement review/ });
    assert.equal(await matches.count(), 2);
    // These names and directories coincide, so each choice identifies its session.
    for (const id of [pins[11], destination])
      assert.equal(
        await dialog.getByRole("button", {
          name: new RegExp(`Settlement review.*${id}`),
        }).count(),
        1,
      );
    if (phone) await dialog.getByRole("button", { name: "Cancel" }).tap();
    else await search.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await opener.evaluate((el) => el === document.activeElement));
    assert.equal(source.writes.length, 4);
    await actions(from);
    await choose(before);
    await search.fill("Settlement");
    const choice = (id) => dialog.getByRole("button", { name: new RegExp(id) });
    const match = choice(destination);
    const touch = phone && browser.browserType().name() === "chromium"
      ? await p.context().newCDPSession(p) : null;
    const press = async () => {
      const name = await match.locator(".pin-name").boundingBox();
      const point = {
        x: Math.floor(name.x + 6),
        y: Math.floor(name.y + name.height / 2),
      };
      if (touch) await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart", touchPoints: [point],
      });
      else {
        await p.mouse.move(point.x, point.y);
        await p.mouse.down();
      }
      return point;
    };
    const release = () => touch
      ? touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      : p.mouse.up();
    if (!phone || touch) {
      const point = await press();
      source.moveBefore(destination, pins[11], section);
      await p.waitForFunction(({ point, neighbor }) =>
        document.elementFromPoint(point.x, point.y)?.closest("button")?.dataset.destination === neighbor,
      { point, neighbor: pins[11] });
      await release();
      assert(await dialog.isVisible());
      assert.equal(source.writes.length, 4, "A different pin slid under the pointer");
      source.moveBefore(pins[11], destination, section);
      await match.locator(".pin-rank").getByText("13", { exact: true }).waitFor();
      await press();
      // Both duplicate names change, leaving the same destination under the pointer.
      source.rename(pins[11], "Settlement ledger");
      source.rename(destination, "Settlement ledger");
      await match.locator(".pin-name").getByText("Settlement ledger", { exact: true }).waitFor();
      await release();
      await touch?.detach();
    } else {
      await match.tap();
    }
    await dialog.waitFor({ state: "hidden" });
    await order(p, [from]);
    assert.equal(await query.inputValue(), "My narrow match two");
    assert(await opener.evaluate((el) => el === document.activeElement));
    await query.fill("");
    const reordered = pins.filter((id) => id !== from);
    reordered.splice(reordered.indexOf(destination), 0, from);
    await order(p, reordered);
    assert.equal(source.writes.length, 5);
    assert.deepEqual(source.writes.at(-1), {
      threadId: from,
      sectionId: section,
      beforeThreadId: destination,
    });
    if (!phone) {
      await actions(from);
      await choose(before);
      await search.fill("Settlement");
      await search.press("ArrowDown");
      await p.keyboard.press("ArrowDown");
      assert(await match.evaluate((el) => el === document.activeElement));
      source.rename(destination, "Ledger outside the search");
      await match.waitFor({ state: "detached" });
      assert(await dialog.getByRole("button", { name: "Cancel" }).evaluate((el) =>
        el === document.activeElement,
      ));
      await p.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(source.writes.length, 5);
    }
    await p.locator("#select-sessions").click();
    await (phone ? row(p, pins[1]).tap() : row(p, pins[1]).click());
    await (phone ? row(p, pins[2]).tap() : row(p, pins[2]).click());
    await (phone
      ? entry(p, pins[2]).locator(".row-more").tap()
      : entry(p, pins[2]).locator(".row-more").click());
    await menu.waitFor();
    assert.equal(await top.count(), 0);
    assert.equal(await bottom.count(), 0);
    assert.equal(await before.count(), 0);
    assert.equal(source.writes.length, 5);
  } finally {
    await p.close();
  }
}

async function verify(browser, width) {
  const mobile = width < 600,
    source = host(),
    ctx = await browser.newContext({
      viewport: { width, height: 850 },
      hasTouch: mobile,
      isMobile: mobile,
    }),
    peer = await browser.newContext({ viewport: { width: 1080, height: 850 } });
  try {
    const p = await ctx.newPage(),
      watch = await peer.newPage();
    p.setDefaultTimeout(5000);
    watch.setDefaultTimeout(5000);
    await source.setup(p);
    await source.setup(watch);
    await Promise.all([
      p.goto(origin + "/#token=test"),
      watch.goto(origin + "/#token=test"),
    ]);
    await Promise.all([order(p, [a, b, c, d]), order(watch, [a, b, c, d])]);
    const touch = mobile && browser.browserType().name() === "chromium";
    const section = await p
      .locator('meta[name="codex-pinned-section"]')
      .getAttribute("content");
    await drag(p, d, a, "before", touch, "drop", async () => {
      source.rename(d, "Updated west report");
      await entry(p, d)
        .locator(".row-title")
        .filter({ hasText: "Updated west report" })
        .waitFor();
      assert(
        await entry(p, d).evaluate((n) => n.hasAttribute("data-pin-dragging")),
      );
      assert.equal(await entry(p, a).getAttribute("data-pin-drop"), "before");
    });
    await order(p, [d, a, b, c]);
    await order(watch, [d, a, b, c]);
    assert.deepEqual(source.writes.at(-1), {
      threadId: d,
      sectionId: section,
      beforeThreadId: a,
    });
    await watch.reload();
    await order(watch, [d, a, b, c]);
    await drag(p, a, c, "after", touch);
    await order(p, [d, b, c, a]);
    assert.equal(source.writes.at(-1).threadId, a);
    assert.equal(source.writes.at(-1).beforeThreadId, undefined);
    const count = source.writes.length;
    await drag(p, c, d, "before", touch, touch ? "cancel" : "escape");
    await drag(p, d, loose, "after", touch);
    await drag(p, a, b, "before", touch, "outside");
    assert.equal(source.writes.length, count);
    assert(!new URL(p.url()).searchParams.has("thread"));
    await p.locator("#query").fill("report");
    await row(p, b).waitFor({ state: "hidden" });
    await pin(p, a).focus();
    await p.keyboard.press("Alt+ArrowUp");
    await order(p, [d, a, c]);
    await order(watch, [d, b, a, c]);
    assert.deepEqual(source.writes.at(-1), {
      threadId: a,
      sectionId: section,
      beforeThreadId: c,
    });
    const actions = entry(p, d).getByRole("button", { name: /Actions for/ });
    if (mobile) await actions.tap();
    else await actions.click();
    const menu = p.getByRole("menu", { name: /.*/ });
    const down = menu.getByRole("menuitem", {
      name: "Move down in Pinned",
      exact: true,
    });
    await down.click();
    await order(p, [a, d, c]);
    await order(watch, [b, a, d, c]);
    assert.deepEqual(source.writes.at(-1), {
      threadId: d,
      sectionId: section,
      beforeThreadId: c,
    });
    await p.locator("#query").fill("");
    await order(p, [b, a, d, c]);
    const head = p
      .locator("h2 button.group-toggle")
      .filter({ hasText: "Pinned" });
    await head.click();
    await row(p, a).waitFor({ state: "hidden" });
    await head.click();
    if (mobile) await pin(p, c).tap();
    else await pin(p, c).click();
    await order(p, [b, a, d]);
    assert.equal(source.writes.at(-1).sectionId, null);
    if (mobile) await pin(p, c).tap();
    else await pin(p, c).click();
    await order(p, [b, a, d, c]);
    await row(p, a).click();
    await p
      .getByRole("heading", { name: "North report", exact: true })
      .waitFor();
  } finally {
    await Promise.all([ctx.close(), peer.close()]);
  }
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
        : {},
    );
    try {
      for (const mobile of [false, true]) {
        await keyboardVisibility(b, mobile);
        await endpoints(b, mobile);
      }
      for (const width of [1280, 320, 390]) await verify(b, width);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
