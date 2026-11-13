// Human checks and blocks. Doppel never solves a CAPTCHA or works around bot protection. When a site puts a check in
// front of a page, Doppel stops, opens its own browser window on that page and lets the user pass the check. The site
// then gives that browser profile its clearance, which Doppel keeps per site, and the capture carries on.
// Rate limits get an automatic wait and retry.
import { chromium } from "playwright-core";
import { existsSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BRAVE_APP, dropProfile, freshProfile, siteKey, siteProfileDir } from "./profile.mjs";
import { browserLaunchOptions } from "./session.mjs";
import { startPrompt } from "./login-prompt.mjs";
import { readRegistry, updateRegistry } from "./vault.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The page is behind a human check (or blocked) that the user has to pass in Doppel's window. */
export class HumanCheckError extends Error {
  constructor(url, info) {
    super(`${new URL(url).hostname} put ${info.vendor ?? "a human check"} in front of the page. Doppel opens its window so the user can complete it once (doppel_pass_check), then retries.`);
    this.name = "HumanCheckError";
    this.url = url;
    this.site = siteKey(url);
    this.vendor = info.vendor;
    this.kind = info.kind;
  }
}

/** Runs in the page: what kind of check, if any, is showing instead of the page. */
const DETECT = () => {
  const t = (document.title || "").toLowerCase();
  const body = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 4000).toLowerCase();
  const html = document.documentElement.innerHTML.slice(0, 30000).toLowerCase();
  const has = (sel) => !!document.querySelector(sel);
  const frames = [...document.querySelectorAll("iframe")].map((f) => f.src || "").join(" ");
  const short = body.length < 1800;
  if (has("#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, #cf-please-wait") || /just a moment|attention required|checking your browser/.test(t) || (short && /challenges\.cloudflare\.com/.test(frames + html)))
    return { kind: "challenge", vendor: "Cloudflare's check" };
  if (has("#px-captcha") || (short && /press (&|and) hold/.test(body))) return { kind: "challenge", vendor: "a press-and-hold check" };
  if (/captcha-delivery\.com/.test(frames) || has("#ddv1-captcha-container")) return { kind: "challenge", vendor: "DataDome's check" };
  if (/incapsula incident|_incapsula_resource/.test(html)) return { kind: "challenge", vendor: "Imperva's check" };
  if (/access denied/.test(t) && /reference #|errors\.edgesuite\.net/.test(body + html)) return { kind: "blocked", vendor: "an access block" };
  if (short && /verify (that )?you('re| are) (a )?human|are you a robot|confirm you('re| are) (a )?human|complete the security check|unusual traffic from your|press and hold/.test(body)) return { kind: "challenge", vendor: "a human check" };
  if (short && /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha\.com/.test(frames)) return { kind: "challenge", vendor: "a CAPTCHA" };
  if (short && /too many requests|rate limit(ed)?|slow down/.test(t + " " + body.slice(0, 400))) return { kind: "rate-limited" };
  return null;
};

/** What stands in front of the page, or null. `response` is the main navigation's response, if known. */
export async function detectBlock(page, response) {
  const info = await page.evaluate(DETECT).catch(() => null);
  const status = response?.status();
  const retryAfter = Number(response?.headers()["retry-after"]) || null;
  if (info) return { ...info, status, ...(info.kind === "rate-limited" || status === 429 ? { kind: "rate-limited", retryAfter } : {}) };
  if (status === 429) return { kind: "rate-limited", status, retryAfter };
  if (status === 403 || status === 503) {
    const tiny = await page.evaluate(() => (document.body?.innerText || "").length < 600).catch(() => false);
    if (tiny) return { kind: "blocked", vendor: `an HTTP ${status} block`, status };
  }
  return null;
}

/**
 * Loads `url`, waiting out a self-resolving check (some run on their own for a few seconds) and rate limits.
 * Throws HumanCheckError if a check needs the user.
 */
export async function gotoPassing(page, url, { timeout = 60_000, log = () => {} } = {}) {
  const waits = [8_000, 20_000, 45_000];
  for (let attempt = 0; ; attempt++) {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout }).catch((e) => {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/i.test(String(e))) return null;
      throw e;
    });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    let info = await detectBlock(page, res);
    // Some checks finish by themselves within seconds. Let them; don't touch them.
    for (let i = 0; info?.kind === "challenge" && i < 12; i++) {
      await sleep(1000);
      info = await detectBlock(page, null);
    }
    if (!info) return res;
    if (info.kind === "rate-limited" && attempt < waits.length) {
      const wait = info.retryAfter ? Math.min(120_000, info.retryAfter * 1000) : waits[attempt];
      log(`${new URL(url).hostname} says too many requests; waiting ${Math.round(wait / 1000)}s and trying again`);
      await sleep(wait);
      continue;
    }
    throw new HumanCheckError(url, info);
  }
}

/**
 * Opens Doppel's own browser window (the site's profile) on `url` and waits for the USER to complete the check.
 * The profile keeps whatever clearance the site grants, so later captures go straight through. Seeds a new site
 * profile from the user's Brave cookies for that site, so their logins come along.
 */
export async function passHumanCheck({ url, timeoutMs = 10 * 60_000, onStatus = () => {} }) {
  const site = siteKey(url);
  const profile = siteProfileDir(site);
  if (!existsSync(profile)) {
    await mkdir(path.dirname(profile), { recursive: true });
    if (existsSync(BRAVE_APP)) {
      const seed = await freshProfile([new URL(url).hostname], `seed-${randomUUID().slice(0, 8)}`).catch(() => null);
      if (seed) {
        await cp(seed, profile, { recursive: true });
        await dropProfile(seed);
      }
    }
    await mkdir(profile, { recursive: true });
  }
  const before = (await readRegistry())[site];
  const context = await chromium.launchPersistentContext(profile, browserLaunchOptions({ headless: false, viewport: null }));
  const prompt = await startPrompt({ site, canRemember: false });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    const info = await detectBlock(page, null);
    const vendor = info?.vendor ?? "a human check";
    prompt.show({ phase: "captcha", target: url, message: `${site} wants to check you're a person (${vendor}). Complete it in the ${site} tab; Doppel carries on by itself once the page loads.` });
    prompt.log(`Opened ${new URL(url).host}${new URL(url).pathname}`);
    prompt.log(`${site} is showing ${vendor}`);
    onStatus(`${site} is showing ${vendor}: complete it in Doppel's browser window (match code ${prompt.code}).`);
    const promptPage = await context.newPage();
    await promptPage.goto(prompt.url);
    await page.bringToFront();

    const deadline = Date.now() + timeoutMs;
    let clear = 0;
    while (Date.now() < deadline) {
      const a = prompt.take();
      if (a?.type === "focus") await page.bringToFront().catch(() => {});
      const now = await detectBlock(page, null);
      const ready = await page.evaluate(() => document.readyState === "complete" && (document.body?.innerText || "").length > 200).catch(() => false);
      clear = !now && ready ? clear + 1 : 0;
      if (clear >= 2 || (a?.type === "done" && !now)) break;
      await prompt.wait(1000);
    }
    if (clear < 2 && (await detectBlock(page, null))) throw new Error(`The check on ${site} wasn't completed in time.`);
    prompt.log("Passed the check");
    prompt.show({ phase: "done", message: `Doppel can capture ${site} again. You can close this tab.` });

    // Mark the profile as Doppel's for this site (captures with auth="auto" use it from now on).
    const marker = path.join(profile, "doppel-site.json");
    if (!existsSync(marker)) await writeFile(marker, JSON.stringify({ site, clearedAt: new Date().toISOString(), humanCheck: vendor }, null, 2));
    // Passed it twice within a short time? The site doesn't trust headless capture: capture this site in a window.
    const repeat = before?.clearedAt && Date.now() - Date.parse(before.clearedAt) < 15 * 60_000;
    const rec = await updateRegistry(site, { clearedAt: new Date().toISOString(), humanCheck: vendor, ...(repeat ? { captureHeaded: true } : {}) });
    await sleep(1200);
    return { site, passed: true, check: vendor, captureHeaded: !!rec.captureHeaded };
  } finally {
    prompt.close();
    await context.close().catch(() => {});
  }
}
