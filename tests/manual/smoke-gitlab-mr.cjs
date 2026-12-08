/* GitLab MR tab: detail, pipeline badge, merge checkboxes, approve, comment.
   Needs a glab on PATH that answers mr view / note list / merge / approve / note create.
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
  if (!merged.output.includes("Auto-merge enabled") || !merged.output.includes("squash") || merged.output.includes("remove-source-branch")) {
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
  const pipeline = await page.evaluate(() => document.querySelector('[data-testid="gitlab-pipeline-tab"]')?.textContent ?? "");
  if (!pipeline.includes("90")) fail(`pipeline tab ${pipeline}`);

  console.log("SMOKE OK");
  await browser.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
