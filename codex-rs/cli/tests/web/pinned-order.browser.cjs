const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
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
      for (const mobile of [false, true]) await keyboardVisibility(b, mobile);
      for (const width of [1280, 320, 390]) await verify(b, width);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
