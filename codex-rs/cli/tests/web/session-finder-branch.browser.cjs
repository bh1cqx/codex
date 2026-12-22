const assert = require("node:assert/strict");
const { chromium, webkit, expect } = require("playwright/test");
const { fixture, origin } = require("./row-actions.browser.cjs");

const branch = "topic/棚/" + "shoreline/".repeat(14) + "Harbor_%";
const day = Date.parse("2024-02-29T00:00:00Z") / 1000;
const phrase = "soundings";
const rows = [
  ["Survey", "/bay", branch], ["Across checkouts", "/hill", branch],
  ["Older soundings", "/basin", branch], ["Case neighbor", "/bay", branch.toLowerCase()],
  ["Detached", "/bay", "HEAD"], ["Missing", "/bay"], ["Older notes", "/hill", branch],
  ["Archived survey", "/hill", branch], ["Archived soundings", "/bay", branch],
  ["Archived neighbor", "/hill", branch + "/v2"],
].map(([name, cwd, branchName], i) => ({
  id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
  name, cwd, gitInfo: branchName ? { branch: branchName } : null,
  archived: i >= 7, updatedAt: day + (i === 6 ? -1 : i), createdAt: day - i,
  source: "cli", ephemeral: false, historyMode: "paginated",
  status: { type: "notLoaded" }, canAcceptDirectInput: true,
}));
const [first, second, third, neighbor, detached, missing, older, archived, archivedHit, archivedNeighbor] = rows;

async function verify(browser, phone) {
  const page = await browser.newPage({
    viewport: { width: phone ? 320 : 1200, height: phone ? 550 : 800 },
    isMobile: phone, hasTouch: phone,
  });
  const calls = [];
  try {
    await fixture([], ({ method, params, id, peer }) => {
      const reply = result => peer.send(JSON.stringify({ id, result }));
      if (method === "initialize") reply({ userAgent: "codex/0.180.0" });
      else if (method === "thread/list" || method === "thread/search") {
        const scoped = Object.hasOwn(params, "gitBranch"), search = method === "thread/search";
        if (scoped || search) calls.push({ method, ...params });
        let data = scoped ? rows.filter(row => row.gitInfo?.branch === params.gitBranch)
          : params.archived ? [archived, archivedHit, archivedNeighbor] : [first, neighbor, detached, missing];
        data = data.filter(row => row.archived === Boolean(params.archived) && !params.sectionId &&
          (!params.includedThreadIds || params.includedThreadIds.includes(row.id)) &&
          (!params.sourceKinds?.length || params.sourceKinds.includes("cli") || params.sourceKinds.includes("interactive")) &&
          (params.updatedSince == null || row.updatedAt >= params.updatedSince) &&
          (params.updatedBefore == null || row.updatedAt < params.updatedBefore));
        if (search) {
          data = data.filter(row => [third, archivedHit, archivedNeighbor].includes(row))
            .map(thread => ({ thread, snippet: "Earlier soundings recorded at noon." }));
        }
        const start = Number(params.cursor || 0);
        const size = scoped ? 2 : 100;
        reply({ data: data.slice(start, start + size), nextCursor: start + size < data.length ? String(start + size) : null });
      } else return false;
      return true;
    })(page);
    const box = page.locator("#navigator[open]");
    const input = box.locator("#navigator-search"), options = box.locator(".navigator-option");
    const names = () => options.locator("strong").allTextContents();
    const click = el => phone ? el.tap() : el.click();
    const openMenu = async row => {
      const entry = page.locator("#session-entry-" + row.id);
      if (phone) await entry.locator(".row-more").tap();
      else await entry.locator(".session-row").press("Shift+F10");
    };
    const action = page.getByRole("menuitem", { name: "Find sessions on this branch" });
    async function checkRows(expected) {
      const desired = expected.map(r => r.name).sort();
      for (let pageNumber = 0; pageNumber < rows.length; pageNumber++) {
        await expect.poll(async () => (await names()).length >= desired.length ||
          await box.locator("#navigator-more").isVisible() && await box.locator("#navigator-more").isEnabled()).toBe(true);
        if ((await names()).length >= desired.length) break;
        await click(box.locator("#navigator-more"));
      }
      await expect.poll(async () => (await names()).sort()).toEqual(desired);
    }
    await page.goto(origin + "/#token=test");
    await page.locator("#session-entry-" + first.id).waitFor();
    for (const row of [detached, missing]) {
      await openMenu(row);
      await expect(page.locator("#row-menu")).toBeVisible();
      await expect(action).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    await openMenu(first);
    await expect(action).toHaveAttribute("aria-haspopup", "dialog");
    if (phone) await click(action); else await action.press("Enter");
    await expect(input).toBeFocused();
    const caption = box.locator("#navigator-project");
    await expect(caption).toContainText(branch);
    await expect(caption).toHaveAttribute("title", `Git branch: ${branch}`);
    await expect(box).toHaveAttribute("aria-describedby", "navigator-project");
    await checkRows([first, second, third, older]);
    const geometry = await box.evaluate(dialog => {
      const caption = dialog.querySelector("#navigator-project");
      return [dialog.clientWidth, dialog.scrollWidth, caption.getBoundingClientRect().height,
        parseFloat(getComputedStyle(caption).fontSize), dialog.querySelector("#navigator-list").clientHeight];
    });
    assert(geometry[1] <= geometry[0] + 1 && geometry[2] <= geometry[3] * 2 && geometry[4] > 44, JSON.stringify(geometry));
    assert(calls.some(p => p.method === "thread/list" && p.gitBranch === branch && !p.cwd));
    await click(box.locator("#navigator-sort"));
    await expect.poll(() => calls.some(p => p.gitBranch === branch && p.sortKey === "created_at")).toBe(true);
    await click(box.locator("#navigator-date-filter"));
    await box.locator("#navigator-since").fill("2024-02-29");
    await checkRows([first, second, third]);
    await click(box.locator("#navigator-date-filter"));
    await input.fill(phrase);
    await checkRows([third]);
    await expect(options.locator("small mark")).toHaveText(phrase);
    assert(calls.some(p => p.method === "thread/search" && p.gitBranch === branch && p.updatedSince === day));
    await click(box.locator("#navigator-archive"));
    await checkRows([archivedHit]);
    await expect(box.getByRole("heading")).toHaveText("Archived messages");
    await expect(caption).toContainText(branch);
    assert(calls.some(p => p.method === "thread/search" && p.archived && p.gitBranch === branch && p.updatedSince === day));
    await click(box.getByRole("button", { name: "Session details", exact: true }));
    await expect(box.getByRole("heading")).toHaveText("Archived sessions");
    await expect(box.getByRole("gridcell", { name: "Restore and open " + archivedHit.name })).toBeVisible();
    await input.fill("");
    await checkRows([archived, archivedHit]);
    await click(box.locator("#navigator-archive"));
    await checkRows([first, second, third]);
    await input.press("Escape");
    await click(page.locator("#switch-session"));
    await expect(box.locator("#navigator-project")).toBeHidden();
    await expect(options.filter({ hasText: neighbor.name })).toBeVisible();
    await input.fill(phrase);
    await expect.poll(() => calls.some(p => p.method === "thread/search" && !p.archived && !Object.hasOwn(p, "gitBranch"))).toBe(true);
  } finally { await page.close(); }
}

(async () => {
  const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
  try { for (const phone of [false, true]) await verify(browser, phone); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
