/* Menu bar must stay off the window. Accelerators live on the hidden menu.
   Run against:
     npx electron . --smoke --remote-debugging-port=9223 --user-data-dir=%TEMP%\piwright-smoke-userdata
   outerHeight-innerHeight is the caption plus resize borders. A visible menu adds SM_CYMENU. */
const { execFileSync } = require("child_process");
const { chromium } = require("playwright-core");

const CDP = process.env.SMOKE_CDP || "http://localhost:9223";

const METRICS_PS = `
Add-Type @'
using System;using System.Runtime.InteropServices;
public class M { [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n); }
'@
[pscustomobject]@{
  caption = [M]::GetSystemMetrics(4)
  frame = [M]::GetSystemMetrics(33)
  pad = [M]::GetSystemMetrics(92)
  menu = [M]::GetSystemMetrics(15)
} | ConvertTo-Json -Compress
`;

(async () => {
  const metrics = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", METRICS_PS], { encoding: "utf8" }).trim());
  const frameOnly = metrics.caption + 2 * (metrics.frame + metrics.pad);
  const browser = await chromium.connectOverCDP(CDP);
  const pages = browser.contexts().flatMap((c) => c.pages());
  const page = pages.find((p) => !p.url().startsWith("devtools://"));
  if (!page) {
    console.error("no app page among", pages.map((p) => p.url()));
    process.exit(1);
  }
  await page.waitForLoadState("domcontentloaded");
  const chrome = await page.evaluate(() => window.outerHeight - window.innerHeight);
  const checks = {
    menuBarAbsent: chrome <= frameOnly + 2 && chrome + metrics.menu > frameOnly
  };
  console.log(JSON.stringify({ metrics, frameOnly, chrome, checks }, null, 2));
  const ok = Object.values(checks).every(Boolean);
  console.log(ok ? "SMOKE OK" : "SMOKE FAIL");
  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
