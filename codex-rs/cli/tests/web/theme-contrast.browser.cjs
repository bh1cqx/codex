// Measure rendered text against its actual composited ancestor backgrounds using synthetic conversations.
const { openDiffControl } = require("./diff-mobile-controls.cjs");
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const { fixture, origin } = require("./row-actions.browser.cjs");
const themes = [
  "github",
  "aurora",
  "ember",
  "lagoon",
  "velvet",
  "codex",
  "github-dimmed",
  "github-contrast",
  "catppuccin",
  "nord",
  "solarized",
  "tokyo-night",
  "bright",
  "classic",
];
const namedCanvases = {
  "aurora": { light: "rgb(248, 247, 252)", dark: "rgb(16, 18, 38)" },
  "ember": { light: "rgb(251, 244, 235)", dark: "rgb(32, 24, 21)" },
  "lagoon": { light: "rgb(237, 248, 247)", dark: "rgb(8, 31, 43)" },
  "velvet": { light: "rgb(250, 241, 246)", dark: "rgb(39, 20, 33)" },
  "nord": { light: "rgb(236, 239, 244)", dark: "rgb(46, 52, 64)" },
  "solarized": { light: "rgb(253, 246, 227)", dark: "rgb(0, 43, 54)" },
  "tokyo-night": { light: "rgb(225, 226, 231)", dark: "rgb(26, 27, 38)" },
};
const names = [
  "Tighten upload retries",
  "Review token refresh",
  "Check rollout permissions",
  "Refactor log parsing",
  "Document client timeouts",
  "Repair snapshot export",
];
const states = [
  ["active", []],
  ["active", ["waitingOnUserInput"]],
  ["active", ["waitingOnApproval"]],
  ["idle"],
  ["notLoaded"],
  ["systemError"],
];
const threads = names.map((name, i) => ({
  id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
  name,
  cwd: "/workspace/atlas",
  model: "gpt-5.4",
  historyMode: "paginated",
  updatedAt: 1780000000 + i,
  status: { type: states[i][0], activeFlags: states[i][1] ?? [] },
  canAcceptDirectInput: true,
}));
const selected = threads[3];
const commandSource =
  "test -d $HOME && echo ready\npython3 - <<'PY'\nimport json  # parse a sample\nprint(json.loads(\"17\"))\nprint(17)\nPY";
const turn = {
  id: "turn",
  status: "completed",
  items: [
    {
      id: "user",
      type: "userMessage",
      content: [
        {
          type: "text",
          text: "What happens when the body is empty?",
        },
      ],
    },
    {
      id: "progress",
      type: "agentMessage",
      phase: "commentary",
      text: "I’ll check the empty response and the parsed object.",
    },
    {
      id: "agent",
      type: "agentMessage",
      phase: "final_answer",
      text: '# Parser changes\n\n**Empty bodies** return an *empty result*. See the [request guide](https://example.org/guide) for `body`.\n\n> Earlier clients omit the field.\n\n```python\nreturn parse(response.body or "")\n```',
    },
    {
      id: "reasoning",
      type: "reasoning",
      summary: ["Checked the optional body field."],
      content: [],
    },
    {
      id: "command",
      type: "commandExecution",
      command: commandSource,
      cwd: "/workspace/atlas",
      status: "completed",
      exitCode: 0,
      durationMs: 280,
      aggregatedOutput: "✓ returns an empty value when the body is missing",
    },
    {
      id: "lookup",
      type: "mcpToolCall",
      server: "fixtures",
      tool: "lookup",
      status: "failed",
      arguments: { message: "fixture", limit: 17 },
      error: { message: "No matching sample" },
    },
    {
      id: "patch",
      type: "fileChange",
      changes: [
        {
          path: "src/parser.js",
          kind: { type: "update" },
          diff: '@@ -12 +12 @@\n-return parse(input.body);\n+return parse(response.body ?? "");\n',
        },
      ],
    },
  ],
};
function setup(theme, observer) {
  return fixture(
    threads.map((t) => t.id),
    ({ id, peer, method, params }) => {
      observer.peer = peer;
      let r;
      if (method === "web/preferences/get")
        r = { colorScheme: "system", palette: theme, activityGroups: "auto" };
      else if (method === "thread/list")
        r = {
          data: params.sectionId || params.sourceKinds.length ? [] : threads,
          nextCursor: null,
        };
      else if (method === "thread/resume")
        r = {
          thread: selected,
          model: selected.model,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          activePermissionProfile: { id: ":read-only" },
          sandbox: { type: "readOnly", networkAccess: false },
          initialTurnsPage: { data: [turn], nextCursor: null },
        };
      else if (method === "web/permissionModes/list")
        r = {
          modes: [
            { id: ":read-only", label: "Read Only", disabledReason: null },
            {
              id: ":workspace",
              label: "Ask for approval",
              disabledReason: null,
            },
          ],
        };
      else return false;
      peer.send(JSON.stringify({ id, result: r }));
      return true;
    },
  );
}
async function renderedContrast(
  page,
  selectors,
  stage,
  property = "color",
  exterior = false,
) {
  return page.evaluate(
    ({ selectors, stage, property, exterior }) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      function composite(colors) {
        ctx.clearRect(0, 0, 1, 1);
        for (const color of colors) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
        }
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      }
      const lum = ([r, g, b]) =>
        [r, g, b]
          .map((n) => n / 255)
          .map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4))
          .reduce((a, n, i) => a + n * [0.2126, 0.7152, 0.0722][i], 0);
      const scores = [];
      for (const sel of selectors) {
        const nodes = [...document.querySelectorAll(sel)].filter(
          (n) =>
            n.checkVisibility({ visibilityProperty: true }) &&
            (n.textContent.trim() || n.matches(".tool-glyph")),
        );
        if (!nodes.length)
          throw Error(`Missing visible sample for ${sel} at ${stage}`);
        for (const el of nodes) {
          const ancestors = [];
          for (let n = el; n; n = n.parentElement)
            ancestors.unshift(getComputedStyle(n).backgroundColor);
          const fg = composite([...ancestors, getComputedStyle(el)[property]]);
          const bg = composite(exterior ? ancestors.slice(0, -1) : ancestors);
          if (bg[3] !== 255) throw Error(`No opaque background for ${sel}`);
          const l1 = lum(fg),
            l2 = lum(bg);
          scores.push({
            surface: `${stage} ${el.dataset.status ?? el.dataset.filter ?? el.closest("[data-filter]")?.dataset.filter ?? sel}`,
            ...(stage === "catalog" && el.matches(".pill") && {
              dot: composite([...ancestors, getComputedStyle(el, "::before").backgroundColor]).slice(0, 3),
            }),
            fg: fg.slice(0, 3),
            bg: bg.slice(0, 3),
            ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
          });
        }
      }
      return scores;
    },
    { selectors, stage, property, exterior },
  );
}
async function runVisual(browser, { capture = async () => {} } = {}) {
  const results = [];
  for (const width of [1360, 320])
    for (const scheme of ["light", "dark"])
      for (const theme of themes) {
        const mobile = width === 320;
        const ctx = await browser.newContext({
          viewport: { width, height: mobile ? 720 : 820 },
          colorScheme: scheme,
          isMobile: mobile,
          hasTouch: mobile,
          deviceScaleFactor: 1,
          locale: "en-US",
          timezoneId: "UTC",
          reducedMotion: "reduce",
        });
        try {
          const page = await ctx.newPage();
          await page.clock.setFixedTime(new Date("2026-05-29T03:00:00Z"));
          const observer = {};
          await setup(theme, observer)(page);
          await page.goto(origin + "/#token=test");
          const row = page.locator(`[data-thread-id="${selected.id}"]`);
          await row.waitFor();
          await page.waitForFunction(
            (t) => document.documentElement.dataset.palette === t,
            theme,
          );
          const all = [];
          const headerFill = await page
            .locator(".appbar")
            .evaluate((el) => getComputedStyle(el).backgroundImage);
          assert.equal(
            headerFill.includes("linear-gradient"),
            !["github-contrast", "classic", "bright"].includes(theme),
          );
          if (!mobile) {
            all.push(
              ...(await renderedContrast(
                page,
                [
                  "#session-activity button",
                  "#session-activity .count",
                  "#switch-shortcut",
                ],
                "desktop header",
              )),
            );
          }
          all.push(
            ...(await renderedContrast(page, ["#filters button"], "filter")),
            ...(await renderedContrast(
              page,
              ["#filters .count"],
              "filter count",
            )),
          );
          const visibleKinds = mobile
            ? ["working", "attention"]
            : ["working", "attention", "idle"];
          if (mobile)
            all.push(
              ...(await renderedContrast(
                page,
                ["#more-filters"],
                "more filters",
              )),
            );
          const badgeColors = visibleKinds.map((kind) =>
            all.find((m) => m.surface === `filter count ${kind}`).bg.join(","),
          );
          assert.equal(
            new Set(badgeColors).size,
            visibleKinds.length,
            `${theme}/${scheme} distinguishes visible status counts`,
          );
          await page.locator("#grouping").selectOption("status");
          await page.locator("h2 button.group-toggle").first().waitFor();
          for (const state of ["working", "idle", "saved"]) {
            const count = page.locator(`.group-toggle[data-group="${state}"] .group-count`);
            const bg = await count.evaluate(el => getComputedStyle(el).backgroundColor);
            const badge = page.locator(`.session-row .pill[data-status="${state}"]`).first();
            assert.equal(bg, await badge.evaluate(el => getComputedStyle(el).backgroundColor));
          }
          all.push(
            ...(await renderedContrast(
              page,
              [".group-label", ".group-count"],
              "groups",
            )),
          );
          const idle = `.session-row[data-thread-id="${selected.id}"]`;
          const idleOutline = await page.locator(idle + " .pill").evaluate(el => {
            const { outlineColor, outlineStyle, outlineWidth, color } = getComputedStyle(el);
            return outlineStyle === "solid" && outlineWidth === "1px" && outlineColor === color;
          });
          assert(idleOutline, "The Idle badge has a visible outline in its status color");
          const [name, directory] = await renderedContrast(
            page, [idle + " .row-title", idle + " .row-project"], "idle session",
          );
          assert(name.ratio > directory.ratio, `${theme}/${scheme} emphasizes the session name`);
          all.push(
            ...(await renderedContrast(
              page,
              [
                "#catalog-title",
                ".session-entry .row-title",
                ".session-entry .row-project",
                ".session-row .pill",
              ],
              "catalog",
            )),
          );
          assert.equal(
            await page.locator('.session-row .pill[data-status="saved"]').evaluate(el => getComputedStyle(el).backgroundColor),
            "rgba(0, 0, 0, 0)",
          );
          await capture(page, { theme, scheme, width, stage: "catalog" });
          await page
            .getByRole("button", { name: "Preferences", exact: true })
            .click();
          const settings = page.getByRole("dialog", { name: "Preferences" });
          const preview = settings.locator(".theme-preview");
          await preview.waitFor();
          assert.equal(await preview.getAttribute("aria-hidden"), "true");
          assert.equal(
            await preview
              .locator("a[href],button,input,select,[tabindex]")
              .count(),
            0,
          );
          assert(
            await preview.evaluate(
              (el) => el.scrollWidth <= el.clientWidth + 1,
            ),
          );
          all.push(
            ...(await renderedContrast(
              page,
              [
                ".theme-preview-head strong",
                ".theme-preview .pill",
                ".theme-preview-row > span",
                ".theme-preview code",
              ],
              "theme preview",
            )),
          );
          await settings
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await row.click();
          const user = '#messages [data-item-type="userMessage"]',
            agent = '#messages [data-item-id="agent"]',
            commentary = '#messages [data-phase="commentary"]';
          await page.locator(agent + " pre code").waitFor();
          await page.waitForFunction(
            () => !document.getElementById("session-permissions").disabled,
          );
          await page.locator("#history").evaluate((node) => {
            node.scrollTop = 0;
          });
          const edges = [];
          for (const [selector, side, opposite, size] of [
            [user, "Right", "Left", "3px"],
            [agent, "Left", "Right", "2px"],
          ]) {
            const geometry = await page.locator(selector).evaluate(
              (el, [side, opposite]) => {
                const style = getComputedStyle(el);
                return [
                  style[`border${side}Width`],
                  style[`border${side}Style`],
                  style[`border${opposite}Width`],
                  style[`borderTop${side}Radius`],
                  style[`borderBottom${side}Radius`],
                ];
              },
              [side, opposite],
            );
            assert.deepEqual(
              geometry,
              [size, "solid", "0px", "0px", "0px"],
              `${selector} has a continuous physical ${side.toLowerCase()} border`,
            );
            for (const exterior of [false, true]) {
              const [edge] = await renderedContrast(
                page,
                [selector],
                exterior ? "edge exterior" : "edge interior",
                `border${side}Color`,
                exterior,
              );
              assert(
                edge.ratio >= 3,
                `${theme}/${scheme}/${width} ${edge.surface}: ${edge.ratio.toFixed(2)}:1`,
              );
              edges.push(edge);
            }
          }
          all.push(
            ...(await renderedContrast(
              page,
              [
                "#conversation-title",
                user + " .speaker",
                user + " p",
                agent + " .speaker",
                agent + " p",
                agent + " p a",
                agent + " p code",
                agent + " h3",
                agent + " p strong",
                agent + " p em",
                agent + " blockquote",
                agent + " pre code",
                agent + " pre .tool-token-keyword",
                agent + " pre .tool-token-string",
                commentary + " .speaker",
                commentary + " p",
                ".code-header .copy-code",
              ],
              "transcript",
            )),
          );
          if (!mobile) {
            const activeRow = '.session-row[aria-current="true"]';
            const otherRow = `.session-row[data-thread-id="${threads[0].id}"]`;
            await row.hover();
            const [activeTitle, activePath] = await renderedContrast(
              page,
              [activeRow + " .row-title", activeRow + " .row-project"],
              "selected",
            );
            await page.locator(otherRow).hover();
            const [hoverTitle, hoverPath] = await renderedContrast(
              page,
              [otherRow + " .row-title", otherRow + " .row-project"],
              "hover",
            );
            assert(activeTitle.ratio >= activePath.ratio && hoverTitle.ratio >= hoverPath.ratio,
              `${theme}/${scheme} keeps the title as legible as its directory`);
            assert.notDeepEqual(activeTitle.bg, hoverTitle.bg);
            all.push(activeTitle, activePath, hoverTitle, hoverPath);
          }
          await capture(page, { theme, scheme, width, stage: "transcript" });
          const reasoning = page.locator(
            '#messages details[data-item-type="reasoning"]',
          );
          const grouped = reasoning.locator(
            'xpath=ancestor::details[contains(@class,"activity-group")]',
          );
          if (
            (await grouped.count()) &&
            !(await grouped.evaluate((el) => el.open))
          )
            await grouped.locator(":scope > summary").click();
          await reasoning.locator(":scope > summary").click();
          await reasoning.locator(".thought .rich p").waitFor();
          all.push(
            ...(await renderedContrast(
              page,
              [
                ".thought .rich p",
                'details[data-item-type="reasoning"] .tool-kind',
              ],
              "reasoning",
            )),
          );
          const call = page.locator(
            '#messages details[data-item-id="command"]',
          );
          await call.locator(":scope > summary").click();
          await call.locator(".command-output").waitFor();
          const toolSelector = '#messages details[data-item-id="command"]';
          assert.equal(
            await call.locator(".command").textContent(),
            commandSource,
          );
          assert.equal(
            await call.locator(".command-output [class^=tool-token-]").count(),
            0,
          );
          const failure = page.locator(
            '#messages details[data-item-id="lookup"]',
          );
          assert.equal(await failure.getAttribute("data-outcome"), "failed");
          assert.equal(await failure.evaluate((n) => n.open), false);
          assert.match(
            await failure.locator(".tool-meta").innerText(),
            /failed/i,
          );
          const lookup = "#messages details[data-item-id='lookup']";
          all.push(
            ...(await renderedContrast(
              page,
              [
                "#history",
                toolSelector + " .tool-title",
                toolSelector + " .command-output",
                ...[
                  "keyword",
                  "string",
                  "comment",
                  "number",
                  "operator",
                  "variable",
                  "command",
                ].map((kind) => toolSelector + " .command .tool-token-" + kind),
                lookup + " .tool-meta",
                ".activity-summary .activity-count",
                ".activity-summary .activity-issues",
                ".turn-recap",
                ".turn-recap button",
                ".turn-recap a",
              ],
              "tools",
            )),
          );
          await failure.locator(":scope > summary").click();
          await failure.locator(".tool-token-key").first().waitFor();
          all.push(
            ...(await renderedContrast(
              page,
              ["key", "string", "number"].map(
                (kind) => lookup + " .tool-token-" + kind,
              ),
              "payload",
            )),
          );
          const colors = new Map(
            all
              .filter((m) => m.surface.includes(".tool-token-"))
              .map((m) => [
                m.surface.match(/\.tool-token-(\w+)/)[1],
                m.fg.join(","),
              ]),
          );
          assert(
            new Set(colors.values()).size >= 3,
            `${theme}/${scheme} differentiates syntax roles`,
          );
          assert.equal(
            await call
              .locator(".command .tool-token-command")
              .filter({ hasText: "python3" })
              .count(),
            1,
          );
          const outcome = all.find(
            (m) => m.surface === "tools " + lookup + " .tool-meta",
          );
          assert.deepEqual(
            outcome.fg,
            all.find((m) => m.surface === "catalog error").fg,
          );
          assert.equal(
            await grouped.locator(".activity-issues").innerText(),
            "1 failed",
          );
          await failure.locator(":scope > summary").click();
          const glyphs = await renderedContrast(
            page,
            [".tool-glyph"],
            "tool icon",
          );
          assert(
            glyphs.every((g) => g.ratio >= 3),
            `${theme}/${scheme} tool icons need 3:1 contrast`,
          );
          assert(
            new Set(glyphs.map((g) => g.fg.join(","))).size >= 3,
            `${theme}/${scheme} distinguishes tool icons`,
          );
          if (!["bright", "classic"].includes(theme)) {
            const background = (surface) =>
              all.find((m) => m.surface === surface).bg;
            assert.deepEqual(
              background("transcript " + commentary + " p"),
              background("tools #history"),
            );
            const colors = [
              background("tools #history"),
              background("transcript " + user + " p"),
              background("transcript " + agent + " p"),
              background("tools " + toolSelector + " .tool-title"),
              background("tools " + toolSelector + " .command-output"),
            ];
            const distinguish = (a, b) =>
              Math.max(...a.map((channel, i) => Math.abs(channel - b[i])));
            for (const [a, b] of [
              [0, 1],
              [0, 2],
              [0, 3],
              [1, 2],
              [1, 3],
              [2, 3],
              [3, 4],
            ]) {
              assert(
                distinguish(colors[a], colors[b]) >= 8,
                `${theme}/${scheme}: visually separate history, user, reply, tool and its inset output (${a},${b}: ${colors[a]} vs ${colors[b]})`,
              );
            }
          }
          await capture(page, { theme, scheme, width, stage: "tools" });
          await page.locator("#show-diff").click();
          await page.locator("#diff-changes .added").waitFor();
          await openDiffControl(page, "files");
          all.push(
            ...(await renderedContrast(
              page,
              [
                "#diff-title",
                "#diff-files button",
                "#diff-files h3",
                "#diff-files .diff-basename",
                "#diff-files .diff-directory",
                "#diff-changes .diff-review-next",
                "#diff-changes .diff-stats .diff-plus",
                "#diff-changes .diff-stats .diff-minus",
                "#diff-changes .added",
                "#diff-changes .removed",
                "#diff-changes .added .diff-inline-change",
                "#diff-changes .removed .diff-inline-change",
                "#diff-changes .hunk",
              ],
              "diff",
            )),
          );
          const sample = (name) =>
            all.find((measurement) => measurement.surface === name);
          const primary = (rgb) => rgb.indexOf(Math.max(...rgb));
          assert.equal(
            primary(sample("catalog working").bg),
            2,
            "The Working badge is blue or violet",
          );
          assert.equal(primary(sample("catalog idle").dot), 1, "The Idle indicator is green");
          assert.deepEqual(sample("catalog working").dot, sample("catalog working").fg);
          assert.notDeepEqual(sample("catalog idle").bg, sample("catalog saved").bg);
          assert.equal(
            primary(sample("diff #diff-changes .diff-stats .diff-plus").fg),
            1,
            "Additions are green",
          );
          assert.equal(
            primary(sample("diff #diff-changes .diff-stats .diff-minus").fg),
            0,
            "Deletions are red",
          );
          assert.notDeepEqual(
            sample("diff #diff-changes .added").bg,
            sample("diff #diff-changes .removed").bg,
            "Added and removed lines use distinct fills",
          );
          assert.deepEqual(
            sample("diff #diff-changes .removed").bg,
            sample("catalog error").bg,
          );
          for (const kind of ["added", "removed"])
            assert.notDeepEqual(
              sample(`diff #diff-changes .${kind}`).bg,
              sample(`diff #diff-changes .${kind} .diff-inline-change`).bg,
              `${theme}/${scheme} marks changed text within a line`,
            );
          assert.notDeepEqual(
            sample("transcript " + user + " .speaker").bg,
            sample("transcript " + agent + " .speaker").bg,
          );
          if (!["bright", "classic"].includes(theme)) {
            const body = sample("transcript " + agent + " p").fg;
            for (const role of ["p strong", "p code", "p a"])
              assert.notDeepEqual(
                sample("transcript " + agent + " " + role).fg,
                body,
                `${theme} ${scheme} ${role} should differ from body text`,
              );
            assert.notDeepEqual(
              sample("transcript " + agent + " p code").fg,
              sample("transcript " + agent + " p a").fg,
              `${theme} distinguishes inline code from links`,
            );
            assert.notDeepEqual(
              sample("reasoning .thought .rich p").fg,
              body,
              `${theme} mutes reasoning`,
            );
            for (const selector of ["h3", "blockquote"])
              assert.notDeepEqual(
                sample("transcript " + agent + " " + selector).fg,
                body,
                `${theme} subdues ${selector}`,
              );
            assert.equal(
              primary(sample("transcript " + agent + " p strong").fg),
              0,
              "Bold uses a rose accent",
            );
            assert.equal(
              primary(sample("transcript " + agent + " p code").fg),
              1,
              "Inline code is green",
            );
            assert.equal(
              primary(sample("transcript " + agent + " p a").fg),
              2,
              "Links are blue",
            );
            const semantics = await page.locator(agent).evaluate((node) => {
              const style = getComputedStyle(node);
              return {
                railWidth: style.borderInlineStartWidth,
                rail: style.borderInlineStartColor,
                background: style.backgroundColor,
                italic: getComputedStyle(node.querySelector("em")).fontStyle,
                underline: getComputedStyle(node.querySelector("a"))
                  .textDecorationLine,
              };
            });
            assert.equal(semantics.railWidth, "2px");
            assert.notEqual(semantics.rail, semantics.background);
            assert.equal(semantics.italic, "italic");
            assert(semantics.underline.includes("underline"));
          }
          await capture(page, { theme, scheme, width, stage: "diff" });
          await page.locator("#diff-close").click();
          const params = { threadId: selected.id, turnId: "live" };
          const notify = (method, data, id) =>
            observer.peer.send(JSON.stringify({ method, params: data, id }));
          notify("turn/started", {
            threadId: selected.id,
            turn: { id: "live", status: "inProgress", items: [] },
          });
          if (!mobile) {
            notify("turn/plan/updated", {
              ...params,
              plan: [
                { step: "Inspect parser input", status: "completed" },
                { step: "Check empty input", status: "inProgress" },
              ],
            });
            await page.locator('#messages [data-item-type="plan"] .plan-steps li').last().waitFor();
            all.push(
              ...(await renderedContrast(
                page,
                [
                  "#context-plan-heading",
                  "#context-plan-count",
                  "#context-plan-steps li",
                  "#context-files-heading",
                  "#context-file-turn",
                  ".context-file-link bdi",
                ],
                "session context",
              )),
            );
          }
          notify("item/started", {
            ...params,
            item: {
              id: "live-command",
              type: "commandExecution",
              status: "inProgress",
              command: "inspect-parser",
              aggregatedOutput: "Checking sample input.",
            },
          });
          await page
            .locator("#messages .tool[data-live] .command-output")
            .waitFor();
          all.push(
            ...(await renderedContrast(
              page,
              ["#turn-state-label", "#messages .tool[data-live] .tool-title"],
              "live",
            )),
          );
          notify(
            "item/tool/requestUserInput",
            {
              ...params,
              itemId: "format",
              questions: [
                {
                  id: "kind",
                  header: "Format",
                  question: "Which sample should be summarized?",
                  options: [
                    { label: "Latest", description: "Use the newest input." },
                    {
                      label: "Previous",
                      description: "Use the earlier input.",
                    },
                  ],
                },
              ],
            },
            701,
          );
          const feedback = page.locator("#requests .feedback-request");
          await feedback.getByRole("radio", { name: /Latest/ }).check();
          all.push(
            ...(await renderedContrast(
              page,
              [
                "#turn-state-label",
                ".feedback-request .question-prompt",
                ".feedback-request .question-card-kind",
                ".feedback-request .answer-role",
                ".question-choice:has(:checked) span",
                ".question-choice:has(:checked) small",
              ],
              "feedback",
            )),
          );
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
          );
          const canvas = await page.evaluate(
            () => getComputedStyle(document.documentElement).backgroundColor,
          );
          if (theme in namedCanvases)
            assert.equal(
              canvas,
              namedCanvases[theme][scheme],
              `${theme}/${scheme}`,
            );
          results.push({
            theme,
            scheme,
            width,
            canvas,
            measurements: all,
            edges,
            glyphs,
          });
        } finally {
          await ctx.close();
        }
      }
  for (const width of [1360, 320]) {
    const dark = results.filter(
      (r) => r.width === width && r.scheme === "dark",
    );
    assert.equal(
      new Set(dark.map((r) => r.canvas)).size,
      themes.length,
      "Each dark palette has its own canvas",
    );
    const github = results.find(
      (r) => r.width === width && r.scheme === "dark" && r.theme === "github",
    );
    const [red, green, blue] = github.canvas.match(/\d+/g).map(Number);
    assert(
      blue >= green && green >= red && blue - red <= 20,
      "GitHub dark uses a neutral slate canvas",
    );
  }
  const failures = results.flatMap((r) =>
    r.measurements
      .filter((m) => m.ratio < (r.theme === "github-contrast" ? 7 : 4.5))
      .map(
        (m) =>
          `${r.theme}/${r.scheme}/${r.width}: ${m.surface} ${m.ratio.toFixed(2)} (${m.fg} on ${m.bg})`,
      ),
  );
  assert.deepEqual(
    failures,
    [],
    "Text contrast must meet 4.5:1 and 7:1 in the high-contrast theme:\n" +
      failures.join("\n"),
  );
  return results;
}
if (require.main === module)
  (async () => {
    const engine = process.argv.includes("--webkit") ? webkit : chromium;
    const b = await engine.launch(
      engine === chromium
        ? {
            executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
          }
        : {},
    );
    try {
      await runVisual(b);
    } finally {
      await b.close();
    }
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
module.exports = { renderedContrast, runVisual };
