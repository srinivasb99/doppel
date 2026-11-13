#!/usr/bin/env node
// Doppel live session: one long-running, logged-in browser you drive step by step over HTTP (localhost only).
// Good for exploring a whole app: look around, click, and capture whatever you find.
//
//   node capture/live.mjs --url https://example.com --out ./doppel-captures/example [--port 47900] [--headed]
//   curl -s localhost:47900 -d '{"cmd":"inspect"}'
//
// Commands (POST JSON): goto, step (any capture step), inspect, text, shot, snap, motion_reset, motion_save,
// rec_start, rec_stop, assets, eval, close. Every command answers with JSON.
import http from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { openSession, accessProblem } from "./session.mjs";
import { snapshot } from "./singlefile.mjs";
import { runStep } from "./steps.mjs";
import { collectMotion, resetMotion } from "./motion.mjs";
import { motionReport } from "./motion-report.mjs";

const run = promisify(execFile);
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const startUrl = arg("url");
const out = path.resolve(arg("out", "./doppel-captures/live"));
const port = Number(arg("port", 47900));
const headed = process.argv.includes("--headed");
if (!startUrl) throw new Error("--url is required");

await mkdir(out, { recursive: true });
const session = await openSession({ url: startUrl, outDir: out, headless: !headed, viewport: { width: 1440, height: 900 } });
const page = () => session.context.pages().at(-1) ?? session.page;
await page().goto(startUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });

const slug = (s) => String(s || "x").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70) || "x";
const file = (name, ext) => path.join(out, `${slug(name)}.${ext}`);
const settle = async (ms = 900) => {
  await page().waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
  await page().waitForTimeout(ms);
};

/** What's on screen: headings, dialogs, and every visible clickable thing with a usable selector hint. */
async function inspect() {
  return page().evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.display !== "none" && r.bottom > 0 && r.top < innerHeight * 3;
    };
    const label = (el) =>
      (el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || el.getAttribute("placeholder") || el.value || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 70);
    const clickables = [...document.querySelectorAll("a[href], button, [role=button], [role=tab], [role=menuitem], [role=link], input, textarea, select, summary, [tabindex='0']")]
      .filter(visible)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || undefined,
        text: label(el),
        href: el.getAttribute("href") || undefined,
        type: el.getAttribute("type") || undefined,
        disabled: el.disabled || el.getAttribute("aria-disabled") === "true" || undefined,
      }))
      .filter((c) => c.text || c.href);
    const seen = new Set();
    const unique = clickables.filter((c) => {
      const k = `${c.tag}|${c.text}|${c.href}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return {
      url: location.href,
      title: document.title,
      headings: [...document.querySelectorAll("h1,h2,h3,[role=heading]")].filter(visible).map((h) => h.innerText.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 25),
      dialogs: [...document.querySelectorAll("[role=dialog],[role=alertdialog],dialog[open]")].filter(visible).map((d) => label(d).slice(0, 200)),
      clickables: unique.slice(0, 160),
    };
  });
}

// Screencast recording: frames straight from the compositor, stitched with ffmpeg on stop.
let rec = null;
async function recStart() {
  if (rec) throw new Error("already recording");
  const cdp = await session.context.newCDPSession(page());
  const frames = [];
  cdp.on("Page.screencastFrame", async (f) => {
    frames.push({ data: f.data, t: f.metadata.timestamp });
    await cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 });
  await resetMotion(page());
  rec = { cdp, frames, started: Date.now() };
  return { recording: true };
}
async function recStop(name, discard = false) {
  if (!rec) throw new Error("not recording");
  const { cdp, frames } = rec;
  rec = null;
  await cdp.send("Page.stopScreencast").catch(() => {});
  await cdp.detach().catch(() => {});
  if (discard) return { discarded: frames.length };
  if (!frames.length) return { frames: 0 };
  const dir = path.join(out, `${slug(name)}-motion`);
  const fdir = path.join(dir, "frames");
  await mkdir(fdir, { recursive: true });
  const lines = [];
  for (const [i, f] of frames.entries()) {
    const fp = path.join(fdir, `f-${String(i).padStart(5, "0")}.jpg`);
    await writeFile(fp, Buffer.from(f.data, "base64"));
    const next = frames[i + 1];
    lines.push(`file '${fp}'`, `duration ${Math.max(0.001, (next ? next.t - f.t : 0.1)).toFixed(4)}`);
  }
  lines.push(`file '${path.join(fdir, `f-${String(frames.length - 1).padStart(5, "0")}.jpg`)}'`);
  const list = path.join(dir, "frames.txt");
  await writeFile(list, lines.join("\n"));
  const mp4 = path.join(dir, "motion.mp4");
  await run(process.env.DOPPEL_FFMPEG ?? "ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", mp4]);
  const sheet = path.join(dir, "contact-sheet.jpg");
  await run(process.env.DOPPEL_FFMPEG ?? "ffmpeg", ["-y", "-v", "error", "-i", mp4, "-vf", `select='not(mod(n\\,${Math.max(1, Math.round((30 * (frames.at(-1).t - frames[0].t)) / 24))}))',scale=360:-2,tile=6x4:padding=4:color=white`, "-frames:v", "1", sheet]).catch(() => {});
  const spec = await collectMotion(page());
  await writeFile(path.join(dir, "motion-spec.json"), JSON.stringify(spec, null, 2));
  await writeFile(path.join(dir, "MOTION.md"), motionReport(spec, { title: `Motion: ${name}`, video: "motion.mp4", sheet: "contact-sheet.jpg" }));
  return { dir, mp4, sheet, frames: frames.length, seconds: Number((frames.at(-1).t - frames[0].t).toFixed(2)), animations: spec?.animations.length ?? 0, keyframes: Object.keys(spec?.keyframeRules ?? {}) };
}

const handlers = {
  async goto({ url, settleMs }) {
    await page().goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await settle(settleMs ?? 1500);
    return { url: page().url(), title: await page().title(), access: (await accessProblem(page())) ?? "ok" };
  },
  async step({ step, settleMs }) {
    await runStep(page(), step);
    await settle(settleMs ?? 700);
    return { url: page().url(), title: await page().title() };
  },
  inspect,
  async text({ max = 4000 }) {
    return { url: page().url(), text: (await page().evaluate(() => document.body.innerText)).slice(0, max) };
  },
  async shot({ name, fullPage = false }) {
    const p = file(name, "png");
    await page().screenshot({ path: p, fullPage });
    return { screenshot: p };
  },
  async snap({ name }) {
    const png = file(name, "png");
    await page().screenshot({ path: png });
    const { content } = await snapshot(page());
    const html = file(name, "html");
    await writeFile(html, content);
    return { screenshot: png, html, bytes: content.length };
  },
  async motion_reset() {
    await resetMotion(page());
    return { reset: true };
  },
  async motion_save({ name }) {
    const spec = await collectMotion(page());
    const dir = path.join(out, `${slug(name)}-motion`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "motion-spec.json"), JSON.stringify(spec, null, 2));
    await writeFile(path.join(dir, "MOTION.md"), motionReport(spec, { title: `Motion: ${name}` }));
    return { dir, animations: spec?.animations.length ?? 0, keyframes: Object.keys(spec?.keyframeRules ?? {}) };
  },
  rec_start: recStart,
  rec_stop: ({ name, discard }) => recStop(name, discard),
  async assets({ kinds }) {
    const saved = await session.saveAssets(path.join(out, "assets"), kinds);
    return { count: saved.length, byKind: saved.reduce((m, a) => ({ ...m, [a.kind]: (m[a.kind] ?? 0) + 1 }), {}) };
  },
  async eval({ js }) {
    return { result: await page().evaluate(js) };
  },
  async upload({ target, file: f }) {
    await page().locator(target).first().setInputFiles(f);
    await settle(1500);
    return { uploaded: f };
  },
  async close() {
    setTimeout(async () => {
      await session.close();
      process.exit(0);
    }, 50);
    return { closing: true };
  },
};

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      res.setHeader("content-type", "application/json");
      try {
        const msg = JSON.parse(body || "{}");
        const fn = handlers[msg.cmd];
        if (!fn) throw new Error(`unknown cmd ${msg.cmd}; try ${Object.keys(handlers).join(", ")}`);
        res.end(JSON.stringify(await fn(msg), null, 1));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e?.message ?? e) }));
      }
    });
  })
  .listen(port, "127.0.0.1", () => console.log(`doppel live session on http://127.0.0.1:${port} → ${out}`));

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await session.close(); process.exit(0); });
