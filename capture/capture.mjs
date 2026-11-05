// The four capture jobs. Each opens a fresh logged-in Brave session, does its work, writes a folder and a manifest.
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { accessProblem, openSession } from "./session.mjs";
import { snapshot } from "./singlefile.mjs";
import { describeStep, runStep } from "./steps.mjs";
import { collectMotion, markMotion, resetMotion } from "./motion.mjs";
import { processVideo } from "./video.mjs";
import { profileInfo } from "./profile.mjs";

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
  await session.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await session.page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  await session.page.waitForTimeout(waitMs);
  const problem = await accessProblem(session.page);
  if (problem === "logged-out") throw new Error(`${url} showed a login page. Sign in to the site in Brave, then try again.`);
  if (problem === "no-access") {
    const said = (await session.page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "")).replace(/\s+/g, " ").trim();
    throw new Error(`Signed in, but the site refused this page (${session.page.url()}): ${said}`);
  }
}

async function saveMoment(session, dir, name, { html = true, fullPage = false } = {}) {
  const file = slug(name);
  const png = path.join(dir, `${file}.png`);
  await session.page.screenshot({ path: png, fullPage });
  let htmlPath = null;
  if (html) {
    const { content } = await snapshot(session.page);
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
export async function capturePage({ url, name, steps = [], waitMs = 2500, fullPage = true, assets = true, outputRoot }) {
  const dir = await outFolder(url, name ?? new URL(url).pathname.split("/").filter(Boolean).pop(), outputRoot);
  const session = await openSession({ url, outDir: dir });
  try {
    await load(session, url, waitMs);
    const stepLog = await runSteps(session, steps);
    if (steps.length) await session.page.waitForTimeout(600);
    const moment = await saveMoment(session, dir, "page", { fullPage });
    const saved = assets ? await session.saveAssets(path.join(dir, "assets"), ["lottie", "rive", "video", "font"]) : [];
    return finish(dir, { tool: "capture_page", url, title: await session.page.title(), steps: stepLog, ...moment, assets: saved.map((a) => ({ kind: a.kind, file: a.file, url: a.url })) });
  } finally {
    await session.close();
  }
}

/** Runs steps and saves SingleFile HTML + a screenshot at every moment marked with a snapshot. */
export async function captureFlow({ url, name, steps, waitMs = 2500, everyStep = false, html = true, outputRoot }) {
  const dir = await outFolder(url, name ?? "flow", outputRoot);
  const session = await openSession({ url, outDir: dir });
  const moments = [];
  try {
    await load(session, url, waitMs);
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
export async function recordMotion({ url, name, steps = [], fromStep = 1, tailMs = 2500, region = null, fps = 30, waitMs = 2500, viewport, outputRoot }) {
  const dir = await outFolder(url, name ?? "motion", outputRoot);
  const session = await openSession({ url, outDir: dir, record: true, viewport });
  let startAt = null;
  let regionBox = null;
  let motion = null;
  let stepLog = [];
  let videoPath = null;
  try {
    await load(session, url, waitMs);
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
export async function grabAssets({ url, name, steps = [], kinds, waitMs = 3000, outputRoot }) {
  const dir = await outFolder(url, name ?? "assets", outputRoot);
  const session = await openSession({ url, outDir: dir });
  try {
    await load(session, url, waitMs);
    const stepLog = await runSteps(session, steps);
    if (steps.length) await session.page.waitForTimeout(1500);
    const saved = await session.saveAssets(dir, kinds);
    const counts = saved.reduce((m, a) => ({ ...m, [a.kind]: (m[a.kind] ?? 0) + 1 }), {});
    return finish(dir, { tool: "grab_assets", url, steps: stepLog, counts, assets: saved });
  } finally {
    await session.close();
  }
}

/** Opens a URL and reports whether the copied Brave login gets past the login wall. */
export async function loginStatus({ url }) {
  const session = await openSession({ url, outDir: CAPTURE_ROOT });
  try {
    await session.page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await session.page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    const problem = await accessProblem(session.page);
    const said = problem ? (await session.page.evaluate(() => document.body.innerText.slice(0, 200)).catch(() => "")).replace(/\s+/g, " ").trim() : null;
    return { url, landedOn: session.page.url(), title: await session.page.title(), loggedIn: problem !== "logged-out", access: problem ?? "ok", pageSays: said, ...(await profileInfo()) };
  } finally {
    await session.close();
  }
}
