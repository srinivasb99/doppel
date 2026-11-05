// The in-page motion recorder (installed with addInitScript, so it runs before the site's own code) and its collector.

/**
 * Logs every CSS animation, CSS transition and Web Animation the page runs: target, timing, easing and keyframes.
 * Also samples inline-style changes (transform, opacity, width…) so JavaScript-driven motion leaves a trace.
 */
export const MOTION_RECORDER = String.raw`(() => {
  if (window.__cmMotion) return;
  let t0 = performance.now();
  const log = [];
  const styleTrace = [];
  const marks = [];
  const seen = new WeakSet();
  const sel = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const parts = [];
    for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentElement, i++) {
      let p = n.tagName.toLowerCase();
      if (n.id) { parts.unshift(p + "#" + n.id); break; }
      const cls = [...n.classList].filter((c) => !/^(css-|sc-|jsx-)/.test(c)).slice(0, 3);
      if (cls.length) p += "." + cls.join(".");
      parts.unshift(p);
    }
    return parts.join(" > ");
  };
  const KEEP = new Set(["offset", "easing", "composite"]);
  const snap = (a) => {
    if (seen.has(a)) return;
    seen.add(a);
    const e = a.effect;
    const t = (e && e.getTiming && e.getTiming()) || {};
    let keyframes = null;
    try {
      keyframes = e && e.getKeyframes ? e.getKeyframes().map((k) => {
        const o = {};
        for (const [key, v] of Object.entries(k)) if (v !== null && v !== undefined && (KEEP.has(key) || v !== "")) o[key] = v;
        return o;
      }) : null;
    } catch { keyframes = null; }
    const target = e && e.target;
    log.push({
      at: Math.round(performance.now() - t0),
      type: a.constructor && a.constructor.name,
      name: a.animationName || a.transitionProperty || a.id || null,
      target: sel(target),
      pseudo: (e && e.pseudoElement) || null,
      text: target && target.textContent ? target.textContent.trim().replace(/\s+/g, " ").slice(0, 60) : null,
      duration: t.duration, delay: t.delay, endDelay: t.endDelay, easing: t.easing,
      // CSS animations keep their curve in animation-timing-function (applied per keyframe), not on the effect.
      cssTimingFunction: a.animationName && target ? getComputedStyle(target, (e && e.pseudoElement) || null).animationTimingFunction : null,
      iterations: t.iterations, direction: t.direction, fill: t.fill,
      keyframes,
    });
  };
  const poll = () => { try { document.getAnimations().forEach(snap); } catch {} };
  setInterval(poll, 30);
  for (const ev of ["animationstart", "transitionrun", "transitionstart"]) document.addEventListener(ev, poll, true);
  const obs = new MutationObserver((records) => {
    if (styleTrace.length > 6000) return;
    const at = Math.round(performance.now() - t0);
    for (const r of records) {
      const el = r.target;
      if (!el.getAttribute) continue;
      const style = el.getAttribute("style");
      if (style && /transform|opacity|width|height|top|left|scale|translate|filter|clip|offset/.test(style)) styleTrace.push({ at, target: sel(el), style: style.slice(0, 300) });
    }
    poll();
  });
  const start = () => obs.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["style", "class"] });
  if (document.documentElement) start(); else document.addEventListener("DOMContentLoaded", start);
  window.__cmMotion = {
    log, styleTrace, marks,
    reset() { log.length = 0; styleTrace.length = 0; marks.length = 0; t0 = performance.now(); },
    mark(name) { marks.push({ name, at: Math.round(performance.now() - t0) }); },
  };
})();`;

/** Reads the recorder's log, plus the @keyframes rules behind any named CSS animations it saw. */
export async function collectMotion(page) {
  return page.evaluate(() => {
    const m = window.__cmMotion;
    if (!m) return null;
    try { document.getAnimations(); } catch {}
    const names = new Set(m.log.filter((e) => e.type === "CSSAnimation" && e.name).map((e) => e.name));
    const keyframeRules = {};
    const visit = (rules) => {
      for (const r of rules) {
        if (r.type === CSSRule.KEYFRAMES_RULE && names.has(r.name)) keyframeRules[r.name] = r.cssText;
        else if (r.cssRules) visit(r.cssRules);
      }
    };
    for (const s of document.styleSheets) { try { visit(s.cssRules); } catch {} }
    // Group identical animations (same name, target and timing) so loops don't flood the spec.
    const groups = new Map();
    for (const e of m.log) {
      const key = [e.type, e.name, e.target, e.duration, e.delay, e.easing].join("|");
      const g = groups.get(key);
      if (g) g.times.push(e.at);
      else groups.set(key, { ...e, times: [e.at] });
    }
    return { marks: m.marks, animations: [...groups.values()], keyframeRules, styleTrace: m.styleTrace.slice(0, 2000) };
  });
}

export async function resetMotion(page) {
  await page.evaluate(() => window.__cmMotion && window.__cmMotion.reset()).catch(() => {});
}

export async function markMotion(page, name) {
  await page.evaluate((n) => window.__cmMotion && window.__cmMotion.mark(n), name).catch(() => {});
}
