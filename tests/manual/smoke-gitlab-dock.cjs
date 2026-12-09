/* GitLab dock: rail icon after find, dock segments, create-MR slot, one bottom dock.
   npx electron . --smoke --remote-debugging-port=9223 --user-data-dir=%TEMP%\piwright-smoke-gitlab
   SMOKE_CDP=http://localhost:9223 node tests/manual/smoke-gitlab-dock.cjs */
const path = require("path");
const { chromium } = require("playwright-core");

const CDP = process.env.SMOKE_CDP || "http://localhost:9223";

function fail(message) {
  console.error("FAIL", message);
  process.exit(1);
}

(async () => {
  const browser = await chromium.connectOverCDP(CDP);
  const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
  if (!page) fail("no app page");
  await page.waitForLoadState("domcontentloaded");

  await page.evaluate(async () => {
    const current = await window.piwright.getSettings();
    await window.piwright.setSettings({ ...current, gitlabEnabled: true });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="gitlab-toggle"]', { timeout: 20000 });

  const icon = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="gitlab-toggle"]');
    const find = document.querySelector(".find-toggle");
    const gitlog = document.querySelector(".gitlog-toggle");
    const svg = button?.querySelector("svg");
    const box = svg?.getBoundingClientRect();
    return {
      afterFind: find !== null && button !== null && find.nextElementSibling === button,
      beforeGitLog: gitlog !== null && button !== null && button.nextElementSibling === gitlog,
      width: box?.width ?? 0,
      height: box?.height ?? 0,
      viewBox: svg?.getAttribute("viewBox") ?? "",
      fill: svg?.querySelector("path")?.getAttribute("fill") ?? "",
      d: svg?.querySelector("path")?.getAttribute("d") ?? ""
    };
  });
  if (!icon.afterFind || !icon.beforeGitLog) fail(`icon position ${JSON.stringify(icon)}`);
  if (icon.width !== 18 || icon.height !== 18 || icon.viewBox !== "0 0 16 16") fail(`icon box ${JSON.stringify(icon)}`);
  if (icon.fill !== "currentColor" || !icon.d.startsWith("M23.955")) fail(`icon mark ${JSON.stringify(icon)}`);

  await page.click('[data-testid="gitlab-toggle"]');
  await page.waitForSelector('[data-testid="gitlab-dock"]');
  const dock = await page.evaluate(() => ({
    segments: document.querySelector('[data-testid="gitlab-segment-mrs"]') !== null && document.querySelector('[data-testid="gitlab-segment-pipelines"]') !== null,
    create: document.querySelector('[data-testid="gitlab-create-mr"]')?.textContent ?? "",
    gitlog: document.querySelector(".gitlog-dock") !== null,
    terminal: document.querySelector(".terminal-dock.term-dock, .term-dock") !== null
  }));
  if (!dock.segments) fail("segments missing");
  if (!dock.create.includes("Create merge request") && !dock.create.includes("Создать MR")) fail(`create label ${dock.create}`);

  await page.click(".gitlog-toggle");
  await page.waitForSelector(".gitlog-dock");
  const closed = await page.evaluate(() => document.querySelector('[data-testid="gitlab-dock"]') === null);
  if (!closed) fail("git log did not close gitlab");

  await page.click('[data-testid="gitlab-toggle"]');
  await page.waitForSelector('[data-testid="gitlab-dock"]');
  const gitlogGone = await page.evaluate(() => document.querySelector(".gitlog-dock") === null);
  if (!gitlogGone) fail("gitlab did not close git log");

  await page.screenshot({ path: path.join(__dirname, "out-gitlab-dock.png") });
  console.log("SMOKE OK");
  await browser.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
