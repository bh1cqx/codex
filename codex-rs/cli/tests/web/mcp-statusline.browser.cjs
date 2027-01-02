const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  page.setDefaultTimeout(8000);
  const [one, two] = [1, 2].map(
    (i) => "00000000-0000-4000-8000-00000000000" + i,
  );
  const provider = { server: "reports", tool: "footer" },
    reads = [],
    writes = [],
    model = [];
  let selected = null,
    hold = false,
    displayName = "Initial model",
    failNextList = false,
    release,
    peer;
  const click = (x) => (touch ? x.tap() : x.click());
  const tree = (name) => ({
    type: "box",
    props: { direction: "col", gap: 0 },
    children: [
      {
        type: "row",
        props: { gap: 1, justify: "between", wrap: "wrap", rowGap: 0 },
        children: [
          {
            type: "text",
            props: {
              weight: "bold",
              preserveWhitespace: true,
              color: "status-model",
              maxLines: 2,
            },
            children: [name, " ", { type: "bold", children: ["saved"] }],
          },
          { type: "spacer" },
          {
            type: "badge",
            props: { color: "success" },
            children: [
              { type: "icon", props: { name: "check", inline: true } },
              "Ready",
            ],
          },
        ],
      },
      {
        type: "col",
        props: { gap: 0 },
        children: [
          { type: "italic", children: ["Local"] },
          { type: "underline", children: ["work"] },
          { type: "code", children: ["test"] },
          {
            type: "list",
            props: { marker: "number" },
            children: [
              {
                type: "list-item",
                children: [
                  {
                    type: "link",
                    props: {
                      href: "https://example.invalid/report",
                      title: "Open report",
                    },
                    children: ["Report"],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  try {
    await fixture([one, two], ({ method, params, id, peer: socket }) => {
      peer = socket;
      const send = (result) => socket.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ webModelSummary: touch, userAgent: "test/0.178.0" });
      else if (method === "thread/read")
        send({
          thread: {
            id: params.threadId,
            name: params.threadId === one ? "First report" : "Second report",
            cwd: "/project",
          },
        });
      else if (method === "thread/resume")
        send({
          thread: {
            id: params.threadId,
            cwd: "/project",
            historyMode: "paginated",
            status: { type: "idle" },
            canAcceptDirectInput: true,
            model: "fixture",
            modelProvider: "local",
          },
          initialTurnsPage: { data: [], nextCursor: null },
          model: "fixture",
          modelProvider: "local",
          reasoningEffort: "low",
        });
      else if (method === (touch ? "web/model/summary" : "model/list")) {
        if (touch) assert.deepEqual(params, { model: "fixture", modelProvider: "local", cursor: null, limit: 50 });
        if (failNextList) {
          failNextList = false;
          socket.send(JSON.stringify({ id, error: { code: -32603, message: "Try again" } }));
        } else send({ data: [{ model: "fixture", displayName }], nextCursor: null });
      } else if (method === "web/statusLine/list")
        send({
          providers: [{ id: provider, title: "Report footer", plugin: null }],
          selected,
          incomplete: false,
        });
      else if (method === "web/statusLine/select") {
        writes.push(params);
        selected = params.provider;
        send({ selected });
      } else if (method === "web/statusLine/read") {
        reads.push(params);
        const result = {
          selected,
          tree: selected ? tree(params.snapshot.thread.name) : null,
        };
        if (hold && params.threadId === one) {
          release = () => send(result);
          hold = false;
        } else send(result);
      } else {
        if (method === "turn/start" || method === "turn/steer")
          model.push(method);
        return false;
      }
      return true;
    })(page);
    const modules = [];
    await page.route("**/statusline.js*", route => {
      modules.push(route.request().url());
      if (touch && modules.length === 1) return route.abort();
      return route.fallback();
    });
    await page.goto(origin + "/#token=test");
    const firstRow = page.locator(`.session-row[data-thread-id="${one}"]`);
    await expect(firstRow).toBeVisible();
    assert.deepEqual(modules, []);
    await click(firstRow);
    const footer = page.locator("#provider-statusline"),
      menu = page.getByRole("button", { name: "Session actions", exact: true });
    await expect(menu).toBeEnabled();
    await expect(footer).toBeHidden();
    const input = page.locator("#message");
    if (touch) {
      await expect(page.locator("#notice")).toBeVisible();
      await page.getByRole("button", { name: "Dismiss notice" }).click();
      assert.equal(modules.length, 1);
      await click(menu);
      await click(page.getByRole("menuitem", { name: "Status line…" }));
    } else {
      await input.fill("/statusline");
      await input.press("Enter");
    }
    const picker = page.getByRole("dialog", {
      name: "Status line",
      exact: true,
    });
    await expect(picker).toBeVisible();
    const choices = picker.getByLabel("Footer provider");
    await expect(choices).toBeEnabled();
    await choices.selectOption({ label: "Report footer (reports / footer)" });
    await click(picker.getByRole("button", { name: "Use status line" }));
    await expect(picker).toBeHidden();
    await expect(footer).toContainText("First report");
    await expect(footer.getByRole("link", { name: "Report" })).toHaveAttribute(
      "href",
      "https://example.invalid/report",
    );
    assert(await footer.locator("ol > li").count());
    assert(
      await footer
        .locator(".footer-badge[data-tone=success] [role=img]")
        .count(),
    );
    assert.equal(
      await footer
        .locator(".footer-row")
        .evaluate((n) => getComputedStyle(n).display),
      "flex",
    );
    assert.deepEqual(writes, [{ threadId: one, provider }]);
    const footerModel = () => reads.at(-1)?.snapshot.thread.model.display_name;
    await expect.poll(footerModel).toBe("Initial model");
    failNextList = true;
    displayName = "Updated model";
    peer.send(JSON.stringify({ method: "model/list/changed", params: { modelProvider: "local" } }));
    await expect.poll(footerModel).toBe("Updated model");
    hold = true;
    await expect.poll(() => Boolean(release)).toBe(true);
    if (touch) await click(page.locator("#switch-session"));
    else await page.keyboard.press("Control+k");
    const finder = page.locator("#navigator");
    await finder.locator("#navigator-search").fill(two);
    await click(
      finder
        .locator('.navigator-option[data-color-session="' + two + '"]')
        .first(),
    );
    await expect(footer).toContainText("Second report");
    release();
    await expect(footer).not.toContainText("First report");
    await click(menu);
    await click(page.getByRole("menuitem", { name: "Status line…" }));
    await expect(choices).toBeEnabled();
    assert.equal(
      await choices.inputValue(),
      JSON.stringify(["reports", "footer"]),
    );
    await choices.selectOption("");
    await click(picker.getByRole("button", { name: "Use status line" }));
    await expect(footer).toBeHidden();
    assert.equal(writes.at(-1).provider, null);
    assert(
      reads.some(
        (r) => r.threadId === two && r.snapshot.thread.name === "Second report",
      ),
    );
    assert.equal(modules.length, touch ? 2 : 1);
    if (touch) assert.notEqual(modules[0], modules[1]);
    assert.deepEqual(model, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const touch of [false, true]) await verify(browser, touch);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
