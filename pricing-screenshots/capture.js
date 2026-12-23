const { chromium } = require("/home/ubuntu/strap-bank/node_modules/playwright");

const OUT = "/home/ubuntu/projects/growthforge/pricing-screenshots";
const BASE = "https://dev.usegrowthforge.com";

(async () => {
  const fs = require("fs");
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addCookies([{ name: "gf_gate", value: "9c4e7a1f2b8d6e0c5a3f9b7d1e8c4a6f", domain: "dev.usegrowthforge.com", path: "/" }]);
  const page = await ctx.newPage();

  await page.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(1500);

  // 1) Pricing section (desktop) - full cards
  const pricing = page.locator("#pricing");
  await pricing.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  await pricing.screenshot({ path: `${OUT}/01-pricing-desktop.png` });

  // 2) Open an info popover (hover a "Feature explanation" button in the Video section)
  const infoBtn = page.locator('button[aria-label="Feature explanation"]').first();
  if (await infoBtn.count()) {
    await infoBtn.scrollIntoViewIfNeeded();
    await infoBtn.hover();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/02-info-popover.png` });
  }

  // 3) FAQ section
  const faq = page.locator("text=FAQ").last();
  await faq.scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  await page.locator('button:has-text("What plans are available?")').click().catch(() => {});
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/03-faq.png` });

  // 4) Mobile pricing layout
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await mctx.addCookies([{ name: "gf_gate", value: "9c4e7a1f2b8d6e0c5a3f9b7d1e8c4a6f", domain: "dev.usegrowthforge.com", path: "/" }]);
  const mp = await mctx.newPage();
  await mp.goto(BASE + "/", { waitUntil: "networkidle", timeout: 60000 });
  await mp.waitForTimeout(1500);
  await mp.locator("#pricing").scrollIntoViewIfNeeded();
  await mp.waitForTimeout(800);
  await mp.screenshot({ path: `${OUT}/04-pricing-mobile.png`, fullPage: true });

  console.log("DONE");
  console.log(fs.readdirSync(OUT).join("\n"));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
