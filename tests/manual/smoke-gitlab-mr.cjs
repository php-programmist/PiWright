/* GitLab MR tab: detail, pipeline badge, merge checkboxes, approve, comment.
   Needs a glab on PATH that answers mr view / note list / merge / approve / note create / checkout / diff.
   tests/manual/fake-glab.cs is enough: csc /nologo /out:glab.exe fake-glab.cs
   npm run build
   electron . --smoke --remote-debugging-port=9223 --user-data-dir=%TEMP%\piwright-smoke-mr
   SMOKE_CDP=http://localhost:9223 node tests/manual/smoke-gitlab-mr.cjs */
const path = require("path");
const { chromium } = require("playwright-core");

const CDP = process.env.SMOKE_CDP || "http://localhost:9223";
const PROJECT = { kind: "native", dir: "D:/Projects/piwright", name: "piwright" };

function fail(message) {
  console.error("FAIL", message);
  process.exit(1);
}

(async () => {
  const browser = await chromium.connectOverCDP(CDP);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
  if (!page) fail("no app page");
  await page.waitForLoadState("domcontentloaded");

  await page.evaluate(async (project) => {
    const current = await window.piwright.getSettings();
    await window.piwright.setSettings({ ...current, gitlabEnabled: true, projects: [project] });
  }, PROJECT);
  await page.reload({ waitUntil: "domcontentloaded" });
  const key = await page.evaluate(async () => {
    const settings = await window.piwright.getSettings();
    const dir = String(settings.projects?.[0]?.dir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return `native\u0000${dir}`;
  });
  if (!key.includes("piwright")) fail(`project key ${JSON.stringify(key)}`);
  await page.evaluate(async (tabKey) => {
    const current = await window.piwright.getSettings();
    await window.piwright.setSettings({
      ...current,
      lastProjectKey: tabKey,
      projectTabs: {
        ...current.projectTabs,
        [tabKey]: {
          tabs: [{ kind: "gitlab-mr", iid: "7", title: "Smoke merge request" }],
          activeIndex: 0
        }
      }
    });
  }, key);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="gitlab-mr-tab"]', { timeout: 20000 });

  await page.waitForSelector('[data-testid="gitlab-mr-description"]', { timeout: 20000 });

  const layout = await page.evaluate(() => {
    const tab = document.querySelector(".gitlab-tab");
    const box = tab.getBoundingClientRect();
    const sticksOut = [...tab.querySelectorAll("h2, .gitlab-mr-meta span, .gitlab-mr-body, .gitlab-mr-comment-body, button")].some((el) => {
      const rect = el.getBoundingClientRect();
      return rect.right > box.right + 1 || rect.left < box.left - 1;
    });
    return {
      scroll: tab.scrollWidth > tab.clientWidth + 1,
      sticksOut,
      title: document.querySelector('[data-testid="gitlab-mr-title"]')?.textContent ?? "",
      meta: document.querySelector('[data-testid="gitlab-mr-meta"]')?.textContent ?? "",
      pipeline: document.querySelector('[data-testid="gitlab-mr-pipeline"]')?.textContent ?? "",
      web: document.querySelector('[data-testid="gitlab-mr-web"]') !== null
    };
  });
  if (layout.scroll) fail(`horizontal scroll ${JSON.stringify(layout)}`);
  if (layout.sticksOut) fail(`content outside tab ${JSON.stringify(layout)}`);
  if (!layout.title.includes("!7") || !layout.title.includes("Smoke merge request")) fail(`title ${layout.title}`);
  if (!layout.meta.includes("ada") || !layout.meta.includes("feature/very-long-source-branch-name-that-should-wrap") || !layout.meta.includes("draft")) {
    fail(`meta ${layout.meta}`);
  }
  const comment = await page.evaluate(() => document.querySelector('[data-testid="gitlab-mr-comments"]')?.textContent ?? "");
  if (!comment.includes("bea") || !comment.includes("src/a.ts:12")) fail(`comment ${comment}`);
  if (comment.includes("assigned")) fail("system note is visible");
  const refresh = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="gitlab-mr-refresh"]');
    return { height: button?.getBoundingClientRect().height ?? 0, text: button?.textContent ?? "" };
  });
  if (refresh.height > 36 || refresh.text.includes("\n")) fail(`refresh wraps ${JSON.stringify(refresh)}`);
  if (layout.pipeline.trim() !== "running") fail(`pipeline ${layout.pipeline}`);
  if (!layout.web) fail("web link missing");
  const autoMergeUi = await page.evaluate(() => ({
    mergeText: document.querySelector('[data-testid="gitlab-mr-merge"]')?.textContent?.trim() ?? "",
    hint: document.querySelector('[data-testid="gitlab-mr-auto-merge-hint"]')?.textContent ?? ""
  }));
  if (autoMergeUi.mergeText !== "Set to auto-merge") fail(`merge button ${JSON.stringify(autoMergeUi.mergeText)}`);
  if (!autoMergeUi.hint.includes("Merge when all merge checks pass")) fail(`auto-merge hint ${JSON.stringify(autoMergeUi.hint)}`);
  await page.screenshot({ path: path.join(__dirname, "out-gitlab-mr.png") });

  await page.click('[data-testid="gitlab-mr-merge"]');
  await page.waitForSelector('[data-testid="gitlab-merge-dialog"]');
  const defaults = await page.evaluate(() => ({
    squash: document.querySelector('[data-testid="gitlab-merge-squash"]').checked,
    remove: document.querySelector('[data-testid="gitlab-merge-remove-source"]').checked
  }));
  if (defaults.squash || defaults.remove) fail(`checkboxes default on ${JSON.stringify(defaults)}`);
  await page.click('[data-testid="gitlab-merge-squash"]');
  await page.click('[data-testid="gitlab-merge-confirm"]');
  await page.waitForSelector('[data-testid="gitlab-mr-output"]');
  const merged = await page.evaluate(() => ({
    output: document.querySelector('[data-testid="gitlab-mr-output"]')?.textContent ?? "",
    dialog: document.querySelector('[data-testid="gitlab-merge-dialog"]') !== null
  }));
  if (merged.dialog) fail("merge dialog stayed open");
  if (!merged.output.includes("Auto-merge enabled") || !merged.output.includes("squash") || merged.output.includes("remove-source-branch") || !merged.output.includes("flag-auto-merge")) {
    fail(`stdout ${merged.output}`);
  }

  await page.click('[data-testid="gitlab-mr-approve"]');
  await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-mr-output"]')?.textContent ?? "").includes("approved"));
  const approved = await page.evaluate(() => document.querySelector('[data-testid="gitlab-merge-dialog"]') !== null);
  if (approved) fail("approve opened a dialog");

  await page.fill('[data-testid="gitlab-mr-comment"]', "  looks good  ");
  await page.click('[data-testid="gitlab-mr-comment-send"]');
  await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-mr-output"]')?.textContent ?? "").includes("noted"));
  const draft = await page.inputValue('[data-testid="gitlab-mr-comment"]');
  if (draft.length !== 0) fail(`comment draft left ${JSON.stringify(draft)}`);

  await page.click('[data-testid="gitlab-mr-pipeline"]');
  await page.waitForSelector('[data-testid="gitlab-pipeline-tab"]');
  await page.waitForSelector('[data-testid="gitlab-job-row"]');
  const pipeline = await page.evaluate(() => document.querySelector('[data-testid="gitlab-pipeline-tab"]')?.textContent ?? "");
  if (!pipeline.includes("90") || !pipeline.includes("abcdef12") || !pipeline.includes("unit")) fail(`pipeline tab ${pipeline}`);
  await page.click('[data-testid="gitlab-job-row"]');
  await page.waitForSelector('[data-testid="gitlab-job-log"]');
  const log = await page.evaluate(() => document.querySelector('[data-testid="gitlab-job-log"]')?.textContent ?? "");
  if (!log.includes("smoke-log-line") || log.includes("\u001b")) fail(`job log ${JSON.stringify(log)}`);
  await page.click('[data-testid="gitlab-pipeline-cancel"]');
  await page.waitForSelector('[data-testid="gitlab-ci-confirm"]');
  const confirm = await page.evaluate(() => document.querySelector('[data-testid="gitlab-ci-confirm"]')?.textContent ?? "");
  if (!confirm.includes("90")) fail(`cancel confirm ${confirm}`);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector('[data-testid="gitlab-ci-confirm"]') === null);

  await page.evaluate(async (tabKey) => {
    const current = await window.piwright.getSettings();
    const snapshot = current.projectTabs[tabKey];
    await window.piwright.setSettings({
      ...current,
      gitlabCheckoutDiff: false,
      projectTabs: { ...current.projectTabs, [tabKey]: { ...snapshot, activeIndex: 0 } }
    });
  }, key);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="gitlab-mr-tab"]', { timeout: 20000 });
  const hidden = await page.evaluate(() => document.querySelector('[data-testid="gitlab-mr-checkout"]') !== null);
  if (hidden) fail("checkout visible while flag is off");

  await page.evaluate(async () => {
    const current = await window.piwright.getSettings();
    await window.piwright.setSettings({ ...current, gitlabCheckoutDiff: true });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="gitlab-mr-checkout"]', { timeout: 20000 });
  await page.click('[data-testid="gitlab-mr-checkout"]');
  await page.waitForFunction(() => (document.querySelector('[data-testid="gitlab-mr-output"]')?.textContent ?? "").includes("Switched to branch"));
  try {
    await page.waitForFunction(() => (document.querySelector(".branch-toggle-name")?.textContent?.trim() ?? "").length > 0, null, { timeout: 20000 });
  } catch (err) {
    const header = await page.evaluate(() => document.querySelector("header")?.textContent ?? "");
    fail(`git branch did not refresh ${JSON.stringify(header).slice(0, 400)}`);
  }

  await page.click('[data-testid="gitlab-mr-diff"]');
  await page.waitForSelector('[data-testid="gitlab-mr-diff-file"]');
  const fileText = await page.evaluate(() => document.querySelector('[data-testid="gitlab-mr-diff-file"]')?.textContent ?? "");
  if (!fileText.includes("src/a.ts")) fail(`diff file ${fileText}`);
  const diffBox = await page.evaluate(() => {
    const tab = document.querySelector(".gitlab-tab");
    const box = tab.getBoundingClientRect();
    const file = document.querySelector('[data-testid="gitlab-mr-diff-file"]').getBoundingClientRect();
    return file.right > box.right + 1 || tab.scrollWidth > tab.clientWidth + 1;
  });
  if (diffBox) fail("diff file list overflows");
  await page.click('[data-testid="gitlab-mr-diff-file"]');
  await page.waitForSelector(".diff-overlay");
  await page.waitForFunction(() => (document.querySelector(".diff-overlay")?.textContent ?? "").includes("smoke-line"), null, { timeout: 20000 });

  console.log("SMOKE OK");
  await browser.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
