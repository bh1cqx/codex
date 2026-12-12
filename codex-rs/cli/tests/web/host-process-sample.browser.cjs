const assert = require("node:assert/strict");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const at = Date.UTC(2026, 8, 15, 12, 34, 51);
const original = {
  name: "photo-renderer",
  pid: 4180,
  cpuPercent: 118,
  memoryBytes: 4 * 1024 ** 2,
  networkRxBytesPerSec: 1024,
  networkTxBytesPerSec: null,
  networkPartial: true,
  diskReadBytesPerSec: 0,
  diskWriteBytesPerSec: 2048,
};
const companion = {
  ...original,
  name: "photo-cache",
  pid: 4181,
  cpuPercent: 45,
};
const samples = (rows, when, networkScope = "tcp") => ({
  supported: true,
  warmingUp: false,
  sampledAtMs: when,
  networkScope,
  processCount: rows.length,
  matchedCount: rows.length,
  rows,
});

async function profile(browser, engine, width, touch, font, capture) {
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    hasTouch: touch,
    isMobile: touch,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(9000);
  const calls = [],
    pending = [],
    writes = [],
    errors = [],
    shots = [];
  let peer;
  page.on("pageerror", (error) => errors.push(error.message));
  await fixture([], (m) => {
    peer = m.peer;
    const send = (result) => m.peer.send(JSON.stringify({ id: m.id, result }));
    if (m.method === "web/preferences/get") {
      const size = font ? { other: font } : {};
      send({
        palette: "aurora",
        colorScheme: "dark",
        desktopFontSizes: size,
        mobileFontSizes: size,
      });
    } else if (m.method === "web/resources/read") {
      send({
        intervalMs: 3000,
        mounts: [],
        selectedMounts: [],
        samples: [{ atMs: at, cpuPercent: 22 }],
      });
    } else if (m.method === "web/resources/processes") {
      calls.push({ id: m.id, ...m.params });
      pending.push({ ...m.params, send });
    } else {
      if (
        m.method &&
        /^(?:turn\/|process\/|web\/resources\/|web\/preferences\/update)/.test(
          m.method,
        )
      )
        writes.push(m.method);
      return false;
    }
    return true;
  })(page);
  const take = async (sort, query) => {
    const find = () =>
      pending.findIndex((p) => p.sort === sort && p.query === query);
    await expect
      .poll(find, { timeout: 9000, intervals: [40, 120, 180] })
      .toBeGreaterThanOrEqual(0);
    return pending.splice(find(), 1)[0];
  };
  const activate = (button, key = "Enter") =>
    touch ? button.tap() : button.press(key);
  const host = page.locator("#dialog"),
    table = host.locator(".process-table"),
    body = table.locator("tbody");
  const header = page.getByRole("button", {
    name: "Host resources",
    exact: true,
  });
  const sort = host.locator("#resource-process-sort"),
    filter = host.locator("#resource-process-filter");
  const button = (name) => host.getByRole("button", { name, exact: true });
  const view = (row) => button(`View metrics for ${row.name}, PID ${row.pid}`);
  const sample = page.locator("dialog.process-sample"),
    back = sample.getByRole("button", { name: "Back to rankings" });
  const labels = [
    "CPU",
    "Resident memory",
    "TCP received",
    "TCP sent",
    "Disk read",
    "Disk written",
  ];
  const full = ["118%", "4 MiB", "≥1 KiB/s", "—", "0 B/s", "2 KiB/s"];
  const id =
    engine +
    "-" +
    width +
    "-" +
    (touch ? "touch" : "keyboard") +
    "-" +
    (font || "default");
  const snap = async (name) => {
    if (!capture) return;
    const file = id + "-" + name + ".png";
    await page.screenshot({
      path: path.join(capture, file),
      animations: "disabled",
    });
    shots.push(file);
  };
  async function checked(row, when, expected) {
    await expect(sample).toHaveAccessibleName(
      `Process sample for ${row.name}, PID ${row.pid}`,
    );
    await expect(sample.getByRole("heading")).toHaveText(row.name);
    await expect(sample.locator("time")).toHaveAttribute(
      "datetime",
      new Date(when).toISOString(),
    );
    await expect(sample.locator("time")).toHaveText(/Sampled .*2026/);
    await expect(sample.locator("dt")).toHaveText(labels);
    await expect(sample.locator("dd")).toHaveText(expected);
  }
  let stage = "open";
  const result = { engine, width, touch, font, shots };
  try {
    await page.goto(origin + "/#token=fixture");
    await activate(header);
    await activate(button("Top processes"));
    (await take("cpu", "")).send(samples([original, companion], at));
    await filter.fill("photo");
    (await take("cpu", "photo")).send(samples([original, companion], at));
    await expect(view(original)).toBeVisible();
    const visible = await body
      .locator("tr")
      .first()
      .evaluate((row) =>
        [...row.querySelectorAll("[data-process-metric]")]
          .filter((n) => n.checkVisibility())
          .map((n) => n.dataset.processMetric),
      );
    assert.deepEqual(
      visible,
      width >= 800 ? ["cpu", "memory", "network", "disk"] : ["cpu"],
    );
    const target = await view(original).boundingBox();
    if (touch) assert(target.height >= 44 && target.width >= 44);
    await snap("rankings");
    stage = "captured metrics";
    const start = calls.length;
    await activate(view(original), "Space");
    await checked(original, at, full);
    assert.equal(calls.length, start);
    await expect(sample.locator('[aria-label="At least 1 KiB/s"]')).toHaveCount(
      1,
    );
    await expect(sample.locator('[aria-label="Unavailable"]')).toHaveCount(1);
    await expect(
      sample.getByText("≥ marks a lower bound when TCP connections change."),
    ).toBeVisible();
    await expect(sample.getByRole("heading")).toBeFocused();
    result.layout = await sample.evaluate((d) => ({
      width: d.clientWidth,
      height: d.clientHeight,
      overflow: d.scrollWidth - d.clientWidth,
      pageOverflow:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      font: getComputedStyle(d.querySelector("dd")).fontSize,
      buttonHeight: d.querySelector("button").getBoundingClientRect().height,
    }));
    assert(result.layout.overflow <= 1 && result.layout.pageOverflow <= 1);
    if (font) assert.equal(result.layout.font, font + "px");
    await snap("sample");
    stage = "live rank movement";
    const updated = {
      ...original,
      cpuPercent: 8,
      memoryBytes: 32 * 1024 ** 2,
      networkRxBytesPerSec: 0,
      networkTxBytesPerSec: 0,
      networkPartial: false,
    };
    (await take("cpu", "photo")).send(samples([companion, updated], at + 3000));
    await expect(body.locator("tr").first()).toHaveAttribute(
      "data-pid",
      String(companion.pid),
    );
    await checked(original, at, full);
    const live = calls.length;
    await activate(back);
    await expect(sample).toHaveCount(0);
    await expect(view(updated)).toBeFocused();
    await expect(filter).toHaveValue("photo");
    await expect(sort).toHaveValue("cpu");
    assert.equal(calls.length, live);
    stage = "PID reused";
    await activate(view(updated));
    const second = ["8%", "32 MiB", "0 B/s", "0 B/s", "0 B/s", "2 KiB/s"];
    await checked(updated, at + 3000, second);
    const replacement = { ...updated, name: "photo-importer" };
    (await take("cpu", "photo")).send(
      samples([companion, replacement], at + 6000),
    );
    await expect(body.locator("bdi")).toHaveText([
      companion.name,
      replacement.name,
    ]);
    await checked(updated, at + 3000, second);
    await page.keyboard.press("Escape");
    await expect(sample).toHaveCount(0);
    await expect(sort).toBeFocused();
    if (!touch) {
      stage = "pointer across a refresh";
      const inFlight = await take("cpu", "photo"),
        first = view(companion);
      await first.scrollIntoViewIfNeeded();
      const box = await first.boundingBox();
      await page.mouse.move(box.x + 12, box.y + box.height / 2);
      await page.mouse.down();
      inFlight.send(samples([replacement, companion], at + 9000));
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await expect(body.locator("tr").first()).toHaveAttribute(
        "data-pid",
        String(companion.pid),
      );
      await page.mouse.up();
      await expect(sample.getByRole("heading")).toHaveText(companion.name);
      await expect(sample.locator("time")).toHaveAttribute(
        "datetime",
        new Date(at + 6000).toISOString(),
      );
      await expect(body.locator("tr").first()).toHaveAttribute(
        "data-pid",
        String(replacement.pid),
      );
      await back.press("Enter");
      await expect(view(companion)).toBeFocused();
    }
    stage = "paused row and missing rates";
    await sort.selectOption("memory");
    const absent = {
      ...original,
      cpuPercent: null,
      networkRxBytesPerSec: null,
      networkTxBytesPerSec: null,
      networkPartial: false,
      diskReadBytesPerSec: null,
    };
    (await take("memory", "photo")).send(samples([absent], at + 12000, null));
    await expect(view(absent)).toBeEnabled();
    await activate(button("Pause updates"));
    await expect(button("Resume updates")).toBeEnabled();
    const frozen = calls.length;
    await activate(view(absent));
    await checked(absent, at + 12000, ["—", "4 MiB", "—", "—", "—", "2 KiB/s"]);
    await expect(
      sample.getByText("Per-process network rates are unavailable."),
    ).toBeVisible();
    await page.waitForTimeout(3250);
    await activate(back);
    await expect(view(absent)).toBeFocused();
    await expect(filter).toBeDisabled();
    await expect(sort).toBeDisabled();
    await expect(button("Resume updates")).toBeEnabled();
    assert.equal(calls.length, frozen);
    result.pausedReads = calls.length - frozen;
    stage = "account replacement";
    await activate(view(absent));
    peer.send(JSON.stringify({ method: "account/updated", params: {} }));
    await expect(sample).toHaveCount(0);
    await expect(host).not.toBeVisible();
    assert(!(await host.textContent()).includes(original.name));
    await activate(header);
    await activate(button("Top processes"));
    const literal = { ...original, name: "<img data-sample-test=x> & image" };
    (await take("cpu", "")).send(samples([literal], at + 15000));
    await activate(view(literal));
    await expect(sample.getByRole("heading")).toHaveText(literal.name);
    assert.equal(await sample.locator("[data-sample-test]").count(), 0);
    await activate(back);
    await activate(button("Close"));
    await expect(host).not.toBeVisible();
    await expect(header).toBeFocused();
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    Object.assign(result, {
      visibleMetrics: visible,
      calls,
      writes,
      errors,
      openingReads: 0,
      closingReads: 0,
      focusAfterReorder: true,
      focusAfterGone: "Rank by",
      isolatedAccount: true,
    });
    if (capture)
      writeFileSync(
        path.join(capture, id + ".json"),
        JSON.stringify(result, null, 2) + "\n",
      );
  } catch (e) {
    throw new Error(id + " " + stage + ": " + e.message, { cause: e });
  } finally {
    await page.close();
  }
}
(async () => {
  const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
  const capture = process.env.PROCESS_VIEW_CAPTURE;
  if (capture) mkdirSync(capture, { recursive: true });
  const browser = await { chromium, webkit }[engine].launch();
  try {
    const runs = await Promise.allSettled(
      [
        [1360, false, 0],
        [1360, false, 24],
        [560, false, 0],
        [560, false, 24],
        [320, true, 0],
        [320, true, 24],
      ].map(([w, t, f]) => profile(browser, engine, w, t, f, capture)),
    );
    for (const run of runs) if (run.status === "rejected") throw run.reason;
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
