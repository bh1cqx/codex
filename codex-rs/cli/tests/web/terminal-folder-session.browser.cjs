const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, width, touch, fixed = false) {
  const id = "00000000-0000-4000-8000-000000000001",
    created = "00000000-0000-4000-8000-000000000002";
  const start = "/project",
    first = "/project/Notes Ω",
    later = "/project/Final report",
    missing = "/project/Removed";
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  const hit = (n) => (touch ? n.tap() : n.click());
  const folders = page.locator("#terminal-folders-dialog"),
    form = page.getByRole("dialog", { name: "New session", exact: true }),
    field = form.getByLabel("Working directory (optional)"),
    create = form.getByRole("button", { name: "Create session", exact: true });
  const fromReport = folders.getByRole("button", {
      name: "New session in reported folder",
      exact: true,
    }),
    fromStart = folders.getByRole("button", {
      name: "New session in starting folder",
      exact: true,
    });
  let shell,
    hold = false,
    release,
    legacy = false;
  const calls = [],
    reads = [],
    errors = [],
    writes = [];
  const report = (path) =>
    shell.send(
      JSON.stringify({
        method: "web/terminal/output",
        params: {
          data: Buffer.from("\x1b]7;" + path + "\x07").toString("base64"),
        },
      }),
    );
  const thread = (id, cwd) => ({
    id,
    cwd,
    name: "Report session",
    status: { type: "idle" },
    historyMode: "paginated",
    modelProvider: "local",
    canAcceptDirectInput: true,
  });
  page.on("pageerror", (e) => errors.push(e.name));
  try {
    await fixture([id], ({ peer, id: rid, method, params }) => {
      const reply = (result) => peer.send(JSON.stringify({ id: rid, result }));
      if (method === "initialize") reply({ userAgent: "fixture/0.178.0" });
      else if (method === "thread/list") {
        const listed =
          !params.archived &&
          !params.sectionId &&
          !params.attachedToThreadId &&
          (!params.sourceKinds?.length || params.sourceKinds.includes("cli"));
        reply({
          data:
            listed &&
            (!params.includedThreadIds || params.includedThreadIds.includes(id))
              ? [
                  {
                    ...thread(id, start),
                    updatedAt: 10,
                    source: "cli",
                    ephemeral: false,
                  },
                ]
              : [],
          nextCursor: null,
        });
      } else if (method === "web/terminal/open") {
        shell = peer;
        reply({ shell: "/bin/sh", cwd: start, fileHost: "local.test" });
      } else if (method === "thread/start") {
        calls.push(params);
        reply({
          thread: thread(created, params.cwd),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else if (method === "thread/resume" && fixed)
        reply({
          thread: thread(id, start),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      else {
        if (["turn/start", "turn/steer", "web/terminal/write"].includes(method))
          writes.push(method);
        return false;
      }
      return true;
    })(page);
    await page.route("**/local-file/directories", async (route) => {
      const { path } = route.request().postDataJSON();
      reads.push(path);
      if (hold) {
        hold = false;
        await new Promise((ok) => {
          release = ok;
        });
      }
      if (legacy)
        return route
          .fulfill({
            status: 501,
            json: { error: "This host does not support directory browsing." },
          })
          .catch(() => {});
      if (path === missing)
        return route
          .fulfill({
            status: 400,
            json: {
              error: "The directory is unavailable.",
              canBrowseParent: true,
            },
          })
          .catch(() => {});
      return route
        .fulfill({
          json: { path, parent: "/project", root: "/", directories: [] },
        })
        .catch(() => {});
    });
    await page.goto(
      origin + (fixed ? "/?view=session&thread=" + id : "/") + "#token=test",
    );
    if (fixed) {
      await expect(page.locator("#attach-image")).toBeEnabled();
      await page.keyboard.press("Control+Backquote");
    } else {
      await hit(page.locator("#session-entry-" + id + " .row-more"));
      await hit(
        page.getByRole("menuitem", { name: "New terminal here", exact: true }),
      );
    }
    await expect(page.locator("#terminal-directory")).toHaveText(start);
    await hit(
      page.getByRole("button", { name: "Show terminal folders", exact: true }),
    );
    await expect(
      folders.getByRole("button", { name: "Copy starting folder" }),
    ).toBeFocused();
    if (fixed) {
      await expect(fromStart).toHaveCount(0);
      assert.deepEqual(calls, []);
      return;
    }
    await expect(fromStart).toBeEnabled();
    await expect(fromReport).toHaveCount(0);
    report("file:///project");
    await expect(
      folders.getByText("Reported and starting folder"),
    ).toBeVisible();
    await expect(fromStart).toHaveCount(0);
    report("file://foreign.test/not-here");
    await expect(fromReport).toHaveCount(0);
    await expect(fromStart).toBeEnabled();
    report("file://local.test/project/Notes%20%CE%A9");
    await expect(fromReport).toBeEnabled();
    await fromReport.focus();
    await page.keyboard.down("Enter");
    report("file:///project/Final%20report");
    await expect(
      folders.locator('[data-folder-kind="reported"] bdi'),
    ).toHaveText(later);
    await page.keyboard.up("Enter");
    await expect(form).toBeHidden();
    report("file:///project/Notes%20%CE%A9");
    await expect(
      folders.locator('[data-folder-kind="reported"] bdi'),
    ).toHaveText(first);
    await hit(fromReport);
    await expect(field).toHaveValue(first);
    report("file:///project/Final%20report");
    await expect(field).toHaveValue(first);
    await hit(form.getByRole("button", { name: "Cancel" }));
    await expect(form).toBeHidden();
    await expect(folders).toBeVisible();
    await expect(
      folders.locator('[data-folder-kind="reported"] bdi'),
    ).toHaveText(later);
    await hit(fromStart);
    await expect(field).toHaveValue(start);
    await page.keyboard.press("Escape");
    await expect(fromStart).toBeFocused();
    report("file:///project/Removed");
    await expect(
      folders.locator('[data-folder-kind="reported"] bdi'),
    ).toHaveText(missing);
    await hit(fromReport);
    await hit(create);
    await expect(form.getByRole("alert")).toContainText(
      "The directory is unavailable.",
    );
    await expect(field).toHaveValue(missing);
    assert.deepEqual(calls, []);
    await hit(form.getByRole("button", { name: "Cancel" }));
    await hit(fromReport);
    hold = true;
    await hit(create);
    await expect.poll(() => typeof release).toBe("function");
    await field.fill("/project/Edited");
    release();
    await expect(create).toBeEnabled();
    await expect(form.getByRole("alert")).toHaveCount(0);
    await expect(field).toHaveValue("/project/Edited");
    assert.deepEqual(calls, []);
    await hit(form.getByRole("button", { name: "Cancel", exact: true }));
    release = undefined;
    report("file:///project/Final%20report");
    await expect(
      folders.locator('[data-folder-kind="reported"] bdi'),
    ).toHaveText(later);
    await hit(fromReport);
    hold = true;
    await hit(create);
    await expect.poll(() => typeof release).toBe("function");
    await hit(form.getByRole("button", { name: "Cancel" }));
    release();
    await expect(form).toBeHidden();
    assert.deepEqual(calls, []);
    legacy = width === 320;
    await hit(fromReport);
    await expect(field).toHaveValue(later);
    await hit(create);
    await expect.poll(() => calls.length).toBe(1);
    assert.equal(calls[0].cwd, later);
    await expect(form).toBeHidden();
    await expect(folders).toBeHidden();
    assert.deepEqual(reads, [missing, missing, later, later]);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const [width, touch] of [
      [1280, false],
      [390, true],
      [320, true],
    ])
      await verify(browser, width, touch);
    await verify(browser, 1000, false, true);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
