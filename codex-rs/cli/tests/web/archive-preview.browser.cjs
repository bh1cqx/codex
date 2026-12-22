const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { chromium, expect, webkit } = require("playwright/test");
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
  const exportRequests = [];
  try {
    const nativeClipboard = browser.browserType() === chromium;
    if (nativeClipboard)
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    else
      await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => Promise.reject(new Error("Clipboard unavailable")) },
      }));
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
    await page.route(origin + "/transcript/export", (route) => { exportRequests.push(route); });
    await page.goto(`${origin}/?thread=${current.id}#token=test`);
    await page.locator("#message:enabled").fill("Keep writing here");
    const use = (n) => (phone ? n.tap() : n.press("Enter"));
    if (phone) await use(page.locator("#back"));
    const route = page.url();
    await use(page.locator("#switch-session"));
    const picker = page.locator("#navigator[open]");
    await use(picker.locator("#navigator-archive"));
    const input = picker.locator("#navigator-search"),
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
    const copyId = preview.getByRole("button", { name: "Copy turn ID", exact: true });
    const idBounds = await copyId.boundingBox();
    const actions = await copyId.locator("..").boundingBox();
    assert.equal(await copyId.textContent(), "");
    assert.equal(await copyId.locator("use").getAttribute("href"), "#copy-id");
    assert(Math.abs(actions.x + actions.width - idBounds.x - idBounds.width) <= 1);
    if (phone) assert(idBounds.width >= 44 && idBounds.height >= 44);
    await use(copyId);
    if (nativeClipboard) {
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("latest");
    } else {
      const manual = page.getByRole("dialog", { name: "Clipboard unavailable" });
      const idField = manual.getByRole("textbox", { name: "Copy this turn ID" });
      await expect(idField).toHaveValue("latest");
      assert.deepEqual(await idField.evaluate(field => [field.selectionStart, field.selectionEnd]), [0, 6]);
      await use(manual.getByRole("button", { name: "Close" }));
    }
    const exportAction = preview.getByRole("button", { name: "Export conversation", exact: true });
    const exportDialog = page.getByRole("dialog", { name: "Export conversation", exact: true });
    const turnAction = preview.getByRole("button", { name: "Export this turn", exact: true });
    const turnDialog = page.getByRole("dialog", { name: "Export turn", exact: true });
    await use(turnAction);
    await expect.poll(() => exportRequests.length).toBe(1);
    assert.deepEqual(exportRequests[0].request().postDataJSON(), { threadId: target.id, archived: true, turnId: "latest" });
    const oneTurn = "# Codex conversation\n\nArchived answer\n";
    await exportRequests[0].fulfill({ contentType: "text/markdown", headers: { "X-Codex-Export-Scope": "turn" }, body: oneTurn });
    const [turnFile] = await Promise.all([
      page.waitForEvent("download"), use(turnDialog.getByRole("button", { name: "Download Markdown" })),
    ]);
    assert.equal(turnFile.suggestedFilename(), `codex-session-${target.id}-turn-latest.md`);
    assert.equal(await readFile(await turnFile.path(), "utf8"), oneTurn);
    await expect(turnDialog).toBeHidden();
    if (!phone) await expect(turnAction).toBeFocused();
    const download = exportDialog.getByRole("button", { name: "Download Markdown" });
    const copy = exportDialog.getByRole("button", { name: "Copy Markdown" });
    async function openExport(row, lastTurns) {
      const index = exportRequests.length;
      await use(exportAction);
      await expect(exportDialog).toBeVisible();
      await expect(exportDialog.getByText(row.name, { exact: true })).toBeVisible();
      if (lastTurns) await exportDialog.getByRole("spinbutton", { name: "Latest turns" }).fill(String(lastTurns));
      await use(exportDialog.getByRole("button", { name: "Prepare Markdown" }));
      await expect.poll(() => exportRequests.length).toBe(index + 1);
      const route = exportRequests[index];
      assert.equal(route.request().method(), "POST");
      assert.equal(await route.request().headerValue("authorization"), "Bearer test");
      assert.deepEqual(route.request().postDataJSON(), { threadId: row.id, archived: true, ...(lastTurns && { lastTurns }) });
      await expect(download).toBeHidden();
      await expect(copy).toBeHidden();
      return route;
    }
    const respond = (route, body) => route.fulfill({ contentType: "text/markdown; charset=utf-8", body });
    const markdown = `# Codex conversation\n\n${earlier}\n\n### Café\n\n${prompt}\n`;
    const historyPanel = preview.getByRole("region", { name: "Saved messages" });
    const readingPosition = await historyPanel.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    if (phone) assert(readingPosition > 0);
    async function dismissWithFinder(top) {
      assert(await top.evaluate((node) => node.contains(document.activeElement)));
      await page.keyboard.press(phone ? "Meta+k" : "Control+k");
      await expect(top).toBeHidden();
      await expect(preview).toBeVisible();
      await expect(exportAction).toBeFocused();
      assert.equal(await historyPanel.evaluate((n) => n.scrollTop), readingPosition);
    }
    assert.equal(await preview.getByText(earlier, { exact: true }).count(), 0);
    await respond(await openExport(target, 2), markdown);
    await expect(download).toBeEnabled();
    const [file] = await Promise.all([page.waitForEvent("download"), use(download)]);
    assert.equal(file.suggestedFilename(), `codex-session-${target.id}-last-2.md`);
    assert.deepEqual(await readFile(await file.path()), Buffer.from(markdown));
    await expect(exportDialog).toBeHidden();
    await expect(archivedTitle).toHaveText(target.name);
    if (!phone) await expect(exportAction).toBeFocused();
    assert.equal(await historyPanel.evaluate((n) => n.scrollTop), readingPosition);
    const dismissed = await openExport(target);
    await dismissWithFinder(exportDialog);
    await respond(dismissed, "Dismissed export");
    const failed = await openExport(target);
    await failed.fulfill({ status: 503, json: { error: "Archive read interrupted." } });
    const retryIndex = exportRequests.length;
    await exportDialog.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect.poll(() => exportRequests.length).toBe(retryIndex + 1);
    await expect(exportDialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await respond(exportRequests[retryIndex], markdown);
    await expect(copy).toBeEnabled();
    await use(copy);
    if (nativeClipboard)
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
    else {
      const fallback = page.getByRole("dialog", { name: "Clipboard unavailable" });
      await expect(fallback.getByRole("textbox")).toHaveValue(markdown);
      await dismissWithFinder(fallback);
    }
    await expect(preview).toBeVisible();
    assert.equal(page.url(), route);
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
    await use(grid.getByRole("button", { name: `Preview ${archived[1].name}`, exact: true }));
    await restore.focus();
    await page.keyboard.up("Space");
    assert(await preview.isVisible());
    assert(!requests.some((q) => q.method === "thread/unarchive"));
    const restored = archived[0];
    const beforeRelease = exportRequests.length;
    await exportAction.focus();
    await page.keyboard.down("Space");
    await page.keyboard.press("Escape");
    await use(grid.getByRole("button", { name: `Preview ${restored.name}`, exact: true }));
    await exportAction.focus();
    await page.keyboard.up("Space");
    await expect(exportDialog).toBeHidden();
    await expect(exportAction).toBeFocused();
    assert.equal(exportRequests.length, beforeRelease);
    const previousExport = await openExport(restored);
    archived.shift();
    socket.send(JSON.stringify({ method: "thread/unarchived", params: { threadId: restored.id } }));
    await expect(exportDialog).toBeHidden();
    await expect(preview).toBeHidden();
    const reading = new Promise((resolve) => {
      hold = resolve;
    });
    await use(opener);
    await reading;
    const previousAccount = await openExport(target);
    await respond(previousExport, "Restored elsewhere");
    await expect(copy).toBeHidden();
    await expect(download).toBeHidden();
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await preview.waitFor({ state: "hidden" });
    await expect(exportDialog).toBeHidden();
    await respond(previousAccount, "Previous account");
    delayed();
    await picker.waitFor({ state: "hidden" });
    assert(!(await page.getByText(response, { exact: true }).isVisible()));
    const extraRequests = requests.filter(
      ({ method, params }) =>
        [target.id, restored.id].includes(params?.threadId) &&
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
