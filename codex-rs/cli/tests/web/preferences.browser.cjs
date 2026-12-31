// Run with Playwright installed. Browser profiles use independent, empty storage.
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");

const previewPalettes = [
  "aurora",
  "catppuccin",
  "nord",
  "solarized",
  "tokyo-night",
  "ember",
  "lagoon",
  "velvet",
];
const defaults = {
  colorScheme: "system",
  palette: "github",
  desktopActivityGroups: "expanded",
  mobileActivityGroups: "collapsed",
};
const capitalize = (value) => value[0].toUpperCase() + value.slice(1);

function settings(page) {
  return page.getByRole("dialog", { name: "Preferences", exact: true });
}
async function showSettings(page) {
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  await settings(page).waitFor();
  return settings(page);
}
async function applied(page, { colorScheme, palette }) {
  await page.waitForFunction(
    ([scheme, colors]) => {
      const root = document.documentElement.dataset;
      return root.colorScheme === scheme && root.palette === colors;
    },
    [colorScheme, palette],
  );
}
async function save(page, changes) {
  const dialog = await showSettings(page);
  for (const [key, value] of Object.entries(changes)) {
    if (key === "palette" || key === "copyFormat")
      await dialog
        .getByRole("combobox", {
          name: key === "palette" ? "Theme" : "Default copy format",
          exact: true,
        })
        .selectOption(value);
    else if (key === "desktopActivityGroups" || key === "mobileActivityGroups")
      await deviceChoice(
        dialog,
        key === "desktopActivityGroups" ? "Desktop" : "Mobile",
        value,
      ).check();
    else
      await dialog
        .getByRole("radio", { name: capitalize(value), exact: true })
        .check();
  }
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}
function deviceChoice(dialog, device, value) {
  return dialog
    .getByRole("group", { name: "Activity groups", exact: true })
    .getByRole("group", { name: device, exact: true })
    .getByRole("radio", { name: capitalize(value), exact: true });
}
async function checkDeviceChoices(dialog, desktop, mobile) {
  assert(await deviceChoice(dialog, "Desktop", desktop).isChecked());
  assert(await deviceChoice(dialog, "Mobile", mobile).isChecked());
  assert.equal(
    await dialog
      .getByRole("radio", { name: "Device default", exact: true })
      .count(),
    0,
  );
}
async function appearance(page) {
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      canvas: style.backgroundColor,
      bar: getComputedStyle(document.querySelector(".appbar")).backgroundColor,
      ink: style.color,
    };
  });
}
function luminance(color) {
  const [r, g, b] = color
    .match(/\d+/g)
    .slice(0, 3)
    .map((n) => {
      const srgb = Number(n) / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
async function storage(page) {
  return page.evaluate(() => ({
    local: Object.fromEntries(Object.entries(localStorage)),
    session: Object.keys(sessionStorage).filter(
      (key) => key !== "codex-web-token" && key !== "codex-web-session-visits",
    ),
    cookie: document.cookie,
  }));
}
async function verifyShared(browser, { url, threadId, setup, restart }) {
  const desktop = await browser.newContext({
    viewport: { width: 1380, height: 860 },
    colorScheme: "light",
  });
  const mobile = await browser.newContext({
    viewport: { width: 320, height: 710 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });
  const errors = [];
  async function visit(ctx, launch) {
    const page = await ctx.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    if (setup) await setup(page);
    await page.goto(launch);
    await page.locator(`.session-row[data-thread-id="${threadId}"]`).waitFor();
    return page;
  }
  try {
    const home = await visit(desktop, url),
      phone = await visit(mobile, url);
    await applied(home, defaults);
    await applied(phone, defaults);
    const light = await appearance(home),
      dark = await appearance(phone);
    assert(luminance(light.canvas) > 0.7 && luminance(dark.canvas) < 0.15);
    assert.notEqual(light.bar, dark.bar);
    await phone.locator(`.session-row[data-thread-id="${threadId}"]`).tap();
    await phone.locator("#conversation:not([hidden])").waitFor();
    const initial = await showSettings(phone);
    await checkDeviceChoices(initial, "expanded", "collapsed");
    const copyFormat = initial.getByRole("combobox", {
      name: "Default copy format",
      exact: true,
    });
    assert.equal(await copyFormat.inputValue(), "raw");
    assert.deepEqual(
      await copyFormat
        .locator("option")
        .evaluateAll((options) => options.map((o) => o.value)),
      ["raw", "markdown"],
    );
    await copyFormat.selectOption("markdown");
    await initial.getByRole("button", { name: "Cancel", exact: true }).click();
    await save(home, { copyFormat: "markdown" });
    await showSettings(phone);
    await phone.waitForFunction(
      () => document.getElementById("copy-format").value === "markdown",
    );
    await initial.getByRole("button", { name: "Cancel", exact: true }).click();
    await save(home, { colorScheme: "dark", mobileActivityGroups: "expanded" });
    await save(phone, { desktopActivityGroups: "collapsed" });
    await applied(home, { colorScheme: "dark", palette: "github" });
    await applied(phone, { colorScheme: "dark", palette: "github" });
    assert.deepEqual(await appearance(home), await appearance(phone));
    await save(phone, { palette: "classic" });
    const classicDarkChoice = { colorScheme: "dark", palette: "classic" };
    await applied(home, classicDarkChoice);
    await applied(phone, classicDarkChoice);
    const classicDark = await appearance(phone);
    assert.notDeepEqual(dark, classicDark);
    await save(phone, { colorScheme: "light" });
    const choice = {
      colorScheme: "light",
      palette: "classic",
      desktopActivityGroups: "collapsed",
      mobileActivityGroups: "expanded",
      copyFormat: "markdown",
    };
    await applied(home, choice);
    await applied(phone, choice);
    const classic = await appearance(phone);
    assert(luminance(classic.canvas) > 0.7);
    assert.notDeepEqual(light, classic);
    assert.deepEqual(classic, await appearance(home));
    const dialog = await showSettings(phone);
    const sessionColors = dialog.getByRole("group", {
      name: "Session colors",
      exact: true,
    });
    assert(
      await sessionColors
        .getByRole("radio", { name: "Marker", exact: true })
        .isChecked(),
    );
    assert(
      !(await sessionColors
        .getByRole("radio", { name: "Row background", exact: true })
        .isChecked()),
    );
    const selector = dialog.getByRole("combobox", {
      name: "Theme",
      exact: true,
    });
    assert.deepEqual(
      await selector
        .locator("option")
        .evaluateAll((rows) => rows.map((o) => [o.value, o.label])),
      [
        ["github", "GitHub"],
        ["aurora", "Aurora"],
        ["ember", "Ember"],
        ["lagoon", "Lagoon"],
        ["velvet", "Velvet"],
        ["codex", "Codex TUI"],
        ["github-dimmed", "GitHub Dimmed"],
        ["github-contrast", "GitHub High Contrast"],
        ["catppuccin", "Catppuccin"],
        ["nord", "Nord"],
        ["solarized", "Solarized"],
        ["tokyo-night", "Tokyo Night"],
        ["bright", "Bright"],
        ["classic", "Classic"],
      ],
    );
    await checkDeviceChoices(dialog, "collapsed", "expanded");
    assert(
      await dialog
        .getByRole("radio", { name: "Light", exact: true })
        .isChecked(),
    );
    assert.equal(await selector.inputValue(), "classic");
    assert(
      await phone.evaluate(() => {
        const modal = document
          .querySelector("dialog[open]")
          .getBoundingClientRect();
        const opener = document
          .getElementById("preferences")
          .getBoundingClientRect();
        return (
          [modal, opener].every(
            (r) =>
              r.left >= 0 &&
              r.right <= innerWidth + 1 &&
              r.top >= 0 &&
              r.bottom <= innerHeight + 1,
          ) && document.documentElement.scrollWidth <= innerWidth + 1
        );
      }),
    );
    await dialog.getByRole("radio", { name: "Dark", exact: true }).check();
    await phone.setViewportSize({ width: 320, height: 568 });
    await dialog.locator("#dialog-body").evaluate((el) => (el.scrollTop = 0));
    for (const name of ["Save", "Cancel"]) {
      const action = dialog.getByRole("button", { name, exact: true });
      assert(
        await action.evaluate((button) => {
          const bounds = button.getBoundingClientRect();
          return (
            bounds.top >= 0 &&
            bounds.bottom <= innerHeight &&
            button.contains(
              document.elementFromPoint(
                bounds.x + bounds.width / 2,
                bounds.y + bounds.height / 2,
              ),
            )
          );
        }),
        `${name} remains reachable without scrolling Preferences`,
      );
    }
    await phone.setViewportSize({ width: 320, height: 710 });
    const previews = new Set();
    for (const palette of previewPalettes) {
      await selector.selectOption(palette);
      await applied(phone, { colorScheme: "dark", palette });
      await applied(home, choice);
      const preview = dialog.locator(".theme-preview");
      previews.add(
        await preview.evaluate((el) =>
          [el, ...el.querySelectorAll(".theme-preview-row, code, .pill")]
            .map((node) => {
              const style = getComputedStyle(node);
              return [
                style.color,
                style.backgroundColor,
                style.borderColor,
              ].join("/");
            })
            .join("|"),
        ),
      );
    }
    assert.equal(previews.size, previewPalettes.length);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await applied(phone, choice);
    assert.deepEqual(await appearance(phone), classic);
    const editing = await showSettings(phone);
    await editing
      .getByRole("combobox", { name: "Theme", exact: true })
      .selectOption("github-dimmed");
    await applied(phone, { colorScheme: "light", palette: "github-dimmed" });
    await save(home, { palette: "bright" });
    await applied(home, { colorScheme: "light", palette: "bright" });
    await phone.keyboard.press("Escape");
    await applied(phone, { colorScheme: "light", palette: "bright" });
    for (const [i, palette] of previewPalettes.entries()) {
      await save(i % 2 === 0 ? phone : home, { palette });
      choice.palette = palette;
      await applied(home, choice);
      await applied(phone, choice);
      assert.deepEqual(await appearance(home), await appearance(phone));
    }
    const savedAppearance = await appearance(phone);
    const savedStorage = {
      local: { "codex-web-theme": choice.palette + "/" + choice.colorScheme },
      session: [],
      cookie: "",
    };
    assert.deepEqual(await storage(home), savedStorage);
    assert.deepEqual(await storage(phone), savedStorage);
    const nextUrl = restart ? await restart(choice) : url;
    const clean = await browser.newContext({ colorScheme: "dark" });
    try {
      const fresh = await visit(clean, nextUrl);
      await applied(fresh, choice);
      assert.deepEqual(await appearance(fresh), savedAppearance);
      const saved = await showSettings(fresh);
      assert.equal(
        await saved
          .getByRole("combobox", { name: "Theme", exact: true })
          .inputValue(),
        choice.palette,
      );
      await checkDeviceChoices(saved, "collapsed", "expanded");
      assert.equal(
        await saved
          .getByRole("combobox", { name: "Default copy format", exact: true })
          .inputValue(),
        "markdown",
      );
      await saved.getByRole("button", { name: "Cancel", exact: true }).click();
      assert.deepEqual(await storage(fresh), savedStorage);
    } finally {
      await clean.close();
    }
    assert.deepEqual(errors, []);
    return {
      independentProfiles: true,
      liveDesktopAndMobileSync: true,
      compactConversationDialog: true,
      freshProfileMatches: true,
      onlyThemeCached: true,
      visualLight: light,
      visualDark: dark,
      visualClassic: classic,
      visualClassicDark: classicDark,
    };
  } finally {
    await desktop.close();
    await mobile.close();
  }
}
function mockPreferences() {
  let value = { ...defaults };
  const peers = new Set(),
    updates = [];
  const state = {
    failGet: false,
    failUpdate: false,
    disconnect() {
      for (const peer of peers) peer.close();
      peers.clear();
    },
    get current() {
      return value;
    },
    replaceOnDisk(next) {
      value = next;
    },
    updates,
  };
  state.handle = ({ peer, id, method, params }) => {
    if (!method.startsWith("web/preferences/")) return false;
    if (!peers.has(peer)) {
      peers.add(peer);
      peer.onClose(() => peers.delete(peer));
    }
    const fail = method.endsWith("/get") ? state.failGet : state.failUpdate;
    if (fail) {
      peer.send(
        JSON.stringify({
          id,
          error: {
            code: -32000,
            message: "Test host preference storage unavailable",
          },
        }),
      );
      return true;
    }
    if (method.endsWith("/get"))
      peer.send(JSON.stringify({ id, result: value }));
    else if (method.endsWith("/update")) {
      updates.push(params);
      value = { ...value, ...params };
      peer.send(JSON.stringify({ id, result: value }));
      for (const socket of peers)
        socket.send(
          JSON.stringify({ method: "web/preferences/changed", params: value }),
        );
    } else assert.fail("Unexpected preference method");
    return true;
  };
  return state;
}
async function verifySlackRecipients(browser, id) {
  const host = mockPreferences();
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const phone = await browser.newContext({
    viewport: { width: 320, height: 710 }, hasTouch: true, isMobile: true,
  });
  const names = ["@Morgan", "#project", "Renée  Li", "فريق <شرق>"];
  const text = names.join("\n");
  const input = (dialog) => dialog.getByRole("textbox", { name: "Slack recipients" });
  const action = (dialog, name) => dialog.getByRole("button", { name, exact: true });
  const matches = (page, expected) =>
    page.waitForFunction((text) => document.querySelector("#slack-recipients")?.value === text, expected);
  try {
    async function open(context) {
      const page = await context.newPage();
      await fixture([id], host.handle)(page);
      await page.goto(origin + "/#token=test");
      await page.locator(`.session-row[data-thread-id="${id}"]`).waitFor();
      return page;
    }
    const [first, second] = await Promise.all([open(desktop), open(phone)]);
    const editor = await showSettings(first);
    const observer = await showSettings(second);
    assert.equal(await input(editor).inputValue(), "");
    assert(await action(editor, "Save").isDisabled());
    await input(editor).fill("Canceled recipient");
    await action(editor, "Cancel").click();
    assert.deepEqual(host.updates, []);

    await showSettings(first);
    await input(editor).fill("  @Morgan  ");
    await input(editor).press("End");
    await input(editor).press("Enter");
    assert.equal(await input(editor).inputValue(), "  @Morgan  \n");
    await input(editor).pressSequentially("#project");
    await input(editor).fill("  @Morgan  \n#project\n\nRenée  Li\nفريق <شرق>\n@Morgan");
    await action(editor, "Save").press("Enter");
    await matches(second, text);
    assert(await action(observer, "Save").isDisabled());
    await input(observer).tap();
    const bounds = await input(observer).boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320);
    await input(observer).fill("#local edit");
    await showSettings(first);
    await input(editor).fill("#updated");
    await action(editor, "Save").click();
    await editor.waitFor({ state: "hidden" });
    assert.equal(await input(observer).inputValue(), "#local edit");
    await action(observer, "Cancel").tap();
    await second.reload();
    await showSettings(second);
    await matches(second, "#updated");

    await showSettings(first);
    await input(observer).fill("");
    await action(observer, "Save").tap();
    await matches(first, "");
    assert(await action(editor, "Save").isDisabled());
    assert.deepEqual(host.updates, [
      { slackRecipients: names }, { slackRecipients: ["#updated"] }, { slackRecipients: [] },
    ]);
  } finally {
    await Promise.all([desktop.close(), phone.close()]);
  }
}

async function verifyDiskVolumes(browser, id) {
  const shared = mockPreferences();
  const ctx = await browser.newContext({
    viewport: { width: 1320, height: 840 },
  });
  try {
    await fixture([id], (request) => {
      if (request.method !== "web/resources/read")
        return shared.handle(request);
      request.peer.send(
        JSON.stringify({
          id: request.id,
          result: {
            intervalMs: 3000,
            selectedMounts: shared.current.resourceMounts ?? ["/"],
            mounts: ["/", "/data records"],
            samples: [{ atMs: 1000, cpuPercent: 20, disks: {} }],
          },
        }),
      );
      return true;
    })(ctx);
    const [first, second] = await Promise.all([ctx.newPage(), ctx.newPage()]);
    for (const tab of [first, second]) {
      await tab.goto(origin + "/#token=test");
      await tab
        .getByRole("button", { name: "Host resources", exact: true })
        .waitFor();
    }
    const work = "Monitor /data records";
    async function volumes(tab) {
      const d = await showSettings(tab);
      await d.locator("#header-preferences summary").click();
      return d;
    }
    const draft = await volumes(first);
    assert(
      await draft
        .getByRole("checkbox", { name: "Monitor /", exact: true })
        .isChecked(),
    );
    await draft.getByRole("checkbox", { name: work, exact: true }).check();
    await draft.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(shared.updates, []);
    const editor = await volumes(first);
    const observer = await volumes(second);
    await editor.getByRole("checkbox", { name: work, exact: true }).check();
    assert(
      !(await observer
        .getByRole("checkbox", { name: work, exact: true })
        .isChecked()),
    );
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await second.waitForFunction(
      () =>
        document.querySelector(
          '#resource-volume-choices input[value="/data records"]',
        ).checked,
    );
    for (const input of await observer
      .locator("#resource-volume-choices input")
      .all())
      await input.uncheck();
    await observer.getByRole("button", { name: "Save", exact: true }).click();
    await second.waitForFunction(
      () => !document.querySelector("#dialog[open]"),
    );
    assert.deepEqual(shared.updates, [
      { resourceMounts: ["/", "/data records"] },
      { resourceMounts: [] },
    ]);
  } finally {
    await ctx.close();
  }
}
async function verifyFailure(browser, threadId) {
  const state = mockPreferences(),
    ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    state.failGet = true;
    await fixture([threadId], state.handle)(page);
    await page.goto(origin + "/#token=test");
    await page.locator(".session-row").first().waitFor();
    const dialog = await showSettings(page);
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor();
    assert(
      await dialog
        .getByRole("button", { name: "Save", exact: true })
        .isDisabled(),
    );
    state.failGet = false;
    await retry.click();
    const radio = dialog.getByRole("radio", { name: "Dark", exact: true });
    await radio.check();
    state.failUpdate = true;
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.getByRole("alert").waitFor();
    assert(await dialog.isVisible());
    assert.deepEqual(state.current, defaults);
    state.failUpdate = false;
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await applied(page, { colorScheme: "dark", palette: "github" });
    state.failGet = true;
    state.disconnect();
    await page.waitForFunction(
      () => document.getElementById("connection").dataset.state !== "connected",
    );
    const disconnected = await showSettings(page);
    assert(
      await disconnected
        .getByRole("radio", { name: "Light", exact: true })
        .isDisabled(),
    );
    assert(
      await disconnected
        .getByRole("button", { name: "Save", exact: true })
        .isDisabled(),
    );
  } finally {
    await ctx.close();
  }
}
async function verifyReturningTab(browser, threadId) {
  const state = mockPreferences();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await fixture([threadId], state.handle)(page);
    await page.goto(origin + "/#token=test");
    await applied(page, defaults);
    const changedElsewhere = { colorScheme: "dark", palette: "classic" };
    state.replaceOnDisk(changedElsewhere);
    await page.evaluate(() => {
      if (document.hidden) throw new Error("Expected a visible test tab");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await applied(page, changedElsewhere);
    assert.deepEqual(state.updates, []);
  } finally {
    await context.close();
  }
}
if (require.main === module) {
  (async () => {
    const b = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    try {
      const id = "00000000-0000-4000-8000-000000000001",
        state = mockPreferences();
      await verifyShared(b, {
        url: origin + "/#token=test",
        threadId: id,
        setup: fixture([id], state.handle),
      });
      assert.deepEqual(state.updates, [
        { copyFormat: "markdown" },
        { colorScheme: "dark", mobileActivityGroups: "expanded" },
        { desktopActivityGroups: "collapsed" },
        { palette: "classic" },
        { colorScheme: "light" },
        { palette: "bright" },
        ...previewPalettes.map((palette) => ({ palette })),
      ]);
      await verifyFailure(b, id);
      await verifyDiskVolumes(b, id);
      await verifySlackRecipients(b, id);
      await verifyReturningTab(b, id);
    } finally {
      await b.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
module.exports = { verifyShared, verifySlackRecipients, mockPreferences, save, deviceChoice };
