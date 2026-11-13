// One capture session: Brave on a fresh slim profile copy, with asset collection and the motion recorder installed.
import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BRAVE_APP, browserExecutable, dropProfile, emptyProfile, freshProfile, hasSiteProfile, sessionFromSite, siteKey } from "./profile.mjs";
import { MOTION_RECORDER } from "./motion.mjs";

const ASSET_KINDS = [
  { kind: "lottie", test: (url, type, peek) => /\.lottie(\?|$)/i.test(url) || (/json/.test(type) && peek && /"layers"\s*:/.test(peek) && /"(fr|ip|op)"\s*:/.test(peek)) },
  { kind: "rive", test: (url) => /\.riv(\?|$)/i.test(url) },
  // Streamed video (hls.js and friends feed a <video> through MediaSource): the playlist and its segments are kept so
  // capture/streams.mjs can rebuild a plain file; segments are never saved as videos of their own.
  { kind: "stream", test: (url, type) => /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(url) },
  { kind: "segment", test: (url, type) => /^video\/(mp2t|iso\.segment)/i.test(type) || (/\.(ts|m4s)(\?|$)/i.test(url) && !/script|text|json/i.test(type)) },
  { kind: "video", test: (url, type) => /^video\//.test(type) || /\.(mp4|webm|mov)(\?|$)/i.test(url) },
  { kind: "font", test: (url, type) => /font/.test(type) || /\.(woff2?|ttf|otf)(\?|$)/i.test(url) },
  { kind: "image", test: (url, type) => /^image\//.test(type) },
  { kind: "audio", test: (url, type) => /^audio\//.test(type) },
  { kind: "css", test: (url, type) => type === "text/css" || /\.css(\?|$)/i.test(url) },
];

const safeName = (s) => s.replace(/[^a-z0-9._-]+/gi, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 120) || "asset";

/** Browser flags shared by capture sessions and doppel_login windows. */
export function browserLaunchOptions({ executablePath, headless = true, viewport = { width: 1440, height: 900 } } = {}) {
  return {
    executablePath: executablePath ?? browserExecutable(),
    headless,
    viewport,
    ...(viewport ? { deviceScaleFactor: 1 } : {}),
    // The real keychain decrypts the stored cookies; Playwright's mock keychain would make them unreadable.
    ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic", "--disable-component-extensions-with-background-pages", "--enable-automation"],
    // Look like the user's normal browser: no automation flag for sites that turn bots away.
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=BraveRewards,BraveWallet",
      "--no-first-run",
      "--no-default-browser-check",
      // Never touch the real microphone or camera: pages that record get a synthetic device instead.
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  };
}

/**
 * Where a session's logins come from:
 *  - "auto" (default): Doppel's own signed-in profile for the site if doppel_login saved one, else the user's Brave cookies.
 *  - "doppel": only Doppel's own profile (fails if the site was never signed in with doppel_login).
 *  - "brave": a fresh copy of the user's Brave cookies.
 *  - "none": a clean, logged-out browser.
 */
export function resolveAuth(url, auth = process.env.DOPPEL_AUTH ?? "auto") {
  const site = siteKey(url);
  if (auth === "auto") return hasSiteProfile(site) ? "doppel" : existsSync(BRAVE_APP) ? "brave" : "none";
  if (auth === "doppel" && !hasSiteProfile(site)) throw new LoginRequiredError(url, `Doppel has no saved login for ${site}. Run doppel_login first.`);
  return auth;
}

/** Thrown when a page needs a login the session doesn't have. Carries the URL so callers can run doppel_login and retry. */
export class LoginRequiredError extends Error {
  constructor(url, message) {
    super(message ?? `${url} showed a login page.`);
    this.name = "LoginRequiredError";
    this.url = url;
    this.site = siteKey(url);
  }
}

/**
 * Opens a logged-in browser session. `record` turns on video (one file per page). Always call `close()`.
 */
export async function openSession({ url, viewport = { width: 1440, height: 900 }, record = false, outDir, headless = true, extraHosts = [], auth }) {
  const host = new URL(url).hostname;
  const id = randomUUID().slice(0, 8);
  const source = resolveAuth(url, auth);
  // A site that re-checks headless capture right after the user passed its check gets captured in a normal window.
  if (source === "doppel" && headless) {
    const { readRegistry } = await import("./vault.mjs");
    if ((await readRegistry())[siteKey(url)]?.captureHeaded) headless = false;
  }
  const profileDir =
    source === "doppel" ? await sessionFromSite(host, id) : source === "brave" ? await freshProfile([host, ...extraHosts], id) : await emptyProfile(id);
  const videoDir = record ? path.join(outDir, "video-raw") : null;
  if (videoDir) await mkdir(videoDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    ...browserLaunchOptions({ executablePath: source === "brave" ? BRAVE_APP : undefined, headless, viewport }),
    recordVideo: videoDir ? { dir: videoDir, size: viewport } : undefined,
  });
  // When this runs under tsx/esbuild, functions handed to page.evaluate carry `__name(...)` calls; give pages a no-op.
  await context.addInitScript("globalThis.__name ??= (fn) => fn;");
  await context.addInitScript(MOTION_RECORDER);
  // Headless reports itself as "HeadlessChrome"; send the ordinary user agent instead.
  const disguise = async (p) => {
    try {
      const cdp = await context.newCDPSession(p);
      const { userAgent } = await cdp.send("Browser.getVersion");
      await cdp.send("Network.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome") });
    } catch {
      /* best effort */
    }
  };
  context.on("page", disguise);

  // Animation and media files the page loads, kept in memory until `saveAssets`.
  const assets = new Map();
  context.on("response", async (res) => {
    try {
      const u = res.url();
      if (!/^https?:/.test(u) || assets.has(u) || res.status() >= 400) return;
      const type = (res.headers()["content-type"] ?? "").split(";")[0];
      let body = null;
      let peek = null;
      if (/json/.test(type) || /\.json(\?|$)/i.test(u)) {
        body = await res.body();
        if (body.length > 25_000_000) return;
        peek = body.subarray(0, 4000).toString("utf8");
      }
      const match = ASSET_KINDS.find((k) => k.test(u, type, peek));
      if (!match) return;
      if (!body) body = await res.body().catch(() => null);
      if (!body || body.length > 25_000_000) return;
      assets.set(u, { url: u, kind: match.kind, type, size: body.length, body });
    } catch {
      /* responses for closed pages throw; ignore */
    }
  });

  const page = context.pages()[0] ?? (await context.newPage());
  await disguise(page);
  const startedAt = Date.now();

  return {
    id,
    auth: source,
    context,
    page,
    startedAt,
    /** Seconds since the page (and its video) started. */
    clock: () => (Date.now() - startedAt) / 1000,
    assets,
    async saveAssets(dir, kinds) {
      const picked = [...assets.values()].filter((a) => (kinds?.length ? kinds.includes(a.kind) : a.kind !== "stream" && a.kind !== "segment"));
      await mkdir(dir, { recursive: true });
      const index = [];
      for (const a of picked) {
        const base = safeName(decodeURIComponent(new URL(a.url).pathname.split("/").filter(Boolean).slice(-2).join("_")));
        const ext = a.kind === "lottie" && !/\.(json|lottie)$/i.test(base) ? ".json" : "";
        const file = path.join(dir, a.kind, base + ext);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, a.body);
        index.push({ kind: a.kind, url: a.url, file: path.relative(dir, file), bytes: a.size, type: a.type });
      }
      await writeFile(path.join(dir, "assets.json"), JSON.stringify(index, null, 2));
      return index;
    },
    async close() {
      const video = page.video();
      await context.close().catch(() => {});
      const videoPath = video ? await video.path().catch(() => null) : null;
      await dropProfile(profileDir);
      return { videoPath };
    },
  };
}

/** "logged-out" for a login wall, "no-access" for a signed-in user the page refuses, otherwise null. */
export async function accessProblem(page) {
  const title = (await page.title().catch(() => "")) || "";
  const u = page.url();
  if (/\b(log ?in|sign ?in)\b/i.test(title) || /\/(login|signin|sign-in)(\/|\?|$)/i.test(u)) return "logged-out";
  if (/\/(access-denied|forbidden|unauthori[sz]ed|403)(\/|\?|$)/i.test(u)) return "no-access";
  return null;
}

/**
 * Answers a cookie-consent banner with the privacy-preserving choice (reject / necessary only), so captures show the
 * page itself. Never accepts. Known consent platforms first, then a "Reject all"-style button inside anything that
 * looks like a consent dialog. Returns what it clicked, or null.
 */
export async function rejectConsent(page) {
  const KNOWN = ["#onetrust-reject-all-handler", "#CybotCookiebotDialogBodyButtonDecline", "#didomi-notice-disagree-button", "[data-testid='uc-deny-all-button']", "#truste-consent-required", ".cc-deny", "#cookiescript_reject", ".cky-btn-reject", "[data-cookiefirst-action='reject']", "#hs-eu-decline-button"];
  for (const frame of page.frames()) {
    const hit = await frame
      .evaluate((known) => {
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 4 && r.height > 4 && cs.visibility !== "hidden" && cs.display !== "none";
        };
        for (const sel of known) {
          const el = document.querySelector(sel);
          if (el && vis(el)) {
            el.click();
            return sel;
          }
        }
        const reject = /^(reject( all)?( cookies)?|decline( all)?|deny( all)?|refuse( all)?|only (necessary|essential)( cookies)?|(necessary|essential) (cookies )?only|use necessary cookies only|continue without accepting)$/i;
        const consentish = /cookie|consent|gdpr|privacy|onetrust|cmp|truste|didomi|usercentrics/i;
        for (const b of document.querySelectorAll("button, [role=button], a")) {
          const label = (b.innerText || b.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
          if (!reject.test(label) || !vis(b)) continue;
          let n = b;
          let ok = false;
          for (let i = 0; i < 8 && n; i++, n = n.parentElement) if (consentish.test(`${n.id} ${typeof n.className === "string" ? n.className : ""} ${n.getAttribute?.("aria-label") ?? ""}`)) ok = true;
          if (!ok) continue;
          b.click();
          return label;
        }
        return null;
      }, KNOWN)
      .catch(() => null);
    if (hit) {
      await page.waitForTimeout(900);
      await removeConsentUi(page);
      return hit;
    }
  }
  return null;
}

/** After declining: the consent platform's own markup (banner, preference centre) isn't the site's design. Remove it. */
export async function removeConsentUi(page) {
  for (const frame of page.frames()) {
    await frame
      .evaluate(() => {
        const roots = ["#onetrust-consent-sdk", "#onetrust-banner-sdk", "#onetrust-pc-sdk", "#CybotCookiebotDialog", "#CybotCookiebotDialogBodyUnderlay", "#didomi-host", "#usercentrics-root", "#truste-consent-track", "#cookiescript_injected", ".cky-consent-container", ".cky-overlay", "#hs-eu-cookie-confirmation", ".cc-window", "#cookie-law-info-bar", "#qc-cmp2-container"];
        for (const sel of roots) document.querySelectorAll(sel).forEach((el) => el.remove());
        // Scroll locks consent dialogs leave behind.
        for (const el of [document.documentElement, document.body]) {
          if (el && /onetrust|cookie|consent/i.test(el.className)) el.className = el.className.replace(/\S*(onetrust|cookie|consent)\S*/gi, "").trim();
        }
      })
      .catch(() => {});
  }
}

