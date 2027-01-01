const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");
const { mockPreferences } = require("./preferences.browser.cjs");

const id = "00000000-0000-4000-8000-000000000001";
const row = { id, name: "Reading notes", preview: "Read the report", cwd: "/project",
  updatedAt: 20, status: { type: "active", activeFlags: ["waitingOnApproval"] }, historyMode: "paginated", canAcceptDirectInput: true };
const turn = { id: "last", status: "completed", items: [
  { id: "answer", type: "agentMessage", phase: "final_answer", text: "Read `report.txt` before saving." },
] };

function host() {
  const model = mockPreferences();
  model.replaceOnDisk({ ...model.current, fontFamilies: {}, desktopFontSizes: { prompt: 17, other: 20 },
    mobileFontSizes: { reply: 16, other: 18 }, desktopViewerFontSize: 19, mobileViewerFontSize: 15, copyFormat: "markdown" });
  const patches = [];
  const setup = fixture([id], (request) => {
    const { method, params, peer } = request;
    const reply = (result) => peer.send(JSON.stringify({ id: request.id, result }));
    if (method === "web/preferences/update") {
      patches.push(params);
      const next = { ...model.current, ...params };
      for (const key of ["fontFamilies", "desktopFontSizes", "mobileFontSizes"])
        if (params[key]) {
          next[key] = { ...model.current[key], ...params[key] };
          for (const role of Object.keys(next[key])) if (next[key][role] === null) delete next[key][role];
        }
      for (const key of ["desktopViewerFontSize", "mobileViewerFontSize"])
        if (next[key] === null) delete next[key];
      model.replaceOnDisk(next);
      return model.handle({ ...request, params: {} });
    }
    if (model.handle(request)) return true;
    if (method === "initialize") {
      reply({ userAgent: "codex/0.181.0", webCatalogBoot: true });
    } else if (method === "thread/list" && !params.archived) {
      reply({ data: params.sectionId ? [] : [row], nextCursor: null, readStates: {} });
    } else if (method === "thread/resume") {
      reply({ thread: row, initialTurnsPage: { data: [turn], nextCursor: null } });
    } else return false;
    return true;
  });
  return { model, patches, setup };
}

const family = (page, selector, expected) =>
  expect(page.locator(selector).first()).toHaveCSS("font-family", expected);

async function open(page) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Preferences", exact: true });
  await editor.locator("#font-families").waitFor();
  await expect(editor.getByRole("combobox", { name: "Session titles", exact: true })).toBeVisible();
  return editor;
}

async function verify(browser) {
  const service = host();
  const desktop = await browser.newContext({ viewport: { width: 1100, height: 960 } });
  const mobile = await browser.newContext({ viewport: { width: 365, height: 800 }, hasTouch: true });
  try {
    await Promise.all([service.setup(desktop), service.setup(mobile)]);
    const tab = await desktop.newPage(), pop = await mobile.newPage();
    await Promise.all([tab.goto(origin + "/#token=test"), pop.goto(origin + "/?view=session&thread=" + id + "#token=test")]);
    await family(tab, ".row-title", /Palatino/);
    await family(pop, '[data-item-id="answer"] code', /monospace/);

    let editor = await open(tab);
    const choose = (label, value) => editor.getByRole("combobox", { name: label, exact: true }).selectOption(value);
    const picker = role => `#font-families [data-font-role="${role}"]`;
    await family(tab, picker("title"), /Palatino/);
    await family(tab, picker("code"), /monospace/);
    await choose("General font", "georgia");
    await family(tab, ".row-title", /Georgia/);
    await family(tab, "#catalog", /Georgia/);
    await family(tab, "#font-families", /Georgia/);
    await family(tab, ".theme-preview-row code", /monospace/);
    await choose("Session list", "verdana");
    await family(tab, ".row-title", /Verdana/);
    await family(tab, ".theme-preview-head strong", /Verdana/);
    await family(tab, picker("title"), /Verdana/);
    await family(tab, ".theme-preview-head .pill", /Verdana/);
    await choose("Session titles", "palatino");
    await choose("Theme", "nord");
    await editor.getByRole("radio", { name: "Dark", exact: true }).check();
    await choose("Conversation", "inter");
    await choose("Code", "georgia");
    await family(tab, ".row-title", /Palatino/);
    await family(tab, ".row-project", /Verdana/);
    await family(tab, ".theme-preview-head strong", /Palatino/);
    await family(tab, ".theme-preview-row:last-child > :last-child", /Inter/);
    await family(tab, ".theme-preview-row code", /Georgia/);
    await family(tab, picker("code"), /Georgia/);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toBeHidden();
    await family(pop, "#conversation-title", /Palatino/);
    await family(pop, '[data-item-id="answer"] p', /Inter/);
    await family(pop, '[data-item-id="answer"] code', /Georgia/);
    await tab.locator('#filters [data-filter="attention"]').click();
    await tab.locator("#open-decision-inbox").click();
    await family(tab, ".inbox-session", /Palatino/);
    await family(tab, ".inbox-cwd", /Verdana/);
    await tab.locator(".inbox-entry").click();
    await family(tab, "#inbox-owner", /Palatino/);
    await family(tab, "#inbox-directory", /Inter/);
    await tab.locator("#inbox-close").click();
    await tab.locator('#filters [data-filter="all"]').click();
    const families = { general: "georgia", title: "palatino", list: "verdana", session: "inter", code: "georgia" };
    assert.deepEqual(service.patches, [{ fontFamilies: families, palette: "nord", colorScheme: "dark" }]);

    editor = await open(tab);
    await choose("Theme", "aurora");
    await editor.getByRole("radio", { name: "Light", exact: true }).check();
    await choose("Desktop other text size", "24");
    await expect(tab.locator(".row-title").first()).toHaveCSS("font-size", "26px");
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const warm = await desktop.newPage();
    try {
      await warm.route("**/app.js", async route => { await held; await route.fallback(); });
      await warm.goto(origin + "/#token=test", { waitUntil: "commit" });
      await family(warm, "#session-list[data-boot-rows] .row-title", /Palatino/);
      await family(warm, "#session-list[data-boot-rows] .row-project", /Verdana/);
      await expect(warm.locator("html")).toHaveAttribute("data-palette", "nord");
      await expect(warm.locator("html")).toHaveCSS("color-scheme", "dark");
      const title = warm.locator("#session-list[data-boot-rows] .row-title").first();
      await expect(title).toHaveCSS("font-size", "22px");
      await warm.setViewportSize({ width: 365, height: 800 });
      await expect(title).toHaveCSS("font-size", "20px");
      service.model.replaceOnDisk({ ...service.model.current, palette: "lagoon", colorScheme: "system",
        mobileFontSizes: { reply: 16, other: 21 } });
      release();
      await expect(warm.locator("html")).toHaveAttribute("data-palette", "lagoon");
      await expect(warm.locator("html")).toHaveAttribute("data-color-scheme", "system");
      await expect(warm.locator(".row-title").first()).toHaveCSS("font-size", "23px");
    } finally { release(); await warm.close(); }
    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(tab.locator(".row-title").first()).toHaveCSS("font-size", "22px");

    editor = await open(tab);
    const restore = () => editor.getByRole("button", { name: "Restore default fonts" }).click();
    await restore();
    await expect(editor.getByRole("combobox", { name: "General font" })).toHaveValue("");
    await expect(editor.getByRole("combobox", { name: "Desktop font size", exact: true })).toHaveValue("14");
    await editor.getByRole("button", { name: "Cancel" }).click();
    await family(tab, "#catalog", /Verdana/);
    assert.equal(service.patches.length, 1);

    editor = await open(tab);
    await choose("Theme", "codex");
    await restore();
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(editor).toBeHidden();
    await family(pop, '[data-item-id="answer"] p', /monospace/);
    await family(pop, '[data-item-id="answer"] code', /monospace/);
    assert.deepEqual(service.patches[1], {
      palette: "codex", fontFamilies: Object.fromEntries(Object.keys(families).map(k => [k, null])),
      desktopFontSizes: { prompt: null, other: null }, mobileFontSizes: { reply: null, other: null }, desktopViewerFontSize: null, mobileViewerFontSize: null,
    });
    assert.equal(service.model.current.copyFormat, "markdown");
    assert.equal(await tab.evaluate(() => localStorage.getItem("codex-web-font-families")), null);

    editor = await open(tab);
    await restore();
    const save = editor.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await choose("General font", "georgia");
    await save.click();
    await expect(editor).toBeHidden();
    editor = await open(tab);
    await restore();
    await pop.goto(origin + "/#token=test");
    const other = await open(pop);
    const codeFont = other.getByRole("combobox", { name: "Code", exact: true });
    assert(await codeFont.evaluate(select => {
      const width = select.offsetWidth;
      select.style.width = "max-content";
      const fits = select.offsetWidth <= width;
      select.style.removeProperty("width");
      return fits;
    }), "The code font control has room for its options on a phone");
    await other.getByRole("combobox", { name: "Mobile font size", exact: true }).selectOption("18");
    await other.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor.getByRole("combobox", { name: "Mobile font size", exact: true })).toHaveValue("18");
    await save.click();
    await expect(editor).toBeHidden();
    assert.deepEqual(service.patches.slice(2), [
      { fontFamilies: { general: "georgia" } }, { mobileViewerFontSize: 18 }, { fontFamilies: { general: null } },
    ]);
    assert.equal(service.model.current.mobileViewerFontSize, 18);
  } finally { await Promise.all([desktop.close(), mobile.close()]); }
}

if (require.main === module)
  (async () => {
    const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
    try { await verify(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
