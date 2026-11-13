"use client";

/**
 * Plays back what Doppel recorded on the original page (public/doppel/motion/timeline.json), at the recording made
 * closest to the current window width:
 *  - entrances: what each section does on load and as it scrolls into view (the HTML starts in its initial state)
 *  - section timelines: the exact DOM changes, inner scrolling and Web Animations the site's scripts made, at the
 *    same times, looping where the original loops; each starts when its section scrolls into view
 *  - hover and click interactions: the same changes when you hover or click the same element
 *  - canvases: the original's own drawing code running live in a cropped frame ("island"), or a recording of it
 * Add ?doppel-freeze to the URL (or set window.__DOPPEL_FREEZE__) to show the static capture, e.g. for screenshots.
 */
import { useEffect } from "react";

type Op =
  | { t: number; op: "attr"; id: string; name: string; value: string | null }
  | { t: number; op: "scroll"; id: string; x: number; y: number }
  | { t: number; op: "media"; id: string; action: "play" | "pause" | "seek"; time: number }
  | { t: number; op: "html"; id: string; html: string }
  | { t: number; op: "anim"; id: string; keyframes: Keyframe[]; timing: Record<string, unknown>; pseudo?: string; rate?: number };
type Snapshot = { html: string; attrs: Record<string, string>; scroll?: { id: string; x: number; y: number }[] };
type Track = { kind?: undefined; rootId: string; duration: number; loopFrom?: number; loop: "seamless" | "reset" | "once"; baseline: Snapshot; ops: Op[] };
type Island = { src: string; x: number; y: number; sy: number; frameWidth: number; frameHeight: number };
type MediaTrack = { kind: "video" | "image" | "island"; rootId: string; src: string; poster?: string; width: number; height: number; island?: Island };
type ScrollTrack = { kind: "scroll"; rootId: string; states: { y: number; state: Snapshot }[] };
type LayoutTrack = { kind: "layout"; rootId: string; state: Snapshot };
type Interaction =
  | { trigger: "hover"; targetId: string; rootId: string; enter: { ops: Op[] }; leave: { ops: Op[] } }
  | { trigger: "click"; targetId: string; rootId: string; ops: Op[]; after: Snapshot; close?: { ops: Op[]; after: Snapshot } };
type Recording = { tracks: Array<Track | MediaTrack | ScrollTrack | LayoutTrack>; interactions?: Interaction[] };
type Entrance = { kind: "entrance"; trigger: "load" | "visible"; rootId: string; initial: Snapshot; before?: Snapshot; ops: Op[]; end: Snapshot; startsAt?: number };
type Timeline = { version: 2; widths: number[]; byWidth: Record<string, Recording>; entrances?: Entrance[] };

const ATTR = "data-doppel-id";
/** When each recording started playing (performance.now()), so a check can measure timing from the true start. */
const stamp = (key: string) => {
  const w = window as unknown as { __doppelStarts?: Record<string, number> };
  (w.__doppelStarts ??= {})[key] ??= performance.now();
};
let media: MediaTrack[] = [];
let frozen = false;
/** Sections still playing their entrance: their looping motion waits for this. */
const gates = new Map<string, Promise<void>>();

const byId = (scope: Element, rootId: string, id: string): Element | null =>
  id === rootId ? scope : scope.querySelector(`[${ATTR}="${id}"]`);
const rootOf = (id: string) => document.querySelector<HTMLElement>(`[${ATTR}="${id}"]`);
const fix = (v: unknown) => (v === "Infinity" ? Infinity : v);

function applyOp(root: Element, rootId: string, op: Op, anims: Animation[]) {
  const el = byId(root, rootId, op.id);
  if (!el) return;
  if (op.op === "attr") {
    if (op.value === null) el.removeAttribute(op.name);
    else el.setAttribute(op.name, op.value);
  } else if (op.op === "html") {
    el.innerHTML = op.html;
    swapWithin(el);
  } else if (op.op === "scroll") {
    el.scrollTo({ left: op.x, top: op.y, behavior: "instant" as ScrollBehavior });
  } else if (op.op === "media") {
    const m = el as HTMLMediaElement;
    if (Math.abs(m.currentTime - op.time) > 0.25) m.currentTime = op.time;
    if (op.action === "play") void m.play().catch(() => {});
    else if (op.action === "pause") m.pause();
  } else {
    const t = op.timing;
    const a = el.animate(op.keyframes, { ...t, duration: fix(t.duration), iterations: fix(t.iterations), pseudoElement: op.pseudo } as KeyframeAnimationOptions);
    if (op.rate) a.playbackRate = op.rate;
    if (op.t < 0) a.currentTime = -op.t;
    anims.push(a);
  }
}

function setSnapshot(root: HTMLElement, snap: Snapshot, rootId: string) {
  root.innerHTML = snap.html;
  for (const a of [...root.attributes]) if (a.name !== ATTR && !(a.name in snap.attrs)) root.removeAttribute(a.name);
  for (const [k, v] of Object.entries(snap.attrs)) if (root.getAttribute(k) !== v) root.setAttribute(k, v);
  swapWithin(root);
  for (const sc of snap.scroll ?? []) byId(root, rootId, sc.id)?.scrollTo({ left: sc.x, top: sc.y, behavior: "instant" as ScrollBehavior });
  // Let the browser compute styles for the new elements now, so a class change right after transitions like the original.
  void root.offsetHeight;
}

/** Same elements, only attributes differ: update them in place (CSS transitions play) instead of replacing markup. */
function syncAttributes(root: HTMLElement, snap: Snapshot, rootId: string, withStyle = false): boolean {
  const tpl = document.createElement("template");
  tpl.innerHTML = snap.html;
  const want = [...tpl.content.querySelectorAll(`[${ATTR}]`)];
  const have = new Map([...root.querySelectorAll(`[${ATTR}]`)].map((el) => [el.getAttribute(ATTR)!, el]));
  if (want.length !== have.size || want.some((w) => have.get(w.getAttribute(ATTR)!)?.tagName !== w.tagName)) return false;
  const skip = withStyle ? ["src", "srcset", "href", "poster"] : ["style", "src", "srcset", "href", "poster"];
  for (const w of want) {
    const el = have.get(w.getAttribute(ATTR)!)!;
    for (const a of [...el.attributes]) if (!w.hasAttribute(a.name) && !skip.includes(a.name)) el.removeAttribute(a.name);
    for (const a of [...w.attributes]) if (!skip.includes(a.name) && el.getAttribute(a.name) !== a.value) el.setAttribute(a.name, a.value);
    // Text that changed in place (counters, labels) without any element being added or removed.
    if (!w.children.length && el.children.length === 0 && el.textContent !== w.textContent) el.textContent = w.textContent;
  }
  for (const [k, v] of Object.entries(snap.attrs)) if (root.getAttribute(k) !== v) root.setAttribute(k, v);
  void rootId;
  return true;
}

/** Markup with media URLs and inline geometry left out: what decides whether two states really differ. */
const shapeOf = (html: string) => html.replace(/\s(src|srcset|href|poster|style|d|transform|width|height)="[^"]*"/g, "");

/**
 * Settles a section on the exact state the original ended in, without cutting CSS transitions short: waits for them to
 * land, then only rewrites the markup if it still differs in structure, classes or attributes.
 */
function settle(root: HTMLElement, snap: Snapshot, rootId: string, done?: () => void) {
  const ms = Math.min(4000, Math.max(...[...root.querySelectorAll<HTMLElement>("*")].slice(0, 400).map((el) => longestTransition(el)), longestTransition(root)) + 50);
  window.setTimeout(() => {
    // Inline styles count: an accordion's height, a panel's transform, are part of the state the original ended in.
    if (shapeOf(root.innerHTML) !== shapeOf(snap.html) || root.innerHTML !== snap.html) {
      if (!syncAttributes(root, snap, rootId, true)) setSnapshot(root, snap, rootId);
    }
    else for (const [k, v] of Object.entries(snap.attrs)) if (root.getAttribute(k) !== v) root.setAttribute(k, v);
    done?.();
  }, ms);
}
function longestTransition(el: HTMLElement): number {
  const cs = getComputedStyle(el);
  const longest = (dur: string, delay: string) => {
    const d = dur.split(",").map((x) => parseFloat(x) * (x.trim().endsWith("ms") ? 1 : 1000));
    const l = delay.split(",").map((x) => parseFloat(x) * (x.trim().endsWith("ms") ? 1 : 1000));
    return Math.max(0, ...d.map((v, i) => (v || 0) + (l[i % l.length] || 0)));
  };
  return Math.max(longest(cs.transitionDuration, cs.transitionDelay), cs.animationIterationCount === "infinite" ? 0 : longest(cs.animationDuration, cs.animationDelay));
}

/**
 * Runs ops at their recorded times; returns a cancel function. With `clockStart` (ms after navigation start, the
 * original's clock), op times count from that moment instead of from now, so load effects keep the original's timing
 * even though this script started later than the page.
 */
function runOps(root: HTMLElement, rootId: string, ops: Op[], done?: () => void, clockStart?: number): () => void {
  const anims: Animation[] = [];
  const timers = new Set<number>();
  const groups = new Map<number, Op[]>();
  for (const op of ops) groups.set(Math.max(0, op.t), [...(groups.get(Math.max(0, op.t)) ?? []), op]);
  const origin = clockStart ?? performance.now();
  let last = 0;
  for (const [t, list] of groups) {
    last = Math.max(last, t);
    const id = window.setTimeout(() => {
      timers.delete(id);
      list.forEach((op) => applyOp(root, rootId, op, anims));
    }, Math.max(0, origin + t - performance.now()));
    timers.add(id);
  }
  if (done) {
    const id = window.setTimeout(done, Math.max(0, origin + last - performance.now()) + 16);
    timers.add(id);
  }
  return () => timers.forEach((id) => clearTimeout(id));
}

/** Puts recorded canvases back after markup is reset or rewritten. */
function swapWithin(scope: Element) {
  for (const m of media) if (scope.querySelector(`canvas[${ATTR}="${m.rootId}"]`)) swapCanvas(m);
}

function play(track: Track): () => void {
  const root = rootOf(track.rootId);
  if (!root) return () => {};
  const anims: Animation[] = [];
  let raf = 0;
  let start = 0;
  let next = 0;
  // Each loop restarts from the recorded start state, then jumps to where the cycle begins (loopFrom), so every state
  // lasts exactly as long as on the original.
  const reset = (at = 0) => {
    anims.splice(0).forEach((a) => a.cancel());
    setSnapshot(root, track.baseline, track.rootId);
    next = 0;
    start = performance.now() - at;
  };
  const tick = (now: number) => {
    const t = now - start;
    while (next < track.ops.length && track.ops[next].t <= t) applyOp(root, track.rootId, track.ops[next++], anims);
    if (track.loop !== "once" && t >= track.duration) reset(track.loop === "seamless" ? (track.loopFrom ?? 0) : 0);
    raf = requestAnimationFrame(tick);
  };
  let started = false;
  const io = new IntersectionObserver(
    (entries) => {
      if (started || !entries.some((e) => e.isIntersecting)) return;
      started = true;
      reset();
      stamp(`loop:${track.rootId}`);
      raf = requestAnimationFrame(tick);
    },
    { threshold: 0.15 },
  );
  io.observe(root);
  return () => {
    io.disconnect();
    cancelAnimationFrame(raf);
    anims.forEach((a) => a.cancel());
  };
}

/** A section whose state follows the scroll position: show the recorded state for wherever the visitor is. */
function playScroll(track: ScrollTrack): () => void {
  const root = rootOf(track.rootId);
  if (!root || !track.states.length) return () => {};
  let current = -1;
  let raf = 0;
  const apply = () => {
    raf = 0;
    const y = scrollY;
    let i = 0;
    for (let k = 0; k < track.states.length; k++) if (track.states[k].y <= y + 1) i = k;
    if (i === current) return;
    current = i;
    const snap = track.states[i].state;
    // Same elements: update in place (transitions play, nothing flickers); otherwise swap the markup.
    if (!syncAttributes(root, snap, track.rootId, true)) setSnapshot(root, snap, track.rootId);
  };
  const onScroll = () => {
    if (!raf) raf = requestAnimationFrame(apply);
  };
  apply();
  addEventListener("scroll", onScroll, { passive: true });
  return () => {
    removeEventListener("scroll", onScroll);
    cancelAnimationFrame(raf);
  };
}

/** A canvas becomes the original's code running live (island), its recording (video) or a picture, same place and size. */
function swapCanvas(track: MediaTrack): () => void {
  const el = document.querySelector<HTMLElement>(`canvas[${ATTR}="${track.rootId}"]`);
  if (!el) return () => {};
  const size = (node: HTMLElement) => {
    for (const a of [...el.attributes]) if (!["width", "height"].includes(a.name)) node.setAttribute(a.name, a.value);
    // A canvas sized by script (inline px, written for the width the markup was captured at) takes this width's
    // recorded size; one sized by CSS keeps its CSS.
    const px = (v: string) => /^\d+(\.\d+)?px$/.test(v.trim());
    node.style.width = !node.style.width || px(node.style.width) ? `${track.width}px` : node.style.width;
    node.style.height = !node.style.height || px(node.style.height) ? `${track.height}px` : node.style.height;
    node.style.display = node.style.display || "block";
  };
  const asMedia = (kind: "video" | "image", src: string) => {
    const node = document.createElement(kind === "video" ? "video" : "img") as HTMLVideoElement & HTMLImageElement;
    size(node);
    node.src = src;
    if (kind === "video") {
      Object.assign(node, { muted: true, loop: true, autoplay: !frozen, playsInline: true, preload: "auto" });
      node.setAttribute("aria-hidden", "true");
    } else node.alt = "";
    return node;
  };
  let node: HTMLElement;
  if (track.kind === "island" && track.island && !frozen) {
    const i = track.island;
    const wrap = document.createElement("div");
    size(wrap);
    wrap.style.position = wrap.style.position || "relative";
    wrap.style.overflow = "hidden";
    const frame = document.createElement("iframe");
    frame.src = `${i.src}#sy=${i.sy}`;
    frame.title = "";
    frame.setAttribute("scrolling", "no");
    frame.style.cssText = `position:absolute;left:${-i.x}px;top:${-(i.y - i.sy)}px;width:${i.frameWidth}px;height:${i.frameHeight}px;border:0;background:transparent`;
    wrap.append(frame);
    node = wrap;
    // If the original code doesn't come up here, fall back to the recording.
    window.setTimeout(() => {
      try {
        if (frame.contentDocument?.querySelector("canvas")) return;
      } catch {
        return;
      }
      if (wrap.isConnected) wrap.replaceWith(asMedia(track.src.endsWith(".mp4") ? "video" : "image", track.src));
    }, 8000);
  } else if (frozen) {
    node = asMedia("image", track.poster ?? track.src);
  } else {
    node = asMedia(track.kind === "video" ? "video" : "image", track.src);
  }
  el.replaceWith(node);
  if (node instanceof HTMLVideoElement && !frozen) void node.play().catch(() => {});
  return () => node.replaceWith(el);
}

/** Hover and click, through delegated listeners so they survive markup being reset. */
function wire(interactions: Interaction[]): () => void {
  const hovers = new Map<string, Extract<Interaction, { trigger: "hover" }>>();
  const clicks = new Map<string, Extract<Interaction, { trigger: "click" }>>();
  for (const it of interactions) (it.trigger === "hover" ? hovers : clicks).set(it.targetId, it as never);
  const open = new Set<string>();
  const running = new Map<string, () => void>();
  const hit = <T,>(node: EventTarget | null, map: Map<string, T>): [Element, T] | null => {
    for (let n = node as Element | null; n && n.nodeType === 1; n = n.parentElement) {
      const id = n.getAttribute(ATTR);
      if (id && map.has(id)) return [n, map.get(id)!];
    }
    return null;
  };
  const run = (key: string, rootId: string, ops: Op[], done?: () => void) => {
    const root = rootOf(rootId);
    if (!root) return;
    running.get(key)?.();
    running.set(key, runOps(root, rootId, ops, done));
  };
  const over = (e: MouseEvent) => {
    const h = hit(e.target, hovers);
    if (!h || (e.relatedTarget instanceof Node && h[0].contains(e.relatedTarget))) return;
    run(`h${h[1].targetId}`, h[1].rootId, h[1].enter.ops);
  };
  const out = (e: MouseEvent) => {
    const h = hit(e.target, hovers);
    if (!h || (e.relatedTarget instanceof Node && h[0].contains(e.relatedTarget))) return;
    run(`h${h[1].targetId}`, h[1].rootId, h[1].leave.ops);
  };
  const click = (e: MouseEvent) => {
    const h = hit(e.target, clicks);
    if (!h) return;
    const it = h[1];
    e.preventDefault();
    const closing = !!it.close && open.has(it.targetId);
    const step = closing ? it.close! : it;
    if (it.close) {
      if (closing) open.delete(it.targetId);
      else open.add(it.targetId);
    }
    // Play the recorded change, then settle on the exact state the original ended in.
    run(`c${it.targetId}`, it.rootId, step.ops, () => {
      const root = rootOf(it.rootId);
      if (root) settle(root, step.after, it.rootId);
    });
  };
  document.addEventListener("mouseover", over);
  document.addEventListener("mouseout", out);
  document.addEventListener("click", click, true);
  return () => {
    document.removeEventListener("mouseover", over);
    document.removeEventListener("mouseout", out);
    document.removeEventListener("click", click, true);
    running.forEach((cancel) => cancel());
  };
}

/**
 * Entrances, once per page load: what each section does right after load, then what plays when it scrolls into view,
 * then the exact finished state the original settled on. The clone's HTML already starts in the initial state.
 */
function runEntrances(entrances: Entrance[]): () => void {
  const cancels: Array<() => void> = [];
  const byRoot = new Map<string, { load?: Entrance; visible?: Entrance }>();
  for (const e of entrances) byRoot.set(e.rootId, { ...byRoot.get(e.rootId), [e.trigger]: e });
  for (const [id, { load, visible }] of byRoot) {
    const root = rootOf(id);
    if (!root) continue;
    const final = (visible ?? load)!.end;
    if (frozen) {
      setSnapshot(root, final, id);
      continue;
    }
    gates.set(
      id,
      new Promise<void>((resolve) => {
        const finish = (snap: Snapshot) => settle(root, snap, id, resolve);
        const reveal = () => {
          if (!visible) return finish(final);
          const io = new IntersectionObserver(
            (es) => {
              if (!es.some((e) => e.isIntersecting)) return;
              io.disconnect();
              setSnapshot(root, visible.before ?? visible.initial, id);
              stamp(`reveal:${id}`);
              cancels.push(runOps(root, id, visible.ops, () => finish(visible.end)));
            },
            { threshold: 0.1 },
          );
          io.observe(root);
          cancels.push(() => io.disconnect());
        };
        if (load) {
          stamp(`load:${id}`);
          cancels.push(runOps(root, id, load.ops, () => settle(root, load.end, id, reveal), load.startsAt));
        } else reveal();
      }),
    );
  }
  return () => cancels.forEach((c) => c());
}

function start(rec: Recording): () => void {
  media = rec.tracks.filter((t): t is MediaTrack => t.kind === "video" || t.kind === "image" || t.kind === "island");
  const stops = [...media.map(swapCanvas)];
  // Sections a script lays out per window size: this width's arrangement first (loops and scroll states build on it).
  for (const t of rec.tracks) {
    if (t.kind !== "layout") continue;
    const root = rootOf(t.rootId);
    if (root) setSnapshot(root, t.state, t.rootId);
  }
  // Scroll-linked sections follow the scroll position whether frozen or not (frozen pages sit at the top).
  stops.push(...rec.tracks.filter((t): t is ScrollTrack => t.kind === "scroll").map(playScroll));
  // Every recorded section shows its starting state for this width right away (scripts often position things for the
  // window size; the static capture holds the main width's values). Playback starts when it scrolls into view.
  for (const t of rec.tracks) {
    if (t.kind || (!frozen && gates.has(t.rootId))) continue;
    const root = rootOf(t.rootId);
    if (root) setSnapshot(root, t.baseline, t.rootId);
  }
  if (!frozen) {
    let stopped = false;
    for (const t of rec.tracks.filter((x): x is Track => !x.kind)) {
      const gate = gates.get(t.rootId);
      if (!gate) stops.push(play(t));
      // After the entrance: the section's own loop, from its recorded start.
      else void gate.then(() => !stopped && stops.push(play(t)));
    }
    stops.push(() => (stopped = true));
    if (rec.interactions?.length) stops.push(wire(rec.interactions));
  }
  return () => stops.forEach((s) => s());
}

/** Repeated markup is stored once in `strings` and referred to as { h: n }: put it back. */
function resolveStrings(raw: { strings?: string[] }): unknown {
  const table = raw.strings ?? [];
  const walk = (o: unknown): unknown => {
    if (Array.isArray(o)) return o.map(walk);
    if (!o || typeof o !== "object") return o;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "h" && typeof v === "number") out.html = table[v];
      else if (k !== "strings") out[k] = walk(v);
    }
    return out;
  };
  return walk(raw);
}

export function DoppelMotion() {
  useEffect(() => {
    const w = window as unknown as { __DOPPEL_FREEZE__?: boolean };
    frozen = !!w.__DOPPEL_FREEZE__ || new URLSearchParams(location.search).has("doppel-freeze");
    let stop: (() => void) | null = null;
    let active = -1;
    let timeline: Timeline | null = null;
    let cancelled = false;
    let stopEntrances: (() => void) | null = null;
    // The recording made at the width closest to this window's.
    const pick = () => (timeline ? timeline.widths.reduce((b, x) => (Math.abs(x - innerWidth) < Math.abs(b - innerWidth) ? x : b), timeline.widths[0]) : -1);
    const apply = () => {
      const w = pick();
      if (!timeline || w === active) return;
      stop?.();
      active = w;
      stop = start(timeline.byWidth[String(w)] ?? { tracks: [] });
      (window as unknown as { __doppelWidth?: number }).__doppelWidth = w;
    };
    let t = 0;
    const onResize = () => {
      clearTimeout(t);
      t = window.setTimeout(apply, 200);
    };
    fetch("/doppel/motion/timeline.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((raw: (Timeline & { strings?: string[] }) | null) => {
        if (cancelled || !raw?.widths?.length) {
          (window as unknown as { __doppelReady?: boolean }).__doppelReady = true;
          return;
        }
        const tl = resolveStrings(raw) as Timeline;
        timeline = tl;
        if (tl.entrances?.length) stopEntrances = runEntrances(tl.entrances);
        apply();
        addEventListener("resize", onResize);
        // Every starting state is applied: anything waiting for the page to be "as captured" can go now.
        (window as unknown as { __doppelReady?: boolean }).__doppelReady = true;
      })
      .catch(() => {
        (window as unknown as { __doppelReady?: boolean }).__doppelReady = true;
      });
    return () => {
      cancelled = true;
      removeEventListener("resize", onResize);
      stopEntrances?.();
      gates.clear();
      stop?.();
    };
  }, []);
  return null;
}
