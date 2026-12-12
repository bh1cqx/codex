const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const first = id(101),
  second = id(102),
  name = "Field notes for the northeast coastal survey";

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1360, height: 800 },
    isMobile: phone,
    hasTouch: phone,
  });
  page.setDefaultTimeout(5000);
  const make = (n, name, projectId, cwd) => ({
    id: id(n),
    name,
    projectId,
    cwd,
    source: "cli",
    updatedAt: 100 - n,
    status: { type: "idle" },
    historyMode: "paginated",
    canAcceptDirectInput: true,
  });
  let rows = [
    make(1, "Study one", first, "/shared"),
    make(2, "Study two", first, "/east"),
    make(3, "Another study", second, "/shared"),
  ];
  const writes = [];
  const projectNames = Promise.withResolvers();
  let fail = false,
    omitProject = false,
    socket;
  const finder = page.locator("#navigator[open]"),
    dialog = page.locator("#dialog[open]");
  const input = finder.getByRole("combobox"),
    options = finder.getByRole("option"),
    selected = options.and(page.locator('[aria-selected="true"]'));
  const start = finder.getByRole("button", { name: /new session in project/i }),
    field = dialog.getByLabel("Working directory (optional)");
  const submit = dialog.getByRole("button", {
      name: "Create session",
      exact: true,
    }),
    cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const use = (control) => (phone ? control.tap() : control.press("Enter"));
  async function checkFooter() {
    assert(
      await dialog.locator("#dialog-actions button").evaluateAll(
        (buttons) =>
          buttons.length === 2 &&
          buttons.every((button) => {
            const box = button.getBoundingClientRect(),
              bounds = button.closest("dialog").getBoundingClientRect();
            return (
              box.top >= Math.max(0, bounds.top) &&
              box.bottom <= Math.min(innerHeight, bounds.bottom) &&
              button.contains(
                document.elementFromPoint(
                  box.x + box.width / 2,
                  box.y + box.height / 2,
                ),
              )
            );
          }),
      ),
      "Cancel and Create session should be reachable without scrolling the form",
    );
  }
  const group = (pid) =>
    page
      .locator(`.group-toggle[data-group="project/${pid}"]`)
      .locator("xpath=ancestor::li[1]")
      .getByRole("button", { name: /browse project sessions/i });
  async function rowMenu(thread) {
    const entry = page.locator(`#session-entry-${thread.id}`);
    if (phone) await use(entry.locator(".row-more"));
    else await entry.locator(".session-row").press("Shift+F10");
  }
  try {
    await fixture([], ({ id: seq, method, params, peer }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        send({
          palette: "github",
          colorScheme: "system",
          mobileFontSizes: { other: 24 },
        });
      else if (method === "web/catalog/projectNames") {
        const reply = () => send({ names: { [first]: name, [second]: name } });
        if (phone) reply();
        else projectNames.promise.then(reply);
      } else if (method === "thread/list")
        send({
          data:
            params.archived || params.sourceKinds?.length || params.sectionId
              ? []
              : rows.filter(
                  (t) =>
                    (!params.projectId || t.projectId === params.projectId) &&
                    (!params.includedThreadIds ||
                      params.includedThreadIds.includes(t.id)) &&
                    (!params.searchTerm || t.name.includes(params.searchTerm)),
                ),
          nextCursor: null,
        });
      else if (method === "thread/read" || method === "thread/resume")
        send({
          thread: rows.find((t) => t.id === params.threadId),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else if (method === "thread/start") {
        writes.push(params);
        if (fail) {
          fail = false;
          peer.send(
            JSON.stringify({
              id: seq,
              error: { code: -32000, message: "Fixture start unavailable" },
            }),
          );
        } else {
          const created = make(
            20 + writes.length,
            `Created ${writes.length}`,
            omitProject ? null : (params.projectId ?? null),
            params.cwd ?? "/launch",
          );
          rows.unshift(created);
          send({ thread: created });
        }
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#grouping").selectOption("project");
    await group(first).waitFor();
    const original = rows[0];
    if (phone)
      await page
        .locator(`.group-toggle[data-group="project/${first}"]`)
        .filter({ hasText: name })
        .waitFor();
    await rowMenu(original);
    const browse = page.getByRole("menuitem", {
      name: /browse project sessions/i,
    });
    if (!phone) {
      await browse.focus();
      projectNames.resolve();
      await page
        .locator(`.group-toggle[data-group="project/${first}"]`)
        .filter({ hasText: name })
        .waitFor();
      assert(await browse.evaluate((el) => document.activeElement === el));
    }
    await use(browse);
    await options.filter({ hasText: "Study one" }).waitFor();
    assert(
      await start.isVisible(),
      "The project picker should offer New session in project",
    );
    await input.fill("Study");
    await options.filter({ hasText: "Study two" }).waitFor();
    await input.press("ArrowDown");
    await selected.getByText("Study two", { exact: true }).waitFor();
    const caption = await finder.locator("#navigator-project").innerText();
    assert(caption.includes(name) && caption.includes(first.slice(-8)));
    await use(start);
    const projectLabel = dialog.getByText("Project", { exact: true });
    assert(
      await projectLabel.evaluate((el) => {
        const text = document.createRange();
        text.selectNodeContents(el);
        return text.getClientRects().length === 1;
      }),
      "The Project label should stay on one line",
    );
    await dialog.getByText(caption, { exact: true }).waitFor();
    assert.equal(await field.inputValue(), "");
    await checkFooter();
    await field.fill("/discard");
    await use(cancel);
    await selected.getByText("Study two", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "Study");
    assert.deepEqual(writes, []);
    await use(start);
    await use(dialog.locator('.directory-choice[aria-label="/east"]'));
    assert.equal(await field.inputValue(), "/east");
    await field.fill("/east/next");
    await use(dialog.locator(".new-session-options summary"));
    await checkFooter();
    const summary = dialog.getByLabel("Reasoning summaries");
    await summary.selectOption("concise");
    const scoped = {
      projectId: first,
      cwd: "/east/next",
      config: { model_reasoning_summary: "concise" },
    };
    fail = true;
    await use(submit);
    await page
      .getByText("Fixture start unavailable", { exact: true })
      .first()
      .waitFor();
    assert.equal(await field.inputValue(), scoped.cwd);
    assert.equal(await summary.inputValue(), "concise");
    assert.deepEqual(writes, [scoped]);
    await use(submit);
    await page.locator("#conversation-title").getByText("Created 2").waitFor();
    assert.deepEqual(writes, [scoped, scoped]);
    await use(page.locator("#back"));
    await use(group(second));
    await options.first().waitFor();
    const secondCaption = await finder
      .locator("#navigator-project")
      .innerText();
    assert.notEqual(secondCaption, caption);
    await use(start);
    await dialog.getByText(secondCaption, { exact: true }).waitFor();
    await use(submit);
    await page.locator("#conversation-title").getByText("Created 3").waitFor();
    assert.deepEqual(writes.at(-1), { projectId: second });
    await use(page.locator("#back"));
    await use(group(second));
    await options.first().waitFor();
    await use(start);
    omitProject = true;
    await use(submit);
    await page.locator("#conversation-title").getByText("Created 4").waitFor();
    await page
      .locator("#notice")
      .getByText(/did not confirm its project/i)
      .waitFor();
    assert.equal(writes.length, 4);
    assert.deepEqual(writes.at(-1), { projectId: second });
    omitProject = false;
    await use(page.locator("#back"));
    await rowMenu(original);
    await use(page.getByRole("menuitem", { name: /new session here/i }));
    assert.equal(await field.inputValue(), "/shared");
    await use(submit);
    await page.locator("#conversation-title").getByText("Created 5").waitFor();
    assert.deepEqual(writes.at(-1), { cwd: "/shared" });
    await use(page.locator("#back"));
    await use(group(first));
    await options.first().waitFor();
    await use(start);
    await field.fill("/old-draft");
    const oldSubmit = await submit.elementHandle();
    rows = [make(50, "Current account", second, "/shared")];
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await dialog.waitFor({ state: "hidden" });
    await oldSubmit.evaluate((el) => el.click());
    await group(first).waitFor({ state: "hidden" });
    assert(await finder.isHidden());
    assert.equal(writes.length, 5);
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const phone of [false, true]) {
      try {
        await verify(browser, phone);
      } catch (error) {
        console.error(phone ? "320px" : "1360px", error);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
