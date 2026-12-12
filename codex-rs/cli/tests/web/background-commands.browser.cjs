const assert = require("node:assert/strict");
const { once, EventEmitter } = require("node:events");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { backend } = require("./side-conversations.browser.cjs");

const first = "00000000-0000-4000-8000-000000000071";
const second = "00000000-0000-4000-8000-000000000072";
const listMethod = "thread/backgroundTerminals/list";
const command = (id, text) => ({
  itemId: `command-${id}`,
  processId: String(id),
  command: text,
  cwd: "/workspace/drawings",
  osPid: null,
  cpuPercent: null,
  rssKb: null,
});
const one = {
  ...command(7312, "node scripts/draw.js"),
  osPid: 4192,
  cpuPercent: 0,
  rssKb: 2048,
};
const two = command(
  8621,
  "node scripts/check.js --output reports/generated/weekly-summary.json",
);
const finished = command(9042, "node scripts/export.js");
const late = command(9560, "node scripts/old-session.js");

async function check(browser, width, capture = async () => {}) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: phone ? 800 : 900 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const requests = [],
    calls = [],
    errors = [];
  const received = new EventEmitter();
  let socket;
  try {
    await fixture([first, second], ({ id, method, params, peer }) => {
      socket = peer;
      calls.push(method);
      if (method !== listMethod) return false;
      requests.push({
        params,
        reply: (data, nextCursor = null) =>
          peer.send(JSON.stringify({ id, result: { data, nextCursor } })),
        fail: (code, message) =>
          peer.send(JSON.stringify({ id, error: { code, message } })),
      });
      received.emit("request");
      return true;
    })(page);
    page.on("pageerror", (e) => errors.push(e.message));
    const pending = async (index, owner = first, cursor = null) => {
      if (!requests[index])
        await once(received, "request", { signal: AbortSignal.timeout(4000) });
      assert.equal(requests.length, index + 1);
      const request = requests[index];
      assert.equal(request.params.threadId, owner);
      assert.equal(request.params.cursor ?? null, cursor);
      assert.equal(request.params.limit, 25);
      return request;
    };
    const activate = (loc) => (phone ? loc.tap() : loc.click());
    const frame = () =>
      page.evaluate(
        () =>
          new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          ),
      );
    const row = (id) => page.locator(`.session-row[data-thread-id="${id}"]`);
    const actions = page.locator("#thread-actions"),
      field = page.locator("#message");
    const dialog = page.getByRole("dialog", {
      name: "Background commands",
      exact: true,
    });
    const fromMenu = async () => {
      await activate(actions);
      await activate(
        page
          .locator("#thread-actions-menu")
          .getByRole("menuitem", { name: "Background commands", exact: true }),
      );
      await dialog.waitFor();
    };
    const refresh = dialog.getByRole("button", {
      name: "Refresh",
      exact: true,
    });
    const more = dialog.getByRole("button", { name: /^(load|show) more/i });
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    const notify = (owner, item) =>
      socket.send(
        JSON.stringify({
          method: "item/completed",
          params: {
            threadId: owner,
            turnId: "drawing-turn",
            item: {
              id: item.itemId,
              type: "commandExecution",
              command: item.command,
              cwd: item.cwd,
              processId: item.processId,
              status: "completed",
              commandActions: [],
              aggregatedOutput: "",
              exitCode: 0,
              durationMs: 1000,
            },
          },
        }),
      );
    await page.goto(origin + "/#token=test");
    await row(first).waitFor();
    await activate(row(first));
    await page
      .locator("#conversation-title")
      .getByText("Fixture 0", { exact: true })
      .waitFor();
    await frame();
    assert.equal(requests.length, 0);
    await fromMenu();
    await dialog.getByText(/loading/i).waitFor();
    const initial = await pending(0);
    notify(first, finished);
    initial.reply([finished, one], "next-commands");
    await dialog.getByText(one.command, { exact: true }).waitFor();
    assert(
      await dialog.getByText(finished.command, { exact: true }).isHidden(),
    );
    const details = await dialog.innerText();
    for (const value of [one.cwd, one.processId, String(one.osPid)])
      assert(details.includes(value), `Missing command detail ${value}`);
    assert(
      /0(?:\.0+)?\s*%/.test(details),
      "Display a reported zero CPU percentage",
    );
    assert(
      /(?:2\s*MiB|2,?048\s*KiB)/i.test(details),
      "Display the reported memory",
    );
    assert(!/\b(?:null|undefined|NaN)\b/.test(details));
    await more.waitFor();
    await frame();
    assert.equal(requests.length, 1);
    if (phone) await more.tap();
    else await more.press("Enter");
    (await pending(1, first, "next-commands")).reply([two]);
    await dialog.getByText(two.command, { exact: true }).waitFor();
    assert(await dialog.getByText(one.command, { exact: true }).isVisible());
    assert(await more.isHidden());
    if (!phone)
      assert(await refresh.evaluate((n) => n === document.activeElement));
    await capture(page, dialog, width);
    notify(second, one);
    await frame();
    assert(await dialog.getByText(one.command, { exact: true }).isVisible());
    notify(first, one);
    await dialog
      .getByText(one.command, { exact: true })
      .waitFor({ state: "hidden" });
    assert(await dialog.getByText(two.command, { exact: true }).isVisible());
    await activate(refresh);
    (await pending(2)).reply([]);
    await dialog.getByText(/no (?:running )?background commands/i).waitFor();
    // Deliver the previous close event after the shared dialog has reopened.
    await page.evaluate(() => {
      const modal = document.getElementById("dialog");
      modal.addEventListener(
        "close",
        (event) => event.stopImmediatePropagation(),
        { capture: true, once: true },
      );
    });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    if (!phone)
      assert(await actions.evaluate((n) => n === document.activeElement));
    await field.fill("/ps");
    await field.press("Control+Enter");
    await dialog.waitFor();
    const reopened = await pending(3);
    await dialog.evaluate((n) => n.dispatchEvent(new Event("close")));
    reopened.reply([one]);
    await dialog.getByText(one.command, { exact: true }).waitFor();
    notify(first, one);
    await dialog.getByText(/no (?:running )?background commands/i).waitFor();
    await activate(refresh);
    const old = await pending(4);
    await activate(close);
    await dialog.waitFor({ state: "hidden" });
    await activate(page.locator("#back"));
    await activate(row(second));
    await page
      .locator("#conversation-title")
      .getByText("Fixture 1", { exact: true })
      .waitFor();
    await fromMenu();
    (await pending(5, second)).fail(-32000, "Temporarily unavailable");
    await activate(dialog.getByRole("button", { name: "Retry", exact: true }));
    (await pending(6, second)).reply([two]);
    await dialog.getByText(two.command, { exact: true }).waitFor();
    old.reply([late], "old-cursor");
    await frame();
    assert(await dialog.getByText(late.command, { exact: true }).isHidden());
    assert(await dialog.getByText(two.command, { exact: true }).isVisible());
    assert(await more.isHidden());
    await activate(refresh);
    (await pending(7, second)).fail(-32601, "Method not found");
    await dialog
      .getByText(/does not support|doesn’t support|unavailable|not supported/i)
      .waitFor();
    await activate(close);
    await dialog.waitFor({ state: "hidden" });
    notify(second, two);
    await frame();
    assert.equal(requests.length, 8);
    assert.deepEqual(
      calls.filter(
        (m) =>
          m === "turn/start" ||
          m === "thread/backgroundTerminals/clean" ||
          m === "thread/backgroundTerminals/terminate",
      ),
      [],
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
async function savedSideWindow(browser) {
  const main = "00000000-0000-4000-8000-000000000001";
  const host = backend(),
    [child] = host.savedIds;
  const page = await browser.newPage();
  try {
    const owners = [];
    await fixture([main], (request) => {
      if (request.method !== listMethod) return host.handle(request);
      owners.push(request.params.threadId);
      request.peer.send(
        JSON.stringify({
          id: request.id,
          result: { data: [two], nextCursor: null },
        }),
      );
      return true;
    })(page);
    await page.goto(
      `${origin}/?view=session&thread=${main}&side=${child}#token=test`,
    );
    await page
      .locator("#messages")
      .getByText("Saved side response", { exact: true })
      .waitFor();
    assert.deepEqual(owners, []);
    await page.locator("#thread-actions").click();
    await page
      .getByRole("menuitem", { name: "Background commands", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Background commands",
      exact: true,
    });
    await dialog.getByText(two.command, { exact: true }).waitFor();
    assert.deepEqual(owners, [child]);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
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
      for (const width of [1360, 320]) await check(browser, width);
      await savedSideWindow(browser);
    } finally {
      await browser.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { check, savedSideWindow };
