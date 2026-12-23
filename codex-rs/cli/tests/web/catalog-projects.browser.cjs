const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const project = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const harbor = project(21),
  studio = project(22),
  missing = project(23);
const token = "Harbor.7+";
const firstName = `${token} notebook`;

function host({ retryOnce } = {}) {
  const threads = [
    ["Dock notes", "shared", harbor],
    ["Tide tables", "east", harbor],
    ["Studio sketch", "shared", studio],
    ["Pinned tasks", "other", harbor],
    ["Unassigned notes", "solo", null],
    ["Field survey", "field", missing],
  ].map(([name, dir, projectId], i) => ({
    id: project(i + 1),
    name,
    cwd: `/checkouts/${dir}`,
    projectId,
    source: "cli",
    updatedAt: Date.UTC(2026, 4, 12, 10) / 1000 - i,
    status: { type: "idle" },
  }));
  const names = new Map([
    [harbor, firstName],
    [studio, "Studio notebook"],
  ]);
  const batches = [],
    cursors = [];
  let pending,
    socket,
    supported = true;
  return {
    threads,
    names,
    batches,
    cursors,
    holdNext() {
      assert(!pending);
      const ready = Promise.withResolvers();
      pending = ready.resolve;
      return ready.promise;
    },
    disableNames() {
      supported = false;
    },
    notify(method, params) {
      socket.send(JSON.stringify({ method, params }));
    },
    setup: fixture([], ({ id, method, params, peer }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/update")
        send({ palette: "github", colorScheme: "system", ...params });
      else if (method === "thread/list")
        send({
          data:
            params.archived || params.sourceKinds?.length
              ? []
              : params.sectionId
                ? [threads[3]]
                : params.projectId
                  ? threads.filter(
                      (thread) => thread.projectId === params.projectId,
                    )
                  : threads,
          nextCursor: null,
        });
      else if (method === "thread/search") {
        const second = Boolean(params.cursor);
        cursors.push(params.cursor ?? null);
        send({
          data: [
            {
              thread: {
                id: project(second ? 12 : 11),
                name: second ? "Saved second page" : "Saved first page",
                cwd: "/archive",
                status: { type: "idle" },
              },
              snippet: `Original ${token} reference`,
            },
          ],
          nextCursor: second ? null : "older",
        });
      } else if (method === "web/catalog/projectNames") {
        const ids = params.projectIds;
        batches.push(ids);
        const result = Object.fromEntries(
          ids.filter((k) => names.has(k)).map((k) => [k, names.get(k)]),
        );
        if (batches.length === 1 && ids.includes(retryOnce)) {
          delete result[retryOnce];
          send({ names: result, retryProjectIds: [retryOnce] });
          return true;
        }
        const reply = supported
          ? () => send({ names: result })
          : () =>
              peer.send(
                JSON.stringify({
                  id,
                  error: { code: -32601, message: "Method not found" },
                }),
              );
        if (pending) {
          pending(reply);
          pending = null;
        } else reply();
      } else return false;
      return true;
    }),
  };
}
const painted = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
async function heldReply(held) {
  const timeout = AbortSignal.timeout(5000);
  return Promise.race([
    held,
    new Promise((_, reject) =>
      timeout.addEventListener(
        "abort",
        () => reject(Error("No project metadata request")),
        { once: true },
      ),
    ),
  ]);
}
async function assertVisibleEnding(toggle, ending) {
  await toggle.scrollIntoViewIfNeeded();
  const visible = await toggle
    .locator(".group-label")
    .evaluate((label, ending) => {
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.data.lastIndexOf(ending);
        if (index < 0) continue;
        range.setStart(node, index);
        range.setEnd(node, index + ending.length);
        const rects = [...range.getClientRects()];
        if (
          rects.length &&
          rects.every((rect) => {
            if (!rect.width || !rect.height) return false;
            for (
              let parent = node.parentElement;
              parent;
              parent = parent.parentElement
            ) {
              if (
                getComputedStyle(parent).overflowX === "visible" &&
                parent !== label
              )
                continue;
              const bounds = parent.getBoundingClientRect();
              if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
                return false;
            }
            return [rect.left + 1, rect.right - 1].every((x) =>
              label.contains(
                document.elementFromPoint(x, (rect.top + rect.bottom) / 2),
              ),
            );
          })
        )
          return true;
      }
      return false;
    }, ending);
  assert(
    visible,
    `Project heading should display its distinguishing "${ending}"`,
  );
}
async function verify(browser, width) {
  const phone = width === 320;
  const page = await browser.newPage({
    viewport: { width, height: 820 },
    isMobile: phone,
    hasTouch: phone,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(5000);
  const errors = [],
    api = host();
  page.on("pageerror", (e) => errors.push(e.message));
  const row = (i) =>
    page.locator(`.session-row[data-thread-id="${api.threads[i].id}"]`);
  const group = (key) => page.locator(`.group-toggle[data-group="${key}"]`);
  const named = (id) => group(`project/${id}`);
  const label = (id, text) => named(id).getByText(text, { exact: true });
  const grouping = page.locator("#grouping"),
    query = page.locator("#query");
  const finder = page.locator("#navigator[open]"),
    search = finder.locator("#navigator-search");
  const hits = finder.locator(".navigator-option");
  const notesHit = hits.filter({ hasText: api.threads[0].name });
  const click = (node) => (phone ? node.tap() : node.click());
  const screenshot = (name) =>
    process.env.PROJECT_SCREENSHOTS &&
    page.screenshot({
      path: `${process.env.PROJECT_SCREENSHOTS}/${width}-${name}.png`,
    });
  const rename = (projectId, name) => {
    api.names.set(projectId, name);
    api.notify("project/changed", { projectId, changeType: "updated" });
  };
  const move = (i, projectId) => {
    const thread = api.threads[i];
    thread.projectId = projectId;
    api.notify("thread/project/updated", { threadId: thread.id, projectId });
  };
  try {
    const held = api.holdNext();
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    await row(0).waitFor();
    await grouping.selectOption("project");
    await row(1).waitFor();
    await named(harbor).waitFor();
    assert.equal(
      await group("pinned").getAttribute("aria-controls"),
      `session-entry-${api.threads[3].id}`,
    );
    await group("directory//checkouts/solo").waitFor();
    await click(page.locator("#switch-session"));
    await search.fill(token.toLowerCase());
    await hits.filter({ hasText: "Saved first page" }).waitFor();
    const more = finder.getByRole("button", { name: "More matches" });
    await more.waitFor();
    (await heldReply(held))();
    await notesHit.locator("small mark").waitFor();
    assert.equal(await notesHit.locator("small mark").textContent(), token);
    assert.match(await notesHit.locator("small").innerText(), /project/i);
    assert.equal(await hits.count(), 4);
    assert.match(
      await finder.locator('[aria-selected="true"]').innerText(),
      /Saved first page/,
    );
    await click(more);
    await hits.filter({ hasText: "Saved second page" }).waitFor();
    await screenshot("finder");
    await search.press("Escape");
    await label(harbor, firstName).waitFor();
    await label(studio, "Studio notebook").waitFor();
    await row(5).waitFor();
    assert.deepEqual(
      api.batches.flat().sort(),
      [harbor, studio, missing].sort(),
    );
    await screenshot("groups");

    api.threads[1].updatedAt += 1000;
    await click(page.locator("#refresh"));
    await group(`project/${harbor}`)
      .and(
        page.locator(`[aria-controls^="session-entry-${api.threads[1].id}"]`),
      )
      .waitFor();
    assert.equal(await label(harbor, firstName).count(), 1);
    await grouping.selectOption("recent");
    await query.fill(token.toUpperCase());
    const reason = row(0)
      .locator(".snippet-line")
      .filter({ has: page.locator("mark") });
    assert.equal(await reason.locator("mark").innerText(), token);
    assert.match(await reason.innerText(), /project/i);
    assert.equal(await page.locator(".session-row:visible").count(), 3);
    assert.equal(api.batches.flat().length, 3);
    await screenshot("catalog");

    await query.fill("");
    await click(page.locator("#switch-session"));
    await search.fill(token.toLowerCase());
    await click(more);
    const saved = hits.filter({ hasText: "Saved second page" });
    await saved.waitFor();
    rename(studio, firstName);
    await hits
      .filter({ hasText: api.threads[2].name })
      .locator("small mark")
      .waitFor();
    move(1, null);
    await hits
      .filter({ hasText: api.threads[1].name })
      .waitFor({ state: "hidden" });
    move(1, harbor);
    await hits.filter({ hasText: api.threads[1].name }).waitFor();
    assert(await saved.isVisible());
    assert.deepEqual(api.cursors, [null, "older", null, "older"]);
    await search.press("Escape");
    await grouping.selectOption("project");
    for (const selector of [".group-label", ""]) {
      const labels = await Promise.all(
        [harbor, studio].map((id) =>
          selector
            ? named(id).locator(selector).innerText()
            : named(id).getAttribute("aria-label"),
        ),
      );
      assert(labels.every((text) => text.includes(firstName)));
      assert.notEqual(
        labels[0],
        labels[1],
        "Equal names need distinguishable group labels",
      );
    }
    if (phone) {
      await click(
        page.getByRole("button", { name: "Preferences", exact: true }),
      );
      const preferences = page.getByRole("dialog", {
        name: "Preferences",
        exact: true,
      });
      await preferences
        .getByRole("combobox", { name: "Mobile other text size" })
        .selectOption("24");
      await click(
        preferences.getByRole("button", { name: "Save", exact: true }),
      );
      await preferences.waitFor({ state: "hidden" });
      assert.equal(
        await named(harbor).evaluate((el) => getComputedStyle(el).fontSize),
        "24px",
      );
    }
    for (const id of [harbor, studio]) {
      await assertVisibleEnding(named(id), id.slice(-8));
    }
    for (const [id, region] of [
      [harbor, "East"],
      [studio, "West"],
    ]) {
      const toggle = named(id);
      const browse = toggle
        .locator("xpath=ancestor::li[1]")
        .getByRole("button", {
          name: "Browse project sessions",
        });
      await click(toggle);
      await toggle.press("Tab");
      assert(
        await browse.evaluate((button) => button === document.activeElement),
      );
      rename(id, `Regional reconciliation for customer returns ${region}`);
      await toggle
        .and(page.getByRole("button", { name: new RegExp(region) }))
        .waitFor();
      await assertVisibleEnding(toggle, region);
      assert(
        await browse.evaluate((button) => button === document.activeElement),
        "Renaming a project should keep its Browse action focused",
      );
      if (phone && region === "West") {
        const center = await browse.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        });
        await page.touchscreen.tap(center.x, center.y);
      } else {
        await page.keyboard.press("Enter");
      }
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      const expected = api.threads
        .filter((thread) => thread.projectId === id)
        .map((thread) => thread.name);
      await hits.nth(expected.length - 1).waitFor();
      assert.deepEqual(
        (await hits.locator("strong").allTextContents()).sort(),
        expected.sort(),
      );
      await search.press("Escape");
      await click(toggle);
      rename(id, firstName);
    }
    move(0, studio);
    await page.waitForFunction(
      ([key, id]) =>
        document
          .querySelector(`.group-toggle[data-group="project/${key}"]`)
          ?.getAttribute("aria-controls")
          .split(" ")
          .includes(`session-entry-${id}`),
      [studio, api.threads[0].id],
    );
    api.names.delete(studio);
    api.notify("project/changed", { projectId: studio, changeType: "deleted" });
    await query.fill(firstName);
    await row(0).waitFor({ state: "hidden" });
    await row(1).locator(".snippet-line mark").waitFor();
    await query.fill("");

    const formerOwner = api.holdNext();
    rename(harbor, "Prior owner notebook");
    const late = await heldReply(formerOwner);
    api.names.set(harbor, "Current owner notebook");
    api.notify("account/updated", {});
    await label(harbor, "Current owner notebook").waitFor();
    late();
    await painted(page);
    assert.equal(await label(harbor, "Current owner notebook").count(), 1);
    assert.equal(await page.getByText("Prior owner notebook").count(), 0);

    api.disableNames();
    api.notify("account/updated", {});
    await label(harbor, "Current owner notebook").waitFor({ state: "hidden" });
    await row(0).waitFor();
    await query.fill("Dock notes");
    await row(0).locator(".row-title mark").waitFor();
    for (const thread of api.threads) thread.projectId = null;
    await query.fill("");
    await click(page.locator("#refresh"));
    await named(harbor).waitFor({ state: "hidden" });
    const reads = api.batches.length;
    await query.fill("Field survey");
    await row(5).waitFor();
    await painted(page);
    assert.equal(api.batches.length, reads);
    assert.deepEqual(errors, []);
    console.log(
      `${width}px verified project grouping, both searches, live changes, stale replies, and directory fallback.`,
    );
  } finally {
    await page.close();
  }
}
async function verifyNameRetry(browser, view) {
  const api = host({ retryOnce: harbor });
  const page = await browser.newPage();
  try {
    await page.clock.install();
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    const row = page.locator(`#session-entry-${api.threads[0].id}`);
    await row.waitFor();
    let resolved;
    if (view === "group") {
      await page.locator("#grouping").selectOption("project");
      resolved = page.locator(".group-label").getByText(firstName, { exact: true });
    } else if (view === "search") {
      await page.locator("#switch-session").click();
      await page.locator("#navigator-search").fill(token);
      await page.getByText("Saved first page", { exact: true }).waitFor();
      resolved = page.locator(".navigator-option").filter({ hasText: "Dock notes" });
    } else {
      await row.locator(".row-more").click();
      await page.getByText("Browse project sessions", { exact: true }).click();
      await page.locator("#navigator-project").getByText(harbor, { exact: true }).waitFor();
      resolved = page.locator("#navigator-project").getByText(firstName, { exact: true });
    }
    await painted(page);
    assert.equal(api.batches.length, 1, view);
    assert(await resolved.isHidden(), view);
    await page.clock.fastForward(24_000);
    await painted(page);
    assert.equal(api.batches.length, 1, view);
    await page.clock.fastForward(8000);
    await resolved.waitFor({ timeout: 5000 });
    await page.clock.fastForward(32_000);
    await painted(page);
    assert.deepEqual(api.batches.slice(1), [[harbor]], view);
  } finally {
    await page.close();
  }
}

async function verifyFarBrowse(browser, width) {
  const api = host();
  api.names.set(harbor, "Accounting");
  for (let i = 0; i < 24; i++) {
    const projectId = project(300 + i);
    api.names.set(projectId, `Project ${i}`);
    api.threads.push({ ...api.threads[0], id: project(100 + i), projectId });
  }
  const page = await browser.newPage({
    viewport: { width, height: 720 },
    isMobile: width === 320,
    hasTouch: width === 320,
  });
  try {
    await api.setup(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#grouping").selectOption("project");
    const toggle = page.locator(
      `.group-toggle[data-group="project/${harbor}"]`,
    );
    await toggle.filter({ hasText: "Accounting" }).waitFor();
    await toggle.press("Tab");
    api.names.set(harbor, "Year-end accounts");
    api.notify("project/changed", { projectId: harbor, changeType: "updated" });
    await toggle.filter({ hasText: "Year-end accounts" }).waitFor();
    await page.waitForFunction((group) => {
      const focused = document.activeElement,
        box = focused.getBoundingClientRect();
      const viewport = document
        .querySelector("#catalog")
        .getBoundingClientRect();
      return (
        focused.matches(".group-browse") &&
        focused.closest(".group-row").querySelector(".group-toggle").dataset
          .group === group &&
        box.top >= viewport.top - 1 &&
        box.bottom <= viewport.bottom + 1
      );
    }, `project/${harbor}`);
    if (width === 320) {
      const preferences = page.getByRole("dialog", { name: "Preferences" });
      await page
        .getByRole("button", { name: "Preferences", exact: true })
        .tap();
      await preferences
        .getByRole("combobox", { name: "Mobile other text size" })
        .selectOption("24");
      await preferences
        .getByRole("button", { name: "Save", exact: true })
        .tap();
      await preferences.waitFor({ state: "hidden" });
      const owner = project(310),
        neighbor = project(311);
      const heading = page.locator(
        `.group-toggle[data-group="project/${owner}"]`,
      );
      await page.locator("#catalog").evaluate((catalog, next) => {
        const button = catalog
          .querySelector(`.group-toggle[data-group="project/${next}"]`)
          .closest("li")
          .querySelector(".group-browse");
        const nextBox = button.getBoundingClientRect();
        catalog.scrollTop +=
          nextBox.top +
          nextBox.height / 2 -
          (catalog.getBoundingClientRect().bottom - 32);
      }, neighbor);
      await page.locator("#catalog-filter-jump").waitFor();
      await heading.evaluate((button) => button.focus({ preventScroll: true }));
      await page.keyboard.press("Tab");
      api.names.set(owner, "Project 11 West");
      api.notify("project/changed", {
        projectId: owner,
        changeType: "updated",
      });
      await heading.filter({ hasText: "Project 11 West" }).waitFor();
      await painted(page);
      const point = await heading.evaluate((head) => {
        const browse = head.closest("li").querySelector(".group-browse");
        const box = browse.getBoundingClientRect(),
          x = box.left + box.width / 2,
          y = box.top + box.height / 2;
        return {
          x,
          y,
          hit: browse.contains(document.elementFromPoint(x, y)),
          focused: browse === document.activeElement,
        };
      });
      assert(
        point.focused && point.hit,
        "A live project move should keep the focused Browse button clear of Back to filters",
      );
      await page.touchscreen.tap(point.x, point.y);
      await page.locator("#navigator[open] .navigator-option").waitFor();
    }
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
      for (const view of ["group", "search", "project"]) {
        await verifyNameRetry(browser, view);
      }
      for (const width of [1360, 320]) {
        await verify(browser, width);
        await verifyFarBrowse(browser, width);
      }
    } finally {
      await browser.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
