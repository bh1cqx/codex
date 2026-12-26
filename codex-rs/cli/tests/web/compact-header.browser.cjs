const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const id = "00000000-0000-4000-8000-000000000001";
const title =
  "Investigate mismatched cache entries in the regional report and verify the updated reader";
const model = "gpt-5.4-long-context-preview",
  cwd = "/workspace/reports/ingestion/fixtures/regional-cache";
const usage = {
  last: { totalTokens: 18000 },
  total: { totalTokens: 34490 },
  modelContextWindow: 24000,
};
const modes = [
  { id: ":read-only", label: "Read only", disabledReason: null },
  { id: ":workspace", label: "Ask for approval", disabledReason: null },
];
const headerThread = {
  id,
  name: title,
  cwd,
  model,
  path: "/fixture/session.jsonl",
  status: { type: "active", activeFlags: [] },
  historyMode: "paginated",
  canAcceptDirectInput: true,
};
const items = [
  {
    id: "prompt",
    type: "userMessage",
    content: [
      {
        type: "text",
        text: "Review the cache reader and its test coverage before the next batch.",
      },
    ],
  },
  ...["source", "coverage", "fixtures"].map((name, n) => ({
    id: `child-${n}`,
    type: "subAgentActivity",
    kind: n < 2 ? "completed" : "started",
    agentThreadId: `00000000-0000-4000-8000-${String(10 + n).padStart(12, "0")}`,
    agentPath: `/root/${name}`,
    completedAtMs: 100 + n,
  })),
  {
    id: "update",
    type: "agentMessage",
    phase: "commentary",
    text: "The source and coverage checks are in. I’m waiting on the fixture comparison.",
  },
];
function serve(page, otherFont) {
  return fixture([id], ({ peer, method, id: seq, params }) => {
    let result;
    if (method === "web/preferences/get")
      result = {
        colorScheme: "dark",
        palette: "codex",
        desktopActivityGroups: "collapsed",
        mobileActivityGroups: "collapsed",
        ...(otherFont && { mobileFontSizes: { other: otherFont } }),
      };
    else if (method === "thread/list")
      result = {
        data:
          params.sectionId || params.sourceKinds?.length ? [] : [headerThread],
        nextCursor: null,
      };
    else if (method === "thread/resume" || method === "thread/read")
      result = {
        thread: headerThread,
        model,
        reasoningEffort: "xhigh",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        activePermissionProfile: { id: ":workspace" },
        sandbox: {
          type: "workspaceWrite",
          writableRoots: [cwd],
          networkAccess: false,
        },
        initialTurnsPage: {
          data: [
            { id: "live", startedAt: 1780023420, status: "inProgress", items },
          ],
          nextCursor: null,
        },
      };
    else if (method === "web/threadContext") result = { tokenUsage: usage };
    else if (method === "web/permissionModes/list") result = { modes };
    else return false;
    peer.send(JSON.stringify({ id: seq, result }));
    return true;
  })(page);
}
async function openHeader(browser, width, fixed = false, otherFont) {
  const phone = width < 700;
  const ctx = await browser.newContext({
    viewport: { width, height: 844 },
    isMobile: phone,
    hasTouch: phone,
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(new Date("2026-05-29T03:01:00Z"));
  await serve(page, otherFont);
  await page.goto(
    `${origin}/?thread=${id}${fixed ? "&view=session" : ""}#token=test`,
  );
  await page.getByText("2 of 3 agents completed", { exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      document
        .getElementById("session-context")
        .textContent.includes("50% left") &&
      !document.getElementById("session-permissions").disabled,
  );
  await page
    .locator("#turn-state-label")
    .getByText("Working", { exact: true })
    .waitFor();
  return { ctx, page };
}
async function layout(page) {
  return page.evaluate(() => {
    const box = (s) => {
      const r = document.querySelector(s).getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    };
    return {
      app: box(".appbar"),
      nav: box(".conversation-nav"),
      title: box(".conversation-title-row"),
      meta: box(".session-info"),
      children: box("#child-agents"),
      heading: box(".conversation-heading"),
      history: box("#history"),
    };
  });
}
async function verifyWorkingFont(browser, width, px) {
  const {ctx, page} = await openHeader(browser, width, false, px);
  try {
    for (const dir of ["ltr", "rtl"]) {
      const layout = await page.evaluate((direction) => {
        document.documentElement.dir = direction;
        const bounds = (node) => node.getBoundingClientRect().toJSON();
        const ids = ["back", "find-prompt", "show-diff", "side-conversations", "session-details-toggle", "thread-actions"];
        const buttons = ids.map((id) => {
          const node = document.getElementById(id), box = bounds(node);
          const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return {id, box, hit: target?.closest("button") === node};
        });
        const badge = document.querySelector('#thread-status .pill[data-status="working"]');
        const text = new Range();
        text.selectNodeContents(badge);
        return {
          width: document.documentElement.scrollWidth, buttons, badge: bounds(badge),
          text: text.getBoundingClientRect().toJSON(), label: badge.textContent,
          font: getComputedStyle(badge).fontSize,
        };
      }, dir);
      assert.equal(layout.width, width, `Horizontal overflow at ${width}px, ${px}px, ${dir}`);
      assert.equal(layout.label, "Working");
      assert.equal(layout.font, `${px}px`);
      assert(layout.text.left >= layout.badge.left - 1 && layout.text.right <= layout.badge.right + 1);
      assert(layout.badge.left >= -1 && layout.badge.right <= width + 1);
      for (const {id, box, hit} of layout.buttons) {
        assert(box.width >= 44 && box.height >= 44 && hit, id);
        assert(box.left >= -1 && box.right <= width + 1, id);
        assert(box.right <= layout.badge.left + 1 || box.left >= layout.badge.right - 1 ||
          box.bottom <= layout.badge.top + 1 || box.top >= layout.badge.bottom - 1,
          `Working overlaps ${id} at ${width}px, ${px}px, ${dir}`);
      }
    }
  } finally {
    await ctx.close();
  }
}

async function verify(browser, width, fixed = false) {
  const { ctx, page } = await openHeader(browser, width, fixed),
    phone = width !== 1280;
  try {
    const toggle = page.getByRole("button", {
        name: "Session details",
        exact: true,
      }),
      info = page.locator(".session-info"),
      first = await layout(page);
    const heading = page.getByRole("heading", { name: title, exact: true });
    await heading.waitFor();
    const act = (n) => (phone ? n.tap() : n.click());
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
      0,
    );
    if (phone) {
      assert(
        first.history.top <= 160,
        `History starts ${first.history.top}px down on ${width}px`,
      );
      const titleBox = await heading.boundingBox();
      assert(
        titleBox.y >= first.app.top &&
          titleBox.y + titleBox.height <= first.app.bottom + 1,
        "The title fits in the top app bar",
      );
      assert.equal(await toggle.getAttribute("id"), "session-details-toggle");
      assert.equal(await toggle.getAttribute("aria-controls"), "session-info");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await page.locator("#session-runtime").isVisible(), false);
      const badge = page.locator("#thread-status .pill");
      assert.equal(await badge.innerText(), "Working");
      assert(
        await badge.evaluate((n) => {
          const text = new Range();
          text.selectNodeContents(n);
          const bounds = n.getBoundingClientRect();
          const actions = document.getElementById("thread-actions").getBoundingClientRect();
          return (
            text.getBoundingClientRect().right <= n.parentElement.getBoundingClientRect().right + 1 &&
            bounds.top >= actions.top - 1 && bounds.bottom <= actions.bottom + 1
          );
        }),
        "The full working status fits beside the toolbar buttons",
      );
      await act(toggle);
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      const panelId = await toggle.getAttribute("aria-controls");
      assert(await page.locator(`#${panelId}`).isVisible());
      await page
        .locator(`#${panelId}`)
        .getByText(title, { exact: true })
        .waitFor();
    } else {
      assert(!(await toggle.isVisible()));
      assert(first.meta.height > 0);
      assert(
        first.title.top >= first.app.bottom &&
          first.title.bottom <= first.meta.top + 1,
      );
    }
    await info.getByText(cwd, { exact: true }).waitFor();
    const runtime = page.locator("#session-runtime"),
      permissions = page.getByRole("combobox", { name: "Session permissions" });
    await runtime.getByText(model, { exact: true }).waitFor();
    assert.match(await runtime.innerText(), /xhigh effort/);
    assert.match(await runtime.innerText(), /Context 50% left/);
    assert(await permissions.isEnabled());
    assert.equal(await permissions.inputValue(), ":workspace");
    if (phone) {
      for (const control of [runtime, permissions]) {
        const { width, height } = await control.boundingBox();
        assert(
          width >= 44 && height >= 44,
          "Expanded controls remain easy to tap",
        );
      }
    }
    await act(runtime);
    const dialog = page.getByRole("dialog", { name: "Session status" });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /18,000/);
    await page.keyboard.press("Escape");
    if (phone) {
      await toggle.focus();
      await page.keyboard.press("Enter");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert(!(await info.isVisible()));
    }
    const child = page.locator("#child-agents-summary");
    await act(child);
    await page.locator("#child-agent-list li").first().waitFor();
    assert.equal(await page.locator("#child-agent-list li").count(), 3);
    await act(child);
    const pencil = page.getByRole("button", {
      name: "Rename session",
      exact: true,
    });
    await act(pencil);
    await page.getByRole("dialog", { name: "Rename session" }).waitFor();
    await page.keyboard.press("Escape");
    await act(
      page.getByRole("button", { name: "Session actions", exact: true }),
    );
    await page.getByRole("menuitem", { name: "Rename", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    if (phone && !fixed) {
      for (const name of [
        "Switch sessions",
        "Preferences",
        "Search this conversation",
        "Full diff",
      ]) {
        await act(page.getByRole("button", { name, exact: true }));
        await page.locator("dialog[open]").waitFor();
        await page.keyboard.press("Escape");
      }
      await act(
        page.getByRole("button", { name: "Side conversations", exact: true }),
      );
      await page.locator("#side-chooser").waitFor();
      await act(page.getByRole("button", { name: "Close side conversations" }));
      const targets = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            ".appbar button, #conversation header button, #child-agents-summary",
          ),
        ]
          .filter((n) => n.checkVisibility())
          .map((n) => {
            const r = n.getBoundingClientRect();
            return [n.id, r.x, r.y, r.width, r.height, innerWidth, r.right];
          }),
      );
      for (const [name, x, y, w, h, viewport, right] of targets)
        assert(
          w >= 44 && h >= 44 && x >= 0 && y >= 0 && right <= viewport + 1,
          `${name} touch target ${w}×${h} at ${x},${y} in ${viewport}px`,
        );
      if (width === 390) {
        await page.setViewportSize({ width: 761, height: 844 });
        await runtime.waitFor();
        assert(!(await toggle.isVisible()));
        await page.setViewportSize({ width: 760, height: 844 });
        await toggle.waitFor();
        assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      }
    }
    if (fixed) {
      assert(
        !(await page
          .getByRole("button", { name: "Switch sessions", exact: true })
          .isVisible()),
      );
      return;
    }
    await act(page.getByRole("button", { name: "Sessions", exact: true }));
    await page
      .getByRole("heading", { name: "Sessions", exact: true })
      .waitFor();
    assert(
      await page
        .getByRole("button", { name: "Preferences", exact: true })
        .isVisible(),
    );
  } finally {
    await ctx.close();
  }
}
async function catalogHeader(browser) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 800 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    let socket, offline = false;
    await fixture([id], ({ peer, method }) => {
      if (offline && method === "initialize") {
        peer.close({ code: 1001, reason: "Test disconnected" });
        return true;
      }
      socket = peer;
      return false;
    })(page);
    await page.goto(`${origin}/#token=test`);
    const connection = page.locator("#connection");
    await page.locator('#connection[data-state="connected"]').waitFor();
    const readable = (n) =>
      n.clientWidth > 0 && n.scrollWidth <= n.clientWidth + 1;
    const label = page.locator("#connection-label");
    assert(
      await label.evaluate(readable),
      "Connected fits at the default text size",
    );
    const installationName = "Workshop for regional reporting";
    socket.send(
      JSON.stringify({
        method: "web/preferences/changed",
        params: {
          colorScheme: "system",
          palette: "github",
          installationName,
          mobileFontSizes: { other: 24 },
        },
      }),
    );
    const brand = page
      .locator("#brand-title")
      .filter({ hasText: installationName });
    await brand.waitFor();
    await page.waitForFunction(
      () =>
        getComputedStyle(document.getElementById("connection-label")).fontSize === "24px",
    );
    const search = page.locator("#switch-session");
    const preferences = page.locator("#preferences");
    for (const width of [320, 431, 540, 760, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForFunction(
        () => {
          const box = (id) =>
            document.getElementById(id).getBoundingClientRect();
          return (
            box("switch-session").y === box("preferences").y &&
            box("preferences").y < box("brand-title").bottom
          );
        },
        null,
        { timeout: 5000 },
      );
      if (width === 320) assert(!(await label.evaluate(readable)));
      if (width === 760) assert(await label.evaluate(readable));
      assert.match(await connection.ariaSnapshot(), /Connected/);
      for (const button of [search, preferences]) {
        const box = await button.boundingBox();
        assert(
          box.width >= 44 && box.height >= 44 && box.x + box.width <= width,
        );
      }
    }
    assert.equal(await brand.getAttribute("title"), installationName);
    for (const [button, dialog] of [
      [search, "#navigator"],
      [preferences, "#dialog"],
    ]) {
      await button.tap();
      await page.locator(`${dialog}[open]`).waitFor();
      await page.keyboard.press("Escape");
    }
    offline = true;
    await socket.close();
    await page.getByText("Reconnecting", { exact: true }).waitFor();
    assert(await label.evaluate(readable), "Reconnecting remains fully readable");
  } finally {
    await page.close();
  }
}
async function desktopCatalogHeader(browser) {
  const page = await browser.newPage({ viewport: { width: 761, height: 760 } });
  try {
    await fixture([id], ({ id, method, peer }) => {
      if (method !== "web/preferences/get") return false;
      const result = {
        colorScheme: "system",
        palette: "github",
        desktopFontSizes: { other: 24 },
      };
      peer.send(JSON.stringify({ id, result }));
      return true;
    })(page);
    await page.goto(`${origin}/#token=test`);
    await page.locator('#connection[data-state="connected"]').waitFor();
    const preferences = page.getByRole("button", {
      name: "Preferences",
      exact: true,
    });
    const search = page.getByRole("button", {
      name: "Switch sessions",
      exact: true,
    });
    await page.waitForFunction(
      () =>
        getComputedStyle(document.getElementById("preferences")).fontSize === "24px",
    );
    for (const width of [761, 1100, 1500, 800]) {
      await page.setViewportSize({ width, height: 760 });
      const bar = await page.locator(".appbar").boundingBox();
      assert(
        bar.height <= 45,
        `Catalog actions must share one line at ${width}px`,
      );
      if (width === 1500) {
        for (const label of [preferences.locator("span"), search.locator("kbd")]) {
          const visible = await label.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const button = node.closest("button").getBoundingClientRect();
            return rect.width > 0 && rect.top >= button.top && rect.bottom <= button.bottom;
          });
          assert(visible, "The wide header shows action labels and the keyboard shortcut");
        }
      }
    }
    await search.focus();
    await page.keyboard.press("Tab");
    assert(await preferences.evaluate((node) => document.activeElement === node));
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Preferences", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    await page.locator("#navigator[open]").waitFor();
  } finally {
    await page.close();
  }
}
async function scheduledHeader(browser, width, other, tomorrow) {
  const page = await browser.newPage({
    viewport: { width, height: 640 },
    isMobile: true,
    hasTouch: true,
    timezoneId: "UTC",
    locale: "en-US",
  });
  try {
    await page.clock.setFixedTime(new Date("2026-05-29T03:01:00Z"));
    const atMs = Date.parse(`2026-05-${tomorrow ? "30" : "29"}T23:58:47Z`);
    let socket;
    await fixture([id], ({ peer, method, id: seq }) => {
      socket = peer;
      let result;
      if (method === "web/scheduledWakes")
        result = {
          wakes: { [id]: { atMs, check: true, unit: "review.timer" } },
        };
      else if (method === "web/preferences/get")
        result = {
          colorScheme: "system",
          palette: "github",
          mobileFontSizes: { other },
        };
      else return false;
      peer.send(JSON.stringify({ id: seq, result }));
      return true;
    })(page);
    await page.goto(`${origin}/?thread=${id}#token=test`);
    const badge = page.locator("#thread-status .scheduled");
    await badge.waitFor();
    assert.match(await badge.textContent(), /Checks at 23:58:47/);
    if (tomorrow) assert.match(await badge.textContent(), /May 30/);
    await page.waitForFunction((px) => {
      const node = document.querySelector("#thread-status .scheduled");
      if (!node || getComputedStyle(node).fontSize !== `${px}px`) return false;
      const text = node.firstChild;
      const start = text.data.indexOf("23:58:47");
      if (start < 0) return false;
      const clock = new Range();
      clock.setStart(text, start);
      clock.setEnd(text, start + 8);
      const rects = clock.getClientRects();
      const rect = rects[0];
      const badge = node.getBoundingClientRect();
      return (
        rects.length === 1 &&
        rect.width > 0 &&
        rect.left >= badge.left - 1 &&
        rect.right <= badge.right + 1
      );
    }, other);
    const actions = page.getByRole("button", {
      name: "Session actions",
      exact: true,
    });
    const button = await actions.boundingBox();
    const search = await page.locator("#find-prompt").boundingBox();
    assert(
      Math.abs(button.y - search.y) <= 1,
      `Actions wrapped on a ${width}px screen`,
    );
    assert(
      width - button.x - button.width <= 8,
      "Actions must stay at the right edge",
    );
    await actions.tap();
    const menu = page.locator("#thread-actions-menu");
    socket.send(
      JSON.stringify({
        method: "thread/status/changed",
        params: {
          threadId: id,
          status: { type: "active", activeFlags: ["waitingOnUserInput"] },
        },
      }),
    );
    await page.locator('#thread-status .pill[data-status="input"]').waitFor();
    assert.deepEqual(
      await actions.boundingBox(),
      button,
      "A live status change keeps the open menu anchored",
    );
    if (width === 320 && browser.browserType() === chromium) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
      await page.waitForFunction(() => visualViewport.scale === 2);
    }
    await page.waitForFunction(() => {
      const menu = document.getElementById("thread-actions-menu");
      const box = menu.getBoundingClientRect(),
        v = visualViewport;
      return (
        !menu.hidden &&
        menu.scrollWidth <= menu.clientWidth + 1 &&
        box.left >= v.offsetLeft &&
        box.right <= v.offsetLeft + v.width + 1 &&
        box.top >= v.offsetTop &&
        box.bottom <= v.offsetTop + v.height + 1
      );
    });
    await menu.getByRole("menuitem", { name: "Rename", exact: true }).tap();
    await page.getByRole("dialog", { name: "Rename session" }).waitFor();
  } finally {
    await page.close();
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
      await catalogHeader(b);
      await desktopCatalogHeader(b);
      for (const w of [320, 371, 375, 390, 430, 1280]) await verify(b, w);
      for (const width of [320, 371, 375, 390])
        for (const px of [16, 18, 20, 24]) await verifyWorkingFont(b, width, px);
      await verify(b, 320, true);
      await scheduledHeader(b, 390, 14, false);
      await scheduledHeader(b, 320, 24, true);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { openHeader, layout };
