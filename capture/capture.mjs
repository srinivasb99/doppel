// The four capture jobs. Each opens a fresh logged-in Brave session, does its work, writes a folder and a manifest.
import { rebuildStreams } from "./streams.mjs";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { accessProblem, LoginRequiredError, openSession, rejectConsent } from "./session.mjs";
import { login } from "./login.mjs";
import { gotoPassing } from "./human-check.mjs";
import { getCredentials, readRegistry } from "./vault.mjs";
import { siteKey } from "./profile.mjs";
import { RESPONSIVE_OPTIONS, snapshot } from "./singlefile.mjs";
import { describeStep, runStep } from "./steps.mjs";
import { collectMotion, markMotion, resetMotion } from "./motion.mjs";
import { processVideo } from "./video.mjs";
import { profileInfo } from "./profile.mjs";
import { captureBlueprint, DEFAULT_WIDTHS } from "./blueprint.mjs";
import { buildIsland, createRewriter, layoutTracks, recordAnimations, recordEntrances, recordInteractions, recordScrollLinked, sectionStates, stampAll, writeTimeline } from "./animations.mjs";

/** Where captures go: DOPPEL_CAPTURE_DIR, else doppel-captures/ in the folder the agent is working in. */
export const CAPTURE_ROOT = process.env.DOPPEL_CAPTURE_DIR ?? path.join(process.cwd(), "doppel-captures");
const BASE = process.cwd();

const slug = (s) => (s || "capture").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "capture";
const rel = (p) => (p ? path.relative(BASE, p) || "." : null);

async function outFolder(url, name, root) {
  const host = new URL(url).hostname.replace(/^www\./, "");
  const base = path.join(root ? path.resolve(root) : CAPTURE_ROOT, host, `${new Date().toISOString().slice(0, 10)}-${slug(name)}`);
  let dir = base;
  for (let i = 2; existsSync(dir); i++) dir = `${base}-${i}`;
  await mkdir(dir, { recursive: true });
  return dir;
}

async function load(session, url, waitMs) {
  // Waits out rate limits and checks that finish on their own; throws HumanCheckError when the user has to step in.
  await gotoPassing(session.page, url);
  await session.page.waitForTimeout(waitMs);
  // A consent banner isn't part of the page: decline non-essential cookies (never accept) so the capture shows the page.
  if (process.env.DOPPEL_CONSENT !== "leave") await rejectConsent(session.page);
  const problem = await accessProblem(session.page);
  const askedForLoginPage = /\/(log-?in|sign-?in|signin|signup|sign-up|register)(\/|\?|$)/i.test(new URL(url).pathname);
  if ((problem === "logged-out" && !askedForLoginPage) || (await looksLikeLoginWall(session.page, url)))
    throw new LoginRequiredError(
      url,
      `${url} needs a login (landed on ${session.page.url()}). Run doppel_login with this URL: Doppel opens its own browser and asks the user for their username, password and 2FA code in a secure local page. Then retry.`,
    );
  if (problem === "no-access") {
    const said = (await session.page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "")).replace(/\s+/g, " ").trim();
    throw new Error(`Signed in, but the site refused this page (${session.page.url()}): ${said}`);
  }
}

/** Sent somewhere else, to a page with a password field: a login wall, whatever the URL says. (Asking for a login page itself is fine.) */
async function looksLikeLoginWall(page, requested) {
  const strip = (u) => new URL(u).origin + new URL(u).pathname.replace(/\/$/, "");
  if (strip(page.url()) === strip(requested)) return false;
  return page
    .evaluate(() => [...document.querySelectorAll("input[type=password]")].some((e) => e.getBoundingClientRect().width > 4 && getComputedStyle(e).visibility !== "hidden"))
    .catch(() => false);
}

/**
 * Opens a session and loads the page. If the page needs a login and the user let Doppel remember one (Keychain),
 * Doppel signs in again by itself, without asking, and retries once.
 */
async function openLoaded({ url, waitMs, ...sessionOpts }) {
  let session = await openSession({ url, ...sessionOpts });
  try {
    await load(session, url, waitMs);
    return session;
  } catch (e) {
    await session.close();
    if (!(e instanceof LoginRequiredError) || sessionOpts.auth === "none" || sessionOpts.auth === "brave" || !(await getCredentials(siteKey(url)))) throw e;
    await login({ url, interactive: false });
    session = await openSession({ url, ...sessionOpts, auth: "doppel" });
    try {
      await load(session, url, waitMs);
      return session;
    } catch (e2) {
      await session.close();
      throw e2;
    }
  }
}

/**
 * Writes each <video>/<audio>/<img>'s actual playing source into its markup before the snapshot: an http(s) URL as is,
 * a blob: URL read in the page and inlined as data (the converter then extracts it into public/assets).
 */
async function materializeMedia(page) {
  await page
    .evaluate(async () => {
      const toData = (blob) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
      for (const el of document.querySelectorAll("video, audio, img")) {
        const cur = el.currentSrc || el.src;
        const hasSource = el.getAttribute("src") || el.querySelector("source[src]");
        if (!cur || hasSource) continue;
        if (/^https?:/.test(cur)) el.setAttribute("src", cur);
        else if (cur.startsWith("blob:")) {
          try {
            const blob = await (await fetch(cur)).blob();
            if (blob.size && blob.size < 40_000_000) {
              const data = await toData(blob);
              if (data) el.setAttribute("src", data);
            }
          } catch {
            /* a MediaSource stream can't be read back; the blueprint still has the file */
          }
        }
      }
    })
    .catch(() => {});
}

async function saveMoment(session, dir, name, { html = true, fullPage = false, singleFile = {} } = {}) {
  const file = slug(name);
  const png = path.join(dir, `${file}.png`);
  await session.page.screenshot({ path: png, fullPage });
  let htmlPath = null;
  if (html) {
    const { content } = await snapshot(session.page, singleFile);
    htmlPath = path.join(dir, `${file}.html`);
    await writeFile(htmlPath, content);
  }
  return { name, screenshot: rel(png), html: rel(htmlPath) };
}

async function runSteps(session, steps, onStep) {
  const log = [];
  for (const [i, step] of steps.entries()) {
    const at = session.clock();
    await markMotion(session.page, `step ${i + 1}: ${describeStep(step)}`);
    await runStep(session.page, step);
    log.push({ step: i + 1, did: describeStep(step), atSeconds: Number(at.toFixed(2)) });
    await onStep?.(step, i, at);
  }
  return log;
}

const finish = async (dir, manifest) => {
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { folder: rel(dir), ...manifest };
};

/** SingleFile HTML + full-page screenshot of a page (optionally after some steps), plus the animation assets it loaded. */
export async function capturePage({ url, name, steps = [], waitMs = 2500, fullPage = true, assets = true, outputRoot, auth, blueprint = true, widths = DEFAULT_WIDTHS, viewportHeight = 900, animations = true, animationSeconds = 16, interactions = true, liveCanvas = false, log = () => {} }) {
  const dir = await outFolder(url, name ?? new URL(url).pathname.split("/").filter(Boolean).pop(), outputRoot);
  const session = await openLoaded({ url, outDir: dir, auth, waitMs, viewport: { width: widths[0] ?? 1440, height: viewportHeight } });
  try {
    const stepLog = await runSteps(session, steps);
    if (steps.length) await session.page.waitForTimeout(600);
    // With a blueprint, the HTML is meant for an exact clone at every width: keep what other breakpoints need, and
    // snapshot it right after the main reference screenshot so both show the same moment of any scripted demo.
    let moment = null;
    let motion = null;
    const motionDir = path.join(dir, "blueprint", "motion");
    const byWidth = {};
    const perWidth = [];
    let rewriter = null;
    let island = null;
    let entrances = [];
    const pointerMap = new Map();
    const statesByWidth = {};
    const stage = {};
    const timedStage = async (name, fn) => {
      const t = Date.now();
      try {
        return await fn();
      } finally {
        stage[name] = +(((stage[name] ?? 0) * 1000 + Date.now() - t) / 1000).toFixed(1);
      }
    };
    const bp = blueprint
      ? await captureBlueprint(session, path.join(dir, "blueprint"), {
          widths,
          height: viewportHeight,
          onPrimary: async (data) => {
            // Every element gets an id before the snapshot, so anything a later width, hover or click touches exists in the clone.
            await stampAll(session.page);
            // Media whose source a script set at runtime (blob URLs, properties) has nothing in the markup to save.
            await materializeMedia(session.page);
            // Streamed video (hls.js…) plays from a blob: URL the snapshot can't keep: rebuild each one as a file.
            session.streamMedia = await timedStage("streamed video", () => rebuildStreams(session, { log })).catch((e) => (log(`streamed video: ${e?.message ?? e}`), new Map()));
            moment = await timedStage("snapshot", () => saveMoment(session, dir, "page", { fullPage, singleFile: RESPONSIVE_OPTIONS }));
            if (!animations) return;
            rewriter = createRewriter(session, session.page.url(), motionDir);
            // What plays on load and as each section scrolls into view (a second load, recorded from its first frame).
            entrances = await timedStage("entrances", () => recordEntrances(session, motionDir, { sections: data.sections, width: widths[0], rewriter, log })).catch((e) => (log(`entrance recording failed: ${e?.message ?? e}`), []));
            // Canvases that follow the pointer can only be one-to-one by running their own code: prepare an island for
            // those (built only if a canvas exists; used only where a canvas reacts to the pointer, or everywhere if asked).
            const canvases = await session.page.evaluate(() => [...document.querySelectorAll("canvas")].some((c) => c.getBoundingClientRect().width >= 40)).catch(() => false);
            if (canvases) island = await timedStage("canvas island", () => buildIsland(session, motionDir, { snapshot, everywhere: liveCanvas })).catch((e) => (log(`no live canvas island: ${e?.message ?? e}`), null));
          },
          // At each width: what moves by itself, then (on desktop widths) what hovering changes.
          onWidth: async (data, width) => {
            if (!animations) return;
            // Each section's markup as this width's reference shows it (scripts may lay sections out per width).
            statesByWidth[width] = await timedStage("layout", () => sectionStates(session.page, data.sections));
            const r = await timedStage("motion", () => recordAnimations(session, motionDir, { sections: data.sections, width, rewriter, island, pointerMap, maxMs: animationSeconds * 1000, log }));
            // Sections whose state follows the scroll position replace any time-based loop recorded for them.
            const scrolling = await timedStage("scroll-linked", () => recordScrollLinked(session, motionDir, { sections: data.sections, width, rewriter, log }));
            const scrollRoots = new Set(scrolling.map((t) => t.rootId));
            r.tracks = [...r.tracks.filter((t) => t.kind || !scrollRoots.has(String(t.rootId))), ...scrolling];
            const hovers = interactions && width >= 1024 ? await timedStage("hover", () => recordInteractions(session, motionDir, { sections: data.sections, width, rewriter, hover: true, clicks: false, log })) : [];
            byWidth[width] = { tracks: r.tracks, interactions: hovers };
            perWidth.push({ ...r.summary, hoverInteractions: hovers.length, clickInteractions: 0 });
          },
          // Clicks change the page, so they run after every reference screenshot.
          onDone: async (dataByWidth, h) => {
            if (!animations || !interactions) return;
            for (const width of widths) {
              await session.page.setViewportSize({ width, height: h });
              await session.page.waitForTimeout(700);
              const clicks = await timedStage("clicks", () => recordInteractions(session, motionDir, { sections: dataByWidth[width]?.sections ?? [], width, rewriter, hover: false, clicks: true, log }));
              byWidth[width]?.interactions.push(...clicks);
              const sum = perWidth.find((p) => p.width === width);
              if (sum) sum.clickInteractions = clicks.length;
            }
          },
        })
      : null;
    if (animations && bp) {
      // A section that loops already has its behaviour recorded from a steady state; recording its first seconds again as
      // an "entrance" would make the loop wait behind a second copy of itself. Entrances are for one-shot intros/reveals.
      // Per-width layouts for sections a script rebuilds for the window size.
      const layouts = await layoutTracks(statesByWidth, rewriter);
      for (const [w, list] of Object.entries(layouts)) if (byWidth[w]) byWidth[w].tracks.push(...list);
      if (Object.values(layouts)[0]?.length) log(`${Object.values(layouts)[0].length} section(s) are laid out differently per width`);
      const looping = new Set((byWidth[widths[0]]?.tracks ?? []).filter((t) => !t.kind || t.kind === "scroll" || t.kind === "layout").map((t) => String(t.rootId)));
      entrances = entrances.filter((e) => !looping.has(String(e.rootId)));
      // An entrance starts its section from first-paint markup. If something else depends on an element that only
      // exists later (a canvas or hover/click target the site's script builds after load), that would remove it from the
      // clone: such sections keep their final markup instead. Nothing may go missing.
      const needed = new Set();
      for (const rec of Object.values(byWidth)) {
        for (const t of rec.tracks) needed.add(String(t.rootId));
        for (const i of rec.interactions ?? []) needed.add(String(i.targetId));
      }
      const has = (html, id) => html.includes(`data-doppel-id="${id}"`);
      const dropped = entrances.filter((e) => [...needed].some((id) => has(e.end?.html ?? "", id) && !has(e.initial?.html ?? "", id)));
      if (dropped.length) log(`kept final markup for ${dropped.length} section(s) whose script builds elements after load`);
      entrances = entrances.filter((e) => !dropped.includes(e));
      const replayAssets = (await rewriter?.save()) ?? 0;
      island?.close();
      const file = await writeTimeline(motionDir, { url: session.page.url(), byWidth, entrances });
      motion = { file, replayAssets, liveCanvasIsland: !!island, seconds: stage, widths: perWidth, entrances: entrances.map((e) => ({ section: e.section, trigger: e.trigger, seconds: +(e.duration / 1000).toFixed(1), changes: e.ops.length })) };
    }
    moment ??= await saveMoment(session, dir, "page", { fullPage });
    const saved = assets ? await session.saveAssets(path.join(dir, "assets"), ["lottie", "rive", "video", "font"]) : [];
    return finish(dir, {
      tool: "capture_page",
      url,
      auth: session.auth,
      title: await session.page.title(),
      steps: stepLog,
      ...moment,
      assets: saved.map((a) => ({ kind: a.kind, file: a.file, url: a.url })),
      animations: motion && { timeline: rel(motion.file), seconds: motion.seconds, replayAssets: motion.replayAssets, liveCanvasIsland: motion.liveCanvasIsland, entrances: motion.entrances, widths: motion.widths },
      blueprint: bp && { folder: rel(path.join(dir, "blueprint")), guide: rel(path.join(dir, "blueprint", "BLUEPRINT.md")), ...bp, screens: Object.fromEntries(Object.entries(bp.screens).map(([w, s]) => [w, rel(path.join(dir, "blueprint", s.file))])) },
    });
  } finally {
    await session.close();
  }
}

/** Runs steps and saves SingleFile HTML + a screenshot at every moment marked with a snapshot. */
export async function captureFlow({ url, name, steps, waitMs = 2500, everyStep = false, html = true, outputRoot, auth }) {
  const dir = await outFolder(url, name ?? "flow", outputRoot);
  const session = await openLoaded({ url, outDir: dir, auth, waitMs });
  const moments = [];
  try {
    moments.push(await saveMoment(session, dir, "00-start", { html }));
    const stepLog = await runSteps(session, steps, async (step, i) => {
      const label = step.do === "snapshot" ? step.name : step.snapshot ?? (everyStep ? describeStep(step) : null);
      if (!label) return;
      await session.page.waitForTimeout(step.settleMs ?? 450);
      moments.push(await saveMoment(session, dir, `${String(i + 1).padStart(2, "0")}-${label}`, { html }));
    });
    const saved = await session.saveAssets(path.join(dir, "assets"), ["lottie", "rive", "video"]);
    return finish(dir, { tool: "capture_flow", url, steps: stepLog, moments, assets: saved.map((a) => ({ kind: a.kind, file: a.file, url: a.url })) });
  } finally {
    await session.close();
  }
}

/**
 * Records video of a flow and the motion behind it. Motion logging (and the trimmed video) starts at `fromStep`
 * (1-based; default the first step) and runs until `tailMs` after the last one.
 */
export async function recordMotion({ url, name, steps = [], fromStep = 1, tailMs = 2500, region = null, fps = 30, waitMs = 2500, viewport, outputRoot, auth }) {
  const dir = await outFolder(url, name ?? "motion", outputRoot);
  const session = await openLoaded({ url, outDir: dir, record: true, viewport, auth, waitMs });
  let startAt = null;
  let regionBox = null;
  let motion = null;
  let stepLog = [];
  let videoPath = null;
  try {
    if (fromStep <= 1) {
      await resetMotion(session.page);
      startAt = session.clock();
    }
    stepLog = await runSteps(session, steps, async (_step, i) => {
      if (i + 2 === fromStep) {
        await resetMotion(session.page);
        startAt = session.clock();
      }
    });
    if (region) {
      const box = await session.page.locator(region).first().boundingBox().catch(() => null);
      if (box) regionBox = { x: box.x - 24, y: box.y - 24, width: box.width + 48, height: box.height + 48 };
    }
    await session.page.waitForTimeout(tailMs);
    motion = await collectMotion(session.page);
    await session.saveAssets(path.join(dir, "assets"), ["lottie", "rive", "video"]);
  } finally {
    ({ videoPath } = await session.close());
  }
  const from = Math.max(0, (startAt ?? 0) - 0.15);
  const video = videoPath ? await processVideo({ raw: videoPath, outDir: dir, from, region: regionBox, fps }) : null;
  await writeFile(path.join(dir, "motion-spec.json"), JSON.stringify(motion, null, 2));
  return finish(dir, {
    tool: "record_motion",
    url,
    steps: stepLog,
    window: { fromStep, startsAtSeconds: Number(from.toFixed(2)), tailMs },
    region: regionBox,
    video: video && {
      mp4: rel(video.mp4),
      frames: rel(video.framesDir),
      frameCount: video.frames,
      fps,
      frameTimes: `frame-0001.png is 0 ms; each next frame is ${Math.round(1000 / fps)} ms later`,
      contactSheet: rel(video.sheet),
      contactSheetEvery: `every ${Math.max(1, Math.ceil(video.frames / 36))} frame(s), left to right`,
      raw: rel(videoPath),
    },
    motionSpec: rel(path.join(dir, "motion-spec.json")),
    motionSummary: motion
      ? {
          animations: motion.animations.length,
          named: [...new Set(motion.animations.map((a) => a.name).filter(Boolean))].slice(0, 40),
          keyframeRules: Object.keys(motion.keyframeRules),
          styleSamples: motion.styleTrace.length,
        }
      : null,
  });
}

/** Saves every animation/media file the page loads (Lottie, Rive, video, fonts, images) with an index. */
export async function grabAssets({ url, name, steps = [], kinds, waitMs = 3000, outputRoot, auth }) {
  const dir = await outFolder(url, name ?? "assets", outputRoot);
  const session = await openLoaded({ url, outDir: dir, auth, waitMs });
  try {
    const stepLog = await runSteps(session, steps);
    if (steps.length) await session.page.waitForTimeout(1500);
    const saved = await session.saveAssets(dir, kinds);
    const counts = saved.reduce((m, a) => ({ ...m, [a.kind]: (m[a.kind] ?? 0) + 1 }), {});
    return finish(dir, { tool: "grab_assets", url, steps: stepLog, counts, assets: saved });
  } finally {
    await session.close();
  }
}

/** Opens a URL and reports whether Doppel's logins (its own, or the copied Brave cookies) get past the login wall. */
export async function loginStatus({ url, auth }) {
  const session = await openSession({ url, outDir: CAPTURE_ROOT, auth });
  try {
    await session.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await session.page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    let problem = await accessProblem(session.page);
    if (!problem && (await looksLikeLoginWall(session.page, url))) problem = "logged-out";
    const said = problem ? (await session.page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "")).replace(/\s+/g, " ").trim() : null;
    const saved = (await readRegistry())[siteKey(url)] ?? null;
    return {
      url,
      landedOn: session.page.url(),
      title: await session.page.title(),
      loggedIn: problem !== "logged-out",
      access: problem ?? "ok",
      loginsFrom: session.auth,
      doppelLogin: saved && { account: saved.account, signedInAt: saved.signedInAt, remembered: saved.remembered, autoTwoFactor: saved.autoTwoFactor },
      pageSays: said,
      ...(problem === "logged-out" ? { fix: "Run doppel_login with this URL." } : {}),
      ...(await profileInfo()),
    };
  } finally {
    await session.close();
  }
}
