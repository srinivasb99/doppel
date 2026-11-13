#!/usr/bin/env node
// Renders assets/brand/doppel-icon.svg to PNGs (and the web app's favicon set) with the same browser Doppel drives.
//   node scripts/render-icons.mjs [--preview out.png]
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAVE_APP } from "../capture/profile.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const brand = path.join(root, "assets", "brand");
const svg = readFileSync(path.join(brand, "doppel-icon.svg"), "utf8");
const SIZES = [1024, 512, 256, 180, 128, 64, 48, 32, 16];

const browser = await chromium.launch({ executablePath: process.env.DOPPEL_CHROME ?? BRAVE_APP });
for (const s of SIZES) {
  const page = await browser.newPage({ viewport: { width: s, height: s } });
  const sized = svg.replace(/width="\d+" height="\d+"/, `width="${s}" height="${s}"`);
  await page.setContent(`<html><body style="margin:0;background:transparent">${sized}</body></html>`);
  await page.screenshot({ path: path.join(brand, `doppel-${s}.png`), omitBackground: true, clip: { x: 0, y: 0, width: s, height: s } });
  await page.close();
}
await browser.close();

const app = path.join(root, "app");
await copyFile(path.join(brand, "doppel-icon.svg"), path.join(app, "icon.svg"));
await copyFile(path.join(brand, "doppel-180.png"), path.join(app, "apple-icon.png"));
execFileSync("magick", ["16", "32", "48"].map((s) => path.join(brand, `doppel-${s}.png`)).concat(path.join(app, "favicon.ico")));

const i = process.argv.indexOf("--preview");
if (i > -1) {
  const p = (s) => path.join(brand, `doppel-${s}.png`);
  execFileSync("magick", ["-size", "760x512", "xc:#ececec", p(512), "-geometry", "+0+0", "-composite", p(64), "-geometry", "+560+60", "-composite", p(32), "-geometry", "+660+76", "-composite", p(16), "-geometry", "+720+84", "-composite", process.argv[i + 1]]);
}
console.log(`rendered ${SIZES.length} sizes`);
