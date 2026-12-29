const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const threadId = "00000000-0000-4000-8000-000000000001";
const thread = {
  id: threadId,
  name: "Review the regional report reader and validate the last group of samples",
  cwd: "/workspace/reader/regional-report",
  path: "/fixture/history.jsonl",
  status: { type: "active" },
  model: "gpt-5.4",
  modelProvider: "openai",
  historyMode: "paginated",
  canAcceptDirectInput: true,
};
const primary = (usedPercent = 23) => ({
  usedPercent,
  windowDurationMins: 300,
  resetsAt: 1780027200,
});
const secondary = (usedPercent = 62) => ({
  usedPercent,
  windowDurationMins: 10080,
  resetsAt: 1780624800,
});
const main = {
  limitId: "codex",
  limitName: null,
  primary: primary(),
  secondary: secondary(),
};
function source(initial = main, additional = {}, initialize) {
  const buckets = { codex: initial, ...additional };
  let prefs = { colorScheme: "dark", palette: "codex" },
    unsupported = false;
  const peers = new Set(),
    updates = [],
    reads = [];
  const notify = (method, params) => {
    for (const peer of peers) peer.send(JSON.stringify({ method, params }));
  };
  return {
    updates,
    reads,
    changeAccount() {
      notify("account/updated", {});
    },
    clearConnection() {
      unsupported = true;
      for (const p of peers) p.close();
    },
    push(patch) {
      const id = patch.limitId ?? "codex";
      const updated = { ...buckets[id], ...patch };
      for (const key of ["primary", "secondary"])
        if (patch[key]) updated[key] = { ...buckets[id]?.[key], ...patch[key] };
      buckets[id] = updated;
      notify("account/rateLimits/updated", { rateLimits: patch });
    },
    setup: fixture([threadId], ({ id, method, peer, params }) => {
      if (!peers.has(peer)) {
        peers.add(peer);
        peer.onClose(() => peers.delete(peer));
      }
      const reply = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize" && initialize) reply(initialize());
      else if (method === "account/rateLimits/read") {
        reads.push(method);
        if (unsupported || !buckets.codex)
          peer.send(
            JSON.stringify({
              id,
              error: {
                code: -32000,
                message: "Usage limits unavailable for this provider",
              },
            }),
          );
        else reply({ rateLimits: buckets.codex, rateLimitsByLimitId: buckets });
      } else if (method === "web/preferences/get") reply(prefs);
      else if (method === "web/preferences/update") {
        updates.push(params);
        const previous = prefs;
        prefs = { ...prefs, ...params };
        for (const key of ["desktopHeader", "mobileHeader"])
          if (params[key]) prefs[key] = { ...previous[key], ...params[key] };
        reply(prefs);
        notify("web/preferences/changed", prefs);
      } else if (method === "thread/list")
        reply({
          data: params.sectionId || params.sourceKinds?.length ? [] : [thread],
          nextCursor: null,
        });
      else if (method === "thread/resume" || method === "thread/read")
        reply({
          thread,
          model: thread.model,
          reasoningEffort: "high",
          approvalPolicy: "on-request",
          activePermissionProfile: { id: ":read-only" },
          sandbox: { type: "readOnly", networkAccess: false },
          initialTurnsPage: {
            data: [
              {
                id: "current",
                status: "inProgress",
                startedAt: 1780023420,
                items: [
                  {
                    id: "result",
                    type: "agentMessage",
                    phase: "commentary",
                    text: "Comparing the two sample totals.",
                  },
                ],
              },
            ],
            nextCursor: null,
          },
        });
      else if (method === "web/threadContext")
        reply({
          tokenUsage: {
            last: { totalTokens: 18000 },
            total: { totalTokens: 45000 },
            modelContextWindow: 24000,
          },
        });
      else if (method === "web/permissionModes/list")
        reply({
          modes: [
            { id: ":read-only", label: "Read only", disabledReason: null },
            {
              id: ":workspace",
              label: "Ask for approval",
              disabledReason: null,
            },
          ],
        });
      else return false;
      return true;
    }),
  };
}
async function open(browser, width, kind, host) {
  const phone = width <= 760,
    ctx = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: phone,
      hasTouch: phone,
      colorScheme: "dark",
      locale: "en-US",
      timezoneId: "UTC",
      deviceScaleFactor: 1,
    }),
    page = await ctx.newPage();
  await page.clock.setFixedTime(new Date("2026-05-29T03:01:00Z"));
  await host.setup(page);
  page.setDefaultTimeout(5000);
  await page.goto(
    origin +
      "/" +
      (kind === "catalog"
        ? ""
        : `?thread=${threadId}${kind === "fixed" ? "&view=session" : ""}`) +
      "#token=test",
  );
  await (
    kind === "catalog"
      ? page.locator(".session-row").first()
      : page.getByRole("heading", { name: thread.name, exact: true })
  ).waitFor();
  return { ctx, page };
}
module.exports = { source, open };

const control = (p) => p.getByRole("button", { name: /^Codex usage/ });
async function preference(page, device, names, value, save = true) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  const dlg = page.getByRole("dialog", { name: "Preferences", exact: true }),
    section = dlg.locator("#header-preferences");
  if (!(await section.evaluate((n) => n.open)))
    await section.locator("summary").click();
  for (const name of [names].flat()) {
    await section
      .getByRole("checkbox", {
        name: `${device}: ${name}`,
        exact: true,
      })
      .setChecked(value);
  }
  await dlg
    .getByRole("button", { name: save ? "Save" : "Cancel", exact: true })
    .click();
  await dlg.waitFor({ state: "hidden" });
}
async function hasWindow(p, id, value) {
  await p
    .locator(id)
    .filter({ hasText: `${value}%` })
    .waitFor();
}
async function checkWidth(browser, width, kind) {
  const host = source(),
    { ctx, page } = await open(browser, width, kind, host);
  try {
    const btn = control(page);
    await hasWindow(page, "#usage-5h", 77);
    await hasWindow(page, "#usage-weekly", 38);
    assert.equal(await page.locator("#usage-5h strong").innerText(), "77%");
    assert.equal(await page.locator("#usage-weekly strong").innerText(), "38%");
    assert.equal(await btn.getAttribute("id"), "account-usage");
    assert.equal(host.reads.length, 1);
    const geo = await btn.evaluate((n) => {
      const r = n.getBoundingClientRect();
      return {
        x: r.x,
        right: r.right,
        w: r.width,
        h: r.height,
        overflow: document.documentElement.scrollWidth - innerWidth,
        hit: n.contains(
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
        ),
      };
    });
    assert(
      geo.x >= 0 && geo.right <= width + 1 && geo.overflow === 0 && geo.hit,
      JSON.stringify(geo),
    );
    if (kind === "session" && width <= 760) {
      const title = page.getByRole("heading", {
        name: thread.name,
        exact: true,
      });
      assert((await title.boundingBox()).width > 0);
      for (const id of ["#rename-title", "#preferences", "#switch-session"]) {
        const b = await page.locator(id).boundingBox();
        assert(b.width >= 44 && b.height >= 44, `${id} at ${width}px`);
      }
    }
    if (width < 761) await btn.tap();
    else {
      await btn.focus();
      await page.keyboard.press("Enter");
    }
    const dlg = page.getByRole("dialog", { name: "Codex usage", exact: true });
    await dlg.waitFor();
    const txt = await dlg.innerText();
    assert.match(txt, /77%/);
    assert.match(txt, /38%/);
    assert.match(txt, /reset/i);
    assert.match(txt, /4:00|04:00|4 AM/i);
    assert.match(txt, /2:00|02:00|2 AM/i);
    host.push({ limitId: "codex", primary: primary(100) });
    await dlg.getByText(/\b0%/).first().waitFor();
    await page.keyboard.press("Escape");
    await dlg.waitFor({ state: "hidden" });
    await hasWindow(page, "#usage-5h", 0);
    assert.equal(await page.locator("#usage-5h strong").innerText(), "0%");
    await hasWindow(page, "#usage-weekly", 38);
    assert.equal(await btn.evaluate((n) => n === document.activeElement), true);
  } finally {
    await ctx.close();
  }
}
async function mixedDevices(browser) {
  const host = source(),
    desktop = await open(browser, 1280, "catalog", host),
    phone = await open(browser, 320, "session", host),
    fixed = await open(browser, 320, "fixed", host);
  try {
    const d = desktop.page,
      m = phone.page,
      f = fixed.page;
    await hasWindow(d, "#usage-5h", 77);
    await hasWindow(m, "#usage-weekly", 38);
    await hasWindow(f, "#usage-weekly", 38);
    await preference(d, "Mobile", "Weekly limit", false, false);
    assert.equal(host.updates.length, 0);
    await hasWindow(m, "#usage-weekly", 38);
    await preference(d, "Mobile", "Weekly limit", false);
    assert.deepEqual(host.updates.at(-1), {
      mobileHeader: { usageWeekly: false },
    });
    for (const p of [m, f]) {
      await p.locator("#usage-weekly").waitFor({ state: "hidden" });
      await hasWindow(p, "#usage-5h", 77);
    }
    await hasWindow(d, "#usage-weekly", 38);
    await preference(m, "Desktop", "5-hour limit", false);
    assert.deepEqual(host.updates.at(-1), {
      desktopHeader: { usage5h: false },
    });
    await d.locator("#usage-5h").waitFor({ state: "hidden" });
    await hasWindow(d, "#usage-weekly", 38);
    await preference(m, "Mobile", "5-hour limit", false);
    await control(m).waitFor({ state: "hidden" });
    await control(f).waitFor({ state: "hidden" });
    await m.reload();
    await m.getByRole("heading", { name: thread.name, exact: true }).waitFor();
    assert(!(await m.locator("#account-usage").isVisible()));
    await m.setViewportSize({ width: 900, height: 844 });
    await hasWindow(m, "#usage-weekly", 38);
    assert(!(await m.locator("#usage-5h").isVisible()));
    assert.equal(host.updates.length, 3);
    const fields = [
      ["Session activity", "activity", "#session-activity"],
      ["Connection", "connection", "#connection"],
      ["Session status", "status", "#thread-status"],
      ["Working directory and worktree", "directory", "#thread-location"],
      ["Model", "model", "#session-model"],
      ["Reasoning effort", "effort", "#session-effort"],
      ["Context window", "context", "#session-context"],
      ["Permissions", "permissions", "#session-permissions"],
    ];
    await preference(
      d,
      "Desktop",
      fields.map(([name]) => name),
      false,
    );
    assert.deepEqual(host.updates.at(-1), {
      desktopHeader: Object.fromEntries(fields.map(([, key]) => [key, false])),
    });
    for (const [, , selector] of fields)
      await m.locator(selector).waitFor({ state: "hidden" });
    assert(!(await m.locator("#session-runtime").isVisible()));
    await hasWindow(m, "#usage-weekly", 38);
    assert(
      await m
        .getByRole("button", { name: "Preferences", exact: true })
        .isEnabled(),
    );
  } finally {
    await Promise.all([
      desktop.ctx.close(),
      phone.ctx.close(),
      fixed.ctx.close(),
    ]);
  }
}
async function noQuota(browser) {
  const empty = source(null),
    unsupported = await open(browser, 320, "catalog", empty);
  try {
    await unsupported.page.waitForFunction(
      () =>
        document.getElementById("connection")?.dataset.state === "connected",
    );
    assert.equal(empty.reads.length, 1);
    assert(!(await unsupported.page.locator("#account-usage").isVisible()));
  } finally {
    await unsupported.ctx.close();
  }
  const partial = source({ ...main, primary: null }),
    other = await open(browser, 390, "session", partial);
  try {
    await hasWindow(other.page, "#usage-weekly", 38);
    assert(!(await other.page.locator("#usage-5h").isVisible()));
    partial.clearConnection();
    await other.page.locator("#account-usage").waitFor({ state: "hidden" });
    assert(!(await control(other.page).isVisible()));
  } finally {
    await other.ctx.close();
  }
}
async function spendReport(browser, width) {
  const individualLimit = {
    unit: "usd", used: "12.345678900", limit: "12.35",
    remainingPercent: 31, resetsAt: 1780624800,
  };
  const host = source({ ...main, primary: null, secondary: null, individualLimit, spendControlReached: false });
  const { ctx, page } = await open(browser, width, "catalog", host);
  const button = control(page);
  const touch = width <= 760;
  const activate = async (node) => {
    if (touch) return node.tap();
    await node.focus();
    await node.press("Enter");
  };
  try {
    await page.locator("#usage-spend").waitFor();
    const badge = page.locator("#usage-spend"), live = page.locator("#spend-announcement");
    const expectLabel = async (value) => page.waitForFunction(
      (text) => document.getElementById("usage-spend").textContent === text, value,
    );
    assert.equal((await badge.innerText()).trim(), "Spend");
    assert.equal(await live.textContent(), "");
    const update = (remainingPercent, extra = {}) =>
      host.push({ individualLimit: { ...individualLimit, remainingPercent, ...extra }, spendControlReached: false });
    update(30);
    await expectLabel("Spend 70%");
    assert.equal(await live.textContent(), "Monthly spend is at 70% of the limit.");
    update(16);
    await expectLabel("Spend 84%");
    assert.equal(await live.textContent(), "Monthly spend is at 70% of the limit.");
    update(15);
    await expectLabel("Spend 85%");
    assert.equal(await live.textContent(), "Monthly spend is at 85% of the limit.");
    update(-1);
    await expectLabel("Spend >99%");
    assert.equal(await live.textContent(), "Monthly spend is at 85% of the limit.");
    update(5, { unit: "credit" });
    await expectLabel("Spend");
    assert.equal(await live.textContent(), "");
    update(0, { limit: "12.36" });
    await expectLabel("Spend >99%");
    assert.equal(await live.textContent(), "Monthly spend is at >99% of the limit.");
    if (touch) assert((await button.boundingBox()).height >= 44);
    await activate(button);
    const usage = page.getByRole("dialog", { name: "Codex usage", exact: true });
    await usage.getByText("USD 12.345678900", { exact: true }).waitFor();
    await usage.getByText("USD 12.36", { exact: true }).waitFor();
    await usage.getByText(">99%", { exact: true }).waitFor();
    assert(!(await usage.innerText()).includes("Cap reached"));
    host.push({ individualLimit: { ...individualLimit, limit: "0.00" }, spendControlReached: true });
    await usage.getByText("USD 0.00 · Cap reached", { exact: true }).waitFor();
    await expectLabel("Spend");
    assert.equal(await live.textContent(), "");
    const precise = "18446744073709551615.000000001";
    host.push({ individualLimit: { ...individualLimit, used: precise, limit: "unlimited", remainingPercent: 100 } });
    await usage.getByText("Unlimited", { exact: true }).waitFor();
    const amount = usage.getByText(`USD ${precise}`, { exact: true });
    assert(await amount.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    assert(!/100%|Cap reached/.test(await usage.innerText()));
    await activate(usage.getByRole("button", { name: "Close", exact: true }));
    await preference(page, touch ? "Mobile" : "Desktop", ["Account spend"], false);
    await page.locator("#account-usage").waitFor({ state: "hidden" });
    await activate(page.locator(`.session-row[data-thread-id="${threadId}"]`));
    const composer = page.locator("#message");
    await composer.fill("/status");
    await composer.press("Enter");
    const report = page.getByRole("dialog", { name: "Session status", exact: true });
    await report.getByText(`USD ${precise}`, { exact: true }).waitFor();
    await report.getByText("Unlimited", { exact: true }).waitFor();
  } finally {
    await ctx.close();
  }
}
async function scopedHeader(browser, width) {
  const ids = [threadId, "00000000-0000-4000-8000-000000000002"];
  const topics = ids.map((id, i) => ({ ...thread, id, name: `Provider ${i + 1}`, modelProvider: i ? "gateway" : "openai" }));
  const reads = [];
  let socket;
  const host = {
    setup: fixture(ids, ({ peer, id, method, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.175.0" });
      else if (method === "account/rateLimits/read") {
        reads.push({ threadId: params?.threadId, send, unavailable() {
          peer.send(JSON.stringify({ id, error: { code: -32600, data: { reason: "usageUnavailable" } } }));
        } });
      } else if (method === "thread/list") send({ data: params.archived || params.sectionId || params.sourceKinds?.length ? [] : topics, nextCursor: null });
      else if (method === "thread/read" || method === "thread/resume") {
        send({ thread: topics.find((s) => s.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else return false;
      return true;
    }),
  };
  const { ctx, page } = await open(browser, width, "catalog", host);
  const hidden = () => page.locator("#account-usage").waitFor({ state: "hidden" });
  const read = async (count, owner) => {
    await page.waitForFunction(() => document.getElementById("connection").dataset.state === "connected");
    for (let i = 0; i < 100 && reads.length < count; i++) await page.waitForTimeout(10);
    assert.equal(reads.length, count);
    assert.equal(reads.at(-1).threadId, owner);
    return reads.at(-1);
  };
  const notify = (method, params) => socket.send(JSON.stringify({ method, params }));
  try {
    const catalog = await read(1, undefined);
    await page.locator(`.session-row[data-thread-id="${ids[1]}"]`).click();
    const first = await read(2, ids[1]);
    const individualLimit = { unit: "usd", used: "18.00", limit: "20", remainingPercent: 10, resetsAt: 1780624800 };
    catalog.send({ rateLimits: { ...main, individualLimit } });
    await hidden();
    assert.equal(await page.locator("#spend-announcement").textContent(), "");
    first.send({ rateLimits: { limitId: "gateway", primary: null, secondary: secondary(35), individualLimit } });
    await hasWindow(page, "#usage-weekly", 65);
    assert.equal(await page.locator("#spend-announcement").textContent(), "Monthly spend is at 90% of the limit.");
    assert(await page.locator("#usage-5h").isHidden());
    notify("thread/settings/updated", { threadId: ids[1], threadSettings: { modelProvider: "metered" } });
    const replacement = await read(3, ids[1]);
    await hidden();
    assert.equal(await page.locator("#spend-announcement").textContent(), "");
    notify("account/rateLimits/updated", { rateLimits: main });
    replacement.send({ rateLimits: { limitId: "metered", primary: primary(91) } });
    await hasWindow(page, "#usage-5h", 9);
    assert(await page.locator("#usage-weekly").isHidden());
    notify("thread/settings/updated", { threadId: ids[1], threadSettings: { modelProvider: "fixture-unavailable" } });
    (await read(4, ids[1])).unavailable();
    notify("account/rateLimits/updated", { rateLimits: main });
    await hidden();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.deepEqual(reads.map((r) => r.threadId), [undefined, ids[1], ids[1], ids[1]]);
  } finally {
    await ctx.close();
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
      for (const [w, kind] of [
        [1280, "catalog"],
        [1280, "session"],
        [320, "catalog"],
        [320, "session"],
        [390, "fixed"],
      ])
        await checkWidth(b, w, kind);
      await mixedDevices(b);
      await noQuota(b);
      for (const width of [320, 1280]) {
        await scopedHeader(b, width);
        await spendReport(b, width);
      }
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
