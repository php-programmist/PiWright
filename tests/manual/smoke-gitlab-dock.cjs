/* GitLab side panel: rail icon right after Git, panel in .right-side, header fits, git log stays open.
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
    const git = document.querySelector(".right-bar button");
    const find = document.querySelector(".find-toggle");
    const svg = button?.querySelector("svg");
    const box = svg?.getBoundingClientRect();
    return {
      afterGit: git !== null && button !== null && git.nextElementSibling === button,
      aboveFind: find !== null && button !== null && Boolean(button.compareDocumentPosition(find) & Node.DOCUMENT_POSITION_FOLLOWING),
      width: box?.width ?? 0,
      height: box?.height ?? 0,
      viewBox: svg?.getAttribute("viewBox") ?? "",
      fill: svg?.querySelector("path")?.getAttribute("fill") ?? "",
      d: svg?.querySelector("path")?.getAttribute("d") ?? ""
    };
  });
  if (!icon.afterGit || !icon.aboveFind) fail(`icon position ${JSON.stringify(icon)}`);
  if (icon.width !== 18 || icon.height !== 18 || icon.viewBox !== "0 0 16 16") fail(`icon box ${JSON.stringify(icon)}`);
  if (icon.fill !== "currentColor" || !icon.d.startsWith("M23.955")) fail(`icon mark ${JSON.stringify(icon)}`);

  await page.click('[data-testid="gitlab-toggle"]');
  await page.waitForSelector('[data-testid="gitlab-dock"]');
  const dock = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="gitlab-dock"]');
    const head = panel?.querySelector(".gitlab-head");
    const headOverflow = head !== null && head.scrollWidth > head.clientWidth + 1;
    const panelOverflow = panel !== null && panel.scrollWidth > panel.clientWidth + 1;
    return {
      inRightSide: panel?.closest(".right-side") !== null,
      sidePanel: panel?.classList.contains("git-panel") === true && panel?.classList.contains("terminal-dock") !== true,
      segments: document.querySelector('[data-testid="gitlab-segment-mrs"]') !== null && document.querySelector('[data-testid="gitlab-segment-pipelines"]') !== null,
      create: document.querySelector('[data-testid="gitlab-create-mr"]')?.textContent ?? "",
      headOverflow,
      panelOverflow,
      headW: head?.clientWidth ?? 0,
      headScroll: head?.scrollWidth ?? 0
    };
  });
  if (!dock.inRightSide || !dock.sidePanel) fail(`panel placement ${JSON.stringify(dock)}`);
  if (!dock.segments) fail("segments missing");
  if (!dock.create.includes("Create merge request") && !dock.create.includes("Создать MR")) fail(`create label ${dock.create}`);
  if (dock.headOverflow || dock.panelOverflow) fail(`header overflow ${JSON.stringify(dock)}`);

  await page.click(".gitlog-toggle");
  await page.waitForSelector(".gitlog-dock");
  const stillOpen = await page.evaluate(() => document.querySelector('[data-testid="gitlab-dock"]') !== null);
  if (!stillOpen) fail("git log closed gitlab");

  await page.click(".right-bar button");
  const closedByGit = await page.evaluate(() => document.querySelector('[data-testid="gitlab-dock"]') === null);
  if (!closedByGit) fail("git did not close gitlab");

  await page.screenshot({ path: path.join(__dirname, "out-gitlab-dock.png") });
  console.log("SMOKE OK");
  await browser.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
