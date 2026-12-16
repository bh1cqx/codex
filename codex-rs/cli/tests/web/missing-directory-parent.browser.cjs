const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

async function verify(browser, touch) {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1280, height: 800 },
    isMobile: touch,
    hasTouch: touch,
  });
  const click = (node) => (touch ? node.tap() : node.click());
  const existing = "/projects/Team work Ω",
    missing = existing + "/old/working";
  const calls = [],
    writes = [];
  let failOnce = true,
    advertised = true,
    hold = false,
    release;
  try {
    await fixture([], ({ method }) => {
      if (
        [
          "thread/start",
          "thread/settings/update",
          "turn/start",
          "turn/steer",
        ].includes(method)
      )
        writes.push(method);
      return false;
    })(page);
    await page.route("**/local-file/directories", async (route) => {
      const body = route.request().postDataJSON();
      calls.push(body);
      const listing = {
        path: existing,
        parent: "/projects",
        root: "/",
        directories: [{ name: "Available", path: existing + "/Available" }],
      };
      if (body.path === existing || (body.nearestParent && !failOnce)) {
        if (hold && body.nearestParent)
          await new Promise((ok) => {
            release = ok;
          });
        await route.fulfill({ json: listing }).catch(() => {});
      } else if (body.nearestParent) {
        failOnce = false;
        await route.fulfill({
          status: 504,
          json: { error: "The directory request timed out." },
        });
      } else {
        await route.fulfill({
          status: 400,
          json: {
            error: "Directory unavailable",
            ...(advertised && { canBrowseParent: true }),
          },
        });
      }
    });
    await page.goto(origin + "/#token=test");
    await click(page.locator("#new-session"));
    const form = page.locator("#dialog"),
      field = form.getByLabel("Working directory (optional)"),
      browse = form.getByRole("button", { name: "Browse folders" });
    const picker = page.locator("#host-directory-dialog"),
      action = picker.getByRole("button", {
        name: "Open nearest parent folder",
        exact: true,
      }),
      use = picker.getByRole("button", {
        name: "Use this directory",
        exact: true,
      }),
      retry = picker.getByRole("button", { name: "Retry", exact: true });
    await field.fill(missing);
    await click(browse);
    await expect(action).toBeVisible();
    await expect(use).toBeDisabled();
    assert.deepEqual(calls, [{ path: missing }]);
    await click(action);
    await expect(picker.getByRole("status")).toHaveText(
      "The directory request timed out.",
    );
    await expect(action).toBeHidden();
    await click(retry);
    await expect(picker.locator("#host-directory-path")).toHaveText(existing);
    await expect(picker.locator("#host-directory-folders")).toContainText(
      "Available",
    );
    await expect(field).toHaveValue(missing);
    await click(use);
    await expect(field).toHaveValue(existing);
    assert.deepEqual(calls, [
      { path: missing },
      { path: missing, nearestParent: true },
      { path: missing, nearestParent: true },
      { path: existing },
    ]);
    advertised = false;
    await field.fill(missing);
    await click(browse);
    await expect(retry).toBeVisible();
    await expect(action).toBeHidden();
    await click(picker.getByRole("button", { name: "Cancel" }));
    advertised = true;
    hold = true;
    await click(browse);
    await click(action);
    await expect.poll(() => typeof release).toBe("function");
    await click(picker.getByRole("button", { name: "Cancel" }));
    release();
    await expect(picker).toBeHidden();
    await expect(field).toHaveValue(missing);
    assert.deepEqual(writes, []);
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
