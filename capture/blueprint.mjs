// The blueprint: everything an agent needs to rebuild a page exactly, measured from the live page rather than guessed.
//
//   screens/      full-page screenshots at each breakpoint (deterministic: lazy content loaded, fonts ready, animations settled)
//   sections/     one crop per top-level section, in page order
//   assets/       every image, icon, logo, background, video, font and inline SVG, named by what it is and where it's used
//   layout.json   every visible element: box at each breakpoint, own text, the computed styles that matter
//   brand.json    design tokens: palette, type scale, font files, radii, shadows, spacing, gradients, CSS variables, breakpoints
//   BLUEPRINT.md  the readable version, with the build order and the compare loop
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_WIDTHS = [1440, 768, 390];
const SCREEN_NAMES = { 1440: "desktop", 1280: "laptop", 1024: "tablet-landscape", 768: "tablet", 390: "mobile", 375: "mobile" };
export const screenName = (w) => `${SCREEN_NAMES[w] ?? "w"}-${w}`;

const slug = (s, max = 48) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[a-f0-9]{10,}/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max)
    .replace(/-$/, "");

/* ── making the page deterministic ──────────────────────────────────────── */

/** Scrolls the whole page so lazy content loads, waits for images and fonts, and returns to the top. */
export async function preparePage(page, { settleMs = 800 } = {}) {
  await page
    .evaluate(async () => {
      document.querySelectorAll("img[loading=lazy]").forEach((img) => (img.loading = "eager"));
      // No leftover focus ring from earlier probing in a reference picture.
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur?.();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const scroller = document.scrollingElement || document.documentElement;
      let last = -1;
      for (let i = 0; i < 80 && scroller.scrollTop !== last; i++) {
        last = scroller.scrollTop;
        scroller.scrollBy(0, Math.round(innerHeight * 0.85));
        await sleep(140);
      }
      await sleep(400);
      scroller.scrollTo(0, 0);
      const pending = [...document.images].filter((i) => !i.complete);
      await Promise.race([Promise.all(pending.map((i) => new Promise((r) => ((i.onload = i.onerror = r))))), sleep(6000)]);
      await Promise.race([document.fonts?.ready, sleep(5000)]);
      // Videos are time: hold every one on its first frame so a reference and a clone show the same picture.
      await Promise.all(
        [...document.querySelectorAll("video")].map(async (v) => {
          v.__doppelWasPlaying = !v.paused; // a script-only flag: never written into the markup
          v.pause();
          if (v.readyState < 1) await Promise.race([new Promise((r) => v.addEventListener("loadedmetadata", r, { once: true })), sleep(3000)]);
          if (v.currentTime !== 0) {
            const seeked = new Promise((r) => v.addEventListener("seeked", r, { once: true }));
            v.currentTime = 0;
            await Promise.race([seeked, sleep(3000)]);
          }
        }),
      );
    })
    .catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
  await page.waitForTimeout(settleMs);
}

/** Lets videos paused by preparePage play again. */
export async function resumeMedia(page) {
  await page
    .evaluate(() => document.querySelectorAll("video").forEach((v) => v.__doppelWasPlaying && v.play().catch(() => {})))
    .catch(() => {});
}

/** The screenshot settings every Doppel screenshot uses, so a reference and a clone are shot the same way. */
export const SHOT = { animations: "disabled", caret: "hide", scale: "css" };

/* ── in-page extraction ─────────────────────────────────────────────────── */

/** Runs in the page. Returns elements, assets, sections, tokens. `first` assigns stable element ids. */
const EXTRACT = ({ first, maxElements }) => {
  const W = innerWidth;
  const H = innerHeight;
  const sx = scrollX;
  const sy = scrollY;
  const round = (n) => Math.round(n * 2) / 2;
  const text = (el) => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  const hex = (c) => {
    const m = c && c.match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[, /]+([\d.]+%?))?\)/);
    if (!m) return c;
    let a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    const h = (n) => Math.round(+n).toString(16).padStart(2, "0");
    return `#${h(m[1])}${h(m[2])}${h(m[3])}${a < 1 ? h(a * 255) : ""}`;
  };
  const transparent = (c) => !c || c === "transparent" || /rgba\([^)]*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);

  // Walk the tree, including open shadow roots.
  const all = [];
  const walk = (root) => {
    for (const el of root.children ?? []) {
      all.push(el);
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!(el instanceof SVGElement && el.tagName.toLowerCase() !== "svg")) walk(el);
    }
  };
  walk(document.body);

  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return [round(r.left + sx), round(r.top + sy), round(r.width), round(r.height)];
  };
  const visible = (el, cs, b) => {
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (b[2] < 1 && b[3] < 1 && cs.overflow === "visible" && el.children.length === 0) return false;
    return true;
  };

  // A selector that finds this element again in the same DOM.
  const cssPath = (el) => {
    if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id) && document.querySelectorAll(`#${el.id}`).length === 1) return `#${el.id}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && parts.length < 12) {
      const tag = node.tagName.toLowerCase();
      if (node.id && /^[a-zA-Z][\w-]*$/.test(node.id) && document.querySelectorAll(`#${node.id}`).length === 1) {
        parts.unshift(`#${node.id}`);
        break;
      }
      const sibs = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : [];
      parts.unshift(sibs.length > 1 ? `${tag}:nth-of-type(${sibs.indexOf(node) + 1})` : tag);
      node = node.parentElement;
    }
    return (node === document.body ? "body > " : "") + parts.join(" > ");
  };

  // Computed styles worth knowing, minus defaults and minus what's inherited unchanged from the parent.
  const INHERITED = ["color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform", "white-space", "word-spacing", "-webkit-font-smoothing"];
  const DEFAULTS = {
    position: "static", "z-index": "auto", "flex-direction": "row", "flex-wrap": "nowrap", "justify-content": "normal", "align-items": "normal", "align-self": "auto",
    "flex-grow": "0", "flex-shrink": "1", "flex-basis": "auto", gap: "normal", "row-gap": "normal", "column-gap": "normal", "grid-template-columns": "none", "grid-template-rows": "none",
    "grid-column": "auto", "grid-row": "auto", "grid-auto-flow": "row", margin: "0px", padding: "0px", "max-width": "none", "min-width": "auto", "max-height": "none", "min-height": "auto",
    "background-color": "rgba(0, 0, 0, 0)", "background-image": "none", "background-size": "auto", "background-position": "0% 0%", "background-repeat": "repeat",
    "border-radius": "0px", "box-shadow": "none", opacity: "1", transform: "none", overflow: "visible", "object-fit": "fill", "object-position": "50% 50%", filter: "none",
    "backdrop-filter": "none", "mix-blend-mode": "normal", "text-decoration-line": "none", "letter-spacing": "normal", "text-transform": "none", "white-space": "normal",
    "word-spacing": "0px", "font-style": "normal", "aspect-ratio": "auto", "clip-path": "none", "mask-image": "none", outline: "none", "text-shadow": "none",
    "list-style-type": "disc", "vertical-align": "baseline", "box-sizing": "content-box", "text-overflow": "clip", "-webkit-line-clamp": "none",
  };
  const PROPS = [
    "display", "position", "top", "right", "bottom", "left", "z-index", "box-sizing",
    "flex-direction", "flex-wrap", "justify-content", "align-items", "align-self", "flex-grow", "flex-shrink", "flex-basis", "gap", "row-gap", "column-gap",
    "grid-template-columns", "grid-template-rows", "grid-column", "grid-row", "grid-auto-flow",
    "margin", "padding", "width", "height", "max-width", "min-width", "max-height", "min-height", "aspect-ratio",
    "color", "background-color", "background-image", "background-size", "background-position", "background-repeat",
    "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform", "text-decoration-line", "text-shadow", "white-space", "word-spacing", "text-overflow", "-webkit-line-clamp",
    "border-radius", "box-shadow", "opacity", "transform", "overflow", "object-fit", "object-position", "filter", "backdrop-filter", "mix-blend-mode", "clip-path", "mask-image", "outline",
    "list-style-type", "vertical-align",
  ];
  const INLINE = new Set(["SPAN", "A", "STRONG", "EM", "B", "I", "U", "S", "SMALL", "LABEL", "CODE", "ABBR", "SUB", "SUP", "TIME", "MARK", "CITE", "Q", "IMG", "svg", "SVG", "VIDEO", "CANVAS", "IFRAME", "PICTURE", "KBD", "BDI", "DATA", "VAR"]);
  const defaultDisplay = (tag) =>
    INLINE.has(tag) ? "inline" : ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "METER", "PROGRESS"].includes(tag) ? "inline-block" : tag === "LI" ? "list-item" : tag === "TABLE" ? "table" : tag === "TR" ? "table-row" : tag === "TD" || tag === "TH" ? "table-cell" : tag === "SUMMARY" ? "list-item" : "block";
  const borderOf = (cs) => {
    const sides = ["top", "right", "bottom", "left"].map((s) => [cs.getPropertyValue(`border-${s}-width`), cs.getPropertyValue(`border-${s}-style`), cs.getPropertyValue(`border-${s}-color`)]);
    if (sides.every(([w, st]) => w === "0px" || st === "none")) return null;
    const same = sides.every((s) => s.join() === sides[0].join());
    const fmt = ([w, st, c]) => (w === "0px" || st === "none" ? "none" : `${w} ${st} ${hex(c)}`);
    return same ? fmt(sides[0]) : { top: fmt(sides[0]), right: fmt(sides[1]), bottom: fmt(sides[2]), left: fmt(sides[3]) };
  };
  const styleOf = (el, cs, parentCs) => {
    const out = {};
    for (const p of PROPS) {
      let v = cs.getPropertyValue(p);
      if (!v) continue;
      if (p === "width" || p === "height") {
        // Only explicit sizes are interesting; the box already says how big it is.
        continue;
      }
      if (["top", "right", "bottom", "left"].includes(p) && (cs.position === "static" || v === "auto")) continue;
      if (DEFAULTS[p] === v) continue;
      if (p === "display" && v === defaultDisplay(el.tagName)) continue;
      if (INHERITED.includes(p) && parentCs && parentCs.getPropertyValue(p) === v) continue;
      if (/color/.test(p)) v = hex(v);
      if (p === "background-image" || p === "mask-image") v = v.replace(/url\("data:[^"]{60,}"\)/g, 'url("data:…")');
      if (p === "font-family") v = v.split(",").map((f) => f.trim().replace(/^["']|["']$/g, "")).slice(0, 3).join(", ");
      out[p] = v;
    }
    const border = borderOf(cs);
    if (border) out.border = border;
    return out;
  };

  /* elements */
  const elements = [];
  const idOf = new Map();
  // The first pass numbers elements from 0; later passes (other widths) continue after the highest id, so elements
  // that only appear at that width never reuse an id.
  let nextId = first ? 0 : Math.max(-1, ...[...document.querySelectorAll("[data-doppel-id]")].map((e) => Number(e.getAttribute("data-doppel-id")) || 0)) + 1;
  for (const el of all) {
    if (elements.length >= maxElements) break;
    if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "BR", "WBR"].includes(el.tagName)) continue;
    const cs = getComputedStyle(el);
    const b = boxOf(el);
    if (!visible(el, cs, b)) continue;
    let id = el.getAttribute("data-doppel-id");
    if (first || id === null) {
      id = String(nextId++);
      el.setAttribute("data-doppel-id", id);
    }
    idOf.set(el, id);
    const parent = el.parentElement || el.getRootNode()?.host;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim();
    const attrs = {};
    for (const a of ["href", "src", "alt", "role", "aria-label", "type", "placeholder", "title", "name"]) {
      const v = el.getAttribute(a);
      if (v && !v.startsWith("data:")) attrs[a] = v.slice(0, 200);
    }
    const tag = el.tagName.toLowerCase();
    const e = { id, tag, parent: parent && idOf.get(parent), box: b, sel: cssPath(el) };
    if (own) e.text = own.slice(0, 300);
    if (Object.keys(attrs).length) e.attrs = attrs;
    e.style = styleOf(el, cs, parent instanceof Element ? getComputedStyle(parent) : null);
    for (const pseudo of ["::before", "::after"]) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content && ps.content !== "none" && ps.content !== "normal") {
        (e.pseudo ??= {})[pseudo] = { content: ps.content.slice(0, 120), ...styleOf(el, ps, cs) };
      }
    }
    if (el.shadowRoot) e.shadowRoot = true;
    elements.push(e);
  }

  /* assets (labelled) */
  const assets = [];
  const headingNear = (el) => {
    const sec = el.closest("section, article, header, footer, nav, aside, main, [role=region], li, figure, a");
    const h = sec?.querySelector("h1, h2, h3, h4, figcaption, [role=heading]");
    return h ? text(h).slice(0, 60) : "";
  };
  const landmark = (el) => {
    const lm = el.closest("header, nav, footer, aside, [role=banner], [role=navigation], [role=contentinfo]");
    return lm ? (lm.getAttribute("role") || lm.tagName.toLowerCase()) : null;
  };
  const hintsOf = (el) =>
    [el.getAttribute?.("alt"), el.getAttribute?.("aria-label"), el.getAttribute?.("title"), el.id, typeof el.className === "string" ? el.className : el.className?.baseVal, el.closest?.("a, button")?.getAttribute("aria-label"), el.closest?.("a, button")?.className]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  const roleOf = (el, b, kind, extra = "") => {
    const hints = `${hintsOf(el)} ${extra}`.toLowerCase();
    const big = Math.max(b[2], b[3]);
    const lm = landmark(el);
    const link = el.closest?.("a[href]");
    const homeLink = link && /^(\/|\.\/|#|https?:\/\/[^/]+\/?)$/.test(link.getAttribute("href") || "");
    const siteLogo = (homeLink && b[1] < 240 && big < 420) || (/logo|brand|wordmark|logotype/.test(hints) && (lm === "header" || lm === "nav" || lm === "banner" || lm === "navigation") && b[1] < 240);
    if (siteLogo) return "logo";
    if (/logo|brand|wordmark|logotype|customer|partner|client/.test(hints)) return "partner-logo";
    if (/avatar|profile|author|user-?pic|headshot/.test(hints)) return "avatar";
    if (big <= 48 || (kind === "svg" && big <= 72)) return "icon";
    if (kind === "background") return b[2] >= W * 0.5 ? "background" : "decoration";
    if (b[1] < H && b[2] >= W * 0.55 && b[3] >= 220) return "hero";
    if (kind === "svg") return "illustration";
    if (el.closest?.("li, article, [class*=card i]") && b[2] <= 520) return "thumbnail";
    return kind === "video" ? "video" : "image";
  };
  // An icon is best named by what it sits next to ("Add issue"), not by the section it's in.
  const besideText = (el) => {
    const host = el.closest?.("a, button, [role=button], [role=menuitem], [role=tab], li, label") || el.parentElement;
    const t = text(host);
    return t && t.length <= 40 && /[a-z]{3}/i.test(t) ? t : "";
  };
  // A meaningful class or test id on the element or just above it ("chevron-down", "github"), never a generated hash.
  const classHint = (el) => {
    for (let n = el, i = 0; n && i < 3; n = n.parentElement, i++) {
      const tokens = [n.getAttribute?.("data-testid"), n.getAttribute?.("data-icon"), n.getAttribute?.("data-name"), ...String(typeof n.className === "string" ? n.className : n.className?.baseVal ?? "").split(/\s+/)];
      for (const raw of tokens) {
        const t = (raw || "").replace(/__[\w-]+$/, "").replace(/_[A-Za-z0-9]{4,}$/, "").replace(/^(icon|svg|i)[-_]/i, "");
        if (t.length >= 3 && t.length <= 30 && /^[a-z][a-z-]*[a-z]$/i.test(t) && !/^(icon|svg|wrapper|container|inner|root|flex|block|inline|hidden|relative|absolute|w|h|text|fill|stroke|size|lucide|feather)$/i.test(t) && !/[A-Z].*[A-Z].*[a-z].*\d|\d/.test(raw)) return t;
      }
    }
    return "";
  };
  const labelOf = (el, url, small) =>
    el.getAttribute?.("alt") ||
    el.getAttribute?.("aria-label") ||
    el.querySelector?.(":scope > title")?.textContent ||
    el.getAttribute?.("title") ||
    el.closest?.("a, button")?.getAttribute("aria-label") ||
    text(el.closest?.("a, button")).slice(0, 40) ||
    besideText(el) ||
    classHint(el) ||
    (small ? (headingNear(el) ? `in ${headingNear(el)}` : "") : headingNear(el)) ||
    (url ? decodeURIComponent(url.split(/[?#]/)[0].split("/").pop() || "").replace(/\.[a-z0-9]+$/i, "") : "") ||
    "";
  const usage = (el, b, extra = {}) => {
    const cs = getComputedStyle(el);
    return { el: idOf.get(el) ?? null, sel: cssPath(el), box: b, landmark: landmark(el), near: headingNear(el) || undefined, objectFit: cs.objectFit !== "fill" ? cs.objectFit : undefined, objectPosition: cs.objectPosition !== "50% 50%" ? cs.objectPosition : undefined, borderRadius: cs.borderRadius !== "0px" ? cs.borderRadius : undefined, ...extra };
  };

  for (const img of document.querySelectorAll("img, image")) {
    const b = boxOf(img);
    const src = img.currentSrc || img.src || img.getAttribute("href") || img.getAttribute("xlink:href");
    if (!src || b[2] < 1 || getComputedStyle(img).display === "none") continue;
    assets.push({
      kind: "image",
      url: typeof src === "string" ? src : src.baseVal,
      role: roleOf(img, b, "image", src),
      label: labelOf(img, src, Math.max(b[2], b[3]) <= 48),
      alt: img.getAttribute("alt"),
      natural: img.naturalWidth ? [img.naturalWidth, img.naturalHeight] : undefined,
      srcset: img.getAttribute("srcset") || img.closest("picture")?.querySelector("source")?.getAttribute("srcset") || undefined,
      sizes: img.getAttribute("sizes") || undefined,
      usage: usage(img, b),
    });
  }
  // Every size an image offers (srcset on <img> and on <picture><source>), so a clone can serve the sharp one on
  // every screen instead of the single file this capture's 1x screen happened to load.
  const responsive = [];
  for (const el of document.querySelectorAll("img[srcset], picture source[srcset]")) {
    const id = idOf.get(el);
    if (!id) continue;
    const raw = el.getAttribute("srcset") || "";
    const candidates = [];
    for (const part of raw.trim().split(/,\s+|,(?=[^\s,]+\s+[\d.]+[wx]\s*(?:,|$))/)) {
      const m = part.trim().match(/^(\S+)(?:\s+([\d.]+[wx]))?$/);
      if (!m || m[1].startsWith("data:")) continue;
      try {
        candidates.push({ url: new URL(m[1], location.href).href, d: m[2] || "1x" });
      } catch {}
    }
    if (!candidates.length) continue;
    const img = el.tagName === "IMG" ? el : el.closest("picture")?.querySelector("img");
    responsive.push({ el: id, tag: el.tagName.toLowerCase(), img: img ? idOf.get(img) ?? null : null, media: el.getAttribute("media") || undefined, type: el.getAttribute("type") || undefined, sizes: el.getAttribute("sizes") || undefined, current: el.tagName === "IMG" ? el.currentSrc || undefined : undefined, candidates });
  }
  for (const svg of document.querySelectorAll("svg")) {
    if (svg.parentElement?.closest("svg")) continue;
    const b = boxOf(svg);
    if (b[2] < 1 || b[3] < 1 || getComputedStyle(svg).display === "none") continue;
    // Inline the <symbol>s that <use> points at, so the file stands alone.
    const copy = svg.cloneNode(true);
    for (const use of copy.querySelectorAll("use")) {
      const ref = use.getAttribute("href") || use.getAttribute("xlink:href");
      if (!ref?.startsWith("#")) continue;
      const target = document.getElementById(ref.slice(1));
      if (!target) continue;
      const g = document.createElementNS("http://www.w3.org/2000/svg", target.tagName.toLowerCase() === "symbol" ? "svg" : "g");
      for (const a of target.attributes) if (a.name !== "id") g.setAttribute(a.name, a.value);
      for (const a of use.attributes) if (!/^(xlink:)?href$/.test(a.name)) g.setAttribute(a.name, a.value);
      g.innerHTML = target.innerHTML;
      use.replaceWith(g);
    }
    if (!copy.getAttribute("xmlns")) copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    if (!copy.getAttribute("viewBox") && b[2] && b[3]) copy.setAttribute("viewBox", `0 0 ${b[2]} ${b[3]}`);
    const color = getComputedStyle(svg).color;
    const markup = copy.outerHTML.replace(/currentColor/g, hex(color));
    if (markup.length > 400_000) continue;
    const role = roleOf(svg, b, "svg");
    assets.push({ kind: "svg", inline: markup, role, label: labelOf(svg, null, role === "icon"), color: hex(color), usage: usage(svg, b) });
  }
  const urlsIn = (v) => [...(v || "").matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((m) => m[1]).filter((u) => !u.startsWith("#"));
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.display === "none") continue;
    const b = boxOf(el);
    for (const [prop, kind] of [["background-image", "background"], ["mask-image", "mask"], ["-webkit-mask-image", "mask"], ["list-style-image", "background"], ["border-image-source", "background"]]) {
      for (const u of urlsIn(cs.getPropertyValue(prop))) {
        assets.push({
          kind: "image",
          url: new URL(u, location.href).href,
          role: kind === "mask" ? "icon" : roleOf(el, b, "background", u),
          label: labelOf(el, u),
          via: prop,
          usage: usage(el, b, { backgroundSize: cs.backgroundSize, backgroundPosition: cs.backgroundPosition, backgroundRepeat: cs.backgroundRepeat }),
        });
      }
    }
    for (const pseudo of ["::before", "::after"]) {
      const ps = getComputedStyle(el, pseudo);
      if (!ps.content || ps.content === "none") continue;
      for (const u of [...urlsIn(ps.backgroundImage), ...urlsIn(ps.content), ...urlsIn(ps.maskImage || ps.webkitMaskImage)]) {
        assets.push({ kind: "image", url: new URL(u, location.href).href, role: roleOf(el, b, "background", u), label: labelOf(el, u), via: `${pseudo} ${ps.content.startsWith("url") ? "content" : "background"}`, usage: usage(el, b, { pseudo }) });
      }
    }
  }
  for (const v of document.querySelectorAll("video")) {
    const b = boxOf(v);
    const src = v.currentSrc || v.src || v.querySelector("source")?.src;
    if (src) assets.push({ kind: "video", url: src, role: b[1] < H && b[2] >= W * 0.55 ? "hero-video" : "video", label: labelOf(v, src), usage: usage(v, b, { autoplay: v.autoplay, loop: v.loop, muted: v.muted, playsInline: v.playsInline }) });
    if (v.poster) assets.push({ kind: "image", url: v.poster, role: "poster", label: labelOf(v, v.poster), usage: usage(v, b) });
  }
  for (const c of document.querySelectorAll("canvas")) {
    const b = boxOf(c);
    if (b[2] < 8 || b[3] < 8) continue;
    let data = null;
    try {
      data = c.toDataURL("image/png");
    } catch {
      /* tainted canvas: the node side screenshots it */
    }
    assets.push({ kind: "canvas", dataUrl: data && data.length > 100 ? data : null, role: "canvas", label: labelOf(c) || headingNear(c), usage: usage(c, b) });
  }
  for (const link of document.querySelectorAll("link[rel~=icon], link[rel=apple-touch-icon], link[rel=mask-icon], link[rel=manifest]")) {
    assets.push({ kind: link.rel === "manifest" ? "manifest" : "image", url: link.href, role: link.rel.includes("apple") ? "apple-touch-icon" : link.rel === "manifest" ? "manifest" : "favicon", label: link.getAttribute("sizes") || link.rel, usage: null });
  }
  for (const m of document.querySelectorAll("meta[property='og:image'], meta[name='twitter:image']")) {
    if (m.content) assets.push({ kind: "image", url: new URL(m.content, location.href).href, role: "og-image", label: m.getAttribute("property") || m.name, usage: null });
  }
  const frames = [...document.querySelectorAll("iframe")].map((f) => ({ src: f.src, title: f.title || undefined, box: boxOf(f) })).filter((f) => f.box[2] > 4);

  /* sections: descend through full-size wrappers, then take the stacked blocks (overlays listed separately) */
  const inFlow = (c) => {
    const cs = getComputedStyle(c);
    return cs.display !== "none" && cs.visibility !== "hidden" && !["fixed", "absolute"].includes(cs.position) && c.getBoundingClientRect().height > 2 && !["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(c.tagName);
  };
  const docH = document.documentElement.scrollHeight;
  let blocks = [...document.body.children].filter(inFlow);
  for (let i = 0; i < 10; i++) {
    const biggest = [...blocks].sort((x, y) => y.getBoundingClientRect().height - x.getBoundingClientRect().height)[0];
    const kids = biggest ? [...biggest.children].filter(inFlow) : [];
    if (biggest && blocks.length <= 2 && biggest.getBoundingClientRect().height >= docH * 0.6 && kids.length >= 1) blocks = blocks.flatMap((x) => (x === biggest ? kids : [x]));
    else break;
  }
  const describe = (c, i, overlay) => {
    const h = c.querySelector("h1, h2, h3, [role=heading]");
    const tag = c.tagName.toLowerCase();
    const cs = getComputedStyle(c);
    const name = [["div", "section"].includes(tag) ? "" : tag, c.getAttribute("aria-label") || (h && text(h).slice(0, 60)) || (c.id && !/^[_:]|\d{3,}/.test(c.id) ? c.id : "")].filter(Boolean).join(" ");
    return { index: i + 1, el: idOf.get(c), sel: cssPath(c), tag, name: name || (overlay ? "overlay" : `section ${i + 1}`), heading: h ? text(h).slice(0, 100) : undefined, box: boxOf(c), background: transparent(cs.backgroundColor) ? undefined : hex(cs.backgroundColor), position: cs.position !== "static" ? cs.position : undefined, overlay: overlay || undefined };
  };
  const sections = blocks.filter((c) => c.getBoundingClientRect().height >= 16 && c.getBoundingClientRect().width >= W * 0.3).map((c, i) => describe(c, i, false));
  const overlays = all
    .filter((c) => {
      const cs = getComputedStyle(c);
      const r = c.getBoundingClientRect();
      return ["fixed", "sticky"].includes(cs.position) && cs.display !== "none" && cs.visibility !== "hidden" && r.width >= W * 0.3 && r.height >= 16 && !c.parentElement?.closest("[style*=fixed]");
    })
    .filter((c, _, arr) => !arr.some((o) => o !== c && o.contains(c)))
    .map((c, i) => describe(c, sections.length + i, true));
  sections.push(...overlays);

  /* tokens */
  const tally = (m, k, n = 1) => k && m.set(k, (m.get(k) ?? 0) + n);
  const textColors = new Map(), bgColors = new Map(), borderColors = new Map(), type = new Map(), radii = new Map(), shadows = new Map(), spacing = new Map(), gradients = new Map(), families = new Map();
  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join("").length;
    if (own) {
      tally(textColors, hex(cs.color), own);
      const fam = cs.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "");
      tally(families, fam, own);
      tally(type, JSON.stringify({ family: fam, size: cs.fontSize, weight: cs.fontWeight, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, transform: cs.textTransform !== "none" ? cs.textTransform : undefined }), own);
    }
    if (!transparent(cs.backgroundColor)) tally(bgColors, hex(cs.backgroundColor), Math.max(1, Math.round((r.width * r.height) / 1000)));
    for (const s of ["top", "right", "bottom", "left"]) if (cs.getPropertyValue(`border-${s}-width`) !== "0px" && cs.getPropertyValue(`border-${s}-style`) !== "none") tally(borderColors, hex(cs.getPropertyValue(`border-${s}-color`)));
    if (cs.borderRadius !== "0px") tally(radii, cs.borderRadius);
    if (cs.boxShadow !== "none") tally(shadows, cs.boxShadow);
    if (/gradient/.test(cs.backgroundImage)) tally(gradients, cs.backgroundImage.slice(0, 400));
    for (const p of ["padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-bottom", "row-gap", "column-gap"]) {
      const v = cs.getPropertyValue(p);
      if (v && v !== "0px" && v !== "normal" && v !== "auto") tally(spacing, v);
    }
  }
  const top = (m, n, key = "value") => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ [key]: k, uses: c }));

  // CSS variables and breakpoints from the stylesheets the page lets us read (the node side adds the rest).
  const vars = {};
  const media = new Map();
  const fontFaces = [];
  const readRules = (rules, sheetHref) => {
    for (const rule of rules) {
      if (rule.media && rule.cssRules) {
        for (const m of rule.media.mediaText.matchAll(/(min|max)-width:\s*([\d.]+)(px|em|rem)/g)) tally(media, `${m[1]}-width: ${m[2]}${m[3]}`);
        readRules(rule.cssRules, sheetHref);
      } else if (rule.cssRules && !rule.style) readRules(rule.cssRules, sheetHref);
      if (rule.style && /^(:root|html|body)(\s*,|$)|^\[data-theme|^:root\[/.test(rule.selectorText || "")) {
        for (const prop of rule.style) if (prop.startsWith("--")) vars[prop] = getComputedStyle(document.documentElement).getPropertyValue(prop).trim() || rule.style.getPropertyValue(prop).trim();
      }
      if (rule instanceof CSSFontFaceRule) {
        fontFaces.push({ family: rule.style.getPropertyValue("font-family").replace(/^["']|["']$/g, ""), weight: rule.style.getPropertyValue("font-weight") || "400", style: rule.style.getPropertyValue("font-style") || "normal", display: rule.style.getPropertyValue("font-display") || undefined, unicodeRange: rule.style.getPropertyValue("unicode-range") || undefined, src: [...rule.style.getPropertyValue("src").matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((m) => new URL(m[1], sheetHref || location.href).href) });
      }
    }
  };
  const unreadable = [];
  for (const sheet of document.styleSheets) {
    try {
      readRules(sheet.cssRules, sheet.href);
    } catch {
      if (sheet.href) unreadable.push(sheet.href);
    }
  }
  const loadedFonts = [...(document.fonts || [])].filter((f) => f.status === "loaded").map((f) => ({ family: f.family.replace(/^["']|["']$/g, ""), weight: f.weight, style: f.style }));
  const scrollers = all
    .filter((el) => {
      const cs = getComputedStyle(el);
      return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 80 && el.clientHeight > H * 0.5;
    })
    .map((el) => ({ sel: cssPath(el), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));

  return {
    viewport: { width: W, height: H },
    document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, title: document.title, lang: document.documentElement.lang || undefined, dir: document.documentElement.dir || undefined, colorScheme: getComputedStyle(document.documentElement).colorScheme, background: hex(getComputedStyle(document.body).backgroundColor), htmlBackground: hex(getComputedStyle(document.documentElement).backgroundColor) },
    elements,
    assets,
    responsive,
    frames,
    sections,
    scrollers,
    tokens: {
      textColors: top(textColors, 24, "color"),
      backgroundColors: top(bgColors, 24, "color"),
      borderColors: top(borderColors, 12, "color"),
      fontFamilies: top(families, 12, "family"),
      typeScale: top(type, 30, "style").map((t) => ({ ...JSON.parse(t.style), uses: t.uses })),
      radii: top(radii, 12),
      shadows: top(shadows, 12),
      spacing: top(spacing, 24),
      gradients: top(gradients, 12),
      cssVariables: vars,
      breakpoints: top(media, 20, "query"),
      fontFaces,
      loadedFonts,
      unreadableStylesheets: unreadable,
    },
  };
};

/* ── node side ──────────────────────────────────────────────────────────── */

const EXT_BY_TYPE = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/avif": "avif", "image/gif": "gif", "image/svg+xml": "svg", "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico", "video/mp4": "mp4", "video/webm": "webm", "font/woff2": "woff2", "font/woff": "woff", "font/ttf": "ttf", "font/otf": "otf", "application/font-woff2": "woff2", "application/font-woff": "woff", "application/json": "json", "application/manifest+json": "webmanifest" };
const ROLE_DIR = { logo: "logos", "partner-logo": "logos", icon: "icons", avatar: "avatars", hero: "hero", "hero-video": "videos", video: "videos", background: "backgrounds", decoration: "backgrounds", illustration: "illustrations", thumbnail: "images", image: "images", poster: "videos", canvas: "canvas", favicon: "meta", "apple-touch-icon": "meta", "og-image": "meta", manifest: "meta" };

function extFor(url, type, body) {
  if (type && EXT_BY_TYPE[type]) return EXT_BY_TYPE[type];
  const m = (url || "").split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
  if (m) return m[1].toLowerCase();
  if (body?.subarray(0, 200).toString().includes("<svg")) return "svg";
  return "bin";
}

function decodeDataUrl(u) {
  const m = u.match(/^data:([^;,]*)(;base64)?,(.*)$/s);
  if (!m) return null;
  return { type: m[1] || "text/plain", body: m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3])) };
}

/** Parses @font-face rules and media-query breakpoints out of raw CSS text (for stylesheets the page can't read). */
function parseCss(css, href) {
  const faces = [];
  for (const m of css.matchAll(/@font-face\s*{([^}]*)}/g)) {
    const body = m[1];
    const get = (p) => body.match(new RegExp(`${p}\\s*:\\s*([^;]+)`, "i"))?.[1]?.trim();
    const src = [...(get("src") ?? "").matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((u) => {
      try {
        return new URL(u[1], href).href;
      } catch {
        return u[1];
      }
    });
    faces.push({ family: (get("font-family") ?? "").replace(/^["']|["']$/g, ""), weight: get("font-weight") ?? "400", style: get("font-style") ?? "normal", src });
  }
  const media = [...css.matchAll(/@media[^{]*\((min|max)-width:\s*([\d.]+)(px|em|rem)\)/g)].map((m) => `${m[1]}-width: ${m[2]}${m[3]}`);
  const vars = {};
  for (const block of css.matchAll(/(?:^|})\s*(:root|html)\s*{([^}]*)}/g)) for (const v of block[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) vars[v[1]] = v[2].trim();
  return { faces, media, vars };
}

/**
 * Extracts the blueprint from an open, loaded session page into `dir`. Leaves the page at its first viewport.
 * `session.assets` (responses seen so far) supplies file bytes; anything missing is fetched with the session's cookies.
 */
export async function captureBlueprint(session, dir, { widths = DEFAULT_WIDTHS, maxElements = 6000, height, onPrimary, onWidth, onDone } = {}) {
  const page = session.page;
  const start = page.viewportSize() ?? { width: 1440, height: 900 };
  const h = height ?? start.height;
  await mkdir(path.join(dir, "screens"), { recursive: true });
  await mkdir(path.join(dir, "sections"), { recursive: true });

  const perWidth = {};
  let primary = null;
  for (const [i, width] of widths.entries()) {
    await page.setViewportSize({ width, height: h });
    await preparePage(page, { settleMs: i === 0 ? 600 : 1000 });
    const data = await page.evaluate(EXTRACT, { first: i === 0, maxElements });
    const shot = path.join(dir, "screens", `${screenName(width)}.png`);
    await page.screenshot({ path: shot, fullPage: true, ...SHOT });
    perWidth[width] = { data, screenshot: path.relative(dir, shot) };
    if (i === 0) {
      primary = data;
      // Anything else that must show the same moment (the SingleFile snapshot) happens now, before scripted demos move on.
      await onPrimary?.(data);
      // Section crops at the primary width.
      for (const s of data.sections) {
        const [x, y, w, hh] = s.box;
        if (w < 1 || hh < 1) continue;
        const file = path.join(dir, "sections", `${String(s.index).padStart(2, "0")}-${slug(s.name, 40) || "section"}.png`);
        await page
          .screenshot({ path: file, fullPage: true, clip: { x: Math.max(0, x), y: Math.max(0, y), width: Math.min(w, data.document.width), height: Math.min(hh, 16000) }, ...SHOT })
          .then(() => (s.screenshot = path.relative(dir, file)))
          .catch(() => {});
      }
      // Tainted canvases: keep what they show as a picture.
      for (const [ci, a] of data.assets.entries()) {
        if (a.kind !== "canvas" || a.dataUrl) continue;
        const [x, y, w, hh] = a.usage.box;
        const buf = await page.screenshot({ fullPage: true, clip: { x, y, width: w, height: hh }, ...SHOT }).catch(() => null);
        if (buf) a.dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
        data.assets[ci] = a;
      }
    }
    // Per-width work that doesn't change the page (motion, hover) runs after this width's reference shots.
    await resumeMedia(page);
    await onWidth?.(data, width, i);
  }
  // Work that changes page state (clicks) runs last, after every reference screenshot, while the stamps are still on.
  await onDone?.(Object.fromEntries(Object.entries(perWidth).map(([w, v]) => [w, v.data])), h);
  await page.setViewportSize(start);
  await page.evaluate(() => document.querySelectorAll("[data-doppel-id]").forEach((e) => e.removeAttribute("data-doppel-id"))).catch(() => {});

  /* CSS the page wouldn't let us read: parse the raw files we saw on the network */
  const cssFaces = [];
  const media = new Map(primary.tokens.breakpoints.map((b) => [b.query, b.uses]));
  const vars = { ...primary.tokens.cssVariables };
  for (const a of session.assets.values()) {
    if (a.kind !== "css") continue;
    const parsed = parseCss(a.body.toString("utf8"), a.url);
    cssFaces.push(...parsed.faces);
    if (primary.tokens.unreadableStylesheets.includes(a.url)) {
      for (const q of parsed.media) media.set(q, (media.get(q) ?? 0) + 1);
      for (const [k, v] of Object.entries(parsed.vars)) vars[k] ??= v;
    }
  }

  /* files */
  const used = new Set();
  const uniqueName = (dirName, base, ext) => {
    let name = `${base || "asset"}.${ext}`;
    for (let n = 2; used.has(`${dirName}/${name}`); n++) name = `${base}-${n}.${ext}`;
    used.add(`${dirName}/${name}`);
    return `${dirName}/${name}`;
  };
  const bodyFor = async (url) => {
    if (!url) return null;
    if (url.startsWith("data:")) return decodeDataUrl(url);
    const hit = session.assets.get(url);
    if (hit) return { type: hit.type, body: hit.body };
    if (!/^https?:/.test(url)) return null;
    try {
      const res = await session.context.request.get(url, { timeout: 20_000, failOnStatusCode: false, headers: { referer: page.url() } });
      if (!res.ok()) return null;
      return { type: (res.headers()["content-type"] ?? "").split(";")[0], body: await res.body() };
    } catch {
      return null;
    }
  };

  const byKey = new Map(); // one file per distinct source, many usages
  for (const a of primary.assets) {
    const key = a.url ?? a.inline ?? a.dataUrl ?? `${a.kind}-${a.usage?.sel}`;
    const prev = byKey.get(key);
    if (prev) {
      if (a.usage) prev.usage.push(a.usage);
      continue;
    }
    byKey.set(key, { ...a, usage: a.usage ? [a.usage] : [] });
  }
  const assets = [];
  for (const a of byKey.values()) {
    let got = null;
    if (a.inline) got = { type: "image/svg+xml", body: Buffer.from(a.inline) };
    else if (a.dataUrl) got = decodeDataUrl(a.dataUrl);
    else if (a.url?.startsWith("blob:")) {
      // A streamed video (MediaSource): capture/streams.mjs rebuilt it as a file, keyed by the element's id.
      const hit = a.usage.map((u) => session.streamMedia?.get(String(u.el))).find(Boolean);
      got = hit ? { type: hit.type, body: hit.body, source: /^https?:/.test(hit.source) ? hit.source : undefined } : null;
    } else got = await bodyFor(a.url);
    const role = a.role;
    const dirName = ROLE_DIR[role] ?? "images";
    const ext = extFor(a.url, got?.type, got?.body);
    const base = [role === "image" || role === "thumbnail" ? null : role, slug(a.label) || null].filter(Boolean).join("-") || role;
    const rec = {
      id: `a${assets.length + 1}`,
      role,
      kind: a.kind,
      label: a.label || undefined,
      alt: a.alt ?? undefined,
      file: null,
      url: got?.source ?? (a.url && !a.url.startsWith("data:") ? a.url : undefined),
      type: got?.type,
      bytes: got?.body?.length,
      natural: a.natural,
      srcset: a.srcset,
      sizes: a.sizes,
      color: a.color,
      via: a.via,
      usedAt: a.usage,
    };
    if (got?.body?.length) {
      rec.file = `assets/${uniqueName(dirName, base, ext)}`;
      await mkdir(path.dirname(path.join(dir, rec.file)), { recursive: true });
      await writeFile(path.join(dir, rec.file), got.body);
    } else rec.missing = true;
    assets.push(rec);
  }

  // Every srcset size, saved next to its image as <name>-<descriptor>.<ext> (640w, 2x…).
  const responsive = [];
  for (const r of primary.responsive ?? []) {
    const owner = assets.find((a) => a.file && a.usedAt?.some((u) => String(u.el) === String(r.img ?? r.el)));
    const base = owner ? owner.file.replace(/^assets\//, "").replace(/\.[a-z0-9]+$/i, "") : `images/${slug(r.tag)}-${r.el}`;
    const dirName = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "images";
    const stem = base.slice(base.lastIndexOf("/") + 1);
    const out = { ...r, candidates: [] };
    for (const c of r.candidates.slice(0, 10)) {
      const got = await bodyFor(c.url);
      const rec = { ...c, file: null };
      if (got?.body?.length && got.body.length < 25_000_000) {
        rec.file = `assets/${uniqueName(dirName, `${stem}-${c.d}`, extFor(c.url, got.type, got.body))}`;
        await mkdir(path.dirname(path.join(dir, rec.file)), { recursive: true });
        await writeFile(path.join(dir, rec.file), got.body);
      }
      out.candidates.push(rec);
    }
    if (out.candidates.some((c) => c.file)) responsive.push(out);
  }

  // Fonts: every face the page declared that it actually rendered with, saved as family-weight-style.ext.
  const faces = [...primary.tokens.fontFaces, ...cssFaces];
  const loadedKey = new Set(primary.tokens.loadedFonts.map((f) => `${f.family}|${f.weight}|${f.style}`.toLowerCase()));
  const usedFamilies = new Set(primary.tokens.fontFamilies.map((f) => f.family.toLowerCase()));
  const fonts = [];
  const seenFace = new Set();
  for (const f of faces) {
    const k = `${f.family}|${f.weight}|${f.style}`.toLowerCase();
    if (seenFace.has(k) || !f.src?.length) continue;
    const rendered = loadedKey.has(k) || usedFamilies.has(f.family.toLowerCase());
    if (!rendered) continue;
    seenFace.add(k);
    const pick = f.src.find((u) => /woff2/i.test(u)) ?? f.src[0];
    const got = await bodyFor(pick);
    const rec = { family: f.family, weight: f.weight, style: f.style, url: pick?.startsWith("data:") ? "data:…" : pick, file: null, loaded: loadedKey.has(k), unicodeRange: f.unicodeRange };
    if (got?.body?.length) {
      const ext = extFor(pick, got.type, got.body);
      rec.file = `assets/${uniqueName("fonts", `${slug(f.family)}-${String(f.weight).replace(/\s+/g, "-")}${f.style !== "normal" ? `-${f.style}` : ""}`, ext === "bin" ? "woff2" : ext)}`;
      await mkdir(path.join(dir, "assets", "fonts"), { recursive: true });
      await writeFile(path.join(dir, rec.file), got.body);
    } else rec.missing = true;
    fonts.push(rec);
  }

  /* layout: desktop styles, plus each element's box (and changed styles) at the other widths */
  const elements = primary.elements.map((e) => ({ ...e, boxes: { [widths[0]]: e.box } }));
  const byId = new Map(elements.map((e) => [e.id, e]));
  for (const width of widths.slice(1)) {
    for (const e of perWidth[width].data.elements) {
      const base = byId.get(e.id);
      if (!base) continue;
      base.boxes[width] = e.box;
      const changed = Object.fromEntries(Object.entries(e.style).filter(([k, v]) => JSON.stringify(base.style[k]) !== JSON.stringify(v)));
      for (const k of Object.keys(base.style)) if (!(k in e.style)) changed[k] = "(default)";
      if (Object.keys(changed).length) (base.at ??= {})[width] = changed;
    }
  }
  for (const e of elements) delete e.box;
  const layout = {
    note: "box = [x, y, width, height] in CSS px from the top-left of the full page. `style` is the computed style at the first width (defaults and unchanged inherited values left out); `at[width]` lists what changes at other widths. `parent` is the id of the parent element.",
    widths,
    document: Object.fromEntries(widths.map((w) => [w, perWidth[w].data.document])),
    elements,
  };

  const breakpoints = [...media.entries()].sort((a, b) => b[1] - a[1]).map(([query, uses]) => ({ query, uses }));
  const tokens = { ...primary.tokens, cssVariables: vars, breakpoints };
  delete tokens.fontFaces;
  delete tokens.loadedFonts;
  const brand = {
    url: page.url(),
    title: primary.document.title,
    logo: assets.filter((a) => a.role === "logo").map((a) => a.file),
    favicon: assets.filter((a) => a.role === "favicon" || a.role === "apple-touch-icon").map((a) => a.file),
    ogImage: assets.find((a) => a.role === "og-image")?.file ?? null,
    pageBackground: primary.document.background,
    colorScheme: primary.document.colorScheme,
    ...tokens,
    fonts,
  };

  const blueprint = {
    url: page.url(),
    title: primary.document.title,
    capturedAt: new Date().toISOString(),
    widths,
    viewportHeight: h,
    screens: Object.fromEntries(widths.map((w) => [w, { file: perWidth[w].screenshot, ...perWidth[w].data.document }])),
    sections: primary.sections,
    frames: primary.frames,
    scrollContainers: primary.scrollers,
    assets,
    fonts,
  };

  await writeFile(path.join(dir, "layout.json"), JSON.stringify(layout));
  await writeFile(path.join(dir, "brand.json"), JSON.stringify(brand, null, 2));
  await writeFile(path.join(dir, "assets.json"), JSON.stringify(assets, null, 2));
  await writeFile(path.join(dir, "responsive.json"), JSON.stringify(responsive, null, 2));
  await writeFile(path.join(dir, "blueprint.json"), JSON.stringify(blueprint, null, 2));
  await writeFile(path.join(dir, "BLUEPRINT.md"), blueprintMarkdown(blueprint, brand, layout));

  return {
    screens: blueprint.screens,
    sections: primary.sections.length,
    elements: elements.length,
    assets: assets.length,
    assetsByRole: assets.reduce((m, a) => ({ ...m, [a.role]: (m[a.role] ?? 0) + 1 }), {}),
    missingAssets: assets.filter((a) => a.missing).length,
    fonts: fonts.length,
    colors: tokens.textColors.length + tokens.backgroundColors.length,
    breakpoints: breakpoints.slice(0, 8).map((b) => b.query),
  };
}

/* ── BLUEPRINT.md ───────────────────────────────────────────────────────── */

function blueprintMarkdown(bp, brand, layout) {
  const row = (cells) => `| ${cells.map((c) => String(c ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`;
  const lines = [];
  lines.push(`# Blueprint: ${bp.title || bp.url}`, "");
  lines.push(`Source: ${bp.url}  `, `Captured: ${bp.capturedAt}  `, `Widths: ${bp.widths.join(", ")} px (viewport height ${bp.viewportHeight})`, "");
  lines.push(
    "This folder is the source of truth for an exact rebuild. Every number here was measured on the live page.",
    "",
    "## How to rebuild it exactly",
    "",
    "1. **Fonts first.** Self-host the files in `assets/fonts/` with the `@font-face` rules below (same family names, weights, styles). Wrong fonts break every line break on the page.",
    "2. **Tokens.** Copy the CSS variables, palette and type scale from `brand.json` into your global CSS.",
    "3. **Build section by section, top to bottom.** Each section has a crop in `sections/`. For exact sizes, spacing and styles, look the elements up in `layout.json` (box = `[x, y, width, height]` in page px; `style` = computed CSS; `at[width]` = what changes at smaller widths).",
    "4. **Use the real assets** from `assets/` (named by role and place: `logos/`, `icons/`, `hero/`, `backgrounds/`, …). `assets.json` says where each one is used, at what size, with which `object-fit` / `background-size`.",
    "5. **Match every breakpoint.** Compare against `screens/` at each width.",
    "6. **Verify, don't eyeball.** Run `doppel_compare` with this capture folder as the reference and your running clone as the candidate. Fix the regions it lists (it names the element and the CSS that differs), repeat until it reports 0% difference.",
    "",
  );
  lines.push("## Screens", "", row(["width", "file", "page height"]), row(["---", "---", "---"]));
  for (const [w, s] of Object.entries(bp.screens)) lines.push(row([w, `\`${s.file}\``, `${s.height}px`]));
  lines.push("");

  lines.push("## Sections (top to bottom)", "", row(["#", "section", "box [x, y, w, h]", "background", "crop"]), row(["---", "---", "---", "---", "---"]));
  for (const s of bp.sections) lines.push(row([s.index, s.name + (s.position ? ` (${s.position})` : ""), JSON.stringify(s.box), s.background ?? "", s.screenshot ? `\`${s.screenshot}\`` : ""]));
  lines.push("");

  lines.push("## Fonts", "");
  if (bp.fonts.length) {
    lines.push("```css");
    for (const f of bp.fonts) {
      if (!f.file) continue;
      const fmt = f.file.endsWith(".woff2") ? "woff2" : f.file.endsWith(".woff") ? "woff" : f.file.endsWith(".otf") ? "opentype" : "truetype";
      lines.push(`@font-face { font-family: "${f.family}"; src: url("./${f.file}") format("${fmt}"); font-weight: ${f.weight}; font-style: ${f.style}; font-display: swap;${f.unicodeRange ? ` unicode-range: ${f.unicodeRange};` : ""} }`);
    }
    lines.push("```", "");
    const missing = bp.fonts.filter((f) => f.missing);
    if (missing.length) lines.push(`Not downloadable: ${missing.map((f) => `${f.family} ${f.weight}`).join(", ")} (check the license or find the same file).`, "");
  } else lines.push("No web fonts: the page uses system fonts (see the type scale).", "");

  lines.push("## Palette", "", row(["text colors", "uses", "", "backgrounds", "uses"]), row(["---", "---", "---", "---", "---"]));
  for (let i = 0; i < Math.max(brand.textColors.length, brand.backgroundColors.length) && i < 16; i++) {
    const t = brand.textColors[i];
    const b = brand.backgroundColors[i];
    lines.push(row([t ? `\`${t.color}\`` : "", t?.uses ?? "", "", b ? `\`${b.color}\`` : "", b?.uses ?? ""]));
  }
  lines.push("");

  lines.push("## Type scale (most used first)", "", row(["family", "size", "weight", "line-height", "letter-spacing", "uses (chars)"]), row(["---", "---", "---", "---", "---", "---"]));
  for (const t of brand.typeScale.slice(0, 20)) lines.push(row([t.family, t.size, t.weight, t.lineHeight, t.letterSpacing, t.uses]));
  lines.push("");

  if (Object.keys(brand.cssVariables).length) {
    const entries = Object.entries(brand.cssVariables);
    lines.push(`## CSS variables (${entries.length})`, "", "```css", ":root {");
    for (const [k, v] of entries.slice(0, 150)) lines.push(`  ${k}: ${v};`);
    if (entries.length > 150) lines.push(`  /* …${entries.length - 150} more in brand.json */`);
    lines.push("}", "```", "");
  }

  const list = (title, items, fmt) => {
    if (!items.length) return;
    lines.push(`## ${title}`, "", ...items.map(fmt), "");
  };
  list("Radii", brand.radii, (r) => `- \`${r.value}\` × ${r.uses}`);
  list("Shadows", brand.shadows, (r) => `- \`${r.value}\` × ${r.uses}`);
  list("Gradients", brand.gradients, (r) => `- \`${r.value}\` × ${r.uses}`);
  list("Spacing values", brand.spacing.slice(0, 16), (r) => `- \`${r.value}\` × ${r.uses}`);
  list("Breakpoints (from the CSS)", brand.breakpoints.slice(0, 16), (r) => `- \`${r.query}\` × ${r.uses}`);

  lines.push("## Assets", "", row(["role", "file", "label", "rendered at", "used"]), row(["---", "---", "---", "---", "---"]));
  const order = ["logo", "partner-logo", "favicon", "apple-touch-icon", "og-image", "hero", "hero-video", "background", "illustration", "image", "thumbnail", "avatar", "icon", "decoration", "video", "poster", "canvas", "manifest"];
  for (const a of [...bp.assets].sort((x, y) => order.indexOf(x.role) - order.indexOf(y.role))) {
    const u = a.usedAt?.[0];
    lines.push(row([a.role, a.file ? `\`${a.file}\`` : `missing (${a.url ?? ""})`, a.label ?? "", u ? `${u.box[2]}×${u.box[3]} at (${u.box[0]}, ${u.box[1]})${u.objectFit ? `, object-fit ${u.objectFit}` : ""}${u.backgroundSize && u.backgroundSize !== "auto" ? `, bg-size ${u.backgroundSize}` : ""}` : "", a.usedAt?.length ?? 0]));
  }
  lines.push("");

  if (bp.frames.length) list("Embedded frames (rebuild or embed these)", bp.frames, (f) => `- ${f.title ?? ""} \`${f.src}\` at ${JSON.stringify(f.box)}`);
  if (bp.scrollContainers.length)
    list("Inner scroll containers (the full-page screenshot only shows what fits)", bp.scrollContainers, (s) => `- \`${s.sel}\`: ${s.scrollHeight}px of content in a ${s.clientHeight}px box`);

  lines.push(`## layout.json`, "", `${layout.elements.length} visible elements. Look elements up by \`sel\` (a CSS path in the captured page) or by position (\`boxes\`).`, "");
  return lines.join("\n");
}
