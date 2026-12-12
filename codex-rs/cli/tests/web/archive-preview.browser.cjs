const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const make = (i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Report ${i}`,
    cwd: "/team/reports",
    source: "cli",
    createdAt: 1700000000 - i,
    updatedAt: 1700000000 - i,
    status: { type: "idle" },
  });
  const current = make(0),
    archived = Array.from({ length: 12 }, (_, i) => make(i + 1)),
    target = archived.at(-1),
    legacy = { ...make(13), source: "unknown" };
  const prompt = "Why did the report change?";
  const response = "<b>Sunday</b> covered both " + "group-".repeat(100);
  const earlier = "Before the accounts merged.";
  const user = (text) => ({
    id: "user",
    type: "userMessage",
    content: [{ type: "text", text }],
  });
  const turn = (id, items) => ({
    id,
    items,
    itemsView: "full",
    status: "completed",
    startedAt: target.createdAt,
  });
  const history = new Map([
    [
      null,
      {
        data: [
          turn("latest", [
            user(prompt),
            { id: "reply", type: "agentMessage", text: response },
          ]),
        ],
        nextCursor: "opaque-old",
      },
    ],
    [
      "opaque-old",
      {
        data: [
          turn("tools", [
            { id: "tool", type: "commandExecution", command: "internal step" },
          ]),
        ],
        nextCursor: "opaque-first",
      },
    ],
    [
      "opaque-first",
      { data: [turn("first", [user(earlier)])], nextCursor: null },
    ],
  ]);
  let socket,
    hold,
    delayed,
    fail = true;
  const preferences = {
    palette: "aurora",
    colorScheme: "dark",
    mobileFontSizes: { other: 24 },
    sessionColors: { [target.id]: "amber" },
  };
  const requests = [];
  try {
    await fixture([current.id], ({ peer, method, id, params }) => {
      socket = peer;
      requests.push({ method, params });
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get") send(preferences);
      else if (method === "thread/list" && params.archived) {
        assert(params.currentAccountOnly && params.useStateDbOnly);
        const data = [...archived, legacy].filter(
          (t) =>
            !params.includedThreadIds ||
            params.includedThreadIds.includes(t.id),
        );
        send({ data: data.slice(0, params.limit), nextCursor: null });
      } else if (
        method === "thread/turns/list" &&
        params.threadId === target.id
      ) {
        assert.equal(params.itemsView, "full");
        assert.equal(params.sortDirection, "desc");
        const cursor = params.cursor ?? null;
        if (hold) {
          delayed = () => send(history.get(cursor));
          hold();
        } else if (cursor === "opaque-old" && fail) {
          fail = false;
          peer.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: "Earlier turns unavailable" },
            }),
          );
        } else send(history.get(cursor));
      } else return false;
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${current.id}#token=test`);
    await page.locator("#message:enabled").fill("Keep writing here");
    const use = (n) => (phone ? n.tap() : n.press("Enter"));
    if (phone) await use(page.locator("#back"));
    const route = page.url();
    await use(page.locator("#switch-session"));
    const picker = page.locator("#navigator[open]");
    await use(picker.locator("#navigator-archive"));
    const input = picker.getByRole("combobox"),
      sort = picker.locator("#navigator-sort");
    await use(sort);
    await input.fill("Report");
    const grid = picker.getByRole("grid");
    await picker.locator("strong").filter({ hasText: target.name }).waitFor();
    const opener = grid.getByRole("button", {
      name: `Preview ${target.name}`,
      exact: true,
    });
    assert(
      await opener.isVisible(),
      "Archived results should offer a read-only Preview",
    );
    await grid
      .getByRole("gridcell", { name: /^Restore and open Report 13,/ })
      .waitFor();
    assert(
      await grid
        .getByRole("button", { name: `Preview ${legacy.name}`, exact: true })
        .isHidden(),
    );
    const selected = grid.getByRole("gridcell", { selected: true });
    for (let i = 1; i < archived.length; i++) await input.press("ArrowDown");
    await selected.filter({ hasText: target.id }).waitFor();
    if (!phone) {
      await input.press("Tab");
      if (await sort.evaluate((n) => n === document.activeElement))
        await page.keyboard.press("Tab");
      assert(await opener.evaluate((n) => n === document.activeElement));
    } else await opener.scrollIntoViewIfNeeded();
    const scroll = await grid.evaluate((n) => n.scrollTop);
    assert(scroll > 0);
    await use(opener);
    const preview = page.getByRole("dialog", {
      name: "Archived session preview",
      exact: true,
    });
    const archivedTitle = preview.getByRole("heading", { level: 2 });
    await archivedTitle.getByRole("img", { name: "Session color: amber" }).waitFor();
    assert.match(await selected.getAttribute("aria-description"), /Session color: amber/);
    delete preferences.sessionColors[target.id];
    socket.send(JSON.stringify({ method: "web/preferences/changed", params: preferences }));
    await archivedTitle.getByRole("img").waitFor({ state: "hidden" });
    assert.equal(await selected.locator(".session-color-swatch").count(), 0);
    await preview.getByText(response, { exact: true }).waitFor();
    await preview.getByText(prompt, { exact: true }).waitFor();
    if (browser.browserType() === chromium) {
      const cdp = await page.context().newCDPSession(page);
      const instant = new Date(target.createdAt * 1000).toISOString();
      const methods = requests.length;
      for (const timezoneId of ["America/Los_Angeles", "Asia/Tokyo"]) {
        await cdp.send("Emulation.setTimezoneOverride", { timezoneId });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction((at) => {
          const expected = new Intl.DateTimeFormat(undefined, {
            dateStyle: "medium",
            timeStyle: "medium",
          }).format(new Date(at));
          const turn = document.querySelector("#archive-preview-history time");
          const row = document.querySelector(
            "#navigator-list .archive-option[aria-selected=true]",
          );
          return (
            turn?.dateTime === at &&
            turn.textContent === expected &&
            row?.querySelector("time")?.textContent === expected &&
            row.getAttribute("aria-label").includes(`Created ${expected}`)
          );
        }, instant);
      }
      assert.deepEqual(
        requests.slice(methods).filter(
          ({ method, params }) =>
            method === "thread/turns/list" ||
            (method === "thread/list" && params.archived),
        ),
        [],
        "Refreshing local dates keeps the loaded preview",
      );
    }
    for (const [text, speaker] of [
      [prompt, /^(You|User)$/],
      [response, /^Codex$/],
    ]) {
      const message = preview.getByRole("article").filter({ hasText: text });
      assert(await message.getByText(speaker).isVisible());
    }
    assert.equal(
      await preview.locator("b").filter({ hasText: "Sunday" }).count(),
      0,
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      page.viewportSize().width,
    );
    const more = preview.getByRole("button", { name: "Load older turns" });
    await use(more);
    await use(preview.getByRole("button", { name: /retry/i }));
    if (!(await preview.getByText(earlier, { exact: true }).count())) {
      await more.waitFor();
      await use(more);
    }
    await preview.getByText(earlier, { exact: true }).waitFor();
    const transcript = await preview.innerText();
    assert(transcript.indexOf(prompt) < transcript.indexOf(response));
    assert(!transcript.includes("internal step"));
    assert(await more.isHidden());
    assert.deepEqual(
      requests
        .filter(
          (q) =>
            q.method === "thread/turns/list" && q.params.threadId === target.id,
        )
        .map((q) => q.params.cursor ?? null),
      [null, "opaque-old", "opaque-old", "opaque-first"],
    );
    const restore = preview.getByRole("button", { name: "Restore and open", exact: true });
    await restore.focus();
    await page.keyboard.down("Space");
    if (phone) await use(preview.getByRole("button", { name: /close/i }));
    else await page.keyboard.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert.equal(await input.inputValue(), "Report");
    assert.match(await sort.innerText(), /Created/);
    assert((await selected.innerText()).includes(target.id));
    assert(await opener.evaluate((n) => n === document.activeElement));
    assert(Math.abs((await grid.evaluate((n) => n.scrollTop)) - scroll) <= 1);
    assert.equal(page.url(), route);
    assert.equal(
      await page.evaluate(
        (id) => sessionStorage.getItem(`codex-draft:${id}`),
        current.id,
      ),
      "Keep writing here",
    );
    await use(grid.getByRole("button", { name: `Preview ${archived[0].name}`, exact: true }));
    await restore.focus();
    await page.keyboard.up("Space");
    assert(await preview.isVisible());
    assert(!requests.some((q) => q.method === "thread/unarchive"));
    await page.keyboard.press("Escape");
    const reading = new Promise((resolve) => {
      hold = resolve;
    });
    await use(opener);
    await reading;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await preview.waitFor({ state: "hidden" });
    delayed();
    await picker.waitFor({ state: "hidden" });
    assert(!(await page.getByText(response, { exact: true }).isVisible()));
    const extraRequests = requests.filter(
      ({ method, params }) =>
        params?.threadId === target.id &&
        [
          "thread/read",
          "thread/unarchive",
          "thread/resume",
          "thread/readState/update",
          "web/catalog/readState/update",
          "turn/start",
        ].includes(method),
    );
    assert.deepEqual(extraRequests, []);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) await verify(browser, phone);
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
