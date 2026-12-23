const { chromium } = require("/home/ubuntu/strap-bank/node_modules/playwright");

const OUT = "/home/ubuntu/projects/growthforge/pricing-screenshots";
const BASE = "https://dev.usegrowthforge.com";

(async () => {
  const fs = require("fs");
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });

  // Desktop context
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "gf_gate", value: "9c4e7a1f2b8d6e0c5a3f9b7d1e8c4a6f", domain: "dev.usegrowthforge.com", path: "/" }]);
  const page = await ctx.newPage();
  await page.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(1500);

  // Video-allowance breakdown popover: hover the info icon inside the "Video Generation Seconds" line
  const vidInfo = page.locator('li:has-text("Video Generation Seconds/month") button[aria-label="Feature explanation"]').first();
  await vidInfo.scrollIntoViewIfNeeded();
  await vidInfo.hover();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/05-video-allowance-popover.png` });

  // Mobile pricing section only (not full page)
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await mctx.addCookies([{ name: "gf_gate", value: "9c4e7a1f2b8d6e0c5a3f9b7d1e8c4a6f", domain: "dev.usegrowthforge.com", path: "/" }]);
  const mp = await mctx.newPage();
  await mp.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
  await mp.waitForTimeout(1200);
  await mp.locator("#pricing").scrollIntoViewIfNeeded();
  await mp.waitForTimeout(600);
  // screenshot just the pricing section block (bounded height)
  await mp.locator("#pricing").screenshot({ path: `${OUT}/06-pricing-mobile-section.png` });

  console.log("DONE");
  console.log(fs.readdirSync(OUT).filter(f => f.endsWith(".png")).join("\n"));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
