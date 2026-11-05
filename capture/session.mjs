// One capture session: Brave on a fresh slim profile copy, with asset collection and the motion recorder installed.
import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BRAVE_APP, dropProfile, freshProfile } from "./profile.mjs";
import { MOTION_RECORDER } from "./motion.mjs";

const ASSET_KINDS = [
  { kind: "lottie", test: (url, type, peek) => /\.lottie(\?|$)/i.test(url) || (/json/.test(type) && peek && /"layers"\s*:/.test(peek) && /"(fr|ip|op)"\s*:/.test(peek)) },
  { kind: "rive", test: (url) => /\.riv(\?|$)/i.test(url) },
  { kind: "video", test: (url, type) => /^video\//.test(type) || /\.(mp4|webm|mov)(\?|$)/i.test(url) },
  { kind: "font", test: (url, type) => /font/.test(type) || /\.(woff2?|ttf|otf)(\?|$)/i.test(url) },
  { kind: "image", test: (url, type) => /^image\//.test(type) },
  { kind: "audio", test: (url, type) => /^audio\//.test(type) },
];

const safeName = (s) => s.replace(/[^a-z0-9._-]+/gi, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 120) || "asset";

/**
 * Opens Brave logged in as the user. `record` turns on video (one file per page). Always call `close()`.
 */
export async function openSession({ url, viewport = { width: 1440, height: 900 }, record = false, outDir, headless = true, extraHosts = [] }) {
  const host = new URL(url).hostname;
  const id = randomUUID().slice(0, 8);
  const profileDir = await freshProfile([host, ...extraHosts], id);
  const videoDir = record ? path.join(outDir, "video-raw") : null;
  if (videoDir) await mkdir(videoDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: BRAVE_APP,
    headless,
    viewport,
    deviceScaleFactor: 1,
    // The real keychain decrypts the copied cookies; Playwright's mock keychain would make them unreadable.
    ignoreDefaultArgs: ["--use-mock-keychain", "--password-store=basic", "--disable-component-extensions-with-background-pages", "--enable-automation"],
    // Look like the user's normal browser: no automation flag for sites that turn bots away.
    args: ["--disable-blink-features=AutomationControlled", "--disable-features=BraveRewards,BraveWallet", "--no-first-run", "--no-default-browser-check"],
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
    context,
    page,
    startedAt,
    /** Seconds since the page (and its video) started. */
    clock: () => (Date.now() - startedAt) / 1000,
    assets,
    async saveAssets(dir, kinds) {
      const picked = [...assets.values()].filter((a) => !kinds?.length || kinds.includes(a.kind));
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
