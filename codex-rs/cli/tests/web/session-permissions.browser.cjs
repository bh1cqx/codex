// Local, synthetic sessions cover mode selection and stale-event handling without executing commands.
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const [a, b, readonly, unknown] = [1, 2, 3, 4].map(
  (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
);
const workspace = ":workspace",
  read = ":read-only",
  full = ":danger-full-access",
  custom = "team-fixture",
  disabled = "prohibited-fixture";
const modes = [
  { id: workspace, label: "Ask for approval" },
  { id: ":approve-for-me", label: "Approve for me" },
  { id: full, label: "Full Access", requiresConfirmation: true },
  { id: read, label: "Read Only" },
  { id: custom, label: "team-fixture" },
  {
    id: disabled,
    label: "prohibited-fixture",
    disabledReason: "Disabled by requirements",
  },
].map((m) => ({
  description: "Test permission mode",
  disabledReason: null,
  requiresConfirmation: false,
  ...m,
}));
function settings(id) {
  const normal = id !== full;
  return {
    cwd: "/project",
    model: "fixture",
    modelProvider: "fixture",
    effort: "medium",
    summary: null,
    collaborationMode: {
      mode: "default",
      settings: { model: "fixture", reasoning_effort: "medium" },
    },
    approvalPolicy: normal ? "on-request" : "never",
    approvalsReviewer: "user",
    activePermissionProfile: id ? { id, extends: null } : null,
    sandboxPolicy:
      id === workspace
        ? { type: "workspaceWrite", writableRoots: [], networkAccess: false }
        : id === read
          ? { type: "readOnly", networkAccess: false }
          : id === full
            ? { type: "dangerFullAccess" }
            : { type: "externalSandbox", networkAccess: "enabled" },
  };
}
function source() {
  const current = new Map([
      [a, read],
      [b, workspace],
      [readonly, read],
      [unknown, null],
    ]),
    calls = [],
    peers = new Set();
  const api = {
    calls,
    hold: null,
    reject: false,
    external(id, mode) {
      current.set(id, mode);
      for (const ws of peers)
        ws.send(
          JSON.stringify({
            method: "thread/settings/updated",
            params: { threadId: id, threadSettings: settings(mode) },
          }),
        );
    },
    handle({ peer, id, method, params }) {
      peers.add(peer);
      const send = (result) => peer.send(JSON.stringify({ id, result }));
      const fail = (message) =>
        peer.send(JSON.stringify({ id, error: { code: -32602, message } }));
      if (method === "thread/resume") {
        const model = settings(current.get(params.threadId));
        send({
          ...model,
          sandbox: model.sandboxPolicy,
          thread: {
            id: params.threadId,
            name: "Fixture " + params.threadId.slice(-1),
            status: { type: "idle" },
            cwd: "/project",
            canAcceptDirectInput: params.threadId !== readonly,
            parentThreadId: params.threadId === readonly ? a : null,
          },
          initialTurnsPage: { data: [], nextCursor: null },
        });
        return true;
      }
      if (method === "web/permissionModes/list") {
        calls.push({ method, params });
        send({ modes });
        return true;
      }
      if (method === "web/permissionModes/set") {
        calls.push({ method, params });
        if (api.reject) {
          fail("Policy rejected the selected preset");
          return true;
        }
        const finish = () => {
          api.external(params.threadId, params.id);
          send({});
        };
        if (api.hold) api.hold(finish);
        else finish();
        return true;
      }
      if (
        method === "config/write" ||
        method === "config/value/write" ||
        method === "thread/settings/update"
      )
        assert.fail("Browser wrote outside the permission-mode bridge");
      return false;
    },
  };
  return api;
}
const selector = (p) =>
  p.getByRole("combobox", { name: "Session permissions", exact: true });
const background = (node) =>
  node.evaluate((el) => getComputedStyle(el).backgroundColor);
async function checkPaintedFill(field) {
  const png = await field.screenshot({ scale: "css" });
  const { expected, samples } = await field.evaluate(async (el, data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    // Sample the fill above the text, away from the rounded border and arrow.
    const samples = [0.25, 0.5, 0.75].map((x) => pixel(image.width * x, 5));
    ctx.fillStyle = getComputedStyle(el).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    return { expected: pixel(0, 0), samples };
  }, png.toString("base64"));
  for (const sample of samples)
    assert(
      sample.every((value, i) => Math.abs(value - expected[i]) <= 2),
      `Full Access painted ${sample}; expected ${expected}`,
    );
}
const setCalls = (srv) =>
  srv.calls
    .filter((x) => x.method === "web/permissionModes/set")
    .map((x) => x.params);
const ensureMode = (p, value) =>
  p.waitForFunction(
    (mode) => document.getElementById("session-permissions")?.value === mode,
    value,
  );
async function select(p, value) {
  const s = selector(p);
  await s.focus();
  await s.locator(`option[value="${value}"]`).waitFor({ state: "attached" });
  await s.selectOption(value);
}
async function verify(browser) {
  const ctx = await browser.newContext({
    viewport: { width: 1380, height: 810 },
  });
  try {
    const srv = source();
    await fixture([a, b, readonly, unknown], (q) => srv.handle(q))(ctx);
    const page = await ctx.newPage();
    await page.goto(origin + "/#token=test");
    const row = (id) => page.locator(`[data-thread-id="${id}"]`);
    await row(a).click();
    const field = selector(page);
    await field.waitFor();
    await ensureMode(page, read);
    const neutral = await background(field);
    assert.equal(
      await field.locator("option:checked").textContent(),
      "Read Only",
    );
    await select(page, workspace);
    await ensureMode(page, workspace);
    assert.deepEqual(setCalls(srv), [{ threadId: a, id: workspace }]);
    srv.external(a, read);
    await ensureMode(page, read);
    await select(page, full);
    const dialog = page.getByRole("dialog", {
      name: "Enable full access?",
      exact: true,
    });
    await dialog.waitFor();
    assert.equal(await background(field), neutral);
    assert.equal(setCalls(srv).length, 1);
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    assert(await cancel.evaluate((e) => document.activeElement === e));
    await cancel.click();
    await ensureMode(page, read);
    assert.equal(await background(field), neutral);
    // Replacing the session's policy while confirmation is open invalidates the old decision.
    await select(page, full);
    await dialog.waitFor();
    srv.external(a, workspace);
    await ensureMode(page, workspace);
    if (await dialog.isVisible())
      await dialog
        .getByRole("button", { name: "Enable full access", exact: true })
        .click();
    assert.equal(setCalls(srv).length, 1);
    srv.external(a, read);
    await ensureMode(page, read);
    await select(page, full);
    await dialog
      .getByRole("button", { name: "Enable full access", exact: true })
      .click();
    await ensureMode(page, full);
    const highlighted = await background(field);
    assert.notEqual(
      highlighted,
      neutral,
      "Full Access needs its own background",
    );
    assert.deepEqual(setCalls(srv).at(-1), { threadId: a, id: full });
    await page.locator("#session-runtime").click();
    const status = page.getByRole("dialog", { name: "Session status" });
    await status.getByRole("tab", { name: "Details" }).click();
    const permissionValue = status
      .getByText("Full Access", { exact: true })
      .first();
    assert.equal(await background(permissionValue), highlighted);
    srv.external(a, "Full Access");
    await ensureMode(page, "Full Access");
    assert.equal(await background(field), neutral);
    assert.notEqual(await background(permissionValue), highlighted);
    srv.external(a, full);
    await ensureMode(page, full);
    await status.getByRole("button", { name: "Close", exact: true }).click();
    await field.focus();
    await field
      .locator(`option[value="${disabled}"]`)
      .waitFor({ state: "attached" });
    assert(await field.locator(`option[value="${disabled}"]`).isDisabled());
    const before = setCalls(srv).length;
    await field.evaluate((node, id) => {
      node.value = id;
      node.dispatchEvent(new Event("change", { bubbles: true }));
    }, disabled);
    assert.equal(setCalls(srv).length, before);
    srv.reject = true;
    await select(page, workspace);
    await page
      .getByText(/Policy rejected the selected preset/)
      .first()
      .waitFor();
    await ensureMode(page, full);
    assert.equal(await background(field), highlighted);
    srv.reject = false;
    let release;
    const sent = new Promise(
      (ok) =>
        (srv.hold = (fn) => {
          release = fn;
          ok();
        }),
    );
    await select(page, custom);
    await sent;
    await row(b).click();
    await ensureMode(page, workspace);
    assert.equal(await background(field), neutral);
    release();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions").value === ":workspace",
    );
    await row(a).click();
    await ensureMode(page, custom);
    assert.deepEqual(setCalls(srv).at(-1), { threadId: a, id: custom });
    await row(readonly).click();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions")?.disabled &&
        document.getElementById("session-permissions")?.value === ":read-only",
    );
    assert.equal(
      await field.locator("option:checked").textContent(),
      "Read Only",
    );
    srv.external(readonly, full);
    await ensureMode(page, full);
    assert(await field.isDisabled());
    assert.equal(await background(field), highlighted);
    const count = setCalls(srv).length;
    await row(unknown).click();
    await page.waitForFunction(
      () =>
        document.getElementById("session-permissions")?.value === "" &&
        !document.getElementById("session-permissions").disabled,
    );
    assert(
      !["Read Only", "Ask for approval", "Full Access"].includes(
        await field.locator("option:checked").textContent(),
      ),
    );
    assert.equal(setCalls(srv).length, count);
    const [pop] = await Promise.all([
      ctx.waitForEvent("page"),
      page
        .getByRole("button", { name: "Pop out session", exact: true })
        .click(),
    ]);
    await selector(pop).waitFor();
    assert.equal(new URL(pop.url()).searchParams.get("view"), "session");
    await pop.close();
  } finally {
    await ctx.close();
  }
}
async function smallScreen(browser) {
  const context = await browser.newContext({
    viewport: { width: 320, height: 710 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  try {
    const srv = source();
    let socket;
    let prefs = { palette: "github", colorScheme: "dark" };
    await fixture([a, b], (q) => {
      socket = q.peer;
      if (q.method === "web/preferences/update")
        prefs = { ...prefs, ...q.params };
      else if (q.method !== "web/preferences/get") return srv.handle(q);
      socket.send(JSON.stringify({ id: q.id, result: prefs }));
      return true;
    })(context);
    const page = await context.newPage();
    await page.goto(origin + "/#token=test");
    await page.locator(`[data-thread-id="${a}"]`).tap();
    const toggle = page.locator("#session-details-toggle");
    await ensureMode(page, read);
    const neutralToggle = await background(toggle);
    const box = await toggle.boundingBox();
    srv.external(a, full);
    await ensureMode(page, full);
    const activeToggle = await background(toggle);
    assert.notEqual(activeToggle, neutralToggle);
    assert(
      await page
        .getByRole("button", { name: "Session details", exact: true })
        .isVisible(),
    );
    assert.deepEqual(await toggle.boundingBox(), box);
    assert.equal(
      await toggle.locator("use").getAttribute("href"),
      "#lock-open",
    );
    assert.match(await toggle.getAttribute("aria-description"), /Full Access/);
    await checkPaintedFill(toggle);
    srv.external(a, "Full Access");
    await ensureMode(page, "Full Access");
    assert.equal(await background(toggle), neutralToggle);
    assert.equal(await toggle.getAttribute("aria-description"), null);
    srv.external(a, full);
    await ensureMode(page, full);
    await toggle.tap();
    assert.equal(await background(toggle), neutralToggle);
    const field = selector(page);
    const bounds = await field.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 321);
    await checkPaintedFill(field);
    const highlighted = await background(field);
    await select(page, workspace);
    await ensureMode(page, workspace);
    assert.notEqual(await background(field), highlighted);
    await toggle.tap();
    srv.external(a, full);
    await ensureMode(page, full);

    for (const action of ["Cancel", "Save"]) {
      await page.locator("#preferences").tap();
      const dialog = page.getByRole("dialog", { name: "Preferences" });
      const section = dialog.locator("#header-preferences");
      if (!(await section.evaluate((el) => el.open)))
        await section.locator("summary").tap();
      await section
        .getByRole("checkbox", { name: "Mobile: Permissions" })
        .uncheck();
      assert.equal(await background(toggle), neutralToggle);
      assert.equal(await toggle.getAttribute("aria-description"), null);
      await dialog.getByRole("button", { name: action, exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });
      if (action === "Cancel")
        await page.locator("#session-details-toggle.full-access").waitFor();
      assert.equal(
        await background(toggle),
        action === "Cancel" ? activeToggle : neutralToggle,
      );
    }
    await toggle.tap();
    assert(await field.isHidden());
    await toggle.tap();
    socket.send(
      JSON.stringify({
        method: "web/preferences/changed",
        params: { ...prefs, mobileHeader: { permissions: true } },
      }),
    );
    await page.locator("#session-details-toggle.full-access").waitFor();
    await page.locator("#back").tap();
    await page.locator(`[data-thread-id="${b}"]`).tap();
    await ensureMode(page, workspace);
    assert.equal(await background(toggle), neutralToggle);
    srv.external(b, full);
    await ensureMode(page, full);
    await socket.close({ code: 1000 });
    await page.locator('#connection[data-state="disconnected"]').waitFor();
    assert.equal(await background(toggle), neutralToggle);
    assert.equal(await toggle.getAttribute("aria-description"), null);
    assert.deepEqual(setCalls(srv), [{ threadId: a, id: workspace }]);
  } finally {
    await context.close();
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
      await verify(b);
      await smallScreen(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
