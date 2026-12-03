const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const ids = [1, 2, 3, 4, 5].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const [a, b, c, d, loose] = ids;
const row = (page, id) => page.locator(`.session-row[data-thread-id="${id}"]`);
const entry = (page, id) => row(page, id).locator("xpath=ancestor::li[1]");
const pin = (p, id) => entry(p, id).locator(".row-pin");
function host() {
  const rows = ids.map((id, i) => ({
    id,
    name: [
      "North report",
      "Private notes",
      "South report",
      "West report",
      "Other report",
    ][i],
    cwd: "/workspace",
    source: "cli",
    updatedAt: 1700000000 + i,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  }));
  let pins = [a, b, c, d];
  const writes = [],
    peers = new Set();
  return {
    writes,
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
    setup: fixture(ids, ({ peer, id, method, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "thread/list") {
        const kinds = params.sourceKinds ?? [];
        reply({
          data: (params.sectionId
            ? pins.map((k) => rows.find((r) => r.id === k))
            : rows
          ).filter((r) => !kinds.length || kinds.includes(r.source)),
          nextCursor: null,
        });
      } else if (method === "thread/section/move") {
        writes.push(params);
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
  const handle = pin(page, from),
    start = await handle.boundingBox(),
    target = await entry(page, to).boundingBox();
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
      for (const width of [1280, 320, 390]) await verify(b, width);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
