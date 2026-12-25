const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function check(browser, width, height, touch) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(10000);
  const hit = button => touch ? button.tap() : button.click();
  const main = page.locator("#dialog"), picker = page.getByRole("dialog", { name: "Choose a directory" });
  const browse = main.getByRole("button", { name: "Browse folders" });
  const filter = picker.getByRole("searchbox", { name: "Filter folders" });
  const up = picker.getByRole("button", { name: "Parent directory" });
  const use = picker.getByRole("button", { name: "Use this directory" });
  const launch = picker.getByRole("button", { name: "Launch directory" });
  const folder = name => picker.getByRole("group", { name: "Folders" }).getByRole("button", { name, exact: true });
  const address = picker.locator("#host-directory-path");
  async function goToPath(path) {
    await hit(picker.getByRole("button", {name:"Go to folder by path"}));
    const editor = page.getByRole("dialog", {name:"Go to folder",exact:true});
    await editor.getByRole("textbox", {name:"Folder path"}).fill(path);
    await hit(editor.getByRole("button", {name:"Go",exact:true}));
    await expect(editor).toHaveCount(0);
    await expect(use).toBeEnabled();
  }
  const unseen = "/workspace/Study Ω", leaf = unseen + "/<draft> ";
  const paths = new Map([
    ["/", ["workspace", "project"]], ["/project", []],
    ["/workspace", [".settings", "Study Ω", "Slow", ...Array.from({length: 130}, (_, i) => "Work " + String(i).padStart(3, "0"))]],
    [unseen, ["<draft> "]], [leaf, []], ["/workspace/Slow", []],
  ]);
  const owner = "00000000-0000-4000-8000-000000000001";
  const created = "00000000-0000-4000-8000-000000000002";
  const starts = [], reviews = [], requests = [], errors = [];
  let releaseSlow, releasePicker, moduleRequests = 0;
  function row(id, name, cwd) {
    return { id, name, cwd, updatedAt: 1, source: "cli", historyMode: "paginated",
      status: { type: "idle" }, canAcceptDirectInput: true, modelProvider: "openai" };
  }
  const rows = [row(owner, "Existing session", "/project")];
  try {
    page.on("pageerror", e => errors.push(e.message));
    await fixture([owner], ({ peer, id, method, params }) => {
      const respond = result => peer.send(JSON.stringify({id, result}));
      if (method === "initialize") respond({ userAgent: "codex/0.177.4" });
      else if (method === "web/catalogViews/owner") respond({ owner: "a".repeat(64), accountPrincipal: true });
      else if (method === "thread/start") {
        starts.push(params.cwd);
        rows.push(row(created, "Chosen workspace", params.cwd));
        respond({ thread: rows.at(-1), cwd: params.cwd, model: "test", modelProvider: "openai" });
      } else if (method === "thread/list") {
        respond({ data: params.archived || params.sectionId || params.sourceKinds?.length ? [] :
          rows.filter(r => !params.cwd || r.cwd === params.cwd), nextCursor: null });
      } else if (method === "thread/read" || method === "thread/resume") {
        respond({ thread: rows.find(r => r.id === params.threadId), initialTurnsPage: { data: [], nextCursor: null } });
      } else if (method === "web/sessionDirectory/preview") {
        reviews.push(params);
        respond({ operationId: owner, threadId: owner, sourceCwd: "/project", destinationCwd: unseen,
          mode: "start", trust: "trusted", trustRoot: unseen, permissions: { profile: "Workspace write", workspaceRoots: [unseen] } });
      } else return false;
      return true;
    })(page);
    await page.route("**/directory-picker.js*", async route => {
      moduleRequests++;
      if (!touch && moduleRequests === 1) return route.abort();
      if (width === 320 && moduleRequests === 1)
        await new Promise(resolve => { releasePicker = resolve; });
      await route.fallback();
    });
    await page.route("**/local-file/directories", async route => {
      assert.equal(route.request().method(), "POST");
      assert.equal((await route.request().allHeaders()).authorization, "Bearer test");
      const path = route.request().postDataJSON().path || "/workspace";
      requests.push(path);
      if (path === "/workspace/Slow") await new Promise(resolve => { releaseSlow = resolve; });
      const names = paths.get(path);
      const parent = path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
      const body = names ? { path, parent, directories: names.map(name => ({ name, path: (path === "/" ? "" : path) + "/" + name })) }
        : { error: "Directory is unavailable" };
      await route.fulfill({status: names ? 200 : 400, json: body}).catch(() => {});
    });
    await page.goto(origin + "/#token=test");
    const session = page.locator('.session-row[data-thread-id="' + owner + '"]');
    await session.waitFor();
    await hit(page.locator("#new-session"));
    const field = main.getByLabel("Working directory (optional)");
    await expect(field).toHaveValue("");
    assert.equal(moduleRequests, 0);
    if (!touch) {
      await hit(browse);
      await expect(main.getByRole("alert")).toBeVisible();
      await expect(browse).toBeEnabled();
      assert.deepEqual(requests, []);
    } else if (width === 320) {
      await hit(browse);
      await expect.poll(() => Boolean(releasePicker)).toBe(true);
      await hit(main.getByRole("button", { name: "Cancel", exact: true }));
      releasePicker();
      await hit(page.locator("#new-session"));
      await expect(field).toHaveValue("");
      await expect(picker).toBeHidden();
      assert.deepEqual(requests, []);
    }
    await hit(browse);
    await expect(address).toHaveText("/workspace");
    await expect(folder(".settings")).toBeVisible();
    if (touch) assert((await folder("Study Ω").boundingBox()).height >= 44);
    else await expect(filter).toBeFocused();
    await hit(picker.getByRole("button",{name:"Show more folders"}));
    await expect(folder("Work 129")).toBeVisible();
    await filter.fill("study");
    await expect(picker.locator(".host-directory-row")).toHaveCount(1);
    await filter.press("ArrowDown");
    await expect(folder("Study Ω")).toBeFocused();
    await folder("Study Ω").press("Enter");
    await expect(address).toHaveText(unseen);
    await hit(up);
    await expect(folder("Study Ω")).toBeVisible();
    await expect(filter).toHaveValue("study");
    await expect(folder("Study Ω")).toBeFocused();
    await hit(up);
    await expect(address).toHaveText("/");
    await expect(up).toBeDisabled();
    await hit(launch);
    await hit(folder("Slow"));
    await expect.poll(() => typeof releaseSlow).toBe("function");
    await hit(launch);
    await expect(folder("Study Ω")).toBeVisible();
    releaseSlow();
    await hit(picker.getByRole("button", {name:"Cancel"}));
    await expect(field).toHaveValue("");
    await expect(browse).toBeFocused();

    await hit(browse);
    await hit(folder("Study Ω"));
    await hit(folder("<draft>\\x20"));
    await expect(use).toBeEnabled();
    paths.delete(leaf);
    await hit(use);
    await expect(picker.getByRole("status")).toHaveText("Directory is unavailable");
    await expect(use).toBeDisabled();
    await expect(field).toHaveValue("");
    paths.set(leaf, []);
    await hit(picker.getByRole("button",{name:"Retry"}));
    await expect(use).toBeEnabled();
    if (touch) await hit(use);
    else {
      await use.focus();
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await expect(picker).toBeVisible();
      await page.keyboard.up("Enter");
    }
    await expect(picker).toBeHidden();
    await expect(field).toHaveValue(unseen + "/<draft>\\x20");
    assert.deepEqual(starts, []);
    await hit(main.getByRole("button", {name:"Create session",exact:true}));
    await expect.poll(() => starts).toEqual([leaf]);
    await expect(main).toBeHidden();

    // Start the other two selection paths from fresh application state.
    await page.goto(origin + "/#token=test");
    await session.waitFor();
    await hit(page.locator("#filter-directory"));
    await hit(browse);
    await goToPath(unseen);
    await hit(use);
    await expect(main).toBeHidden();
    await expect(page.locator("#clear-directory")).toBeVisible();
    await hit(page.locator("#clear-directory"));
    await hit(session);
    await expect(page.locator("#attach-image")).toBeEnabled();
    await hit(page.getByRole("button", {name:"Session actions",exact:true}));
    await hit(page.locator('[data-action="change-directory"]'));
    await hit(browse);
    await expect(address).toHaveText("/project");
    await hit(launch);
    await goToPath(unseen);
    await hit(use);
    await expect(main.getByLabel("Destination directory")).toHaveValue(unseen);
    assert.deepEqual(reviews, []);
    await hit(main.getByRole("button", {name:"Review directory"}));
    await expect.poll(() => reviews.length).toBe(1);
    assert.deepEqual(reviews[0], { threadId: owner, directory: unseen });
    assert.deepEqual(starts, [leaf]);
    assert(requests.includes("/") && requests.includes(leaf));
    assert.deepEqual(errors, []);
  } finally { releasePicker?.(); releaseSlow?.(); await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try {
    for (const [width, height, touch] of [[1200, 800, false], [320, 520, true], [568, 320, true]])
      await check(browser, width, height, touch);
  } finally { await browser.close(); }
})().catch(e => {console.error(e);process.exitCode = 1;});
