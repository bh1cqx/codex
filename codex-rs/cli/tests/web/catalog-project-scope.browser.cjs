const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const north = id(101),
  south = id(102),
  name = "Pocket notebook";
const threads = [
  ["Draft cover", north, "shared"],
  ["Draft map", north, "east"],
  ["Draft margins", south, "shared"],
  ["Pinned index", north, "west"],
  ["Loose notes", null, "shared"],
  ["Older draft 1", north, "archive"],
  ["Older draft 2", north, "store"],
  ["Private draft", north, "archive"],
].map(([name, projectId, dir], i) => ({
  id: id(i + 1),
  name,
  projectId,
  cwd: `/studio/${dir}`,
  updatedAt: Date.UTC(2026, 4, 12, 10) / 1000 - i,
  status: { type: "idle" },
  source: "cli",
  historyMode: "paginated",
  canAcceptDirectInput: true,
}));
threads[5].preview = "Reviewed the Blue ink samples.";
async function verify(browser, width) {
  const phone = width === 320,
    page = await browser.newPage({
      viewport: { width, height: 800 },
      hasTouch: phone,
      isMobile: phone,
    });
  page.setDefaultTimeout(5000);
  const requests = [],
    resumes = [],
    reads = [];
  const privateIds = new Set([threads[7].id]);
  let current = true,
    failMore = false,
    held,
    hold = false,
    opening,
    legacyLookup = false,
    socket;
  const canSee = (row) =>
    current ? !privateIds.has(row.id) : row === threads[2];
  const filter = (params, rows) =>
    rows.filter(
      (row) =>
        (!params.currentAccountOnly || canSee(row)) &&
        (!params.includedThreadIds ||
          params.includedThreadIds.includes(row.id)) &&
        (!params.projectId || row.projectId === params.projectId) &&
        (!params.searchTerm ||
          row.name.includes(params.searchTerm) ||
          row.preview?.includes(params.searchTerm)),
    );
  const dialog = page.locator("#navigator[open]"),
    input = dialog.locator("#navigator-search");
  const options = dialog.locator(".navigator-option"),
    active = options.and(page.locator('[aria-selected="true"]'));
  const more = dialog.getByRole("button", { name: /load more/i }),
    retry = dialog.getByRole("button", { name: /retry/i });
  const row = (i) =>
    page.locator(`.session-row[data-thread-id="${threads[i].id}"]`);
  const use = (node) => (phone ? node.tap() : node.press("Enter"));
  const group = (project) =>
    page.locator(`.group-toggle[data-group="project/${project}"]`);
  const groupBrowse = (project) =>
    group(project)
      .locator("xpath=ancestor::li[1]")
      .getByRole("button", { name: /browse project sessions/i });
  const menuBrowse = page.getByRole("menuitem", {
    name: /browse project sessions/i,
  });
  async function menuFor(i) {
    if (phone)
      await row(i).locator("xpath=ancestor::li[1]").locator(".row-more").tap();
    else await row(i).press("Shift+F10");
    await page.getByRole("menu").waitFor();
  }
  async function expectRows(indexes) {
    await page.waitForFunction(
      (names) => {
        const actual = [
          ...document.querySelectorAll(
            "#navigator[open] .navigator-option strong",
          ),
        ]
          .map((n) => n.textContent)
          .sort();
        return JSON.stringify(actual) === JSON.stringify(names);
      },
      indexes.map((i) => threads[i].name).sort(),
    );
  }
  try {
    await fixture([], ({ peer, id: seq, method, params }) => {
      socket = peer;
      const send = (result) => peer.send(JSON.stringify({ id: seq, result }));
      if (method === "initialize") send({ userAgent: "codex/0.174.0" });
      else if (method === "web/preferences/get")
        send({
          palette: "github",
          colorScheme: "system",
          mobileFontSizes: { other: 24 },
        });
      else if (method === "web/catalog/projectNames")
        send({ names: { [north]: name, [south]: name } });
      else if (method === "thread/list") {
        if (params.projectId) requests.push(params);
        if (params.archived || params.sourceKinds?.length)
          send({ data: [], nextCursor: null });
        else if (params.projectId) {
          if (legacyLookup && params.includedThreadIds) {
            peer.send(
              JSON.stringify({
                id: seq,
                error: {
                  code: -32602,
                  message: "Unknown includedThreadIds parameter",
                },
              }),
            );
            return true;
          }
          if (params.includedThreadIds && opening) {
            opening();
            opening = null;
          }
          const rows = filter(
            params,
            params.sectionId ? [threads[3]] : threads,
          );
          const repeat = params.cursor === "next-project-page";
          const data = params.includedThreadIds
            ? rows
            : repeat
              ? rows.slice(4)
              : rows.slice(0, 4);
          const finish = () =>
            send({
              data,
              nextCursor:
                data.length < rows.length &&
                !repeat &&
                !params.includedThreadIds
                  ? "next-project-page"
                  : null,
            });
          if (hold && !params.includedThreadIds) {
            hold = false;
            held = finish;
          } else if (failMore && repeat) {
            failMore = false;
            peer.send(
              JSON.stringify({
                id: seq,
                error: { code: -32000, message: "Fixture page unavailable" },
              }),
            );
          } else finish();
        } else {
          const rows = params.includedThreadIds
            ? threads
            : params.sectionId
              ? [threads[3]]
              : threads.slice(0, 5);
          send({ data: filter(params, rows), nextCursor: null });
        }
      } else if (method === "thread/read" || method === "thread/resume") {
        if (method === "thread/resume") resumes.push(params.threadId);
        reads.push([method, params.threadId]);
        send({
          thread: threads.find((t) => t.id === params.threadId && canSee(t)),
          initialTurnsPage: { data: [], nextCursor: null },
        });
      } else return false;
      return true;
    })(page);
    await page.goto(origin + "/#token=test");
    await page.locator("#grouping").selectOption("project");
    await group(north).getByText(new RegExp(name)).first().waitFor();
    const labels = await Promise.all(
      [north, south].map((p) => group(p).getAttribute("aria-label")),
    );
    assert.notEqual(labels[0], labels[1]);
    assert(labels.every((label) => label.includes(name)));
    const query = page.locator("#query");
    await query.fill(name);
    await row(2).locator(".snippet-line mark").waitFor();
    assert.equal(await page.locator(".session-row:visible").count(), 4);
    assert.deepEqual(
      (
        await page
          .locator(".session-row:visible")
          .evaluateAll((rs) => rs.map((r) => r.dataset.threadId))
      ).sort(),
      [0, 1, 2, 3].map((i) => threads[i].id).sort(),
    );
    await query.fill("");
    await menuFor(0);
    assert(
      await menuBrowse.isVisible(),
      "A project row should offer Browse project sessions",
    );
    await use(menuBrowse);
    await dialog.getByRole("heading", { name: "Project sessions" }).waitFor();
    assert.match(await input.getAttribute("placeholder"), /case.sensitive/i);
    await more.waitFor();
    await expectRows([0, 1, 3, 5]);
    for (const field of await active.locator(".option-name > *").all()) {
      assert(
        await field.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return el.clientWidth + 1 >= text.getBoundingClientRect().width;
        }),
        `The session label is clipped at ${width}px`,
      );
    }
    await input.press("ArrowDown");
    const before = await active.locator("strong").innerText();
    failMore = true;
    await use(more);
    await retry.waitFor();
    await expectRows([0, 1, 3, 5]);
    await use(retry);
    await expectRows([0, 1, 3, 5, 6]);
    assert.equal(await active.locator("strong").innerText(), before);
    assert(
      requests.every(
        (q) => q.projectId === north && q.currentAccountOnly === true && !q.cwd,
      ),
    );
    assert(
      requests.filter(
        (q) => q.cursor === "next-project-page" && !q.sourceKinds?.length,
      ).length >= 2,
    );
    await input.fill("older");
    await expectRows([]);
    await dialog
      .getByRole("status")
      .filter({ hasText: /no matching sessions.*capitalization/i })
      .waitFor();
    await input.fill("Blue ink");
    await expectRows([5]);
    const snippet = active.locator("small").filter({ hasText: "Preview" });
    assert.equal(await snippet.locator("mark").innerText(), "Blue ink");
    assert(
      await snippet.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return [...el.querySelector("mark").getClientRects()].every(
          (r) =>
            r.left >= bounds.left - 1 &&
            r.right <= bounds.right + 1 &&
            r.top >= bounds.top - 1 &&
            r.bottom <= bounds.bottom + 1,
        );
      }),
      "The matched preview text should be visible",
    );
    await input.fill("Older");
    await expectRows([5, 6]);
    for (const term of ["older", "Blue ink", "Older"])
      assert(
        requests.some(
          (q) =>
            q.searchTerm === term &&
            q.projectId === north &&
            q.currentAccountOnly,
        ),
      );
    await input.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(
      await row(0)
        .locator("xpath=ancestor::li[1]")
        .evaluate((el) => el.contains(document.activeElement)),
    );
    await menuFor(4);
    assert(await menuBrowse.isHidden());
    await page.keyboard.press("Escape");

    await use(groupBrowse(north));
    await more.waitFor();
    assert(
      (await dialog.getAttribute("aria-describedby")) &&
        (await groupBrowse(north).getAttribute("aria-description")),
    );
    await input.fill("Older draft 1");
    await expectRows([5]);
    privateIds.add(threads[5].id);
    if (phone) await options.first().tap();
    else await input.press("Enter");
    await options
      .filter({ hasText: threads[5].name })
      .waitFor({ state: "hidden" });
    assert(await dialog.isVisible());
    assert.deepEqual(resumes, []);
    assert(requests.some((q) => q.includedThreadIds?.includes(threads[5].id)));
    await input.fill("Older draft 2");
    await expectRows([6]);
    const former = threads[6].projectId;
    opening = () => {
      threads[6].projectId = south;
      socket.send(
        JSON.stringify({
          method: "thread/project/updated",
          params: { threadId: threads[6].id, projectId: south },
        }),
      );
    };
    if (phone) await options.first().tap();
    else await input.press("Enter");
    await options
      .filter({ hasText: threads[6].name })
      .waitFor({ state: "hidden" });
    assert(await dialog.isVisible());
    assert.deepEqual(resumes, []);
    assert.equal(opening, null);
    threads[6].projectId = former;
    socket.send(
      JSON.stringify({
        method: "thread/project/updated",
        params: { threadId: threads[6].id, projectId: former },
      }),
    );
    await input.fill("Older draft");
    await expectRows([6]);
    const lookupAt = requests.length;
    legacyLookup = true;
    if (phone) await options.first().tap();
    else await input.press("Enter");
    await page
      .locator("#conversation-title")
      .getByText(threads[6].name, { exact: true })
      .waitFor();
    assert.deepEqual(resumes, [threads[6].id]);
    assert(
      requests
        .slice(lookupAt)
        .some(
          (q) =>
            q.projectId === north &&
            !q.includedThreadIds &&
            q.currentAccountOnly,
        ),
    );
    await use(page.locator("#back"));
    await use(groupBrowse(south));
    await expectRows([2]);
    await input.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(
      await groupBrowse(south).evaluate((el) => el === document.activeElement),
    );

    hold = true;
    await use(groupBrowse(north));
    for (let i = 0; !held && i < 100; i++) await page.waitForTimeout(20);
    assert(held);
    current = false;
    socket.send(JSON.stringify({ method: "account/updated", params: {} }));
    await dialog.waitFor({ state: "hidden" });
    held();
    await row(0).waitFor({ state: "hidden" });
    await use(groupBrowse(south));
    await expectRows([2]);
    assert.deepEqual(resumes, [threads[6].id]);
    assert(!reads.some(([, key]) => key === threads[7].id));
  } finally {
    await page.close();
  }
}
(async () => {
  const browser = await (
    process.argv.includes("--webkit") ? webkit : chromium
  ).launch();
  try {
    for (const width of [1360, 320]) {
      try {
        await verify(browser, width);
      } catch (error) {
        console.error(`${width}px`, error);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
