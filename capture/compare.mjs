// doppel_compare: is the clone identical to the original? Shoots both the same way (same widths, lazy content
// loaded, fonts ready, animations settled), diffs them pixel by pixel, groups the differences into regions, and for
// each region names the element on both sides and the CSS that differs — so the next fix is obvious.
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { browserExecutable } from "./profile.mjs";
import { openSession } from "./session.mjs";
import { gotoPassing } from "./human-check.mjs";
import { DEFAULT_WIDTHS, preparePage, SHOT } from "./blueprint.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY_STYLES = ["display", "position", "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "color", "background-color", "background-image", "padding", "margin", "gap", "border", "border-radius", "box-shadow", "text-align", "text-transform", "opacity", "transform", "object-fit", "flex-direction", "justify-content", "align-items", "grid-template-columns"];

/* ── sources ────────────────────────────────────────────────────────────── */

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Runs a Next.js project (npm install first if needed) and returns its URL and a stop function. */
/** pnpm if it's installed (one shared store, so many cloned projects don't each cost a full node_modules), else npm. */
async function installer() {
  const which = (cmd) => new Promise((r) => spawn(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).on("close", (c) => r(c === 0)));
  if (process.env.DOPPEL_INSTALLER) return process.env.DOPPEL_INSTALLER;
  return (await which("pnpm")) ? "pnpm" : process.platform === "win32" ? "npm.cmd" : "npm";
}

async function serveProject(dir, log) {
  if (!existsSync(path.join(dir, "node_modules"))) {
    const tool = await installer();
    log?.(`installing the project's dependencies (${tool})…`);
    const args = tool.startsWith("pnpm") ? ["install", "--prefer-offline", "--reporter=silent", "--config.confirmModulesPurge=false"] : ["install", "--no-audit", "--no-fund", "--loglevel=error"];
    await new Promise((resolve, reject) => {
      const p = spawn(tool, args, { cwd: dir, stdio: "ignore", env: { ...process.env, CI: "1" } });
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${tool} install failed (${code}) in ${dir}`))));
      p.on("error", reject);
    });
  }
  // A production build: built once, then every page load is fast and it's what actually ships. (`next dev` compiles
  // on demand and is slow on every fresh load the compare makes.) If it doesn't build, fall back to dev and say so.
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  let mode = "start";
  log?.("building the project (production)…");
  const built = await new Promise((resolve) => {
    let out = "";
    const b = spawn(npx, ["next", "build"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", CI: "1" } });
    // A build that never finishes must not stall the clone: give up after 5 minutes and compare against dev.
    const limit = setTimeout(() => {
      out += "\n(build took over 5 minutes; stopped)";
      try {
        process.platform !== "win32" ? process.kill(-b.pid, "SIGKILL") : b.kill("SIGKILL");
      } catch {}
    }, 5 * 60_000);
    b.stdout.on("data", (d) => (out += d));
    b.stderr.on("data", (d) => (out += d));
    b.on("close", (code) => {
      clearTimeout(limit);
      resolve({ ok: code === 0, out });
    });
    b.on("error", () => {
      clearTimeout(limit);
      resolve({ ok: false, out });
    });
  });
  if (!built.ok) {
    mode = "dev";
    log?.(`the production build failed; comparing against next dev instead:\n${built.out.slice(-600)}`);
  }
  const port = await freePort();
  log?.(`starting the project (${mode === "start" ? "production" : "dev"}) on port ${port}…`);
  const child = spawn(npx, mode === "start" ? ["next", "start", "--port", String(port)] : ["next", "dev", "--port", String(port)], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: { ...process.env, BROWSER: "none", NEXT_TELEMETRY_DISABLED: "1" },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  // localhost, not 127.0.0.1: next dev refuses its client code (so nothing hydrates) to origins it doesn't trust.
  const url = `http://localhost:${port}/`;
  const stop = () => {
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
      else child.kill();
    } catch {
      /* already gone */
    }
  };
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`next ${mode} exited: ${output.slice(-800)}`);
    try {
      const res = await fetch(url);
      if (res.status < 500) {
        await res.arrayBuffer();
        return { url, stop, mode, buildLog: built.ok ? null : built.out.slice(-2000) };
      }
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  stop();
  throw new Error(`The project did not start within 2 minutes: ${output.slice(-800)}`);
}

/** Finds a blueprint folder (the capture folder itself, or its blueprint/ subfolder). */
function blueprintDir(p) {
  for (const d of [p, path.join(p, "blueprint")]) if (existsSync(path.join(d, "blueprint.json"))) return d;
  return null;
}

/* ── shooting ───────────────────────────────────────────────────────────── */

const ELEMENT_AT = ({ points, keys }) => {
  const hex = (c) => {
    const m = c && c.match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[, /]+([\d.]+%?))?\)/);
    if (!m) return c;
    const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    const h = (n) => Math.round(+n).toString(16).padStart(2, "0");
    return `#${h(m[1])}${h(m[2])}${h(m[3])}${a < 1 ? h(a * 255) : ""}`;
  };
  const cssPath = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.body && parts.length < 8; n = n.parentElement) {
      if (n.id && /^[a-zA-Z][\w-]*$/.test(n.id)) {
        parts.unshift(`#${n.id}`);
        break;
      }
      const cls = typeof n.className === "string" ? n.className.trim().split(/\s+/).filter((c) => c && c.length < 30).slice(0, 2) : [];
      parts.unshift(n.tagName.toLowerCase() + cls.map((c) => `.${CSS.escape(c)}`).join(""));
    }
    return parts.join(" > ");
  };
  const els = [...document.body.querySelectorAll("*")].filter((el) => {
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && !["SCRIPT", "STYLE"].includes(el.tagName);
  });
  const rects = els.map((el) => {
    const r = el.getBoundingClientRect();
    return [r.left + scrollX, r.top + scrollY, r.width, r.height];
  });
  return points.map(([x, y]) => {
    let best = -1;
    let bestArea = Infinity;
    rects.forEach(([rx, ry, rw, rh], i) => {
      if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh && rw * rh < bestArea && rw * rh > 0) {
        best = i;
        bestArea = rw * rh;
      }
    });
    if (best < 0) return null;
    const el = els[best];
    const cs = getComputedStyle(el);
    const style = {};
    for (const k of keys) {
      let v = k === "border" ? `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}` : cs.getPropertyValue(k);
      if (/color|border/.test(k)) v = v.replace(/rgba?\([^)]*\)/g, (c) => hex(c));
      style[k] = v;
    }
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim();
    return { sel: cssPath(el), tag: el.tagName.toLowerCase(), text: (own || el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80) || undefined, box: rects[best].map((n) => Math.round(n * 2) / 2), style };
  });
};

/** The same element lookup over a blueprint's layout.json (for references captured earlier). */
function elementFromLayout(layout, width, [x, y]) {
  let best = null;
  let bestArea = Infinity;
  for (const e of layout.elements) {
    const b = e.boxes?.[width];
    if (!b) continue;
    if (x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + b[3] && b[2] * b[3] < bestArea && b[2] * b[3] > 0) {
      best = e;
      bestArea = b[2] * b[3];
    }
  }
  if (!best) return null;
  const style = { ...best.style, ...(best.at?.[width] ?? {}) };
  return { sel: best.sel, tag: best.tag, text: best.text, box: best.boxes[width], style };
}

/* ── diffing (in a browser page, so no image libraries are needed) ──────── */

const DIFF = async ({ a, b, threshold, cell, ignore, crops }) => {
  const load = (src) =>
    new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("could not decode screenshot"));
      i.src = src;
    });
  const [ia, ib] = await Promise.all([load(a), load(b)]);
  const w = Math.max(ia.width, ib.width);
  const h = Math.max(ia.height, ib.height);
  const pixels = (img) => {
    const c = new OffscreenCanvas(w, h);
    const x = c.getContext("2d", { willReadFrequently: true });
    x.fillStyle = "#fff";
    x.fillRect(0, 0, w, h);
    x.drawImage(img, 0, 0);
    return x.getImageData(0, 0, w, h).data;
  };
  const A = pixels(ia);
  const B = pixels(ib);
  const out = new ImageData(w, h);
  const O = out.data;
  const maxDelta = 35215 * threshold * threshold;
  const yiq = (r, g, bb) => [r * 0.29889531 + g * 0.58662247 + bb * 0.11448223, r * 0.59597799 - g * 0.2741761 - bb * 0.32180189, r * 0.21147017 - g * 0.52261711 + bb * 0.31114694];
  const gw = Math.ceil(w / cell);
  const gh = Math.ceil(h / cell);
  const grid = new Uint32Array(gw * gh);
  const rows = new Uint32Array(h);
  const ignored = (x, y) => ignore.some(([ix, iy, iw, ih]) => x >= ix && x < ix + iw && y >= iy && y < iy + ih);
  let mismatched = 0;
  let exactDiff = 0;
  let ignoredPx = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const outside = x >= ia.width || y >= ia.height || x >= ib.width || y >= ib.height;
      const same = !outside && A[i] === B[i] && A[i + 1] === B[i + 1] && A[i + 2] === B[i + 2];
      const luma = 255 - 0.12 * (255 - (A[i] * 0.299 + A[i + 1] * 0.587 + A[i + 2] * 0.114));
      if (same) {
        O[i] = O[i + 1] = O[i + 2] = luma;
        O[i + 3] = 255;
        continue;
      }
      if (ignore.length && ignored(x, y)) {
        ignoredPx++;
        O[i] = O[i + 1] = 200;
        O[i + 2] = 255;
        O[i + 3] = 255;
        continue;
      }
      exactDiff++;
      let big = outside;
      if (!outside) {
        const p = yiq(A[i], A[i + 1], A[i + 2]);
        const q = yiq(B[i], B[i + 1], B[i + 2]);
        const d = 0.5053 * (p[0] - q[0]) ** 2 + 0.299 * (p[1] - q[1]) ** 2 + 0.1957 * (p[2] - q[2]) ** 2;
        big = d > maxDelta;
      }
      if (big) {
        mismatched++;
        grid[Math.floor(y / cell) * gw + Math.floor(x / cell)]++;
        rows[y]++;
        O[i] = 255;
        O[i + 1] = outside ? 140 : 0;
        O[i + 2] = outside ? 0 : 60;
      } else {
        O[i] = 255;
        O[i + 1] = 210;
        O[i + 2] = 0;
      }
      O[i + 3] = 255;
    }
  }
  // Regions: connected groups of cells with real differences.
  const minCell = Math.max(2, Math.round(cell * cell * 0.005));
  const seen = new Uint8Array(gw * gh);
  const regions = [];
  for (let c = 0; c < grid.length; c++) {
    if (seen[c] || grid[c] < minCell) continue;
    const stack = [c];
    seen[c] = 1;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, px = 0;
    while (stack.length) {
      const k = stack.pop();
      const gx = k % gw;
      const gy = (k - gx) / gw;
      px += grid[k];
      x0 = Math.min(x0, gx); y0 = Math.min(y0, gy); x1 = Math.max(x1, gx); y1 = Math.max(y1, gy);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const n = ny * gw + nx;
          if (!seen[n] && grid[n] >= minCell) {
            seen[n] = 1;
            stack.push(n);
          }
        }
    }
    const box = [x0 * cell, y0 * cell, Math.min(w, (x1 + 1) * cell) - x0 * cell, Math.min(h, (y1 + 1) * cell) - y0 * cell];
    regions.push({ box, pixels: px, percentOfRegion: +((100 * px) / (box[2] * box[3])).toFixed(1) });
  }
  regions.sort((p, q) => q.pixels - p.pixels);
  const top = regions.slice(0, 20);

  const toUrl = async (canvas) => {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return new Promise((r) => {
      const fr = new FileReader();
      fr.onload = () => r(fr.result);
      fr.readAsDataURL(blob);
    });
  };
  const diffCanvas = new OffscreenCanvas(w, h);
  diffCanvas.getContext("2d").putImageData(out, 0, 0);
  const diffUrl = await toUrl(diffCanvas);

  // Side-by-side crops: reference | clone | difference.
  for (const r of top.slice(0, crops)) {
    const pad = 24;
    const [x, y, rw, rh] = r.box;
    const cx = Math.max(0, x - pad);
    const cy = Math.max(0, y - pad);
    const cw = Math.min(w - cx, rw + pad * 2);
    const ch = Math.min(h - cy, Math.min(rh + pad * 2, 1600));
    const gap = 12;
    const c = new OffscreenCanvas(cw * 3 + gap * 2, ch);
    const g = c.getContext("2d");
    g.fillStyle = "#e5e5e5";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(ia, cx, cy, cw, ch, 0, 0, cw, ch);
    g.drawImage(ib, cx, cy, cw, ch, cw + gap, 0, cw, ch);
    g.drawImage(diffCanvas, cx, cy, cw, ch, (cw + gap) * 2, 0, cw, ch);
    r.crop = await toUrl(c);
  }

  let firstDiffRow = -1;
  for (let y = 0; y < h; y++) if (rows[y]) { firstDiffRow = y; break; }
  return { width: w, height: h, sizes: { reference: [ia.width, ia.height], candidate: [ib.width, ib.height] }, total: w * h, mismatched, exactDiff, ignoredPx, firstDiffRow, regions: top, regionCount: regions.length, diffUrl };
};

const dataUrlToBuffer = (u) => Buffer.from(u.split(",")[1], "base64");

/* ── motion over time ───────────────────────────────────────────────────── */

/** In a page: lines clone frames up with original frames (best time offset), then diffs each aligned pair. */
const FRAMES = async ({ refs, refTimes, clones, cloneTimes, threshold, jitterMs, offRange, crop }) => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const R = await Promise.all(refs.map(load));
  const C = await Promise.all(clones.map(load));
  // Optional region of interest (only the sections being judged).
  const ox = crop ? Math.max(0, Math.round(crop.x)) : 0;
  const oy = crop ? Math.max(0, Math.round(crop.y)) : 0;
  const w = Math.min(R[0].width, C[0].width, crop ? Math.round(crop.width) : Infinity) - (crop ? 0 : 0);
  const h = Math.min(R[0].height - oy, C[0].height - oy, crop ? Math.round(crop.height) : Infinity);
  const sw = Math.min(160, w);
  const sh = Math.max(1, Math.round((h * sw) / w));
  const small = (img) => { const c = new OffscreenCanvas(sw, sh); const g = c.getContext("2d"); g.drawImage(img, ox, oy, w, h, 0, 0, sw, sh); return g.getImageData(0, 0, sw, sh).data; };
  const full = (img) => { const c = new OffscreenCanvas(w, h); const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, ox, oy, w, h, 0, 0, w, h); return g.getImageData(0, 0, w, h).data; };
  const rs = R.map(small);
  const cs = C.map(small);
  const mad = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4); };
  const r0 = refTimes[0];
  const nearest = (t) => { let j = 0; for (let k = 1; k < cloneTimes.length; k++) if (Math.abs(cloneTimes[k] - t) < Math.abs(cloneTimes[j] - t)) j = k; return j; };
  // 1. Global time offset (clone time = original time + offset) on real timestamps.
  const span = refTimes.at(-1) - r0;
  let best = { off: 0, cost: Infinity };
  // Loops can line up anywhere; something anchored to page load (offRange) may only be a little late, and every one of
  // its frames counts, so a still ending can't hide a wrong start.
  const [lo, hi] = offRange ?? [cloneTimes[0] - span / 2, cloneTimes.at(-1) - span * 0.6];
  for (let off = lo; off <= hi; off += 20) {
    let cost = 0, n = 0;
    for (let i = 0; i < R.length; i++) {
      const t = refTimes[i] - r0 + off;
      if (!offRange && (t < cloneTimes[0] - 60 || t > cloneTimes.at(-1) + 60)) continue;
      cost += mad(rs[i], cs[nearest(t)]);
      n++;
    }
    if (n >= Math.max(2, offRange ? R.length : Math.floor(R.length * 0.6)) && cost / n < best.cost) best = { off, cost: cost / n };
  }
  // 2. Each original frame against the clone frames within the screenshot timing jitter of where it should be.
  const maxDelta = 35215 * threshold * threshold;
  const yiq = (r, g, b) => [r * 0.29889531 + g * 0.58662247 + b * 0.11448223, r * 0.59597799 - g * 0.2741761 - b * 0.32180189, r * 0.21147017 - g * 0.52261711 + b * 0.31114694];
  const differs = (A, B, p) => {
    if (A[p] === B[p] && A[p + 1] === B[p + 1] && A[p + 2] === B[p + 2]) return false;
    const x = yiq(A[p], A[p + 1], A[p + 2]); const y = yiq(B[p], B[p + 1], B[p + 2]);
    return 0.5053 * (x[0] - y[0]) ** 2 + 0.299 * (x[1] - y[1]) ** 2 + 0.1957 * (x[2] - y[2]) ** 2 > maxDelta;
  };
  // Judge only where the original actually moves (a static clone of a small animation must not "match").
  const RF = R.map(full);
  const mask = new Uint8Array(w * h);
  let moving = 0;
  for (let i = 1; i < RF.length; i++) for (let p = 0, q = 0; p < RF[0].length; p += 4, q++) if (!mask[q] && differs(RF[0], RF[i], p)) { mask[q] = 1; moving++; }
  const useMask = moving >= 0.0005 * w * h;
  const area = useMask ? moving : w * h;
  const CF = new Map();
  const cloneFull = (j) => { if (!CF.has(j)) CF.set(j, full(C[j])); return CF.get(j); };
  const pairs = [];
  let worst = null;
  for (let i = 0; i < R.length; i++) {
    const t = refTimes[i] - r0 + best.off;
    if (!offRange && (t < cloneTimes[0] - 60 || t > cloneTimes.at(-1) + 60)) continue;
    const cand = cloneTimes.map((ct, j) => [j, Math.abs(ct - t)]).filter(([, d]) => d <= jitterMs).sort((x, y) => x[1] - y[1]).map(([j]) => j);
    if (!cand.length) cand.push(nearest(t));
    let pick = null;
    // A frame caught a few ms apart inside an easing lands a pixel off: allow a 1px offset within the moving area.
    const countBad = (A, B, dx, dy) => {
      let bad = 0;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const q = y * w + x;
          if (useMask && !mask[q]) continue;
          const sx = x - dx, sy = y - dy;
          if (sx < 0 || sy < 0 || sx >= w || sy >= h) { bad++; continue; }
          if (differs(A, B.length ? B : B, q * 4) && differs2(A, B, q * 4, (sy * w + sx) * 4)) bad++;
        }
      return bad;
    };
    const differs2 = (A, B, p, r) => {
      if (A[p] === B[r] && A[p + 1] === B[r + 1] && A[p + 2] === B[r + 2]) return false;
      const x = yiq(A[p], A[p + 1], A[p + 2]); const y = yiq(B[r], B[r + 1], B[r + 2]);
      return 0.5053 * (x[0] - y[0]) ** 2 + 0.299 * (x[1] - y[1]) ** 2 + 0.1957 * (x[2] - y[2]) ** 2 > maxDelta;
    };
    for (const j of cand) {
      const B = cloneFull(j);
      let bad = 0;
      for (let p = 0, q = 0; p < RF[i].length; p += 4, q++) if ((!useMask || mask[q]) && differs(RF[i], B, p)) bad++;
      if (bad && useMask && moving < 400_000) {
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) bad = Math.min(bad, countBad(RF[i], B, dx, dy));
      }
      const pct = (100 * bad) / area;
      if (!pick || pct < pick.pct) pick = { ref: i, clone: j, pct, dt: Math.round(cloneTimes[j] - t) };
    }
    pairs.push(pick);
    if (!worst || pick.pct > worst.pct) worst = pick;
  }
  let cropUrl = null;
  if (worst) {
    const gap = 10; const c = new OffscreenCanvas(w * 3 + gap * 2, h); const g = c.getContext("2d");
    g.fillStyle = "#e5e5e5"; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(R[worst.ref], ox, oy, w, h, 0, 0, w, h); g.drawImage(C[worst.clone], ox, oy, w, h, w + gap, 0, w, h);
    const A = RF[worst.ref]; const B = cloneFull(worst.clone); const out = new ImageData(w, h);
    for (let p = 0; p < A.length; p += 4) { const d = Math.abs(A[p] - B[p]) + Math.abs(A[p + 1] - B[p + 1]) + Math.abs(A[p + 2] - B[p + 2]); out.data[p] = 255; out.data[p + 1] = out.data[p + 2] = d > 60 ? 0 : 255 - d; out.data[p + 3] = 255; }
    const dc = new OffscreenCanvas(w, h); dc.getContext("2d").putImageData(out, 0, 0); g.drawImage(dc, (w + gap) * 2, 0);
    const blob = await c.convertToBlob({ type: "image/png" });
    cropUrl = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  }
  return { offsetMs: Math.round(best.off), pairs, worst, crop: cropUrl, size: [w, h], movingPercent: +((100 * moving) / (w * h)).toFixed(2) };
};

/** Runs `fn` over items, `n` at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Frame-capture timing on the page's own clock: epoch ms of performance.now() = 0. */
const timeOriginOf = (page) => page.evaluate(() => performance.timeOrigin).catch(() => null);

async function compareMotion({ browser, diffPage, tracks, width, refDir, candUrl, height, folder, log }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await ctx.addInitScript("globalThis.__name ??= (fn) => fn;");
  await mkdir(path.join(folder, "motion"), { recursive: true });
  try {
    const results = await pool(
      tracks.filter((t) => t.frames?.length),
      4,
      async (track) => {
        // A fresh load per section, so its playback starts the moment it scrolls into view, like the original's recording.
        const page = await ctx.newPage();
        try {
          await page.goto(candUrl, { waitUntil: "domcontentloaded", timeout: 120_000 });
          await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
          await playerReady(page);
          await page.waitForTimeout(200);
          const box = await page.evaluate(
            ({ id, at, view, clip }) => {
              const el = document.querySelector(`[data-doppel-id="${id}"]`);
              if (!el) {
                // No anchor (its motion compiled to plain CSS, so the clone carries no id): same place on the page instead.
                if (!at || !view) return null;
                scrollTo(at.x - view.x, at.y - view.y);
                return { x: view.x, y: view.y, width: clip.width, height: clip.height };
              }
              const r = el.getBoundingClientRect();
              el.scrollIntoView({ block: r.height > innerHeight ? "start" : "center", inline: "nearest" });
              const b = el.getBoundingClientRect();
              return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)) };
            },
            { id: track.rootId, at: track.clipAt, view: track.clipView, clip: track.clip },
          );
          if (!box) return { section: track.section, matches: false, frames: 0, meanPercent: 100, maxPercent: 100, offsetMs: 0, problem: "The clone has no element for this section." };
          const clip = { x: box.x, y: box.y, width: track.clip?.width ?? box.width, height: Math.max(1, track.clip?.height ?? box.height) };
          const span = Math.max(1000, (track.frames.at(-1).t ?? 0) - (track.frames[0].t ?? 0));
          const clones = [];
          const shoot = async (until) => {
            while (Date.now() < until) {
              const at = Date.now();
              const buf = await page.screenshot({ type: "jpeg", quality: 72, clip, animations: "allow", caret: "hide", scale: "css", timeout: 2000 }).catch(() => null);
              if (buf) clones.push({ at: (at + Date.now()) / 2, buf });
              await new Promise((r) => setTimeout(r, Math.max(0, 70 - (Date.now() - at))));
            }
          };
          // One recorded cycle (plus a little): the player stamps the instant this section started, so frames line up
          // on real time and only screenshot latency is forgiven.
          await shoot(Date.now() + span + 500);
          const origin = await timeOriginOf(page);
          const started = await page.evaluate((k) => window.__doppelStarts?.[k] ?? null, `loop:${track.rootId}`).catch(() => null);
          let cloneTimes;
          let offRange;
          if (started != null && origin != null) {
            cloneTimes = clones.map((c) => c.at - (origin + started));
            offRange = [-60, 100];
          } else {
            // Compiled to CSS (or a canvas recording): no stamp, so find the alignment over a longer recording.
            await shoot(Date.now() + span * 0.6);
            cloneTimes = clones.map((c) => c.at - clones[0].at);
          }
          const refs = await Promise.all(track.frames.map(async (f) => `data:image/jpeg;base64,${(await readFile(path.join(refDir, f.file))).toString("base64")}`));
          const refBase = track.frames[0].t;
          const r = await diffPage.evaluate(FRAMES, {
            refs,
            refTimes: track.frames.map((f) => f.t),
            clones: clones.map((c) => `data:image/jpeg;base64,${c.buf.toString("base64")}`),
            cloneTimes,
            threshold: 0.16,
            jitterMs: offRange ? 120 : 200,
            offRange: offRange && [refBase + offRange[0], refBase + offRange[1]],
          });
          const pcts = r.pairs.map((p) => p.pct);
          const mean = pcts.reduce((a, b) => a + b, 0) / Math.max(1, pcts.length);
          const max = Math.max(0, ...pcts);
          let worst = null;
          if (r.crop) {
            worst = path.join("motion", `${width}-${track.key}-worst.png`);
            await writeFile(path.join(folder, worst), dataUrlToBuffer(r.crop));
          }
          // Percentages are of the moving area. JPEG frames and screenshot latency leave a little noise even for a perfect replay.
          const matches = r.pairs.length >= 2 && mean < 8 && max < 25;
          log(`motion "${track.section}": ${matches ? "matches" : "differs"} (avg ${mean.toFixed(2)}%)`);
          return { section: track.section, matches, frames: r.pairs.length, meanPercent: +mean.toFixed(2), maxPercent: +max.toFixed(2), movingAreaPercent: r.movingPercent, offsetMs: r.offsetMs - (offRange ? refBase : 0), timing: offRange ? "from the player's start stamp" : "aligned by search", worst };
        } finally {
          await page.close().catch(() => {});
        }
      },
    );
    return results;
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** In a page: the box (in frame pixels) of everything that changes across a sequence of frames. */
const MASKBOX = async ({ frames, threshold }) => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const imgs = await Promise.all(frames.map(load));
  const w = Math.min(...imgs.map((i) => i.width));
  const h = Math.min(...imgs.map((i) => i.height));
  const px = (img) => { const c = new OffscreenCanvas(w, h); const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data; };
  const F = imgs.map(px);
  const maxDelta = 35215 * threshold * threshold;
  const yiq = (r, g, b) => [r * 0.29889531 + g * 0.58662247 + b * 0.11448223, r * 0.59597799 - g * 0.2741761 - b * 0.32180189, r * 0.21147017 - g * 0.52261711 + b * 0.31114694];
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 1; i < F.length; i++) {
    const A = F[0], B = F[i];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        if (A[p] === B[p] && A[p + 1] === B[p + 1] && A[p + 2] === B[p + 2]) continue;
        const a = yiq(A[p], A[p + 1], A[p + 2]), b = yiq(B[p], B[p + 1], B[p + 2]);
        if (0.5053 * (a[0] - b[0]) ** 2 + 0.299 * (a[1] - b[1]) ** 2 + 0.1957 * (a[2] - b[2]) ** 2 <= maxDelta) continue;
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      }
  }
  return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
};

/** Page-coordinate boxes of what moves in each recorded track at one width (from the original's frames). */
async function movingAreas(diffPage, refDir, rec) {
  const out = [];
  for (const t of rec?.tracks ?? []) {
    if (!t.clipAt || (t.frames?.length ?? 0) < 2) continue;
    const pick = t.frames.length > 24 ? t.frames.filter((_, i) => i % Math.ceil(t.frames.length / 24) === 0) : t.frames;
    const frames = await Promise.all(pick.map(async (f) => `data:image/jpeg;base64,${(await readFile(path.join(refDir, f.file))).toString("base64")}`));
    const b = await diffPage.evaluate(MASKBOX, { frames, threshold: 0.16 }).catch(() => null);
    if (!b) continue;
    const pad = 6;
    out.push({ section: t.section, box: [Math.max(0, Math.round(t.clipAt.x + b[0] - pad)), Math.max(0, Math.round(t.clipAt.y + b[1] - pad)), b[2] + pad * 2, b[3] + pad * 2] });
  }
  return out;
}

/** Entrances: a fresh load of the clone recorded from its first parsed frame (load), and each reveal as it scrolls in. */
async function compareEntrances({ browser, diffPage, entrances, width, refDir, candUrl, height, folder, sections = [] }) {
  const out = [];
  await mkdir(path.join(folder, "motion"), { recursive: true });
  /** refFrames carry .t on the original's clock; clones carry .t on the clone's; offRange bounds clone − original. */
  const judge = async (label, key, refFrames, clones, crop, offRange) => {
    if (refFrames.length < 2 || clones.length < 2) {
      // Never skip silently: a check that can't run is a check that didn't pass.
      out.push({ section: label, matches: false, frames: 0, meanPercent: 100, maxPercent: 100, offsetMs: 0, problem: `couldn't compare (${refFrames.length} original frame(s), ${clones.length} clone frame(s))` });
      return;
    }
    const refs = await Promise.all(refFrames.map(async (f) => `data:image/jpeg;base64,${(await readFile(path.join(refDir, f.file))).toString("base64")}`));
    // Both sides on the same clock: only screenshot latency is forgiven, so a late or early start shows up.
    const shift = refFrames[0].t;
    const range = offRange ?? [-80, 150];
    const r = await diffPage.evaluate(FRAMES, { refs, refTimes: refFrames.map((f) => f.t), clones: clones.map((c) => `data:image/jpeg;base64,${c.buf.toString("base64")}`), cloneTimes: clones.map((c) => c.t), threshold: 0.16, jitterMs: 120, offRange: [shift + range[0], shift + range[1]], crop });
    const pcts = r.pairs.map((p) => p.pct);
    const mean = pcts.reduce((a, b) => a + b, 0) / Math.max(1, pcts.length);
    const max = Math.max(0, ...pcts);
    let worst = null;
    if (r.crop) {
      worst = path.join("motion", `${width}-${key}-worst.png`);
      await writeFile(path.join(folder, worst), dataUrlToBuffer(r.crop));
    }
    out.push({ section: label, matches: r.pairs.length >= 2 && mean < 8 && max < 25, frames: r.pairs.length, meanPercent: +mean.toFixed(2), maxPercent: +max.toFixed(2), movingAreaPercent: r.movingPercent, offsetMs: r.offsetMs, worst });
  };

  // First screen, from the first frame.
  const load = entrances.find((e) => e.trigger === "load" && e.frames?.length);
  for (let attempt = 0; load && attempt < 2; attempt++) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    await ctx.addInitScript("globalThis.__name ??= (fn) => fn;");
    const page = await ctx.newPage();
    const clones = [];
    let shooting = true;
    // Start once the navigation has committed (a screenshot of the blank tab mid-navigation waits on fonts and stalls),
    // and never let one slow frame block the rest.
    await page.goto(candUrl, { waitUntil: "commit", timeout: 120_000 }).catch(() => {});
    const shooter = (async () => {
      while (shooting) {
        const at = Date.now();
        const buf = await page.screenshot({ type: "jpeg", quality: 70, animations: "allow", caret: "hide", scale: "css", timeout: 2000 }).catch(() => null);
        if (buf) clones.push({ at, buf });
        await new Promise((r) => setTimeout(r, Math.max(0, 120 - (Date.now() - at))));
      }
    })();
    await page.waitForLoadState("domcontentloaded", { timeout: 120_000 }).catch(() => {});
    const origin = (await timeOriginOf(page)) ?? Date.now();
    const span = Math.max(...load.frames.map((f) => f.t));
    await new Promise((r) => setTimeout(r, span + 1500));
    shooting = false;
    await shooter;
    await ctx.close().catch(() => {});
    // Navigation clock on both sides: the original's frames are ms after its recorder started (startsAt after navigation).
    const timed = clones.map((c) => ({ t: c.at - origin, buf: c.buf })).filter((c) => c.t >= 0);
    if (timed.length < 4 && attempt === 0) continue; // the dev server was still compiling: load it again
    // Only the sections that have a load entrance (their measured boxes on the first screen), not the whole viewport:
    // other motion on screen (loops) has its own check.
    const boxes = entrances
      .filter((e) => e.trigger === "load")
      .map((e) => sections.find((x) => String(x.el) === String(e.rootId))?.box)
      .filter((b) => b && b[1] < height && b[1] + b[3] > 0);
    const crop = boxes.length
      ? (() => {
          const x0 = Math.max(0, Math.min(...boxes.map((b) => b[0])));
          const y0 = Math.max(0, Math.min(...boxes.map((b) => b[1])));
          const x1 = Math.min(width, Math.max(...boxes.map((b) => b[0] + b[2])));
          const y1 = Math.min(height, Math.max(...boxes.map((b) => b[1] + b[3])));
          return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
        })()
      : undefined;
    const navFrames = load.frames.map((f) => ({ ...f, t: f.t + (load.startsAt ?? 0) }));
    await judge("entrance on load (first screen)", "entrance-load", navFrames, timed, crop, [-60, 150]);
    break;
  }

  // Each scroll-reveal.
  for (const e of entrances.filter((x) => x.trigger === "visible" && x.frames?.length)) {
    const { ctx, page } = await openClone(browser, candUrl, width, height);
    try {
      const box = await page.evaluate((id) => {
        const el = document.querySelector(`[data-doppel-id="${id}"]`);
        if (!el) return null;
        const h = el.getBoundingClientRect().height;
        el.scrollIntoView({ block: h > innerHeight ? "start" : "center", behavior: "instant" });
        const b = el.getBoundingClientRect();
        return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)) };
      }, e.rootId);
      if (!box) {
        out.push({ section: `entrance as "${e.section}" scrolls in`, matches: false, frames: 0, meanPercent: 100, maxPercent: 100, offsetMs: 0, problem: "section not found in the clone" });
        continue;
      }
      const clip = { ...box, width: e.clip?.width ?? box.width, height: e.clip?.height ?? box.height };
      const clones = [];
      const t0 = Date.now();
      const span = Math.max(...e.frames.map((f) => f.t)) + 600;
      while (Date.now() - t0 < span) {
        const at = Date.now();
        const buf = await page.screenshot({ type: "jpeg", quality: 72, clip, animations: "allow", caret: "hide", scale: "css", timeout: 2000 }).catch(() => null);
        if (buf) clones.push({ at: (at + Date.now()) / 2, buf });
        await new Promise((r) => setTimeout(r, Math.max(0, 70 - (Date.now() - at))));
      }
      // The player stamps when the reveal started; the original's frames count from the scroll that triggered it.
      const origin = await timeOriginOf(page);
      const started = await page.evaluate((k) => window.__doppelStarts?.[k] ?? null, `reveal:${e.rootId}`).catch(() => null);
      const timed = clones.map((c) => ({ t: origin != null && started != null ? c.at - (origin + started) : c.at - t0, buf: c.buf }));
      await judge(`entrance as "${e.section}" scrolls in`, e.key, e.frames, timed, undefined, started != null ? [-150, 120] : [-300, 600]);
    } finally {
      await ctx.close().catch(() => {});
    }
  }
  return out;
}

/** True when the clone has Doppel's player: then pages are only "as captured" once it says so. */
let expectPlayer = false;
/** Waits until the player has applied every starting state (no-op for clones without a player). */
const playerReady = (page) => (expectPlayer ? page.waitForFunction(() => window.__doppelReady === true, null, { timeout: 20_000 }).catch(() => {}) : Promise.resolve());

/** A fresh clone page at this width (not frozen: interactions and live canvases on), hydrated. */
/**
 * Proves a pruned stylesheet changes nothing: every element's computed style (and its ::before / ::after) at every
 * width, with the pruned file and with the full one served in its place. Animations are parked at time 0 on both sides.
 */
const STYLE_SNAPSHOT = `(() => {
  for (const a of document.getAnimations()) { try { a.pause(); a.currentTime = 0; } catch {} }
  const out = [];
  for (const el of document.querySelectorAll("body *")) {
    const parts = [];
    for (const pseudo of [null, "::before", "::after"]) {
      const cs = getComputedStyle(el, pseudo);
      if (pseudo && (cs.content === "none" || cs.content === "normal")) { parts.push(""); continue; }
      const list = [];
      // Auto margins report 0px or their used size depending on Chrome's layout state; the box below carries their effect.
      for (let i = 0; i < cs.length; i++) if (!/^margin-/.test(cs[i])) list.push(cs[i] + ":" + cs.getPropertyValue(cs[i]));
      if (!pseudo) { const r = el.getBoundingClientRect(); list.push("box:" + [r.left, r.top + scrollY, r.width, r.height].map((n) => Math.round(n * 2) / 2).join(",")); }
      parts.push(list.sort().join(";"));
    }
    out.push([(el.getAttribute("data-doppel-id") ? "#" + el.getAttribute("data-doppel-id") + " " : "") + el.tagName.toLowerCase() + (el.getAttribute("class") ? "." + el.getAttribute("class").trim().split(/\\s+/).join(".").slice(0, 160) : ""), parts.join("|")]);
  }
  return out;
})()`;

async function cssEquivalence(browser, { url, widths, height, cssPath, fullCss }) {
  const differing = [];
  for (const w of widths) {
    const snap = async (full) => {
      const ctx = await browser.newContext({ viewport: { width: w, height }, deviceScaleFactor: 1 });
      await ctx.addInitScript("globalThis.__name ??= (fn) => fn; globalThis.__DOPPEL_FREEZE__ = true;");
      if (full) await ctx.route((u) => u.pathname === cssPath, (route) => route.fulfill({ status: 200, contentType: "text/css", body: fullCss }));
      const page = await ctx.newPage();
      try {
        await page.goto(url, { waitUntil: "load", timeout: 120_000 });
        await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
        await playerReady(page);
        await page.evaluate(() => document.fonts?.ready);
        return await page.evaluate(STYLE_SNAPSHOT);
      } finally {
        await ctx.close();
      }
    };
    // Two loads per side: an element whose style differs between two loads of the same CSS is the page's own
    // nondeterminism (script timing), not the stylesheet, and doesn't count.
    const [a, a2, b, b2] = await Promise.all([snap(false), snap(false), snap(true), snap(true)]);
    if (a.length !== b.length) {
      if (a.length === a2.length && b.length === b2.length) differing.push({ width: w, element: "(document)", detail: `${a.length} vs ${b.length} elements` });
      continue;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i][1] === b[i][1]) continue;
      if (a2[i]?.[1] !== a[i][1] || b2[i]?.[1] !== b[i][1]) continue;
      const props = (t) => Object.fromEntries(t.split("|").flatMap((part, k) => part.split(";").filter(Boolean).map((x) => [`${["", "::before ", "::after "][k]}${x.slice(0, x.indexOf(":"))}`, x.slice(x.indexOf(":") + 1)])));
      const pa = props(a[i][1]);
      const pb = props(b[i][1]);
      const keys = [...new Set([...Object.keys(pa), ...Object.keys(pb)])].filter((k) => pa[k] !== pb[k]).slice(0, 4);
      differing.push({ width: w, element: a[i][0], detail: keys.length ? keys.map((k) => `${k}: ${pb[k]} (full) vs ${pa[k]} (pruned)`).join("; ") : (() => { let k = 0; while (a[i][1][k] === b[i][1][k]) k++; return `…${b[i][1].slice(Math.max(0, k - 60), k + 60)} (full) vs …${a[i][1].slice(Math.max(0, k - 60), k + 60)} (pruned)`; })() });
      if (differing.length > 40) break;
    }
  }
  return { equal: differing.length === 0, differing };
}

async function openClone(browser, candUrl, width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await ctx.addInitScript("globalThis.__name ??= (fn) => fn;");
  const page = await ctx.newPage();
  await page.goto(candUrl, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await playerReady(page);
  await page.waitForTimeout(600);
  return { ctx, page };
}

const aimAt = (page, id) =>
  page.evaluate((id) => {
    const el = document.querySelector(`[data-doppel-id="${id}"]`);
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const pad = 24;
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, clip: { x: Math.max(0, r.left - pad), y: Math.max(0, r.top - pad), width: Math.min(innerWidth - Math.max(0, r.left - pad), r.width + pad * 2), height: Math.min(innerHeight - Math.max(0, r.top - pad), r.height + pad * 2) } };
  }, id);

/** One-frame diff of two images (JPEG reference): percent of pixels that differ beyond the colour tolerance. */
const ONE = async ({ a, b, threshold, shift = 0 }) => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const [A, B] = await Promise.all([load(a), load(b)]);
  const w = Math.min(A.width, B.width);
  const h = Math.min(A.height, B.height);
  const px = (img) => { const c = new OffscreenCanvas(w, h); const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0); return g.getImageData(0, 0, w, h).data; };
  const P = px(A);
  const Q = px(B);
  const maxDelta = 35215 * threshold * threshold;
  const yiq = (r, g, b) => [r * 0.29889531 + g * 0.58662247 + b * 0.11448223, r * 0.59597799 - g * 0.2741761 - b * 0.32180189, r * 0.21147017 - g * 0.52261711 + b * 0.31114694];
  // Scroll positions round differently between two browsers: allow the frame to sit a few pixels off.
  const score = (dx, dy) => {
    let bad = 0, mad = 0, n = 0;
    for (let y = Math.max(0, dy); y < Math.min(h, h + dy); y++)
      for (let x = Math.max(0, dx); x < Math.min(w, w + dx); x++) {
        const p = (y * w + x) * 4, q = ((y - dy) * w + (x - dx)) * 4;
        n++;
        mad += (Math.abs(P[p] - Q[q]) + Math.abs(P[p + 1] - Q[q + 1]) + Math.abs(P[p + 2] - Q[q + 2])) / 3;
        if (P[p] === Q[q] && P[p + 1] === Q[q + 1] && P[p + 2] === Q[q + 2]) continue;
        const u = yiq(P[p], P[p + 1], P[p + 2]);
        const v = yiq(Q[q], Q[q + 1], Q[q + 2]);
        if (0.5053 * (u[0] - v[0]) ** 2 + 0.299 * (u[1] - v[1]) ** 2 + 0.1957 * (u[2] - v[2]) ** 2 > maxDelta) bad++;
      }
    return { percent: (100 * bad) / Math.max(1, n), mad: mad / Math.max(1, n) };
  };
  let best = score(0, 0);
  if (shift && best.percent > 0) for (let dy = -shift; dy <= shift; dy++) for (let dx = -shift; dx <= shift; dx++) if (dx || dy) { const r = score(dx, dy); if (r.percent < best.percent) best = { ...r, dx, dy }; }
  return { ...best, sizeDelta: [B.width - A.width, B.height - A.height] };
};
const dataJpeg = (buf) => `data:image/jpeg;base64,${buf.toString("base64")}`;

/** Scroll-linked sections: the clone scrolled to each recorded position must show the original's state there. */
async function compareScroll({ browser, diffPage, tracks, width, refDir, candUrl, height }) {
  return pool(tracks, 3, async (t) => {
    const { ctx, page } = await openClone(browser, candUrl, width, height);
    try {
      const per = [];
      for (const c of t.checks) {
        await page.evaluate((y) => scrollTo(0, y), c.y);
        await page.waitForTimeout(380); // the original was held 220–340ms at each position
        const shot = await page.screenshot({ type: "jpeg", quality: 72, clip: c.view, animations: "allow", caret: "hide", scale: "css", timeout: 4000 }).catch(() => null);
        if (!shot) continue;
        const ref = await readFile(path.join(refDir, c.frame));
        const d = await diffPage.evaluate(ONE, { a: dataJpeg(ref), b: dataJpeg(shot), threshold: 0.16, shift: 2 });
        per.push(+d.percent.toFixed(2));
      }
      const mean = per.reduce((a, b) => a + b, 0) / Math.max(1, per.length);
      const max = Math.max(0, ...per);
      return { section: `scroll "${t.section}"`, matches: per.length > 0 && mean < 1.2 && max < 4, frames: per.length, meanPercent: +mean.toFixed(2), maxPercent: +max.toFixed(2), offsetMs: 0, timing: "by scroll position" };
    } finally {
      await ctx.close().catch(() => {});
    }
  });
}

/** Does the same hover/click on the clone and compares the result with the original's recorded result frame. */
async function compareInteractions({ browser, diffPage, interactions, width, refDir, candUrl, height, folder }) {
  await mkdir(path.join(folder, "interactions"), { recursive: true });
  // Clicks were recorded one after another on one page, each starting from the state the last one left (an accordion
  // closes the open item when another opens): replay them the same way, per section, in recorded order. Hovers leave
  // no state behind; they share a few pages. One page per group instead of one per interaction is also much faster.
  const groups = [];
  const byRoot = new Map();
  for (const it of interactions) {
    if (it.trigger !== "click") continue;
    const k = String(it.rootId);
    if (!byRoot.has(k)) groups.push(byRoot.set(k, []).get(k));
    byRoot.get(k).push(it);
  }
  const hovers = interactions.filter((it) => it.trigger === "hover");
  const lanes = Math.min(4, hovers.length);
  for (let l = 0; l < lanes; l++) groups.push(hovers.filter((_, i) => i % lanes === l));
  const one = async (page, it) => {
    const steps = [{ name: it.trigger, frame: it.frames?.[0], wait: (it.trigger === "hover" ? it.enter?.duration : undefined) ?? 600 }];
    if (it.close?.frames?.[0]) steps.push({ name: "close", frame: it.close.frames[0], wait: 600 });
    if (!steps[0].frame) return null;
    const at = await aimAt(page, it.targetId);
    if (!at) return { trigger: it.trigger, targetId: it.targetId, label: it.label, matches: false, problem: "the element isn't in the clone" };
    await page.waitForTimeout(300);
    const results = [];
    for (const st of steps) {
      const acted = Date.now();
      if (it.trigger === "hover") await page.mouse.move(at.cx, at.cy, { steps: 4 });
      else await page.mouse.click(at.cx, at.cy);
      // The original's frame was taken st.frame.t ms after the action: take the clone's at the same moment.
      const due = Number.isFinite(st.frame.t) ? st.frame.t : Math.min(4000, (st.wait ?? 600) + 550);
      await page.waitForTimeout(Math.max(0, due - (Date.now() - acted)));
      // Frame it exactly as the capture did: the box measured before the hover/click, not after it moved things.
      const ref = await readFile(path.join(refDir, st.frame.file));
      const shot = await page.screenshot({ type: "jpeg", quality: 82, clip: it.clip ? { ...at.clip, width: it.clip.width, height: it.clip.height } : at.clip, animations: "allow", caret: "hide", scale: "css" });
      const d = await diffPage.evaluate(ONE, { a: dataJpeg(ref), b: dataJpeg(shot), threshold: 0.16, shift: 3 });
      results.push({ step: st.name, percent: +d.percent.toFixed(2) });
      if (d.percent >= 2) await writeFile(path.join(folder, "interactions", `${width}-${it.key}-${st.name}-clone.jpg`), shot);
    }
    if (it.trigger === "hover") {
      await page.mouse.move(1, 1);
      await page.waitForTimeout(Math.min(2000, (it.leave?.duration ?? 400) + 250));
    }
    const worst = Math.max(...results.map((r) => r.percent));
    return { trigger: it.trigger, targetId: it.targetId, label: it.label, matches: worst < 2, worstPercent: worst, steps: results };
  };
  const ran = await pool(groups, 4, async (group) => {
    const { ctx, page } = await openClone(browser, candUrl, width, height);
    try {
      const out = [];
      for (const it of group) out.push(await one(page, it).catch((e) => ({ trigger: it.trigger, targetId: it.targetId, label: it.label, matches: false, problem: String(e?.message ?? e).slice(0, 160) })));
      return out;
    } finally {
      await ctx.close().catch(() => {});
    }
  });
  // Back in recorded order.
  const flat = ran.flat().filter(Boolean);
  return interactions.map((it) => flat.find((r) => r.targetId === it.targetId && r.trigger === it.trigger)).filter(Boolean);
}

/** Moves the mouse over each canvas in the clone exactly as during capture and checks it reacts like the original. */
async function comparePointer({ browser, diffPage, tracks, width, refDir, candUrl, height }) {
  const ran = await pool(tracks, 3, async (t) => {
    const { ctx, page } = await openClone(browser, candUrl, width, height);
    try {
      await page.waitForTimeout(3500); // let an island boot the original code
      const box = await page.evaluate((id) => {
        const el = document.querySelector(`[data-doppel-id="${id}"]`);
        if (!el) return null;
        el.scrollIntoView({ block: "center" });
        const b = el.getBoundingClientRect();
        return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth), height: Math.min(b.height, innerHeight - Math.max(0, b.top)) };
      }, t.rootId);
      if (!box) return { section: t.section, matches: false, detail: "canvas not found in the clone" };
      const clip = { ...box, width: t.clip?.width ?? box.width, height: t.clip?.height ?? box.height };
      const shot = () => page.screenshot({ type: "jpeg", quality: 90, clip, animations: "allow", caret: "hide", scale: "css" });
      await page.mouse.move(Math.max(1, box.x - 30), Math.max(1, box.y - 30));
      await page.waitForTimeout(500);
      const idle0 = await shot();
      const spots = [];
      for (const s of t.pointer.spots) {
        await page.mouse.move(box.x + box.width * s.at[0], box.y + box.height * s.at[1], { steps: 6 });
        await page.waitForTimeout(600);
        spots.push(await shot());
      }
      await page.mouse.move(Math.max(1, box.x - 30), Math.max(1, box.y - 30));
      const idle = [idle0];
      for (let i = 0; i < 3; i++) {
        await page.waitForTimeout(600);
        idle.push(await shot());
      }
      // How much the clone's canvas changes with the pointer vs. on its own, and how close each pointer frame is to the original's.
      const dist = async (a, b) => (await diffPage.evaluate(ONE, { a: dataJpeg(a), b: dataJpeg(b), threshold: 0.16 })).mad;
      let idleD = 0;
      for (let i = 1; i < idle.length; i++) idleD += (await dist(idle[i - 1], idle[i])) / (idle.length - 1);
      let ptrD = 0;
      for (let i = 0; i < spots.length; i++) ptrD += (await dist(spots[i], idle[Math.min(i, idle.length - 1)])) / spots.length;
      const reacts = ptrD > idleD * 1.6 + 0.6;
      let toOriginal = 0;
      for (const [i, s] of t.pointer.spots.entries()) toOriginal += (await dist(await readFile(path.join(refDir, s.file)), spots[i])) / t.pointer.spots.length;
      // Still canvases must look the same at each pointer spot; animated ones must at least react like the original does.
      const ref = t.pointer.stats ?? { idle: 0, pointer: 0 };
      const staticCanvas = ref.idle < 0.5;
      const matches = reacts && (staticCanvas ? toOriginal < 6 : toOriginal < Math.max(12, ref.idle * 3));
      return { section: t.section, matches, reacts, detail: `pointer change ${ptrD.toFixed(1)} vs own motion ${idleD.toFixed(1)}; distance to the original's pointer frames ${toOriginal.toFixed(1)}/255 (original: pointer ${ref.pointer}, own motion ${ref.idle})` };
    } finally {
      await ctx.close().catch(() => {});
    }
  });
  return ran;
}

/* ── style differences ──────────────────────────────────────────────────── */

const norm = (k, v) => {
  if (v == null) return null;
  let s = String(v).trim();
  if (k === "font-family") s = s.split(",")[0].replace(/["']/g, "").trim().toLowerCase();
  if (s === "(default)") return null;
  return s;
};
function styleDiff(ref, cand) {
  if (!ref || !cand) return [];
  const out = [];
  for (const k of KEY_STYLES) {
    const a = norm(k, ref.style?.[k]);
    const b = norm(k, cand.style?.[k]);
    if (a === null || b === null || a === b) continue;
    out.push(`${k}: ${ref.style[k]} → clone has ${cand.style[k]}`);
  }
  const names = ["x", "y", "width", "height"];
  ref.box?.forEach((v, i) => {
    const d = Math.round((cand.box[i] - v) * 2) / 2;
    if (Math.abs(d) >= 1) out.push(`${names[i]}: ${v}px → clone has ${cand.box[i]}px (${d > 0 ? "+" : ""}${d})`);
  });
  return out;
}

/* ── the job ────────────────────────────────────────────────────────────── */

/**
 * reference: a capture/blueprint folder, a PNG, or a URL (captured live, logged in).
 * candidate: a URL (e.g. http://localhost:3000), an .html file, or a Next.js project folder (started for you).
 */
export async function compare({ reference, candidate, widths, height = 900, threshold = 0.1, ignore = [], ignoreRegions = [], outDir, auth, path: urlPath = "/", motion = true, checks = {}, cssEquivalence: cssCheck = null, log = () => {} }) {
  // Which checks to run (all by default). The gate re-checks only what a clean-up step can affect.
  const run = { static: true, motion: true, entrances: true, interactions: true, pointer: true, ...checks };
  const timings = {};
  const timed = async (name, fn) => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = +(((timings[name] ?? 0) * 1000 + Date.now() - t) / 1000).toFixed(1);
    }
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  // Reference
  let ref;
  const refIsUrl = /^https?:\/\//i.test(reference);
  if (refIsUrl) ref = { kind: "url", url: reference };
  else {
    const p = path.resolve(reference);
    if (!existsSync(p)) throw new Error(`Reference not found: ${p}`);
    if (statSync(p).isDirectory()) {
      const bd = blueprintDir(p);
      if (!bd) throw new Error(`${p} has no blueprint.json. Capture it with doppel_capture_page (blueprint on) or pass a PNG/URL.`);
      const bp = JSON.parse(await readFile(path.join(bd, "blueprint.json"), "utf8"));
      const layout = existsSync(path.join(bd, "layout.json")) ? JSON.parse(await readFile(path.join(bd, "layout.json"), "utf8")) : null;
      ref = { kind: "blueprint", dir: bd, bp, layout, url: bp.url };
      height = bp.viewportHeight ?? height;
    } else ref = { kind: "png", file: p };
  }
  const useWidths = widths?.length ? widths : ref.kind === "blueprint" ? ref.bp.widths : ref.kind === "png" ? null : DEFAULT_WIDTHS;

  // Candidate
  let cand;
  let stopServer = null;
  if (/^https?:\/\//i.test(candidate)) cand = { url: candidate };
  else {
    const p = path.resolve(candidate);
    if (!existsSync(p)) throw new Error(`Candidate not found: ${p}`);
    if (statSync(p).isDirectory()) {
      if (!existsSync(path.join(p, "package.json"))) throw new Error(`${p} is not a project folder (no package.json).`);
      expectPlayer = existsSync(path.join(p, "public", "doppel", "motion", "timeline.json"));
      const served = await timed("build and start", () => serveProject(p, log));
      stopServer = served.stop;
      cand = { url: new URL(urlPath.replace(/^\//, ""), served.url).href, project: p, build: { mode: served.mode, log: served.buildLog } };
    } else cand = { url: pathToFileURL(p).href };
  }

  const folder = path.resolve(outDir ?? (ref.kind === "blueprint" ? path.join(ref.dir, "compare", stamp) : path.join(process.cwd(), "doppel-captures", "compare", stamp)));
  await mkdir(path.join(folder, "regions"), { recursive: true });

  // Same engine and flags as capture sessions, so identical pages give identical pixels.
  const browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  let refSession = null;
  const results = [];
  let motionResults = null;
  let interactionResults = null;
  let pointerResults = null;
  let cssResult = null;
  try {
    const candCtx = await browser.newContext({ viewport: { width: useWidths?.[0] ?? 1440, height }, deviceScaleFactor: 1 });
    await candCtx.addInitScript("globalThis.__name ??= (fn) => fn; globalThis.__DOPPEL_FREEZE__ = true;");
    const candPage = await candCtx.newPage();
    const diffCtx = await browser.newContext();
    await diffCtx.addInitScript("globalThis.__name ??= (fn) => fn;");
    const diffPage = await diffCtx.newPage();
    await diffPage.setContent("<html><body></body></html>");
    await diffPage.evaluate("globalThis.__name ??= (fn) => fn;");

    if (ref.kind === "url") {
      refSession = await openSession({ url: ref.url, auth, viewport: { width: useWidths[0], height } });
      await gotoPassing(refSession.page, ref.url);
      await refSession.page.waitForTimeout(1500);
    }
    // A pruned stylesheet must render exactly like the full one, or the full one ships (and everything is checked on it).
    if (cssCheck && cand.project) {
      const proof = await timed("css equivalence", () => cssEquivalence(browser, { url: cand.url, widths: useWidths ?? [1440], height, cssPath: cssCheck.path, fullCss: cssCheck.full }));
      cssResult = { equal: proof.equal, differing: proof.differing.slice(0, 12) };
      if (proof.equal) log(`pruned CSS renders exactly like the full CSS at ${(useWidths ?? [1440]).join(", ")}px`);
      else {
        log(`pruned CSS changes ${proof.differing.length}${proof.differing.length > 40 ? "+" : ""} element style(s) (e.g. ${proof.differing[0].width}px ${proof.differing[0].element}: ${proof.differing[0].detail.slice(0, 160)}); shipping the full CSS`);
        await writeFile(path.join(cand.project, "public", cssCheck.path.replace(/^\//, "")), cssCheck.full);
        stopServer?.();
        const served = await timed("build and start", () => serveProject(cand.project, log));
        stopServer = served.stop;
        cand.url = new URL(urlPath.replace(/^\//, ""), served.url).href;
        cand.build = { mode: served.mode, log: served.buildLog };
      }
    }
    await candPage.goto(cand.url, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await candPage.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await playerReady(candPage);

    const list = run.static ? useWidths ?? [null] : [];
    // Recorded motion: its moving areas are checked over time by the motion compare, not in one still frame.
    const timelineFile = ref.kind === "blueprint" ? path.join(ref.dir, "motion", "timeline.json") : null;
    const timeline = timelineFile && existsSync(timelineFile) ? JSON.parse(await readFile(timelineFile, "utf8")) : null;
    const staticStart = Date.now();
    for (const width of list) {
      // reference image
      let refPng;
      let w = width;
      if (ref.kind === "png") {
        refPng = await readFile(ref.file);
        w = refPng.readUInt32BE(16);
      } else if (ref.kind === "blueprint") {
        const s = ref.bp.screens[width];
        if (!s) throw new Error(`The reference has no ${width}px screen (it has ${Object.keys(ref.bp.screens).join(", ")}).`);
        refPng = await readFile(path.join(ref.dir, s.file));
      } else {
        await refSession.page.setViewportSize({ width, height });
        await preparePage(refSession.page);
        const mask = ignore.map((sel) => refSession.page.locator(sel));
        refPng = await refSession.page.screenshot({ fullPage: true, mask, ...SHOT });
      }
      // candidate image
      await candPage.setViewportSize({ width: w, height });
      // The player switches to this width's recording after a resize: wait until it has.
      if (expectPlayer) await candPage.waitForFunction((x) => window.__doppelWidth === x, w, { timeout: 5000 }).catch(() => {});
      await preparePage(candPage);
      const candPng = await candPage.screenshot({ fullPage: true, mask: ignore.map((sel) => candPage.locator(sel)), ...SHOT });

      const moving = timeline && motion ? await movingAreas(diffPage, path.join(ref.dir, "motion"), timeline.byWidth?.[String(w)]) : [];
      const d = await diffPage.evaluate(DIFF, {
        a: `data:image/png;base64,${refPng.toString("base64")}`,
        b: `data:image/png;base64,${candPng.toString("base64")}`,
        threshold,
        cell: 24,
        ignore: [...ignoreRegions.map((r) => [r.x, r.y, r.width, r.height]), ...moving.map((m) => m.box)],
        crops: 8,
      });
      const tag = `${w}`;
      await writeFile(path.join(folder, `reference-${tag}.png`), refPng);
      await writeFile(path.join(folder, `clone-${tag}.png`), candPng);
      await writeFile(path.join(folder, `diff-${tag}.png`), dataUrlToBuffer(d.diffUrl));

      // name the elements behind each region
      const points = d.regions.map((r) => [r.box[0] + r.box[2] / 2, r.box[1] + r.box[3] / 2]);
      const candEls = await candPage.evaluate(ELEMENT_AT, { points, keys: KEY_STYLES });
      const refEls =
        ref.kind === "url" ? await refSession.page.evaluate(ELEMENT_AT, { points, keys: KEY_STYLES }) : ref.kind === "blueprint" && ref.layout ? points.map((pt) => elementFromLayout(ref.layout, w, pt)) : points.map(() => null);
      const regions = [];
      for (const [i, r] of d.regions.entries()) {
        let crop = null;
        if (r.crop) {
          crop = path.join(folder, "regions", `${tag}-r${String(i + 1).padStart(2, "0")}.png`);
          await writeFile(crop, dataUrlToBuffer(r.crop));
        }
        regions.push({
          rank: i + 1,
          box: r.box,
          differingPixels: r.pixels,
          percentOfRegion: r.percentOfRegion,
          crop: crop && path.relative(folder, crop),
          reference: refEls[i],
          clone: candEls[i],
          differences: styleDiff(refEls[i], candEls[i]),
        });
      }
      const pct = (100 * d.mismatched) / d.total;
      results.push({
        width: w,
        verdict: d.exactDiff === 0 ? "identical" : d.mismatched === 0 ? "visually identical (sub-threshold anti-aliasing only)" : "different",
        percentDifferent: +pct.toFixed(4),
        differingPixels: d.mismatched,
        anyChangePixels: d.exactDiff,
        pageHeight: { reference: d.sizes.reference[1], clone: d.sizes.candidate[1], delta: d.sizes.candidate[1] - d.sizes.reference[1] },
        pageWidth: { reference: d.sizes.reference[0], clone: d.sizes.candidate[0] },
        firstDifferentRow: d.firstDiffRow,
        regionCount: d.regionCount,
        movingAreas: moving.length ? moving.map((m) => ({ section: m.section, box: m.box })) : undefined,
        files: { reference: `reference-${tag}.png`, clone: `clone-${tag}.png`, diff: `diff-${tag}.png` },
        regions,
      });
    }

    if (list.length) timings["still frames"] = +((Date.now() - staticStart) / 1000).toFixed(1);
    // Motion: replay the recorded animations in the clone and compare them over time with the original's frames.
    if (motion && ref.kind === "blueprint" && existsSync(path.join(ref.dir, "motion", "timeline.json"))) {
      const timeline = JSON.parse(await readFile(path.join(ref.dir, "motion", "timeline.json"), "utf8"));
      const refDir = path.join(ref.dir, "motion");
      motionResults = [];
      interactionResults = [];
      pointerResults = [];
      if (run.entrances && timeline.entrances?.length && (!useWidths || useWidths.includes(timeline.widths?.[0]))) {
        log(`checking ${timeline.entrances.length} entrance animation(s) from a fresh load…`);
        motionResults.push(...(await timed("entrances", () => compareEntrances({ browser, diffPage, entrances: timeline.entrances, width: timeline.widths?.[0] ?? 1440, refDir, candUrl: cand.url, height, folder, sections: ref.bp?.sections ?? [] }))).map((m) => ({ width: timeline.widths?.[0] ?? 1440, ...m })));
      }
      for (const w of timeline.widths ?? []) {
        if (useWidths && !useWidths.includes(w)) continue;
        const rec = timeline.byWidth[String(w)];
        if (!rec) continue;
        const moving = rec.tracks.filter((t) => t.frames?.length);
        if (run.motion && moving.length) {
          log(`${w}px: comparing ${moving.length} animated section(s) over time…`);
          motionResults.push(...(await timed("motion", () => compareMotion({ browser, diffPage, tracks: moving, width: w, refDir, candUrl: cand.url, height, folder, log }))).map((m) => ({ width: w, ...m })));
        }
        const scrollTracks = rec.tracks.filter((t) => t.kind === "scroll" && t.checks?.length);
        if (run.motion && scrollTracks.length) {
          log(`${w}px: checking ${scrollTracks.length} scroll-linked section(s) position by position…`);
          motionResults.push(...(await timed("scroll-linked", () => compareScroll({ browser, diffPage, tracks: scrollTracks, width: w, refDir, candUrl: cand.url, height }))).map((m) => ({ width: w, ...m })));
        }
        if (run.interactions && rec.interactions?.length) {
          log(`${w}px: replaying ${rec.interactions.length} hover/click interaction(s)…`);
          interactionResults.push(...(await timed("interactions", () => compareInteractions({ browser, diffPage, interactions: rec.interactions, width: w, refDir, candUrl: cand.url, height, folder }))).map((m) => ({ width: w, ...m })));
        }
        const reactive = rec.tracks.filter((t) => t.kind && t.pointer?.spots?.length);
        if (run.pointer && reactive.length) {
          log(`${w}px: checking ${reactive.length} canvas(es) follow the mouse…`);
          pointerResults.push(...(await timed("pointer", () => comparePointer({ browser, diffPage, tracks: reactive, width: w, refDir, candUrl: cand.url, height }))).map((m) => ({ width: w, ...m })));
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await refSession?.close();
    stopServer?.();
  }

  const identical = results.every((r) => r.verdict === "identical");
  const report = {
    reference: ref.kind === "blueprint" ? ref.dir : ref.kind === "png" ? ref.file : ref.url,
    candidate: cand.project ?? cand.url,
    identical,
    visuallyIdentical: results.every((r) => r.verdict !== "different"),
    motionMatches: motionResults?.length ? motionResults.every((m) => m.matches) : null,
    interactionsMatch: interactionResults?.length ? interactionResults.every((m) => m.matches) : null,
    canvasPointerMatches: pointerResults?.length ? pointerResults.every((m) => m.matches) : null,
    seconds: timings,
    results,
    motion: motionResults,
    interactions: interactionResults,
    canvasPointer: pointerResults,
    cssEquivalence: cssResult,
    build: cand.build ?? null,
  };
  report.summary = summarize(report);
  await writeReport(folder, report);
  return { folder, ...report };
}

/** Writes report.json and COMPARE.md (the summary is rebuilt from the results). */
export async function writeReport(folder, report) {
  report.summary = summarize(report);
  await writeFile(path.join(folder, "report.json"), JSON.stringify(report, null, 2));
  await writeFile(path.join(folder, "COMPARE.md"), compareMarkdown(report));
}
/** One line per check, from a compare report (also used after merging a partial re-check into a full one). */
export function summarize(r) {
  return [
      ...r.results.map((x) => `${x.width}px: ${x.verdict === "identical" ? "identical" : `${x.percentDifferent}% different, ${x.regionCount} region(s)${x.pageHeight.delta ? `, page height ${x.pageHeight.delta > 0 ? "+" : ""}${x.pageHeight.delta}px` : ""}`}${x.movingAreas ? ` (${x.movingAreas.length} moving area(s) checked by the motion compare)` : ""}`),
      ...(r.motion ?? []).map((m) => `${m.width}px motion "${m.section}": ${m.matches ? "matches" : "differs"} (avg ${m.meanPercent}% / worst ${m.maxPercent}% of the moving area per frame${m.problem ? `; ${m.problem}` : ""})`),
      ...(r.interactions?.length ? [`interactions: ${r.interactions.filter((m) => m.matches).length}/${r.interactions.length} match${r.interactions.some((m) => !m.matches) ? ` (differ: ${r.interactions.filter((m) => !m.matches).slice(0, 6).map((m) => `${m.width}px ${m.trigger} "${m.label || m.targetId}"`).join(", ")})` : ""}`] : []),
      ...(r.canvasPointer ?? []).map((m) => `${m.width}px canvas "${m.section}" follows the mouse: ${m.matches ? "like the original" : "differently"} (${m.detail})`),
    ];
}


function compareMarkdown(r) {
  const L = [`# Compare: ${r.identical ? "identical ✓" : "not identical yet"}`, "", `Reference: ${r.reference}  `, `Clone: ${r.candidate}`, ""];
  if (r.interactions?.length) {
    L.push("## Hover and click", "", "Each recorded interaction done again on the clone, its result compared with the original's.", "");
    for (const m of r.interactions) L.push(`- ${m.width}px ${m.trigger} “${m.label || m.targetId}”: ${m.matches ? "matches" : `differs${m.problem ? ` (${m.problem})` : ` (${m.worstPercent}% of pixels)`}`}`);
    L.push("");
  }
  if (r.canvasPointer?.length) {
    L.push("## Canvas and the mouse", "");
    for (const m of r.canvasPointer) L.push(`- ${m.width}px ${m.section}: ${m.matches ? "follows the mouse like the original" : "doesn't follow the mouse like the original"} (${m.detail})`);
    L.push("");
  }
  if (r.motion?.length) {
    L.push("## Motion", "", "Each animated section, recorded on the original during capture and replayed in the clone, compared frame by frame after lining the two up in time.", "");
    for (const m of r.motion) {
      L.push(`- **${m.width}px ${m.section}**: ${m.matches ? "matches" : "differs"}. ${m.frames} frames, average ${m.meanPercent}% / worst ${m.maxPercent}% of pixels different, clone offset ${m.offsetMs}ms.${m.worst ? ` Worst frame (original | clone | diff): \`${m.worst}\`` : ""}${m.problem ? ` ${m.problem}` : ""}`);
    }
    L.push("");
  }
  for (const res of r.results) {
    L.push(`## ${res.width}px — ${res.verdict}${res.verdict === "different" ? ` (${res.percentDifferent}%)` : ""}`, "");
    L.push(`Page height: reference ${res.pageHeight.reference}px, clone ${res.pageHeight.clone}px. Files: \`${res.files.reference}\`, \`${res.files.clone}\`, \`${res.files.diff}\` (red = different, yellow = barely different).`, "");
    if (res.firstDifferentRow > 0) L.push(`Everything above y=${res.firstDifferentRow}px matches. Fix from the top down: a height change pushes everything below it.`, "");
    for (const g of res.regions.slice(0, 12)) {
      L.push(`### ${g.rank}. region ${JSON.stringify(g.box)} — ${g.differingPixels} px differ (${g.percentOfRegion}% of the region)`);
      if (g.crop) L.push(`Crop (reference | clone | diff): \`${g.crop}\``);
      if (g.reference) L.push(`- reference: \`${g.reference.sel}\`${g.reference.text ? ` “${g.reference.text}”` : ""} box ${JSON.stringify(g.reference.box)}`);
      if (g.clone) L.push(`- clone: \`${g.clone.sel}\`${g.clone.text ? ` “${g.clone.text}”` : ""} box ${JSON.stringify(g.clone.box)}`);
      for (const d of g.differences) L.push(`  - ${d}`);
      L.push("");
    }
  }
  return L.join("\n");
}
