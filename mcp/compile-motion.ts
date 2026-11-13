/**
 * Compiles recorded motion into plain CSS where that reproduces it exactly, so the clone needs no runtime player for it:
 *  - an entrance (load / scroll-in) or a loop whose changes are only inline-style changes and Web Animations
 *    becomes a class on each element plus an @keyframes with the recorded values and timing
 *  - frame-by-frame samples are simplified to the fewest keyframes that stay within a tiny tolerance of every sample
 * Markup swaps, scrolling and class sequences stay with the player. The compare gate checks the result either way.
 */
import { parseHtmlWithJsdom } from "../lib/node-dom";

type Op = { t: number; op: string; id: string; name?: string; value?: string | null; keyframes?: Record<string, unknown>[]; timing?: Record<string, unknown>; pseudo?: string };
type Snapshot = { html: string; attrs: Record<string, string> };
type Entrance = { kind: "entrance"; trigger: "load" | "visible"; rootId: string; initial: Snapshot; ops: Op[]; end: Snapshot; duration: number; startsAt?: number; fcp?: number };
type Track = { kind?: string; rootId: string; loop: string; loopFrom?: number; duration: number; baseline: Snapshot; ops: Op[] };
type Timeline = { byWidth: Record<string, { tracks: Track[]; interactions?: unknown[] }>; entrances?: Entrance[]; widths: number[] };

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28)
    .replace(/-$/, "");

/** "opacity: 0.5; transform: translateY(3px)" → { opacity: "0.5", transform: "translateY(3px)" }. null if it can't be split safely. */
function parseStyle(style: string | null | undefined): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (!style) return out;
  let depth = 0;
  let cur = "";
  const parts: string[] = [];
  for (const c of style) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === ";" && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  for (const p of parts) {
    if (!p.trim()) continue;
    const i = p.indexOf(":");
    if (i < 0) return null;
    out[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
  }
  return out;
}

/** Numbers in a value, and the template around them ("translateY(#px)"). */
const shape = (v: string) => ({ tpl: v.replace(/-?\d*\.?\d+(e-?\d+)?/gi, "#"), nums: (v.match(/-?\d*\.?\d+(e-?\d+)?/gi) ?? []).map(Number) });

/** Ramer–Douglas–Peucker over (time, values…): the fewest samples whose straight lines stay within `tol` of every sample. */
function simplify(points: { t: number; v: number[] }[], tol: number): number[] {
  const keep = new Set([0, points.length - 1]);
  const rec = (a: number, b: number) => {
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const k = (points[i].t - points[a].t) / Math.max(1e-9, points[b].t - points[a].t);
      let err = 0;
      points[i].v.forEach((x, j) => (err = Math.max(err, Math.abs(x - (points[a].v[j] + (points[b].v[j] - points[a].v[j]) * k)))));
      if (err > worst) {
        worst = err;
        at = i;
      }
    }
    if (worst > tol && at > 0) {
      keep.add(at);
      rec(a, at);
      rec(at, b);
    }
  };
  if (points.length > 2) rec(0, points.length - 1);
  return [...keep].sort((x, y) => x - y);
}

const fmtNum = (n: number) => String(Math.round(n * 1000) / 1000);
const ms = (n: number) => `${Math.max(0, Math.round(n))}ms`;

/**
 * Builds keyframes for one element from its inline-style samples. `start` is the element's style before the first
 * change. Returns null when the values can't be interpolated faithfully (templates change mid-way, non-numeric jumps).
 */
function keyframesFor(start: Record<string, string>, samples: { t: number; style: Record<string, string> }[], cycle?: number): { t0: number; t1: number; frames: { offset: number; decl: Record<string, string> }[] } | null {
  const props = [...new Set(samples.flatMap((s) => Object.keys(s.style)).concat(Object.keys(start)))].filter((p) => samples.some((s) => s.style[p] !== undefined && s.style[p] !== start[p]));
  if (!props.length) return null;
  const t0 = samples[0].t;
  const t1 = samples.at(-1)!.t;
  // Value of each prop at each sample (carry forward).
  const rows: { t: number; decl: Record<string, string> }[] = [{ t: t0, decl: Object.fromEntries(props.map((p) => [p, start[p] ?? ""])) }];
  let cur = { ...rows[0].decl };
  for (const s of samples) {
    // A recorded change happens at an instant and holds until the next one: keep the old value right up to it.
    if (s.t > rows.at(-1)!.t + 1) rows.push({ t: s.t - 0.5, decl: cur });
    cur = { ...cur };
    for (const p of props) if (s.style[p] !== undefined) cur[p] = s.style[p];
    rows.push({ t: s.t, decl: cur });
  }
  if (cycle) {
    // A loop holds its last value until the cycle ends, then starts over from the first.
    rows.push({ t: t0 + cycle - 0.5, decl: cur });
    rows.push({ t: t0 + cycle, decl: rows[0].decl });
  }
  // Numeric vectors for simplification; any template change means "keep every sample" for that prop.
  const tplOk = props.every((p) => new Set(rows.map((r) => shape(r.decl[p] || "0").tpl)).size === 1);
  let idx = rows.map((_, i) => i);
  if (tplOk) {
    const pts = rows.map((r) => ({ t: r.t, v: props.flatMap((p) => shape(r.decl[p] || "0").nums) }));
    const span = Math.max(1e-9, ...pts[0].v.map((_, j) => Math.max(...pts.map((p) => p.v[j])) - Math.min(...pts.map((p) => p.v[j]))));
    idx = simplify(pts, span * 0.004);
  } else if (rows.length > 120) return null;
  const dur = Math.max(1, cycle ?? t1 - t0);
  return { t0, t1, frames: idx.map((i) => ({ offset: Math.min(1, Math.max(0, (rows[i].t - t0) / dur)), decl: rows[i].decl })) };
}

function cssKeyframes(name: string, frames: { offset: number; decl: Record<string, string> }[]) {
  const body = frames.map((f) => `  ${fmtNum(f.offset * 100)}% { ${Object.entries(f.decl).filter(([, v]) => v !== "").map(([k, v]) => `${k}: ${v};`).join(" ")} }`).join("\n");
  return `@keyframes ${name} {\n${body}\n}`;
}

function waapiKeyframes(name: string, kfs: Record<string, unknown>[]) {
  const n = kfs.length;
  const body = kfs
    .map((k, i) => {
      const offset = typeof k.offset === "number" ? k.offset : n === 1 ? 1 : i / (n - 1);
      const decl = Object.entries(k)
        .filter(([p]) => !["offset", "easing", "composite", "computedOffset"].includes(p))
        .map(([p, v]) => `${p.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${v};`)
        .join(" ");
      const ease = k.easing && k.easing !== "linear" ? ` animation-timing-function: ${k.easing};` : "";
      return `  ${fmtNum(offset * 100)}% { ${decl}${ease} }`;
    })
    .join("\n");
  return `@keyframes ${name} {\n${body}\n}`;
}

export type MotionCompile = { html: string; css: string; timeline: Timeline; compiled: { kind: string; element: string; className: string }[] };

/** Compiles what it can; returns new HTML (classes added), the CSS, and the timeline without the compiled parts. */
export function compileMotion(html: string, timeline: Timeline): MotionCompile {
  const doc = parseHtmlWithJsdom(html);
  const used = new Set<string>();
  const css: string[] = [];
  const compiled: MotionCompile["compiled"] = [];
  const nameFor = (el: Element, prefix: string) => {
    const label = slug(el.getAttribute("aria-label") || (el.textContent || "").trim().split(/\s+/).slice(0, 4).join(" ") || el.id || el.tagName);
    let n = `${prefix}-${label || "el"}`;
    for (let i = 2; used.has(n); i++) n = `${prefix}-${label}-${i}`;
    used.add(n);
    return n;
  };
  const styleOnly = (ops: Op[]) => ops.length > 0 && ops.every((o) => (o.op === "attr" && o.name === "style") || o.op === "anim");

  /** Compiles a set of ops on elements that exist in `doc`. Returns false (and changes nothing) if any part can't be compiled. */
  const compileOps = (ops: Op[], prefix: string, opts: { delayBase: number; infinite?: { period: number; from: number } }): boolean => {
    const plan: { el: Element; cls: string; rules: string[] }[] = [];
    const byEl = new Map<string, Op[]>();
    for (const o of ops) byEl.set(o.id, [...(byEl.get(o.id) ?? []), o]);
    for (const [id, list] of byEl) {
      const el = doc.querySelector(`[data-doppel-id="${id}"]`);
      if (!el) return false;
      const cls = nameFor(el, prefix);
      const anims: string[] = [];
      const rules: string[] = [];
      const styleOps = list.filter((o) => o.op === "attr");
      if (styleOps.length) {
        const start = parseStyle(el.getAttribute("style"));
        const samples = styleOps.map((o) => ({ t: o.t, style: parseStyle(o.value ?? "") }));
        if (!start || samples.some((s) => !s.style)) return false;
        const kf = keyframesFor(start, samples as { t: number; style: Record<string, string> }[], opts.infinite?.period);
        if (kf) {
          const name = `${cls}-style`;
          rules.push(cssKeyframes(name, kf.frames));
          if (opts.infinite) {
            // One cycle = the loop: keyframes are already relative to the first change in it.
            anims.push(`${name} ${ms(opts.infinite.period)} linear ${ms(kf.t0 - opts.delayBase)} infinite both`);
          } else anims.push(`${name} ${ms(kf.t1 - kf.t0)} linear ${ms(kf.t0 - opts.delayBase)} both`);
        }
      }
      for (const [i, a] of list.filter((o) => o.op === "anim").entries()) {
        if (a.pseudo || !a.keyframes?.length) return false;
        const t = a.timing ?? {};
        const name = `${cls}-a${i + 1}`;
        rules.push(waapiKeyframes(name, a.keyframes));
        const iter = t.iterations === "Infinity" ? "infinite" : String(t.iterations ?? 1);
        anims.push(`${name} ${ms(Number(t.duration) || 0)} ${t.easing ?? "linear"} ${ms((Number(t.delay) || 0) + a.t - opts.delayBase)} ${iter} ${t.direction ?? "normal"} ${t.fill === "none" || t.fill === "auto" ? "none" : "both"}`);
      }
      if (!anims.length) continue;
      rules.push(`.${cls} { animation: ${anims.join(", ")}; }`);
      plan.push({ el, cls, rules });
    }
    for (const p of plan) {
      p.el.classList.add(p.cls);
      css.push(...p.rules);
      compiled.push({ kind: prefix, element: p.el.tagName.toLowerCase(), className: p.cls });
    }
    return plan.length > 0;
  };

  // Load entrances: the clone's HTML already holds each section's initial markup, so every element is present.
  const keepEntrances: Entrance[] = [];
  for (const e of timeline.entrances ?? []) {
    // A CSS animation starts when the page first renders, so delays count from the original's first paint:
    // an op at e.startsAt + t (ms after navigation) starts (startsAt + t) - fcp after it.
    const delayBase = e.startsAt != null && e.fcp != null ? e.fcp - e.startsAt : 0;
    if (e.trigger === "load" && styleOnly(e.ops) && compileOps(e.ops, "enter", { delayBase })) continue;
    keepEntrances.push(e);
  }

  // Style-only loops, per width: compiled only when every width agrees (CSS can't switch keyframes per window size here).
  const widths = Object.keys(timeline.byWidth);
  const first = timeline.byWidth[widths[0]];
  const compiledRoots = new Set<string>();
  for (const tr of first?.tracks ?? []) {
    if (tr.kind || tr.loop !== "seamless" || !styleOnly(tr.ops)) continue;
    const sameEverywhere = widths.every((w) => {
      const o = timeline.byWidth[w].tracks.find((x) => x.rootId === tr.rootId && !x.kind);
      return o && JSON.stringify(o.ops.map((x) => [x.id, x.value])) === JSON.stringify(tr.ops.map((x) => [x.id, x.value]));
    });
    if (!sameEverywhere) continue;
    const cycle = tr.ops.filter((o) => o.t >= (tr.loopFrom ?? 0));
    if (compileOps(cycle, "loop", { delayBase: 0, infinite: { period: tr.duration - (tr.loopFrom ?? 0), from: tr.loopFrom ?? 0 } })) compiledRoots.add(tr.rootId);
  }

  const out: Timeline = {
    ...timeline,
    entrances: keepEntrances,
    byWidth: Object.fromEntries(Object.entries(timeline.byWidth).map(([w, rec]) => [w, { ...rec, tracks: rec.tracks.filter((t) => t.kind || !compiledRoots.has(t.rootId)) }])),
  };
  return {
    html: compiled.length ? `<!DOCTYPE html>\n${doc.documentElement.outerHTML}` : html,
    css: css.length ? `\n/* ── Motion compiled by Doppel from the original's recorded timing ── */\n${css.join("\n")}\n` : "",
    timeline: out,
    compiled,
  };
}
