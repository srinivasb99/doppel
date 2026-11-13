// Script-driven animation, recorded and replayable.
//
// A static clone keeps CSS animations (the CSS comes along) but loses everything a page's JavaScript does over time:
// typing demos, rotating cards, charts that draw themselves, framer-motion / GSAP tweens. Doppel records those on the
// live page, per section, as a timeline of DOM changes (attributes, inline styles, classes, markup) plus the Web
// Animations the scripts start, with the time each happened. components/DoppelMotion.tsx in the clone plays the
// timeline back against the same elements, looping where the original loops. The site's code never comes along.
//
// Elements are found by `data-doppel-id`, the stamp the blueprint puts on every visible element before the SingleFile
// snapshot, so the clone's markup and the recording share ids. Each track starts by restoring the section to the
// exact markup it had when recording began, so playback starts from the recorded state.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { chromium } from "playwright-core";
import { browserExecutable } from "./profile.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = promisify(execFile);
const slug = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "section";

/** Runs in the page: records one section until it loops, goes quiet, or time runs out. */
const RECORD = async ({ rootId, probeMs, maxMs, minPeriodMs, sampleMs, maxOps }) => {
  const ATTR = "data-doppel-id";
  const root = document.querySelector(`[${ATTR}="${rootId}"]`);
  if (!root) return { active: false, reason: "section not found" };
  if (window.__doppelNextId === undefined) {
    let max = 0;
    for (const el of document.querySelectorAll(`[${ATTR}]`)) max = Math.max(max, Number(el.getAttribute(ATTR)) || 0);
    window.__doppelNextId = max + 1;
  }
  const stamp = (node) => {
    if (node?.nodeType !== 1) return;
    for (const el of [node, ...node.querySelectorAll("*")]) if (!el.hasAttribute(ATTR)) el.setAttribute(ATTR, String(window.__doppelNextId++));
  };
  // Everything in the section gets an id before the baseline, so any later change can name its element.
  stamp(root);
  const idOf = (el) => el?.getAttribute?.(ATTR) ?? null;
  const inside = (el) => el && (el === root || root.contains(el));
  const attrsOf = (el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]));
  const state = () => root.innerHTML + "\u0000" + JSON.stringify(attrsOf(root));
  const hash = (s) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  };

  // Inner scroll positions (chat lists that auto-scroll, carousels) aren't DOM changes: record them separately.
  const scrollOf = (el) => (el.scrollTop || el.scrollLeft ? { id: idOf(el), x: Math.round(el.scrollLeft), y: Math.round(el.scrollTop) } : null);
  const baseline = { html: root.innerHTML, attrs: attrsOf(root), scroll: [root, ...root.querySelectorAll("*")].map(scrollOf).filter(Boolean) };
  const baseHash = hash(state());
  const ops = [];
  const wall0 = Date.now();
  const t0 = performance.now();
  const now = () => Math.round(performance.now() - t0);
  let dropped = 0;
  const push = (op) => (ops.length < maxOps ? ops.push(op) : dropped++);

  const obs = new MutationObserver((records) => {
    const t = now();
    const htmlTargets = new Set();
    const attrOps = new Map();
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.attributeName === ATTR || !inside(r.target)) continue;
        attrOps.set(`${idOf(r.target)}|${r.attributeName}`, r.target);
        continue;
      }
      if (r.type === "childList") {
        r.addedNodes.forEach(stamp);
        if (inside(r.target)) htmlTargets.add(r.target);
      } else if (r.type === "characterData") {
        const p = r.target.parentElement;
        if (inside(p)) htmlTargets.add(p);
      }
    }
    const targets = [...htmlTargets].filter((el) => ![...htmlTargets].some((o) => o !== el && o.contains(el)));
    for (const el of targets) push({ t, op: "html", id: idOf(el), html: el.innerHTML });
    let pushed = targets.length > 0;
    for (const [key, el] of attrOps) {
      if (targets.some((o) => o !== el && o.contains(el))) continue; // already in the new markup
      const name = key.slice(key.indexOf("|") + 1);
      push({ t, op: "attr", id: idOf(el), name, value: el.getAttribute(name) });
      pushed = true;
    }
    // The section's state after each change: the loop is where the first change happens again.
    if (pushed) marks.push([t, hash(state())]);
  });
  const marks = [];
  obs.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
  const lastScroll = new Map();
  const onScroll = (e) => {
    const el = e.target;
    if (!(el instanceof Element) || !inside(el)) return;
    stamp(el);
    const x = Math.round(el.scrollLeft);
    const y = Math.round(el.scrollTop);
    const id = idOf(el);
    if (lastScroll.get(id) === `${x},${y}`) return;
    lastScroll.set(id, `${x},${y}`);
    push({ t: now(), op: "scroll", id, x, y });
  };
  document.addEventListener("scroll", onScroll, true);
  const onMedia = (e) => {
    if (!(e.target instanceof HTMLMediaElement) || !inside(e.target)) return;
    stamp(e.target);
    push({ t: now(), op: "media", id: idOf(e.target), action: e.type === "play" ? "play" : e.type === "pause" ? "pause" : "seek", time: +e.target.currentTime.toFixed(3) });
  };
  for (const ev of ["play", "pause", "seeked"]) document.addEventListener(ev, onMedia, true);

  // Web Animations started by scripts (element.animate, framer-motion, Motion One…). CSS animations replay by themselves.
  const seen = new WeakSet();
  const json = (v) => (v === Infinity ? "Infinity" : v);
  const pollAnimations = () => {
    for (const a of document.getAnimations()) {
      if (seen.has(a)) continue;
      seen.add(a);
      if (a instanceof CSSAnimation || a instanceof CSSTransition) continue;
      const target = a.effect?.target;
      if (!inside(target)) continue;
      stamp(target);
      const timing = a.effect.getTiming();
      let keyframes;
      try {
        keyframes = a.effect.getKeyframes().map(({ computedOffset, ...k }) => k);
      } catch {
        continue;
      }
      push({
        t: now() - Math.round(a.currentTime ?? 0),
        op: "anim",
        id: idOf(target),
        keyframes,
        timing: { duration: json(timing.duration), delay: timing.delay, endDelay: timing.endDelay, iterations: json(timing.iterations), direction: timing.direction, easing: timing.easing, fill: timing.fill, iterationStart: timing.iterationStart },
        pseudo: a.effect.pseudoElement || undefined,
        rate: a.playbackRate !== 1 ? a.playbackRate : undefined,
      });
    }
  };
  pollAnimations();

  // The loop: the first change (baseline → S1) happening again. Measuring from "back to baseline" would be wrong
  // when recording starts just before a change: baseline returns early and the loop comes out short.
  // The loop length P is only accepted when the whole sequence repeats: every state after the first change shows up
  // again P later (same state, within 40ms), over enough of the cycle to be sure. Matching just one state isn't enough:
  // a demo that pauses by re-setting the same text would otherwise give a loop that's too short and drifts every cycle.
  const findLoop = () => {
    if (marks.length < 4) return null;
    const [t1, h1] = marks[0];
    const last = marks[marks.length - 1][0];
    for (let k = 1; k < marks.length; k++) {
      if (marks[k][1] !== h1) continue;
      const P = marks[k][0] - t1;
      if (P < minPeriodMs) continue;
      // Need to have seen at least half a cycle (up to 3s) past the repeat to check it.
      if (last < marks[k][0] + Math.min(P * 0.5, 3000)) return null;
      let ok = true;
      let checked = 0;
      for (let j = 1; j < k && k + j < marks.length; j++) {
        const want = marks[j];
        const target = want[0] + P;
        if (target > last) break;
        // the mark nearest to target time must have the same state
        let best = null;
        for (let m = k; m < marks.length; m++) {
          if (Math.abs(marks[m][0] - target) <= 40 && marks[m][1] === want[1]) {
            best = m;
            break;
          }
          if (marks[m][0] > target + 40) break;
        }
        if (best === null) {
          ok = false;
          break;
        }
        checked++;
      }
      if (ok && checked >= Math.min(k - 1, 6)) return { from: t1, until: marks[k][0] };
    }
    return null;
  };
  let changed = false;
  let loopAt = null;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  while (now() < maxMs) {
    await sleepMs(sampleMs);
    pollAnimations();
    const t = now();
    if (marks.length) changed = true;
    loopAt = findLoop();
    if (loopAt) break;
    if (t >= probeMs && ops.length === 0) break; // nothing moves here
    // Only endless Web Animations, no DOM changes: they keep playing on their own in the clone, no loop needed.
    if (t >= probeMs && !changed && ops.length && ops.every((o) => o.op === "anim" && o.timing.iterations === "Infinity")) break;
    // Ignore a section whose only "motion" is our own scroll into view settling.
  }
  obs.disconnect();
  document.removeEventListener("scroll", onScroll, true);
  for (const ev of ["play", "pause", "seeked"]) document.removeEventListener(ev, onMedia, true);
  await new Promise((r) => setTimeout(r, 0));
  const duration = loopAt ? loopAt.until : now();
  const active = ops.length > 0;
  const domChanges = ops.filter((o) => o.op === "attr" || o.op === "html" || o.op === "media").length;
  return {
    active,
    wall0,
    duration,
    loopFrom: loopAt ? loopAt.from : 0,
    period: loopAt ? loopAt.until - loopAt.from : null,
    loop: loopAt ? "seamless" : domChanges === 0 ? "once" : "reset",
    baseline,
    ops: ops.filter((o) => (loopAt ? o.t < duration : o.t <= duration)).sort((a, b) => a.t - b.t),
    dropped,
    domChanges,
    scrolls: ops.filter((o) => o.op === "scroll").length,
    webAnimations: ops.filter((o) => o.op === "anim").length,
  };
};

/* ── assets inside recorded markup ──────────────────────────────────────── */

const URL_ATTRS = /\b(src|poster|href|xlink:href|data-src)=("([^"]*)"|'([^']*)')/g;
const SRCSET = /\bsrcset=("([^"]*)"|'([^']*)')/g;
const CSS_URL = /url\((&quot;|["']?)([^"')&]+)\1\)/g;

/** Rewrites image/video/font URLs in recorded markup to local copies under /doppel/replay/. */
export function createRewriter(session, pageUrl, outDir) {
  const cache = new Map();
  const files = new Map();
  const sources = {}; // replay file name -> the original URL (names it readably in the clone)
  const localFor = async (raw) => {
    if (!raw || raw.startsWith("data:") || raw.startsWith("#") || raw.startsWith("javascript:") || raw.startsWith("/doppel/")) return null;
    let abs;
    try {
      abs = new URL(raw.replace(/&amp;/g, "&"), pageUrl).href;
    } catch {
      return null;
    }
    if (!/^https?:/.test(abs)) return null;
    if (cache.has(abs)) return cache.get(abs);
    let body = session.assets.get(abs)?.body ?? null;
    let type = session.assets.get(abs)?.type ?? "";
    if (!body) {
      try {
        const res = await session.context.request.get(abs, { timeout: 15_000, failOnStatusCode: false });
        type = (res.headers()["content-type"] ?? "").split(";")[0];
        // Only media: never pull pages or scripts into the clone.
        if (res.ok() && /^(image|video|audio|font)\//.test(type)) body = await res.body();
      } catch {
        /* keep the remote URL */
      }
    }
    if (!body) {
      cache.set(abs, null);
      return null;
    }
    const ext = (abs.split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? type.split("/")[1] ?? "bin").toLowerCase().replace("svg+xml", "svg").replace("jpeg", "jpg");
    const name = `${createHash("sha1").update(abs).digest("hex").slice(0, 16)}.${ext}`;
    files.set(name, body);
    sources[name] = abs;
    const local = `/doppel/replay/${name}`;
    cache.set(abs, local);
    return local;
  };
  const replaceAsync = async (str, re, fn) => {
    const parts = [];
    let last = 0;
    for (const m of str.matchAll(re)) {
      parts.push(str.slice(last, m.index), await fn(...m));
      last = m.index + m[0].length;
    }
    parts.push(str.slice(last));
    return parts.join("");
  };
  const rewriteHtml = async (html) => {
    if (!html) return html;
    let out = html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/\son[a-z]+=("[^"]*"|'[^']*')/gi, "");
    out = await replaceAsync(out, URL_ATTRS, async (m, attr, _q, a, b) => {
      const v = a ?? b;
      if (attr === "href" && !/\.(svg|png|jpe?g|webp|avif|gif)(\?|#|$)/i.test(v)) return m;
      const local = await localFor(v);
      return local ? `${attr}="${local}"` : m;
    });
    out = await replaceAsync(out, SRCSET, async (m, _q, a, b) => {
      const v = a ?? b;
      const items = await Promise.all(
        v.split(",").map(async (part) => {
          const [u, ...rest] = part.trim().split(/\s+/);
          const local = await localFor(u);
          return [local ?? u, ...rest].join(" ");
        }),
      );
      return `srcset="${items.join(", ")}"`;
    });
    out = await replaceAsync(out, CSS_URL, async (m, q, u) => {
      const local = await localFor(u);
      return local ? `url(${q}${local}${q})` : m;
    });
    return out;
  };
  const rewriteValue = async (name, value) => {
    if (value == null) return value;
    if (name === "style") return replaceAsync(value, CSS_URL, async (m, q, u) => ((await localFor(u)) ? `url(${q}${await localFor(u)}${q})` : m));
    if (["src", "poster", "data-src"].includes(name)) return (await localFor(value)) ?? value;
    if (name === "srcset") return (await rewriteHtml(`<x srcset="${value}">`)).match(/srcset="([^"]*)"/)?.[1] ?? value;
    return value;
  };
  return {
    rewriteHtml,
    rewriteValue,
    async save() {
      if (!files.size) return 0;
      await mkdir(path.join(outDir, "replay"), { recursive: true });
      for (const [name, body] of files) await writeFile(path.join(outDir, "replay", name), body);
      await writeFile(path.join(outDir, "replay", "sources.json"), JSON.stringify(sources, null, 2));
      return files.size;
    },
  };
}

/* ── the job ────────────────────────────────────────────────────────────── */

/**
 * Records every section that moves by itself. Call while the page is at its main width, right after the SingleFile
 * snapshot (so stamps match). Writes `<dir>/timeline.json`, `<dir>/replay/*` (media the recorded markup uses) and
 * `<dir>/frames/<section>/` (JPEG frames of the original, for motion compares).
 */
/**
 * Records every section that moves by itself, at the page's current width. Call while the stamps are on (between
 * the blueprint's first extraction and its cleanup). Returns tracks for this width; frames of the original go to
 * `<dir>/frames/<width>/<section>/` for doppel_compare's motion check. `rewriter` (createRewriter) collects the media
 * that recorded markup uses; save it once at the end.
 */
/**
 * One pass over the page that finds which sections move by themselves: every section root is watched at once while the
 * page is scrolled through, pausing briefly on each. Much faster than probing sections one at a time.
 */
async function scanForMotion(page, roots, dwellMs) {
  await page.evaluate((ids) => {
    const ATTR = "data-doppel-id";
    const els = ids.map((id) => [id, document.querySelector(`[${ATTR}="${id}"]`)]).filter(([, el]) => el);
    const hit = (window.__dplScan = new Set());
    const rootOf = (n) => els.find(([, el]) => el === n || el.contains(n))?.[0];
    window.__dplScanObs = new MutationObserver((rs) => {
      for (const r of rs) {
        if (r.type === "attributes" && r.attributeName === ATTR) continue;
        const id = rootOf(r.target.nodeType === 1 ? r.target : r.target.parentElement);
        if (id) hit.add(id);
      }
    });
    window.__dplScanObs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    const known = new WeakSet(document.getAnimations());
    window.__dplScanPoll = setInterval(() => {
      for (const a of document.getAnimations()) {
        if (known.has(a) || a instanceof CSSAnimation || a instanceof CSSTransition) continue;
        known.add(a);
        const id = a.effect?.target && rootOf(a.effect.target);
        if (id) hit.add(id);
      }
    }, 50);
    document.addEventListener("scroll", (window.__dplScanScroll = (e) => { const id = e.target instanceof Element && rootOf(e.target); if (id) hit.add(id); }), true);
  }, roots);
  for (const id of roots) {
    await page.evaluate((id) => document.querySelector(`[data-doppel-id="${id}"]`)?.scrollIntoView({ block: "center" }), id).catch(() => {});
    await sleep(dwellMs);
  }
  const moving = await page.evaluate(() => {
    window.__dplScanObs?.disconnect();
    clearInterval(window.__dplScanPoll);
    document.removeEventListener("scroll", window.__dplScanScroll, true);
    return [...(window.__dplScan ?? [])];
  });
  await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
  return new Set(moving);
}

export async function recordAnimations(session, dir, { sections, width, rewriter, island, pointerMap, probeMs = 1600, maxMs = 16_000, minPeriodMs = 900, fps = 4, maxSections = 10, maxOps = 25_000, canvasSeconds = 6, dwellMs = 700, log = () => {} } = {}) {
  const page = session.page;
  await mkdir(dir, { recursive: true });
  const tracks = [];
  let inspected = 0;
  const w = width ?? page.viewportSize()?.width;
  const moving = await scanForMotion(page, sections.filter((s) => s.el != null).map((s) => String(s.el)), dwellMs);

  for (const s of sections) {
    if (s.el != null && !moving.has(String(s.el))) continue; // nothing moved here during the scan
    if (tracks.length >= maxSections) break;
    if (s.el == null) continue;
    inspected++;
    // Bring the section on screen the way a visitor would, so "starts when visible" demos start.
    const box = await page
      .evaluate((id) => {
        const el = document.querySelector(`[data-doppel-id="${id}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        el.scrollIntoView({ block: r.height > innerHeight ? "start" : "center", inline: "nearest" });
        const b = el.getBoundingClientRect();
        return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)), scrollX, scrollY };
      }, s.el)
      .catch(() => null);
    if (!box || box.width < 4 || box.height < 4) continue;
    await sleep(450);

    // Frames of the original while it records, for doppel_compare's motion check.
    const frames = [];
    let recording = true;
    const shooter = (async () => {
      const every = 1000 / fps;
      while (recording) {
        const at = Date.now();
        const buf = await page.screenshot({ type: "jpeg", quality: 72, clip: { x: box.x, y: box.y, width: box.width, height: Math.max(1, box.height) }, animations: "allow", caret: "hide", scale: "css" }).catch(() => null);
        if (buf) frames.push({ at, buf });
        await sleep(Math.max(0, every - (Date.now() - at)));
      }
    })();
    const res = await page.evaluate(RECORD, { rootId: s.el, probeMs, maxMs, minPeriodMs, sampleMs: 200, maxOps }).catch((e) => ({ active: false, reason: String(e?.message ?? e) }));
    recording = false;
    await shooter;
    if (!res.active) continue;

    log(`${w}px: recorded motion in "${s.name}" (${(res.duration / 1000).toFixed(1)}s, ${res.loop === "seamless" ? "loops" : "restarts"})`);
    const baseline = { html: await rewriter.rewriteHtml(res.baseline.html), attrs: res.baseline.attrs, scroll: res.baseline.scroll };
    const ops = await rewriteOps(rewriter, res.ops);
    const key = `${String(s.index).padStart(2, "0")}-${slug(s.name)}`;
    const kept = await saveFrames(dir, `${w}/${key}`, frames.map((f) => ({ t: f.at - res.wall0, buf: f.buf })).filter((f) => f.t >= 0 && f.t <= res.duration + 250));
    tracks.push({
      key,
      section: s.name,
      rootId: s.el,
      box: s.box,
      clip: { width: box.width, height: box.height },
      clipAt: { x: box.x + box.scrollX, y: box.y + box.scrollY },
      clipView: { x: box.x, y: box.y },
      duration: res.duration,
      loopFrom: res.loopFrom,
      period: res.period,
      loop: res.loop,
      startsWhen: "visible",
      domChanges: res.domChanges,
      scrolls: res.scrolls,
      webAnimations: res.webAnimations,
      dropped: res.dropped || undefined,
      frames: kept,
      baseline,
      ops,
    });
  }
  // Canvases are recorded at twice the pixel density (sharp on retina screens), in a second page with the same cookies.
  let hi = null;
  const hiDpi = async () => (hi ??= hiDpiPage(session, page.viewportSize()).catch((e) => (log(`${w}px: no 2x page for canvases (${String(e?.message ?? e).slice(0, 100)}); recording at 1x`), null)));
  const canvases = await recordCanvases(page, dir, { width: w, island, pointerMap, seconds: canvasSeconds, hiDpi, log }).finally(async () => (await hi)?.close());
  tracks.push(...canvases);
  await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
  return {
    tracks,
    summary: {
      width: w,
      sectionsInspected: inspected,
      canvases: canvases.map((t) => ({ canvas: t.section, as: t.kind, file: t.src })),
      animatedSections: tracks.filter((t) => !t.kind).map((t) => ({ section: t.section, seconds: +(t.duration / 1000).toFixed(1), loopSeconds: t.period ? +(t.period / 1000).toFixed(2) : null, loop: t.loop, domChanges: t.domChanges, scrolls: t.scrolls, webAnimations: t.webAnimations, frames: t.frames.length })),
    },
  };
}

async function rewriteOps(rewriter, ops) {
  const out = [];
  for (const op of ops) {
    if (op.op === "html") out.push({ ...op, html: await rewriter.rewriteHtml(op.html) });
    else if (op.op === "attr") out.push({ ...op, value: await rewriter.rewriteValue(op.name, op.value) });
    else out.push(op);
  }
  return out;
}

async function saveFrames(dir, key, frames) {
  const frameDir = path.join(dir, "frames", key);
  await mkdir(frameDir, { recursive: true });
  const kept = [];
  for (const f of frames) {
    const file = `f-${String(kept.length + 1).padStart(4, "0")}.jpg`;
    await writeFile(path.join(frameDir, file), f.buf);
    kept.push({ file: path.posix.join("frames", key, file), t: f.t });
  }
  return kept;
}

/** Writes timeline.json: per width, the section tracks, canvases and interactions. */
export async function writeTimeline(dir, { url, byWidth, entrances = [] }) {
  const widths = Object.keys(byWidth).map(Number).sort((x, y) => y - x);
  const timeline = { version: 2, url, recordedAt: new Date().toISOString(), widths, byWidth, entrances };
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "timeline.json"), JSON.stringify(timeline));
  return path.join(dir, "timeline.json");
}

/** Gives every element an id before the snapshot, so whatever a later width, hover or click touches exists in the clone. */
export async function stampAll(page) {
  return page.evaluate(() => {
    const ATTR = "data-doppel-id";
    let next = 0;
    for (const el of document.querySelectorAll(`[${ATTR}]`)) next = Math.max(next, Number(el.getAttribute(ATTR)) || 0);
    next++;
    let n = 0;
    for (const el of document.body.querySelectorAll("*")) {
      if (el.hasAttribute(ATTR) || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META"].includes(el.tagName)) continue;
      el.setAttribute(ATTR, String(next++));
      n++;
    }
    window.__doppelNextId = next;
    return n;
  });
}

/**
 * Canvas and WebGL draw pixels, not DOM, so there is nothing to replay. Best case, the clone runs the original's own
 * drawing code: a live "island" (the page's script-enabled snapshot in a cropped iframe around the canvas), which
 * animates and reacts to the mouse exactly like the original. Doppel checks the island really draws here before
 * using it. Fallbacks: an animated canvas becomes a muted looping video of what it drew; a still one, a picture.
 */
/**
 * A second headless page at twice the pixel density, loaded with the capture's cookies and scrolled through once (lazy
 * content), so canvases draw at retina resolution. Canvases are found by their order in the document.
 */
async function hiDpiPage(session, viewport) {
  const browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  try {
    const storageState = await session.context.storageState().catch(() => undefined);
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, storageState });
    const page = await ctx.newPage();
    await page.goto(session.page.url(), { waitUntil: "load", timeout: 60_000 });
    await page.evaluate(async () => {
      const step = Math.max(300, innerHeight * 0.8);
      for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
        scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 120));
      }
      scrollTo(0, 0);
    });
    await sleep(800);
    return {
      page,
      /** Box of the n-th canvas (document order), scrolled to the middle of the screen. */
      box: (n) =>
        page.evaluate((n) => {
          const el = document.querySelectorAll("canvas")[n];
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const b = el.getBoundingClientRect();
          return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)) };
        }, n),
      /**
       * Hides whatever is painted on top of the n-th canvas (text and cards a page lays over its canvas), so a
       * recording holds only what the canvas draws; in the clone that page content stays live on top. Returns undo.
       */
      isolate: async (n) => {
        await page.evaluate((n) => {
          const el = document.querySelectorAll("canvas")[n];
          if (!el) return;
          const b = el.getBoundingClientRect();
          const over = new Set();
          for (let i = 1; i < 8; i++)
            for (let j = 1; j < 8; j++) {
              const stack = document.elementsFromPoint(b.left + (b.width * i) / 8, b.top + (b.height * j) / 8);
              for (const e of stack) {
                if (e === el) break;
                if (!e.contains(el)) over.add(e);
              }
            }
          window.__doppelHidden = [...over].map((e) => [e, e.style.getPropertyValue("visibility"), e.style.getPropertyPriority("visibility")]);
          for (const e of over) e.style.setProperty("visibility", "hidden", "important");
        }, n);
        return () =>
          page.evaluate(() => {
            for (const [e, v, pr] of window.__doppelHidden ?? []) v ? e.style.setProperty("visibility", v, pr) : e.style.removeProperty("visibility");
            window.__doppelHidden = [];
          });
      },
      close: () => browser.close().catch(() => {}),
    };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

async function recordCanvases(page, dir, { width, island, pointerMap, seconds = 6, fps = 20, maxCanvases = 6, hiDpi, log = () => {} } = {}) {
  const list = await page
    .evaluate(() =>
      [...document.querySelectorAll("canvas[data-doppel-id]")]
        .map((c) => {
          const r = c.getBoundingClientRect();
          return { id: c.getAttribute("data-doppel-id"), n: [...document.querySelectorAll("canvas")].indexOf(c), w: r.width, h: r.height, x: r.left + scrollX, y: r.top + scrollY, label: c.getAttribute("aria-label") || c.id || "" };
        })
        .filter((c) => c.w >= 40 && c.h >= 40),
    )
    .catch(() => []);
  const tracks = [];
  const viewport = page.viewportSize();
  for (const c of list.slice(0, maxCanvases)) {
    const box = await page
      .evaluate((id) => {
        const el = document.querySelector(`[data-doppel-id="${id}"]`);
        el.scrollIntoView({ block: "center" });
        const b = el.getBoundingClientRect();
        return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)), sy: scrollY };
      }, c.id)
      .catch(() => null);
    if (!box || box.width < 4 || box.height < 4) continue;
    await sleep(400);
    const shot = (type = "png") => page.screenshot({ type, ...(type === "jpeg" ? { quality: 90 } : {}), clip: box, animations: "allow", caret: "hide", scale: "css" }).catch(() => null);
    const a = await shot();
    await sleep(300);
    const b = await shot();
    if (!a) continue;
    await mkdir(path.join(dir, "replay"), { recursive: true });
    const poster = `canvas-${width}-${c.id}.png`;
    await writeFile(path.join(dir, "replay", poster), a);
    const base = { section: c.label ? `canvas ${c.label}` : `canvas ${c.id}`, rootId: c.id, clip: { width: box.width, height: box.height }, clipAt: { x: box.x, y: box.y + box.sy }, width: c.w, height: c.h, poster: `/doppel/replay/${poster}` };
    const animated = b && !a.equals(b);

    // Does it react to the pointer? Probed once, at the main width (the first one recorded); other widths reuse it.
    const known = pointerMap?.get(c.id);
    const pointer = known === undefined ? await pointerFrames(page, box, shot) : { reacts: known, frames: [], idleFrames: [], stats: null };
    if (known === undefined) pointerMap?.set(c.id, pointer.reacts);

    // Island: the original code, verified to draw the same thing here. Only where it's needed for one-to-one: a canvas
    // that follows the pointer (a recording can't), or when the caller asked for live canvases everywhere.
    let islandSpec = null;
    if (island && (island.everywhere || pointer.reacts)) {
      islandSpec = { src: island.publicPath, x: c.x, y: c.y, sy: box.sy, frameWidth: viewport.width, frameHeight: viewport.height };
      const ok = await island.verify({ width: viewport.width, height: viewport.height, spec: islandSpec, reference: a, animated, box });
      if (!ok.works) {
        log(`${width}px: canvas ${c.id}: the live island didn't draw (${ok.why}); using ${animated ? "a video" : "a still"}`);
        islandSpec = null;
      } else log(`${width}px: canvas ${c.id} runs live (the original's own code)`);
    }

    const key = `canvas-${c.id}`;
    // The 2x page, if the canvas shows there at the same size: sharp recordings of the canvas alone (what the page lays
    // on top stays live in the clone). The compare frames keep coming from this page, where that content is visible.
    const hp = !islandSpec && hiDpi ? await hiDpi() : null;
    const hb = hp ? await hp.box(c.n).catch(() => null) : null;
    const sharpOk = hp && hb && Math.abs(hb.width - box.width) < 2 && Math.abs(hb.height - box.height) < 2;
    const sharp = (type = "png") => hp.page.screenshot({ type, ...(type === "jpeg" ? { quality: 92 } : {}), clip: hb, animations: "allow", caret: "hide", scale: "device" }).catch(() => null);
    let restore = null;
    let sharpPoster = null;
    if (sharpOk) {
      await sleep(500);
      restore = await hp.isolate(c.n).catch(() => null);
      await sleep(150);
      const still = await sharp("png");
      if (still) {
        sharpPoster = `canvas-${width}-${c.id}-2x.png`;
        await writeFile(path.join(dir, "replay", sharpPoster), still);
      }
    }
    try {
      if (!animated && !islandSpec) {
        tracks.push({ ...base, key, kind: "image", src: sharpPoster ? `/doppel/replay/${sharpPoster}` : base.poster, poster: sharpPoster ? `/doppel/replay/${sharpPoster}` : base.poster, frames: [], pointer: pointer.reacts && pointer.frames.length ? await savePointer(dir, `${width}/${key}`, pointer) : null });
        continue;
      }
      var video = null;
      var kept = [];
      if (animated) {
        if (sharpOk) {
          const [rec, frames] = await Promise.all([recordCanvasVideo(page, dir, { key, width, seconds, fps, shot: sharp, noKept: true, log }), sampleFrames(shot, seconds, 4)]);
          video = rec.video;
          kept = await saveFrames(dir, `${width}/${key}`, frames);
        } else ({ video, kept } = await recordCanvasVideo(page, dir, { key, width, seconds, fps, shot, log }));
      }
    } finally {
      await restore?.().catch(() => {});
    }
    // An animated canvas keeps the still taken on this page (the moment the reference screenshot shows); only canvases
    // that don't move use the sharp 2x one.
    tracks.push({
      ...base,
      key,
      kind: islandSpec ? "island" : video ? "video" : "image",
      island: islandSpec ?? undefined,
      src: video ?? base.poster,
      duration: seconds * 1000,
      frames: kept,
      pointer: pointer.reacts && pointer.frames.length ? await savePointer(dir, `${width}/${key}`, pointer) : null,
    });
  }
  return tracks;
}

/** Mouse at three spots over the canvas, then away: the frames say whether (and how) it follows the pointer. */
async function pointerFrames(page, box, shot) {
  const spots = [
    [0.25, 0.35],
    [0.5, 0.5],
    [0.75, 0.65],
  ];
  const away = async () => page.mouse.move(Math.max(1, box.x - 30), Math.max(1, box.y - 30));
  await away();
  await sleep(500);
  const before = await shot("jpeg");
  const frames = [];
  for (const [fx, fy] of spots) {
    await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy, { steps: 6 });
    await sleep(600);
    frames.push({ at: [fx, fy], buf: await shot("jpeg") });
  }
  await away();
  const idle = [];
  for (let i = 0; i < 3; i++) {
    await sleep(600);
    idle.push(await shot("jpeg"));
  }
  // Reacts if frames with the pointer differ from pointer-away frames clearly more than the canvas's own motion does.
  const stats = await frameDistance(page.context(), [before, ...idle], frames.map((f) => f.buf));
  return { reacts: stats ? stats.pointer > stats.idle * 1.6 + 0.6 : false, frames, idleFrames: idle, stats };
}

/** Mean per-pixel distance between consecutive idle frames vs. between pointer frames and idle frames (0–255). */
async function frameDistance(context, idle, pointer) {
  const all = [...idle, ...pointer];
  if (all.some((b) => !b)) return null;
  const p = await context.newPage();
  try {
    return await p.evaluate(
      async ({ idle, pointer }) => {
        const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
        const px = async (src) => { const img = await load(src); const c = new OffscreenCanvas(96, 96); const g = c.getContext("2d"); g.drawImage(img, 0, 0, 96, 96); return g.getImageData(0, 0, 96, 96).data; };
        const I = await Promise.all(idle.map(px));
        const P = await Promise.all(pointer.map(px));
        const d = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / ((a.length / 4) * 3); };
        let idleD = 0;
        for (let i = 1; i < I.length; i++) idleD += d(I[i - 1], I[i]) / (I.length - 1);
        let ptrD = 0;
        for (let i = 0; i < P.length; i++) ptrD += d(P[i], I[Math.min(i, I.length - 1)]) / P.length;
        return { idle: +idleD.toFixed(2), pointer: +ptrD.toFixed(2) };
      },
      { idle: idle.map((b) => `data:image/jpeg;base64,${b.toString("base64")}`), pointer: pointer.map((b) => `data:image/jpeg;base64,${b.toString("base64")}`) },
    );
  } catch {
    return null;
  } finally {
    await p.close().catch(() => {});
  }
}

async function savePointer(dir, key, pointer) {
  const kept = await saveFrames(dir, `${key}-pointer`, pointer.frames.filter((f) => f.buf).map((f, i) => ({ t: i, buf: f.buf })));
  const idle = await saveFrames(dir, `${key}-idle`, pointer.idleFrames.filter(Boolean).map((b, i) => ({ t: i, buf: b })));
  return { spots: kept.map((k, i) => ({ ...k, at: pointer.frames[i].at })), idle, stats: pointer.stats };
}

/** Frames of `shot` over `seconds`, `fps` a second (for compares). */
async function sampleFrames(shot, seconds, fps) {
  const out = [];
  const t0 = Date.now();
  while (Date.now() - t0 < seconds * 1000) {
    const at = Date.now();
    const buf = await shot("jpeg");
    if (buf) out.push({ t: at - t0, buf });
    await sleep(Math.max(0, 1000 / fps - (Date.now() - at)));
  }
  return out;
}

async function recordCanvasVideo(page, dir, { key, width, seconds, fps, shot, cssSize, noKept = false, log }) {
  const tmp = await mkdtemp(path.join(tmpdir(), "doppel-canvas-"));
  const frames = [];
  const t0 = Date.now();
  while (Date.now() - t0 < seconds * 1000) {
    const at = Date.now();
    const buf = await shot("jpeg");
    if (buf) {
      const file = path.join(tmp, `f-${String(frames.length).padStart(5, "0")}.jpg`);
      await writeFile(file, buf);
      frames.push({ file, t: at - t0, buf });
    }
    await sleep(Math.max(0, 1000 / fps - (Date.now() - at)));
  }
  const name = `${key}-${width}.mp4`;
  let video = null;
  try {
    const list = frames.flatMap((f, i) => [`file '${f.file}'`, `duration ${Math.max(0.001, ((frames[i + 1]?.t ?? f.t + 1000 / fps) - f.t) / 1000).toFixed(4)}`]);
    list.push(`file '${frames.at(-1).file}'`);
    await writeFile(path.join(tmp, "list.txt"), list.join("\n"));
    await run(process.env.DOPPEL_FFMPEG ?? "ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", path.join(tmp, "list.txt"), "-vf", `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", "-movflags", "+faststart", "-an", path.join(dir, "replay", name)]);
    video = `/doppel/replay/${name}`;
  } catch (e) {
    log(`couldn't encode the canvas video (${String(e?.message ?? e).slice(0, 120)}); using a still instead`);
  }
  let picked = noKept ? [] : frames.filter((_, i) => i % Math.max(1, Math.round(fps / 4)) === 0).map((f) => ({ t: f.t, buf: f.buf }));
  // Frames from the 2x page: the compare works in CSS pixels, so its frames are the same pictures at 1x.
  if (cssSize && picked.length) {
    try {
      const sm = path.join(tmp, "small");
      await mkdir(sm, { recursive: true });
      for (const [i, f] of picked.entries()) await writeFile(path.join(sm, `k-${String(i).padStart(5, "0")}.jpg`), f.buf);
      await run(process.env.DOPPEL_FFMPEG ?? "ffmpeg", ["-y", "-v", "error", "-i", path.join(sm, "k-%05d.jpg"), "-vf", `scale=${cssSize[0]}:${cssSize[1]}:flags=lanczos`, "-q:v", "2", path.join(sm, "o-%05d.jpg")]);
      const { readFile } = await import("node:fs/promises");
      picked = await Promise.all(picked.map(async (f, i) => ({ t: f.t, buf: await readFile(path.join(sm, `o-${String(i + 1).padStart(5, "0")}.jpg`)) })));
    } catch (e) {
      log(`couldn't scale the 2x canvas frames for the compare (${String(e?.message ?? e).slice(0, 100)})`);
    }
  }
  const kept = await saveFrames(dir, `${width}/${key}`, picked);
  await rm(tmp, { recursive: true, force: true });
  return { video, kept };
}

/* ── islands: the original's own code, for canvases ─────────────────────── */

/**
 * Builds the island page: a SingleFile snapshot of the page WITH its scripts, a <base> pointing at the original so
 * code chunks and textures still load, and a tiny script that holds the scroll position the iframe asks for.
 * Returns { publicPath, verify(...), close() }. verify() loads the island like the clone will and checks the canvas
 * region really draws (not blank, moves if the original moves, looks like the original).
 */
export async function buildIsland(session, dir, { snapshot, everywhere = false }) {
  const page = session.page;
  const { content } = await snapshot(page, { blockScripts: false, removeHiddenElements: false, removeUnusedStyles: false, removeAlternativeMedias: false, removeAlternativeFonts: false, removeUnusedFonts: false, removeAlternativeImages: false, blockAlternativeImages: false, compressHTML: false, insertMetaCSP: false });
  const origin = page.url();
  const holder = `<base href="${origin.replace(/"/g, "&quot;")}"><style>html,body{overflow:hidden!important;scrollbar-width:none}::-webkit-scrollbar{display:none}</style><script>(function(){var m=/sy=(\\d+)/.exec(location.hash);var y=m?+m[1]:0;var t=Date.now();function hold(){window.scrollTo(0,y);if(Date.now()-t<6000)requestAnimationFrame(hold)}addEventListener("DOMContentLoaded",hold);hold();})();</script>`;
  const html = content.replace(/<head([^>]*)>/i, (m) => `${m}${holder}`);
  await mkdir(path.join(dir, "islands"), { recursive: true });
  const file = path.join(dir, "islands", "page.html");
  await writeFile(file, html);

  // Serve it locally the way the clone will (same-origin iframe), to check it works.
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/doppel/islands/page.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url?.startsWith("/host") ? "<!doctype html><body style=margin:0></body>" : "");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const hostUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    file,
    everywhere: !!everywhere,
    publicPath: "/doppel/islands/page.html",
    async verify({ width, height, spec, reference, animated, box }) {
      const p = await session.context.newPage();
      try {
        await p.setViewportSize({ width: Math.max(320, Math.ceil(box.width) + 20), height: Math.max(200, Math.ceil(box.height) + 20) });
        await p.goto(`${hostUrl}/host`);
        await p.evaluate(
          ({ spec, w, h }) => {
            const wrap = document.createElement("div");
            wrap.id = "w";
            wrap.style.cssText = `position:relative;overflow:hidden;width:${w}px;height:${h}px`;
            const f = document.createElement("iframe");
            f.src = `${spec.src}#sy=${spec.sy}`;
            f.style.cssText = `position:absolute;left:${-spec.x}px;top:${-(spec.y - spec.sy)}px;width:${spec.frameWidth}px;height:${spec.frameHeight}px;border:0`;
            wrap.append(f);
            document.body.append(wrap);
          },
          { spec, w: box.width, h: box.height },
        );
        await p.waitForTimeout(4500);
        const clip = { x: 0, y: 0, width: box.width, height: box.height };
        const s1 = await p.screenshot({ clip, animations: "allow" });
        await p.waitForTimeout(400);
        const s2 = await p.screenshot({ clip, animations: "allow" });
        const stats = await p.evaluate(
          async ({ a, b, r }) => {
            const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
            const [A, B, R] = await Promise.all([load(a), load(b), load(r)]);
            const px = (img) => { const c = new OffscreenCanvas(64, 64); const g = c.getContext("2d"); g.drawImage(img, 0, 0, 64, 64); return g.getImageData(0, 0, 64, 64).data; };
            const pa = px(A), pb = px(B), pr = px(R);
            let varA = 0, moved = 0, toRef = 0;
            const mean = [0, 0, 0];
            for (let i = 0; i < pa.length; i += 4) for (let k = 0; k < 3; k++) mean[k] += pa[i + k] / (pa.length / 4);
            for (let i = 0; i < pa.length; i += 4) {
              for (let k = 0; k < 3; k++) { varA += Math.abs(pa[i + k] - mean[k]); moved += Math.abs(pa[i + k] - pb[i + k]); }
              // Compare colour distributions loosely: animation means pixels move, so use blurred means.
            }
            const hist = (p) => { const h = new Array(64).fill(0); for (let i = 0; i < p.length; i += 4) h[((p[i] >> 6) << 4) | ((p[i + 1] >> 6) << 2) | (p[i + 2] >> 6)]++; return h; };
            const ha = hist(pa), hr = hist(pr);
            for (let i = 0; i < 64; i++) toRef += Math.abs(ha[i] - hr[i]);
            const n = pa.length / 4;
            return { variety: varA / (n * 3), motion: moved / (n * 3), histogramDistance: toRef / (2 * n) };
          },
          { a: `data:image/png;base64,${s1.toString("base64")}`, b: `data:image/png;base64,${s2.toString("base64")}`, r: `data:image/png;base64,${reference.toString("base64")}` },
        );
        const refBlank = false;
        if (stats.variety < 1.5 && !refBlank) return { works: false, why: "blank" };
        if (animated && stats.motion < 0.05) return { works: false, why: "doesn't move" };
        if (stats.histogramDistance > 0.45) return { works: false, why: "looks different" };
        return { works: true, stats };
      } catch (e) {
        return { works: false, why: String(e?.message ?? e).slice(0, 80) };
      } finally {
        await p.close().catch(() => {});
      }
    },
    close() {
      server.close();
    },
  };
}

/* ── scroll-linked sections: state follows scroll position ───────────── */

/** In the page: a section's current state (markup, root attributes, inner scroll) and a hash of it. */
export const SECTION_STATE = (id) => {
  const ATTR = "data-doppel-id";
  const root = document.querySelector(`[${ATTR}="${id}"]`);
  if (!root) return null;
  // New elements a script added get ids so the state can be replayed against them.
  if (window.__doppelNextId === undefined) {
    let m = 0;
    for (const el of document.querySelectorAll(`[${ATTR}]`)) m = Math.max(m, Number(el.getAttribute(ATTR)) || 0);
    window.__doppelNextId = m + 1;
  }
  for (const el of root.querySelectorAll("*")) if (!el.hasAttribute(ATTR)) el.setAttribute(ATTR, String(window.__doppelNextId++));
  const html = root.innerHTML;
  const attrs = Object.fromEntries([...root.attributes].map((a) => [a.name, a.value]));
  const scroll = [root, ...root.querySelectorAll("*")].filter((e) => e.scrollTop || e.scrollLeft).map((e) => ({ id: e.getAttribute(ATTR), x: Math.round(e.scrollLeft), y: Math.round(e.scrollTop) }));
  const str = html + JSON.stringify(attrs) + JSON.stringify(scroll);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  const r = root.getBoundingClientRect();
  return { hash: h >>> 0, html, attrs, scroll, top: r.top + scrollY, height: r.height };
};

/**
 * Sections whose state follows the scroll position (sticky storytelling, scroll-progress reveals, parallax):
 * sampled at a few positions to find them, then recorded step by step going down and checked going back up (a state
 * that doesn't reverse is a one-way reveal, which the entrance recording covers). Each step keeps the exact state and
 * a frame of the original at that position.
 */
export async function recordScrollLinked(session, dir, { sections, width, rewriter, settleMs = 220, log = () => {} } = {}) {
  const page = session.page;
  const vp = page.viewportSize();
  const docH = await page.evaluate(() => document.documentElement.scrollHeight);
  const tracks = [];
  const at = async (y) => {
    await page.evaluate((y) => scrollTo(0, y), y);
    await sleep(settleMs);
  };
  for (const s of sections) {
    if (s.el == null || s.overlay) continue;
    const id = String(s.el);
    const first = await page.evaluate(SECTION_STATE, id);
    if (!first || first.height < 40) continue;
    const lo = Math.max(0, Math.round(first.top - vp.height));
    const hi = Math.min(docH - vp.height, Math.round(first.top + first.height));
    if (hi - lo < 40) continue;
    // Quick look: four positions. Same state everywhere → not scroll-linked.
    const probe = [];
    for (const f of [0.15, 0.4, 0.65, 0.9]) {
      await at(Math.round(lo + (hi - lo) * f));
      probe.push((await page.evaluate(SECTION_STATE, id))?.hash);
    }
    const dbg = (why) => process.env.DOPPEL_DEBUG && log(`${width}px scroll-linked skip "${s.name}": ${why}`);
    if (new Set(probe).size < 2) {
      dbg("same state at 4 positions");
      continue;
    }
    // Full pass down: a state every ~40px (24–60 steps), each held still briefly; a frame of the original at each.
    const n = Math.max(24, Math.min(60, Math.round((hi - lo) / 40)));
    const steps = [];
    let still = 0;
    for (let i = 0; i <= n; i++) {
      const y = Math.round(lo + ((hi - lo) * i) / n);
      await at(y);
      const st = await page.evaluate(SECTION_STATE, id);
      if (!st) continue;
      await sleep(120);
      const again = await page.evaluate(SECTION_STATE, id);
      if (again?.hash === st.hash) still++;
      const view = { x: 0, y: Math.max(0, st.top - y), width: vp.width, height: Math.max(1, Math.min(vp.height, st.top - y + st.height) - Math.max(0, st.top - y)) };
      const buf = i % 2 === 0 && view.height > 4 ? await page.screenshot({ type: "jpeg", quality: 72, clip: view, animations: "allow", caret: "hide", scale: "css", timeout: 2000 }).catch(() => null) : null;
      steps.push({ y, hash: st.hash, state: { html: st.html, attrs: st.attrs, scroll: st.scroll }, view, buf });
    }
    // Mostly moving on its own while held still → it's time-driven, not scroll-driven (the loop recording covers it).
    if (still < steps.length * 0.6) {
      dbg(`moves on its own (${still}/${steps.length} still)`);
      continue;
    }
    // Pass back up: a scroll-linked state comes back; a one-way reveal doesn't.
    let same = 0;
    for (const st of [...steps].reverse()) {
      await at(st.y);
      if ((await page.evaluate(SECTION_STATE, id))?.hash === st.hash) same++;
    }
    await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
    if (same < steps.length * 0.7 || new Set(steps.map((x) => x.hash)).size < 2) {
      dbg(`doesn't reverse (${same}/${steps.length})`);
      continue;
    }
    // Keep only the steps where the state changes (plus the first), with their frames.
    const kept = [];
    for (const st of steps) if (!kept.length || kept.at(-1).hash !== st.hash) kept.push(st);
    const key = `scroll-${String(s.index).padStart(2, "0")}`;
    const frames = await saveFrames(dir, `${width}/${key}`, steps.filter((x) => x.buf).map((x) => ({ t: x.y, buf: x.buf })));
    const frameAt = new Map(frames.map((f) => [f.t, f.file]));
    tracks.push({
      kind: "scroll",
      key,
      section: s.name,
      rootId: id,
      states: await Promise.all(kept.map(async (st) => ({ y: st.y, state: { ...st.state, html: await rewriter.rewriteHtml(st.state.html) } }))),
      checks: steps.filter((x) => frameAt.has(x.y)).map((x) => ({ y: x.y, view: x.view, frame: frameAt.get(x.y) })),
    });
    log(`${width}px: "${s.name}" follows the scroll position (${kept.length} states)`);
  }
  await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
  return tracks;
}

/* ── responsive markup: sections whose script rebuilds them per window size ─ */

/** Structure only (tags, classes, nesting): what decides whether a section was rebuilt for this width. */
const structureOf = (html) => html.replace(/>[^<]+</g, "><").replace(/\s(?!(class)=)[\w:.-]+="[^"]*"/g, "");

/** Each section's markup at this width, right after this width's reference screenshot. */
export async function sectionStates(page, sections) {
  const out = {};
  for (const s of sections) {
    if (s.el == null) continue;
    const st = await page.evaluate(SECTION_STATE, String(s.el)).catch(() => null);
    if (st) out[String(s.el)] = { html: st.html, attrs: st.attrs, scroll: st.scroll, name: s.name };
  }
  return out;
}

/**
 * Sections whose structure differs between widths (chip rows, carousels, split text a script lays out for the window)
 * get a layout state per width, so the clone shows each width's own arrangement.
 */
export async function layoutTracks(statesByWidth, rewriter) {
  const widths = Object.keys(statesByWidth);
  const roots = new Set(widths.flatMap((w) => Object.keys(statesByWidth[w])));
  const out = Object.fromEntries(widths.map((w) => [w, []]));
  for (const id of roots) {
    const shapes = widths.map((w) => statesByWidth[w][id] && structureOf(statesByWidth[w][id].html));
    if (shapes.some((x) => !x) || new Set(shapes).size < 2) continue;
    for (const w of widths) {
      const st = statesByWidth[w][id];
      out[w].push({ kind: "layout", rootId: id, section: st.name, state: { html: await rewriter.rewriteHtml(st.html), attrs: st.attrs, scroll: st.scroll } });
    }
  }
  return out;
}

/* ── entrances: what plays on load and as sections scroll into view ────── */

/** In the main (captured) page: for each section root, its selector and the id of every element under it by child path. */
const ROOT_MAPS = (roots) =>
  roots
    .map(({ id }) => {
      const root = document.querySelector(`[data-doppel-id="${id}"]`);
      if (!root) return null;
      const paths = [];
      const walk = (el, p) => {
        [...el.children].forEach((c, i) => {
          const cp = p ? `${p}/${i}` : String(i);
          const cid = c.getAttribute("data-doppel-id");
          if (cid) paths.push([cp, cid]);
          walk(c, cp);
        });
      };
      walk(root, "");
      return { id, paths };
    })
    .filter(Boolean);

/**
 * Init script for the second load: as soon as the HTML is parsed, find each section root (by the selector it had in
 * the captured page), give its elements the captured page's ids (matched by position), keep its initial markup, and
 * record every change from then on. window.__dplEntr holds the results.
 */
const ENTRANCE_INIT = (spec) => {
  const ATTR = "data-doppel-id";
  let nextId = 50_000_000;
  const st = (window.__dplEntr = { t0: 0, roots: [], ops: [], loadAt: null, ready: false });
  const stampAll = (root, paths) => {
    const byPath = new Map(paths);
    const walk = (el, p) => {
      [...el.children].forEach((c, i) => {
        const cp = p ? `${p}/${i}` : String(i);
        const want = byPath.get(cp);
        if (want) c.setAttribute(ATTR, want);
        else if (!c.hasAttribute(ATTR)) c.setAttribute(ATTR, String(nextId++));
        walk(c, cp);
      });
    };
    walk(root, "");
  };
  const stampNew = (node) => {
    if (node?.nodeType !== 1) return;
    for (const el of [node, ...node.querySelectorAll("*")]) if (!el.hasAttribute(ATTR)) el.setAttribute(ATTR, String(nextId++));
  };
  const attrsOf = (el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]));
  const snap = (el) => ({ html: el.innerHTML, attrs: attrsOf(el) });
  const begin = () => {
    st.t0 = performance.now();
    for (const r of spec.roots) {
      const el = document.querySelector(r.sel);
      if (!el) continue;
      el.setAttribute(ATTR, r.id);
      stampAll(el, r.paths);
      const b = el.getBoundingClientRect();
      st.roots.push({ id: r.id, el, sel: r.sel, initial: snap(el), visibleAtLoad: b.bottom > 0 && b.top < innerHeight });
    }
    const rootOf = (node) => st.roots.find((r) => r.el === node || r.el.contains(node));
    const idOf = (el) => el?.getAttribute?.(ATTR) ?? null;
    const now = () => Math.round(performance.now() - st.t0);
    new MutationObserver((records) => {
      const t = now();
      const targets = new Set();
      const attrOps = new Map();
      for (const rec of records) {
        if (rec.type === "attributes") {
          if (rec.attributeName !== ATTR && rootOf(rec.target)) attrOps.set(`${idOf(rec.target)}|${rec.attributeName}`, rec.target);
        } else if (rec.type === "childList") {
          rec.addedNodes.forEach(stampNew);
          if (rootOf(rec.target)) targets.add(rec.target);
        } else if (rootOf(rec.target.parentElement)) targets.add(rec.target.parentElement);
      }
      const outer = [...targets].filter((el) => ![...targets].some((o) => o !== el && o.contains(el)));
      for (const el of outer) st.ops.push({ t, root: rootOf(el).id, op: "html", id: idOf(el), html: el.innerHTML });
      for (const [key, el] of attrOps) {
        if (outer.some((o) => o !== el && o.contains(el))) continue;
        const name = key.slice(key.indexOf("|") + 1);
        st.ops.push({ t, root: rootOf(el).id, op: "attr", id: idOf(el), name, value: el.getAttribute(name) });
      }
      if (st.ops.length > 60_000) st.ops.length = 60_000;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener("scroll", (e) => {
      if (!(e.target instanceof Element)) return;
      const r = rootOf(e.target);
      if (!r) return;
      stampNew(e.target);
      st.ops.push({ t: now(), root: r.id, op: "scroll", id: idOf(e.target), x: Math.round(e.target.scrollLeft), y: Math.round(e.target.scrollTop) });
    }, true);
    const seen = new WeakSet();
    const json = (v) => (v === Infinity ? "Infinity" : v);
    setInterval(() => {
      for (const a of document.getAnimations()) {
        if (seen.has(a)) continue;
        seen.add(a);
        if (a instanceof CSSAnimation || a instanceof CSSTransition) continue;
        const target = a.effect?.target;
        const r = target && rootOf(target);
        if (!r) continue;
        stampNew(target);
        try {
          const tm = a.effect.getTiming();
          st.ops.push({ t: now() - Math.round(a.currentTime ?? 0), root: r.id, op: "anim", id: idOf(target), keyframes: a.effect.getKeyframes().map(({ computedOffset, ...k }) => k), timing: { duration: json(tm.duration), delay: tm.delay, endDelay: tm.endDelay, iterations: json(tm.iterations), direction: tm.direction, easing: tm.easing, fill: tm.fill }, pseudo: a.effect.pseudoElement || undefined });
        } catch {}
      }
    }, 30);
    addEventListener("load", () => (st.loadAt = now()));
    st.ready = true;
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", begin, { once: true });
  else begin();
};

/** In the second load: put the captured page's ids back on a root (elements created since may have new ones), then snapshot it. */
const ENTRANCE_END = ({ id, paths }) => {
  const ATTR = "data-doppel-id";
  const root = document.querySelector(`[${ATTR}="${id}"]`);
  if (!root) return null;
  const byPath = new Map(paths);
  const walk = (el, p) => [...el.children].forEach((c, i) => {
    const cp = p ? `${p}/${i}` : String(i);
    const want = byPath.get(cp);
    if (want) c.setAttribute(ATTR, want);
    walk(c, cp);
  });
  walk(root, "");
  const scroll = [root, ...root.querySelectorAll("*")].filter((e) => e.scrollTop || e.scrollLeft).map((e) => ({ id: e.getAttribute(ATTR), x: Math.round(e.scrollLeft), y: Math.round(e.scrollTop) }));
  return { html: root.innerHTML, attrs: Object.fromEntries([...root.attributes].map((a) => [a.name, a.value])), scroll };
};

/**
 * Records entrances at the main width: a second load of the page, from the moment its HTML is parsed. "load" tracks
 * are what each section does on its own after load; "visible" tracks are what plays when it scrolls into view. Each
 * keeps the section's initial markup (what the clone's HTML should start with), the changes with their times, the
 * exact finished markup, and frames of the original for doppel_compare.
 */
export async function recordEntrances(session, dir, { sections, width, rewriter, loadMaxMs = 10_000, quietMs = 1500, revealMaxMs = 6000, fps = 6, log = () => {} } = {}) {
  const main = session.page;
  const roots = sections.filter((s) => s.el != null && s.sel && !s.overlay).map((s) => ({ id: String(s.el), sel: s.sel, name: s.name, index: s.index }));
  if (!roots.length) return [];
  const maps = await main.evaluate(ROOT_MAPS, roots.map((r) => ({ id: r.id })));
  const spec = { roots: roots.map((r) => ({ id: r.id, sel: r.sel, paths: maps.find((m) => m.id === r.id)?.paths ?? [] })) };
  const page = await session.context.newPage();
  const tracks = [];
  try {
    await page.setViewportSize(main.viewportSize());
    await page.addInitScript("globalThis.__name ??= (fn) => fn;");
    await page.addInitScript(ENTRANCE_INIT, spec);
    const url = main.url();
    const frames = [];
    let shooting = true;
    const t0 = Date.now();
    const shooter = (async () => {
      while (shooting) {
        const at = Date.now();
        const buf = await page.screenshot({ type: "jpeg", quality: 70, animations: "allow", caret: "hide", scale: "css", timeout: 2000 }).catch(() => null);
        if (buf) frames.push({ at, buf });
        await sleep(Math.max(0, 1000 / fps - (Date.now() - at)));
      }
    })();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    // Phase 1: load. Until nothing has changed for a while after the load event (or time runs out).
    const dclWall = Date.now() - (await page.evaluate(() => Math.round(performance.now() - (window.__dplEntr?.t0 ?? performance.now()))).catch(() => 0));
    let lastCount = -1;
    let lastChange = Date.now();
    while (Date.now() - t0 < loadMaxMs) {
      await sleep(250);
      const n = await page.evaluate(() => (window.__dplEntr?.ready ? window.__dplEntr.ops.length : -1)).catch(() => -1);
      const loaded = await page.evaluate(() => window.__dplEntr?.loadAt != null).catch(() => false);
      if (n !== lastCount) {
        lastCount = n;
        lastChange = Date.now();
      } else if (loaded && Date.now() - lastChange >= quietMs) break;
    }
    shooting = false;
    await shooter;
    const phase1End = await page.evaluate(() => Math.round(performance.now() - window.__dplEntr.t0)).catch(() => 0);
    // The original's clock: when recording began (ms after navigation start) and when the page first painted.
    const clock = await page.evaluate(() => ({ startsAt: Math.round(window.__dplEntr.t0), fcp: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? window.__dplEntr.t0) })).catch(() => ({ startsAt: 0, fcp: 0 }));
    const info = await page.evaluate(() => window.__dplEntr.roots.map((r) => ({ id: r.id, initial: r.initial, visibleAtLoad: r.visibleAtLoad }))).catch(() => []);
    const loadOps = await page.evaluate((end) => window.__dplEntr.ops.filter((o) => o.t <= end), phase1End).catch(() => []);
    const loadFrames = await saveFrames(dir, `${width}/entrance-load`, frames.map((f) => ({ t: f.at - dclWall, buf: f.buf })).filter((f) => f.t >= -200 && f.t <= phase1End + 200));

    for (const r of info) {
      const ops = loadOps.filter((o) => o.root === r.id).map(({ root, ...o }) => o);
      const spec1 = spec.roots.find((x) => x.id === r.id);
      if (!ops.length) continue;
      const end = await page.evaluate(ENTRANCE_END, { id: r.id, paths: spec1.paths });
      if (!end) continue;
      const meta = roots.find((x) => x.id === r.id);
      tracks.push({
        kind: "entrance",
        trigger: "load",
        key: `entrance-load-${meta.index}`,
        section: meta.name,
        rootId: r.id,
        initial: { ...r.initial, html: await rewriter.rewriteHtml(r.initial.html) },
        ops: await rewriteOps(rewriter, ops),
        end: { ...end, html: await rewriter.rewriteHtml(end.html) },
        duration: ops.at(-1).t,
        startsAt: clock.startsAt,
        fcp: clock.fcp,
        frames: r.visibleAtLoad ? loadFrames : [],
        clip: r.visibleAtLoad ? { x: 0, y: 0, width: page.viewportSize().width, height: page.viewportSize().height } : undefined,
      });
    }
    if (tracks.length) log(`${width}px: recorded the load entrance of ${tracks.length} section(s) (${(Math.max(...tracks.map((t) => t.duration)) / 1000).toFixed(1)}s)`);

    // Phase 2: scroll-reveal, section by section from the top, the way a visitor would scroll.
    for (const r of info.filter((x) => !x.visibleAtLoad)) {
      const spec1 = spec.roots.find((x) => x.id === r.id);
      const before = await page.evaluate(ENTRANCE_END, { id: r.id, paths: spec1.paths });
      if (!before) continue;
      const start = await page.evaluate(() => Math.round(performance.now() - window.__dplEntr.t0));
      const box = await page.evaluate((id) => {
        const el = document.querySelector(`[data-doppel-id="${id}"]`);
        const h = el.getBoundingClientRect().height;
        el.scrollIntoView({ block: h > innerHeight ? "start" : "center", behavior: "instant" });
        const b = el.getBoundingClientRect();
        return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)), sx: scrollX, sy: scrollY };
      }, r.id);
      const shots = [];
      let quietSince = Date.now();
      let seen = 0;
      const wall = Date.now();
      while (Date.now() - wall < revealMaxMs) {
        const at = Date.now();
        const buf = box.width > 4 && box.height > 4 ? await page.screenshot({ type: "jpeg", quality: 72, clip: box, animations: "allow", caret: "hide", scale: "css" }).catch(() => null) : null;
        if (buf) shots.push({ t: at - wall, buf });
        const n = await page.evaluate(([id, s]) => window.__dplEntr.ops.filter((o) => o.root === id && o.t >= s).length, [r.id, start]);
        if (n !== seen) {
          seen = n;
          quietSince = Date.now();
        } else if (Date.now() - quietSince >= 1200) break;
        await sleep(Math.max(0, 1000 / fps - (Date.now() - at)));
      }
      const ops = (await page.evaluate(([id, s]) => window.__dplEntr.ops.filter((o) => o.root === id && o.t >= s), [r.id, start])).map(({ root, ...o }) => ({ ...o, t: o.t - start }));
      if (!ops.length) continue;
      const end = await page.evaluate(ENTRANCE_END, { id: r.id, paths: spec1.paths });
      const meta = roots.find((x) => x.id === r.id);
      const key = `entrance-visible-${meta.index}`;
      tracks.push({
        kind: "entrance",
        trigger: "visible",
        key,
        section: meta.name,
        rootId: r.id,
        initial: { ...r.initial, html: await rewriter.rewriteHtml(r.initial.html) },
        before: { ...before, html: await rewriter.rewriteHtml(before.html) },
        ops: await rewriteOps(rewriter, ops),
        end: { ...end, html: await rewriter.rewriteHtml(end.html) },
        duration: ops.at(-1).t,
        clip: { width: box.width, height: box.height },
        clipAt: { x: box.x + box.sx, y: box.y + box.sy },
        frames: await saveFrames(dir, `${width}/${key}`, shots),
      });
    }
    const reveals = tracks.filter((t) => t.trigger === "visible").length;
    if (reveals) log(`${width}px: recorded the scroll-reveal of ${reveals} section(s)`);
  } finally {
    await page.close().catch(() => {});
  }
  return tracks;
}

/* ── hover and click ────────────────────────────────────────────────────── */

/** Installs window.__dplRec: start(rootId) records a section's changes; collect() returns them once things go quiet. */
const INTERACT_INSTALL = () => {
  if (window.__dplRec) return;
  const ATTR = "data-doppel-id";
  const stamp = (node) => {
    if (node?.nodeType !== 1) return;
    for (const el of [node, ...node.querySelectorAll("*")]) if (!el.hasAttribute(ATTR)) el.setAttribute(ATTR, String(window.__doppelNextId++));
  };
  const attrsOf = (el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]));
  const scrollsIn = (root) => [root, ...root.querySelectorAll("*")].filter((e) => e.scrollTop || e.scrollLeft).map((e) => ({ id: e.getAttribute(ATTR), x: Math.round(e.scrollLeft), y: Math.round(e.scrollTop) }));
  let cur = null;
  window.__dplRec = {
    start(rootId, focusId) {
      if (window.__doppelNextId === undefined) {
        let m = 0;
        for (const el of document.querySelectorAll(`[${ATTR}]`)) m = Math.max(m, Number(el.getAttribute(ATTR)) || 0);
        window.__doppelNextId = m + 1;
      }
      const root = document.querySelector(`[${ATTR}="${rootId}"]`);
      if (!root) return false;
      stamp(root);
      const idOf = (el) => el?.getAttribute?.(ATTR) ?? null;
      const focus = focusId ? document.querySelector(`[${ATTR}="${focusId}"]`) : null;
      // With a focus (hover target), keep only changes on it, inside it, or on its ancestors: a demo looping elsewhere
      // in the same section is not a hover effect.
      // The hover component is the highest ancestor that is still about the target's size (a wrapper holding the
      // button and its glow / border layers as siblings); changes anywhere inside it count.
      let scope = focus;
      if (focus) {
        const fr = focus.getBoundingClientRect();
        const area = Math.max(1, fr.width * fr.height);
        for (let p = focus.parentElement; p && p !== root && root.contains(p); p = p.parentElement) {
          const r = p.getBoundingClientRect();
          if (r.width * r.height > area * 2.5 || r.width > fr.width + 80 || r.height > fr.height + 80) break;
          scope = p;
        }
      }
      const inside = (el) => el && (el === root || root.contains(el)) && (!focus || scope.contains(el) || el.contains(focus));
      const ops = [];
      const t0 = performance.now();
      let last = t0;
      const now = () => Math.round(performance.now() - t0);
      const obs = new MutationObserver((records) => {
        const t = now();
        const targets = new Set();
        const attrOps = new Map();
        for (const r of records) {
          if (r.type === "attributes") {
            if (r.attributeName !== ATTR && inside(r.target)) attrOps.set(`${idOf(r.target)}|${r.attributeName}`, r.target);
          } else if (r.type === "childList") {
            r.addedNodes.forEach(stamp);
            if (inside(r.target)) targets.add(r.target);
          } else if (inside(r.target.parentElement)) targets.add(r.target.parentElement);
        }
        const outer = [...targets].filter((el) => ![...targets].some((o) => o !== el && o.contains(el)));
        for (const el of outer) ops.push({ t, op: "html", id: idOf(el), html: el.innerHTML });
        for (const [key, el] of attrOps) {
          if (outer.some((o) => o !== el && o.contains(el))) continue;
          const name = key.slice(key.indexOf("|") + 1);
          ops.push({ t, op: "attr", id: idOf(el), name, value: el.getAttribute(name) });
        }
        if (outer.length || attrOps.size) last = performance.now();
      });
      obs.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
      const onScroll = (e) => {
        if (!(e.target instanceof Element) || !inside(e.target)) return;
        stamp(e.target);
        ops.push({ t: now(), op: "scroll", id: idOf(e.target), x: Math.round(e.target.scrollLeft), y: Math.round(e.target.scrollTop) });
        last = performance.now();
      };
      document.addEventListener("scroll", onScroll, true);
      // Media playback isn't markup: a click that starts a video, a loop that restarts one.
      const onMedia = (e) => {
        if (!(e.target instanceof HTMLMediaElement) || !inside(e.target)) return;
        stamp(e.target);
        ops.push({ t: now(), op: "media", id: idOf(e.target), action: e.type === "play" || e.type === "playing" ? "play" : e.type === "pause" ? "pause" : "seek", time: +e.target.currentTime.toFixed(3) });
        last = performance.now();
      };
      for (const ev of ["play", "pause", "seeked"]) document.addEventListener(ev, onMedia, true);
      const seen = new WeakSet(document.getAnimations());
      const json = (v) => (v === Infinity ? "Infinity" : v);
      const poll = setInterval(() => {
        for (const a of document.getAnimations()) {
          if (seen.has(a)) continue;
          seen.add(a);
          if (a instanceof CSSAnimation || a instanceof CSSTransition) continue;
          const target = a.effect?.target;
          if (!inside(target)) continue;
          stamp(target);
          try {
            const tm = a.effect.getTiming();
            ops.push({ t: now() - Math.round(a.currentTime ?? 0), op: "anim", id: idOf(target), keyframes: a.effect.getKeyframes().map(({ computedOffset, ...k }) => k), timing: { duration: json(tm.duration), delay: tm.delay, endDelay: tm.endDelay, iterations: json(tm.iterations), direction: tm.direction, easing: tm.easing, fill: tm.fill }, pseudo: a.effect.pseudoElement || undefined });
            last = performance.now();
          } catch {}
        }
      }, 40);
      cur = { root, ops, t0, last: () => last, stop: () => { obs.disconnect(); document.removeEventListener("scroll", onScroll, true); for (const ev of ["play", "pause", "seeked"]) document.removeEventListener(ev, onMedia, true); clearInterval(poll); } };
      return true;
    },
    async collect(quietMs, maxMs) {
      const c = cur;
      if (!c) return null;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      while (performance.now() - c.t0 < maxMs) {
        await sleep(50);
        if (performance.now() - c.last() >= quietMs && performance.now() - c.t0 >= quietMs) break;
      }
      c.stop();
      cur = null;
      // CSS transitions started by these changes keep running; let them land before the "after" picture.
      return { ops: c.ops.sort((a, b) => a.t - b.t), duration: Math.round(performance.now() - c.t0), after: { html: c.root.innerHTML, attrs: attrsOf(c.root), scroll: scrollsIn(c.root) } };
    },
  };
};

/** Finds hover and click candidates inside the given section roots. Clicks are limited to UI that only changes the page. */
const FIND_TARGETS = ({ roots, wantHover, wantClicks, maxHover, maxClicks }) => {
  const ATTR = "data-doppel-id";
  const rootEls = roots.map((id) => document.querySelector(`[${ATTR}="${id}"]`)).filter(Boolean);
  const rootOf = (el) => rootEls.find((r) => r === el || r.contains(el));
  const text = (el) => (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width >= 8 && r.height >= 8 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const DANGER = /delete|remove|destroy|buy|purchase|pay|checkout|order|subscribe|unsubscribe|send|submit|post|publish|save|confirm|sign ?out|log ?out|logout|cancel (plan|subscription)|archive|invite|upgrade|download|install|share|report|block|follow|like|vote|accept|agree|continue|sign ?up|log ?in|register|start (free|trial)|get started|book|reserve/i;
  const SAFE_LABEL = /^(next|prev|previous|forward|back|more|less|show (more|less|all)|read more|expand|collapse|open menu|close menu|menu|toggle|open|close|play|pause|faq|details|see (more|all)|[+−×‹›<>←→]|\d+)$/i;
  const hover = [];
  const click = [];
  const seen = new Set();
  const cands = document.querySelectorAll("a, button, summary, [role=button], [role=tab], [role=menuitem], [role=link], [role=switch], [tabindex], [aria-expanded], [aria-haspopup], [aria-controls], [aria-pressed], li, article, [class*=card i], [class*=item i], img, svg");
  for (const el of cands) {
    const id = el.getAttribute(ATTR);
    if (!id || seen.has(id) || !vis(el)) continue;
    const root = rootOf(el);
    if (!root) continue;
    seen.add(id);
    const cs = getComputedStyle(el);
    const interactive = el.matches("a, button, summary, [role=button], [role=tab], [role=menuitem], [role=link], [role=switch], [tabindex], [aria-expanded], [aria-haspopup]") || cs.cursor === "pointer";
    const r = el.getBoundingClientRect();
    const item = { id, rootId: root.getAttribute(ATTR), label: text(el).slice(0, 60), tag: el.tagName.toLowerCase(), area: r.width * r.height };
    if (wantHover && interactive && hover.length < maxHover) hover.push(item);
    if (!wantClicks || click.length >= maxClicks) continue;
    if (el.closest("form") || el.matches("[type=submit], input, select, textarea, [disabled], [aria-disabled=true]")) continue;
    const label = text(el);
    if (DANGER.test(label) || DANGER.test(el.getAttribute("aria-label") || "")) continue;
    const href = el.closest("a[href]")?.getAttribute("href");
    const navigates = href && !href.startsWith("#") && !href.startsWith("javascript:void");
    const isTab = el.matches("[role=tab]");
    const isToggle = el.matches("[aria-expanded], [aria-pressed], summary, [aria-haspopup]");
    const iconOnly = el.matches("button, [role=button]") && !label.replace(/[^a-z0-9]/gi, "") && !!el.querySelector("svg, img");
    const safeButton = el.matches("button, [role=button]") && (SAFE_LABEL.test(label) || SAFE_LABEL.test(el.getAttribute("aria-label") || "") || iconOnly);
    if (navigates && !isTab && !isToggle) continue;
    if (!(isTab || isToggle || safeButton)) continue;
    click.push({ ...item, kind: isTab ? "tab" : isToggle ? "toggle" : "button", tablist: isTab ? el.closest("[role=tablist]")?.getAttribute(ATTR) ?? null : null, selected: el.getAttribute("aria-selected") === "true" });
  }
  // Prefer bigger hover targets first (cards, buttons) and skip ones nested in an earlier target with the same box.
  hover.sort((a, b) => b.area - a.area);
  return { hover, click };
};

/** Scrolls an element into view and returns its centre in viewport coordinates (null if it isn't there). */
async function aim(page, id) {
  return page
    .evaluate((id) => {
      const el = document.querySelector(`[data-doppel-id="${id}"]`);
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      const pad = 24;
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, clip: { x: Math.max(0, r.left - pad), y: Math.max(0, r.top - pad), width: Math.min(innerWidth - Math.max(0, r.left - pad), r.width + pad * 2), height: Math.min(innerHeight - Math.max(0, r.top - pad), r.height + pad * 2) } };
    }, id)
    .catch(() => null);
}

/**
 * Hover: moves the real mouse onto each candidate and records what the page's scripts change (CSS :hover needs no
 * recording; it's in the CSS). Click: clicks only UI that changes the page itself (tabs, toggles, menus, accordions,
 * carousel arrows), never links away, form buttons or anything that sounds like it acts on the account; navigation is
 * blocked while probing. Each interaction keeps the frames of the result, for doppel_compare.
 */
export async function recordInteractions(session, dir, { sections, width, rewriter, hover = true, clicks = false, maxHover = 40, maxClicks = 16, log = () => {} } = {}) {
  const page = session.page;
  const roots = sections.map((s) => s.el).filter((x) => x != null);
  if (!roots.length) return [];
  await page.evaluate(INTERACT_INSTALL);
  const { hover: hoverTargets, click: clickTargets } = await page.evaluate(FIND_TARGETS, { roots, wantHover: hover, wantClicks: clicks, maxHover, maxClicks });
  const out = [];
  const vp = page.viewportSize();
  const park = () => page.mouse.move(vp.width - 2, vp.height - 2);
  const frame = async (clip) => page.screenshot({ type: "jpeg", quality: 82, clip, animations: "allow", caret: "hide", scale: "css" }).catch(() => null);

  for (const t of hoverTargets) {
    const at = await aim(page, t.id);
    if (!at) continue;
    await park();
    await sleep(200);
    if (!(await page.evaluate(([r, f]) => window.__dplRec.start(r, f), [t.rootId, t.id]))) continue;
    await page.mouse.move(at.cx, at.cy, { steps: 4 });
    const enter = await page.evaluate(() => window.__dplRec.collect(350, 1800));
    if (!enter?.ops.length) {
      await park();
      continue;
    }
    await sleep(250);
    const shot = await frame(at.clip);
    await page.evaluate(([r, f]) => window.__dplRec.start(r, f), [t.rootId, t.id]);
    await park();
    const leave = await page.evaluate(() => window.__dplRec.collect(350, 1800));
    const key = `hover-${t.id}`;
    const frames = shot ? await saveFrames(dir, `${width}/${key}`, [{ t: enter.duration, buf: shot }]) : [];
    out.push({ trigger: "hover", key, targetId: t.id, rootId: t.rootId, label: t.label, clip: at.clip, enter: { ops: await rewriteOps(rewriter, enter.ops), duration: enter.duration }, leave: { ops: await rewriteOps(rewriter, leave?.ops ?? []), duration: leave?.duration ?? 0 }, frames });
  }
  if (hoverTargets.length) log(`${width}px: ${out.length} of ${hoverTargets.length} hover targets change something via script`);

  if (clickTargets.length) {
    // Nothing a probe clicks may leave the page.
    const block = (route) => (route.request().isNavigationRequest() && route.request().frame() === page.mainFrame() ? route.abort() : route.continue());
    await page.route("**/*", block);
    const startUrl = page.url();
    const tablistsDone = new Map();
    try {
      for (const t of clickTargets) {
        const at = await aim(page, t.id);
        if (!at) continue;
        const step = async () => {
          if (!(await page.evaluate((r) => window.__dplRec.start(r), t.rootId))) return null;
          await page.mouse.click(at.cx, at.cy);
          const r = await page.evaluate(() => window.__dplRec.collect(500, 3500));
          await sleep(300);
          return r;
        };
        const first = await step();
        if (page.url() !== startUrl) {
          await page.evaluate(() => history.back()).catch(() => {});
          await sleep(800);
          continue;
        }
        if (!first?.ops.length) continue;
        const shot = await frame(at.clip);
        const key = `click-${t.id}`;
        const item = { trigger: "click", key, targetId: t.id, rootId: t.rootId, label: t.label, kind: t.kind, clip: at.clip, ops: await rewriteOps(rewriter, first.ops), after: { ...first.after, html: await rewriter.rewriteHtml(first.after.html) }, frames: shot ? await saveFrames(dir, `${width}/${key}`, [{ t: first.duration, buf: shot }]) : [] };
        // Toggles: the second click puts it back, and is part of the interaction.
        if (t.kind === "toggle") {
          const second = await step();
          if (second?.ops.length) {
            const shot2 = await frame(at.clip);
            item.close = { ops: await rewriteOps(rewriter, second.ops), after: { ...second.after, html: await rewriter.rewriteHtml(second.after.html) }, frames: shot2 ? await saveFrames(dir, `${width}/${key}-close`, [{ t: second.duration, buf: shot2 }]) : [] };
          }
        }
        if (t.kind === "tab" && t.tablist && !tablistsDone.has(t.tablist)) tablistsDone.set(t.tablist, clickTargets.find((c) => c.tablist === t.tablist && c.selected)?.id ?? null);
        out.push(item);
      }
      // Leave tab groups as they were.
      for (const [, original] of tablistsDone) {
        if (!original) continue;
        const at = await aim(page, original);
        if (at) await page.mouse.click(at.cx, at.cy);
        await sleep(400);
      }
    } finally {
      await page.unroute("**/*", block).catch(() => {});
    }
    log(`${width}px: recorded ${out.filter((o) => o.trigger === "click").length} click interaction(s)`);
  }
  await park();
  await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
  return out;
}

/** The player that goes into a cloned project as components/DoppelMotion.tsx (source: capture/templates/DoppelMotion.tsx). */
export const PLAYER_TSX = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "templates", "DoppelMotion.tsx"), "utf8");
