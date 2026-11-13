/**
 * Project hygiene for clones: every file the app ships gets a readable name and a place, the way a person would lay
 * out a codebase, decided by fixed rules (no model involved):
 *
 *   public/images/<section>/<name>.<ext>     page images, grouped by the section they appear in
 *   public/images/logos|icons|avatars|backgrounds/<name>.<ext>
 *   public/videos/<name>.mp4                 page videos (streamed ones rebuilt as files)
 *   public/videos/recordings/<name>.mp4      recordings of canvases (and their stills in images/recordings/)
 *   public/fonts/<family>-<weight>[-italic].<ext>
 *   public/animations/<name>.riv|.json       Rive / Lottie files
 *
 * A file's name comes from, in order: the site's own file name when it means something (Next.js image URLs are
 * unwrapped: /_next/image?url=/media/hero-illustration.7100a376.jpg → hero-illustration), the image's alt text, the
 * label Doppel gave it when that isn't a CSS class name, the heading it sits under. Every srcset size keeps its
 * image's name plus the size (hero-illustration-640w.jpg). Identical files collapse to one. Every reference in code,
 * CSS and the motion timeline follows the move.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fontFamilyFromFile } from "./font-name";
import { imageSize } from "./image-size";

type GeneratedFile = { path: string; content: string | Uint8Array; binary?: boolean };
type Usage = { el?: string | null; near?: string; landmark?: string };
type BlueprintAsset = { file: string | null; role: string; kind?: string; label?: string; alt?: string | null; url?: string; usedAt?: Usage[] };
type Responsive = { el: string; img: string | null; candidates: { url: string; d: string; file: string | null }[] };
type Font = { family: string; weight: string | number; style: string; file: string | null };
type Section = { el: string; name?: string; heading?: string; box: number[] };
type LayoutEl = { id: string; tag: string; parent?: string; text?: string; boxes: Record<string, number[]> };

/** What we know about one file, from the blueprint, the motion timeline or the code that uses it. */
type Info = {
  kind: "image" | "video" | "font" | "animation" | "recording" | "other";
  role?: string;
  url?: string;
  alt?: string;
  label?: string;
  section?: string;
  variantOf?: Info;
  descriptor?: string;
  font?: { family: string; weight: string; style: string; subset?: string };
  recording?: { name: string; width: number };
  /** The heading or card title closest to it (names icons and images that have nothing better). */
  near?: string;
  /** Another file in the same <video>/<picture> whose name this one shares (hero.webm next to hero.mp4). */
  siblingOf?: string;
  /** The file's current name when it already means something (stay-productive_hotkeys.riv). */
  own?: string;
};

const sha = (b: Uint8Array | string) => createHash("sha1").update(b).digest("hex");
const ext = (p: string) => (p.match(/\.([a-z0-9]+)$/i)?.[1] ?? "bin").toLowerCase();

/** kebab-case, at most `words` words, ASCII only. */
const STOP = new Set(["a", "an", "the", "and", "or", "for", "of", "to", "in", "on", "at", "with", "your", "our", "my", "by", "from", "is", "are"]);
export function slugify(text: string, words = 4, { camel = false } = {}): string {
  let t = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  if (camel) t = t.replace(/([a-z])([A-Z])/g, "$1 $2");
  const list = t
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, words);
  while (list.length > 1 && STOP.has(list.at(-1)!)) list.pop();
  return list.join("-");
}
/** A heading as a folder name: its first sentence, a few words ("Sync with GitHub. Both ways." → sync-with-github). */
const headingSlug = (h: string | undefined) => (h ? slugify(h.split(/[.!?|·–—:]\s/)[0], 4) || undefined : undefined);
/** Link text glued to an icon ("SlackJoin the conversation", "LinkedInGet updates") → the brand word (slack, linkedin). */
function iconWord(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const first = label.trim().split(/\s+/)[0];
  const glued = first.match(/^(.*[a-z0-9.])([A-Z][a-z]+)$/);
  const word = glued && label.trim().includes(" ") ? glued[1] : null;
  return word ? slugify(word, 2) || undefined : undefined;
}

// Tailwind / utility class names: never a file name.
const UTILITY = /^-?(w|h|size|min|max|p[xytrbl]?|m[xytrbl]?|leading|tracking|text|font|bg|from|to|via|pointer|overflow|absolute|relative|fixed|sticky|static|flex|grid|inline|block|hidden|contents|rounded|inset|top|left|right|bottom|z|opacity|object|aspect|shrink|grow|basis|order|col|row|gap|space|border|outline|shadow|ring|blur|brightness|scale|rotate|translate|skew|transform|transition|duration|ease|delay|animate|select|cursor|sr|not|group|peer|dark|sm|md|lg|xl|2xl|xs|items|justify|content|self|place|float|clear|isolate|mix|fill|stroke|container|mx|my|decoration|underline|truncate|whitespace|break|list|appearance|will|origin|filter|backdrop|invert|drop|hue|saturate|sepia|grayscale|visible|invisible)(-|$)/;
const GENERIC = /^(image|img|images|picture|photo|file|asset|assets|media|download|index|default|src|original|untitled|placeholder|thumb|thumbnail|icon|logo|video|poster|bg|background|large|small|medium|full|main|cover|banner|hero|frame|copy|new|final|v\d+|\d+|[a-f0-9]{6,}|[a-z0-9]{20,})$/i;

/** The site's own name for a file, when it carries meaning. */
function urlName(url: string | undefined): { name: string; parent: string } | null {
  if (!url || url.startsWith("data:") || url.startsWith("blob:")) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // Next.js / image CDNs wrap the real file: /_next/image?url=%2Fmedia%2Fhero.7100a376.jpg&w=640
  const inner = u.searchParams.get("url") ?? u.searchParams.get("src");
  if (inner && /\/_next\/image|\/_vercel\/image|\/cdn-cgi\/image|\/image\b/.test(u.pathname)) return urlName(new URL(inner, u).href);
  const parts = decodeURIComponent(u.pathname).split("/").filter(Boolean);
  const file = parts.at(-1) ?? "";
  const stem = file
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[.-](?=[a-z0-9]*\d)[a-z0-9]{6,12}$/i, "") // content hashes: hero.7100a376, logo-3fa9c1b2
    .replace(/@\dx$/i, "");
  const raw = slugify(parts.at(-2) ?? "", 3);
  const parent = !raw || GENERIC.test(raw) || ["static", "media", "uploads", "assets", "images", "img", "videos", "files", "public", "next", "chunks", "pages", "home"].includes(raw) ? "" : raw;
  const name = slugify(stem, 5);
  if (!name || /^[a-f0-9-]{12,}$/.test(name)) return null;
  // A generic name (hero.mp4) is fine inside a meaningful folder (…/hero/hero.mp4 → hero, …/cta/clock.mp4 → clock).
  if (GENERIC.test(name)) return parent ? { name: parent === name ? name : `${parent}-${name}`, parent: "" } : null;
  return { name, parent };
}

/** A label is usable as a name only if it reads like words, not like CSS. */
function goodLabel(label: string | undefined): string | null {
  if (!label) return null;
  const words = label.trim().split(/\s+/);
  if (words.some((w) => UTILITY.test(w) || /[[\]:/]/.test(w))) return null;
  const s = slugify(label, 3, { camel: true });
  return s && !GENERIC.test(s) ? s : null;
}

/** next/font and bundlers rename families (__Inter_f367f3, "Inter Fallback"): the family people know. */
const familyName = (f: string) => f.replace(/^["']|["']$/g, "").replace(/^_+/, "").replace(/[_\s-][a-f0-9]{6}$/i, "").replace(/\s+Fallback$/i, "").trim();
/** The script a unicode-range subset covers, as Google Fonts names them. */
function subsetOf(range: string | undefined): string | undefined {
  if (!range) return undefined;
  const spans = [...range.matchAll(/U\+([0-9A-F?]+)(?:-([0-9A-F]+))?/gi)].map((m) => {
    const a = Number.parseInt(m[1].replace(/\?/g, "0"), 16);
    return [a, m[2] ? Number.parseInt(m[2], 16) : Number.parseInt(m[1].replace(/\?/g, "F"), 16)];
  });
  const has = (lo: number, hi: number) => spans.some(([a, b]) => a <= hi && b >= lo);
  if (has(0x0460, 0x052f)) return "cyrillic-ext";
  if (has(0x0400, 0x045f)) return "cyrillic";
  if (has(0x1f00, 0x1fff)) return "greek-ext";
  if (has(0x0370, 0x03ff)) return "greek";
  if (has(0x1ea0, 0x1ef9)) return "vietnamese";
  if (has(0x0590, 0x05ff)) return "hebrew";
  if (has(0x0600, 0x06ff)) return "arabic";
  if (has(0x0900, 0x097f)) return "devanagari";
  if (has(0x0000, 0x00ff)) return "latin";
  if (has(0x0100, 0x024f) || has(0x1e00, 0x1eff)) return "latin-ext";
  return undefined;
}

const ROLE_DIR: Record<string, string> = { logo: "logos", "partner-logo": "logos", icon: "icons", favicon: "icons", "apple-touch-icon": "icons", avatar: "avatars", background: "backgrounds", decoration: "backgrounds", pattern: "backgrounds" };

export async function tidyAssets(files: GeneratedFile[], captureDir: string): Promise<{ renamed: number; deduped: number; layout: Record<string, number> }> {
  const bpDir = join(captureDir, "blueprint");
  const json = async <T>(name: string, fallback: T): Promise<T> => {
    try {
      return JSON.parse(await readFile(join(bpDir, name), "utf8")) as T;
    } catch {
      return fallback;
    }
  };
  const assets = await json<BlueprintAsset[]>("assets.json", []);
  const responsive = await json<Responsive[]>("responsive.json", []);
  const bp = await json<{ fonts?: Font[]; sections?: Section[]; widths?: number[] }>("blueprint.json", {});
  const layout = await json<{ elements?: LayoutEl[] }>("layout.json", {});
  const elById = new Map((layout.elements ?? []).map((e) => [String(e.id), e]));
  const firstWidth = String(bp.widths?.[0] ?? 1440);

  // Section headings (h1/h2) in page order: an element belongs to the last one above it.
  const headings = (layout.elements ?? [])
    .filter((e) => /^h[12]$/.test(e.tag) && e.text && e.boxes?.[firstWidth])
    .map((e) => ({ y: e.boxes[firstWidth][1], slug: headingSlug(e.text) }))
    .filter((h) => h.slug)
    .sort((a, b) => a.y - b.y);
  /** The heading of the section an element sits in. */
  const sectionOf = (id: string | null | undefined): string | undefined => {
    const box = id ? elById.get(String(id))?.boxes?.[firstWidth] : undefined;
    if (!box) return undefined;
    const y = box[1] + box[3] / 2;
    const above = headings.filter((h) => h.y <= y + 40).at(-1);
    if (above) return above.slug;
    const s = (bp.sections ?? []).filter((x) => y >= x.box[1] && y < x.box[1] + x.box[3]).sort((a, b) => a.box[3] - b.box[3])[0];
    return s ? headingSlug(s.heading || s.name) : undefined;
  };
  /** The nearest bit of text that titles an element (a card's heading for the canvas inside it). */
  const titleOf = (id: string): string | undefined => {
    const el = elById.get(id);
    const box = el?.boxes?.[firstWidth];
    if (!el || !box) return undefined;
    const children = new Map<string, LayoutEl[]>();
    for (const e of layout.elements ?? []) if (e.parent) (children.get(String(e.parent)) ?? children.set(String(e.parent), []).get(String(e.parent))!).push(e);
    for (let p = el.parent ? elById.get(String(el.parent)) : undefined, hops = 0; p && hops < 6; p = p.parent ? elById.get(String(p.parent)) : undefined, hops++) {
      const pb = p.boxes?.[firstWidth];
      if (pb && pb[2] * pb[3] > box[2] * box[3] * 6) break;
      const stack = [...(children.get(String(p.id)) ?? [])];
      while (stack.length) {
        const c = stack.shift()!;
        if (/^(h[1-6]|strong|b)$/.test(c.tag) && c.text) return c.text;
        stack.push(...(children.get(String(c.id)) ?? []));
      }
    }
    return undefined;
  };

  // Catalog: content hash → what the file is.
  const byHash = new Map<string, Info>();
  const add = async (rel: string | null | undefined, info: Info) => {
    if (!rel || !existsSync(join(bpDir, rel))) return;
    const h = sha(await readFile(join(bpDir, rel)));
    if (!byHash.has(h)) byHash.set(h, info);
  };
  const assetInfo = new Map<BlueprintAsset, Info>();
  for (const a of assets) {
    const u = a.usedAt?.[0];
    const info: Info = {
      kind: a.kind === "video" ? "video" : a.kind === "lottie" || a.kind === "rive" ? "animation" : "image",
      role: a.role,
      url: a.url,
      alt: a.alt ?? undefined,
      label: a.label,
      section: sectionOf(u?.el) ?? headingSlug(u?.near),
      near: u?.near,
    };
    assetInfo.set(a, info);
    await add(a.file, info);
  }
  for (const r of responsive) {
    const owner = assets.find((a) => a.usedAt?.some((u) => String(u.el) === String(r.img ?? r.el)));
    const base: Info = owner ? assetInfo.get(owner)! : { kind: "image", section: sectionOf(r.img ?? r.el) };
    for (const c of r.candidates) await add(c.file, { kind: "image", variantOf: base, descriptor: c.d, url: c.url });
  }
  for (const f of bp.fonts ?? []) await add(f.file, { kind: "font", font: { family: f.family, weight: String(f.weight), style: f.style, subset: subsetOf((f as { unicodeRange?: string }).unicodeRange) } });

  // Canvas recordings, from the motion timeline in the project.
  const tlFile = files.find((f) => f.path === "public/doppel/motion/timeline.json" && typeof f.content === "string");
  const recordings = new Map<string, Info>(); // "/doppel/replay/x.mp4" → info
  if (tlFile) {
    const tl = JSON.parse(tlFile.content as string) as { byWidth?: Record<string, { tracks?: { kind?: string; rootId?: string; src?: string; poster?: string }[] }> };
    for (const [w, rec] of Object.entries(tl.byWidth ?? {})) {
      for (const t of rec.tracks ?? []) {
        if (!t.kind || !["video", "image", "island"].includes(t.kind) || !t.rootId) continue;
        const name = slugify(titleOf(String(t.rootId)) ?? "", 3) || [sectionOf(t.rootId), "canvas"].filter(Boolean).join("-");
        for (const src of [t.src, t.poster]) if (src?.startsWith("/doppel/replay/")) recordings.set(src, { kind: "recording", recording: { name, width: Number(w) } });
      }
    }
  }

  // Media the motion recorder downloaded (markup a script builds after load): it kept each file's original URL.
  const replaySources = new Map<string, string>();
  for (const dir of ["motion", "animations"]) {
    try {
      const map = JSON.parse(await readFile(join(bpDir, dir, "replay", "sources.json"), "utf8")) as Record<string, string>;
      for (const [name, url] of Object.entries(map)) replaySources.set(`/doppel/replay/${name}`, url);
    } catch {
      /* none */
    }
  }

  // Fallback for anything else: the component and tag that use it.
  const texts = files.filter((f) => typeof f.content === "string" && /\.(tsx?|jsx?|css|json|html)$/.test(f.path));
  const fromCode = (url: string, p: string): Info => {
    const kind: Info["kind"] = /\.(woff2?|ttf|otf|eot)$/i.test(p) ? "font" : /\.(mp4|webm|mov|m4v)$/i.test(p) ? "video" : /\.(riv|lottie)$/i.test(p) ? "animation" : /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i.test(p) ? "image" : "other";
    for (const f of texts) {
      const c = f.content as string;
      const at = c.indexOf(url);
      if (at < 0) continue;
      if (kind === "font") {
        const block = c.slice(c.lastIndexOf("@font-face", at), at);
        const family = block.match(/font-family\s*:\s*["']?([^;"'}]+)/i)?.[1]?.trim();
        const weight = block.match(/font-weight\s*:\s*([^;}]+)/i)?.[1]?.trim() ?? "400";
        const style = /font-style\s*:\s*italic/i.test(block) ? "italic" : "normal";
        const range = c.slice(at, c.indexOf("}", at)).match(/unicode-range\s*:\s*([^;}]+)/i)?.[1] ?? block.match(/unicode-range\s*:\s*([^;}]+)/i)?.[1];
        if (family) return { kind, font: { family, weight, style, subset: subsetOf(range) } };
      }
      // A <video> or <picture> with several sources: they share one name.
      for (const wrap of ["video", "picture"]) {
        const open = c.lastIndexOf(`<${wrap}`, at);
        const close = c.indexOf(`</${wrap}>`, at);
        if (open >= 0 && close > at && c.indexOf(`</${wrap}>`, open) === close) {
          const other = [...c.slice(open, close).matchAll(/"(\/[^"\s]+\.(?:mp4|webm|mov|m4v|png|jpe?g|webp|avif|gif))"/g)].map((m) => m[1]).find((u) => u !== url);
          if (other) return { kind, siblingOf: other };
        }
      }
      const tag = c.slice(c.lastIndexOf("<", at), c.indexOf(">", at) + 1);
      const alt = tag.match(/\balt=\{?"([^"]+)"/)?.[1];
      const id = tag.match(/data-doppel-id=\{?"(\d+)"/)?.[1];
      const comp = f.path.match(/components\/generated\/(\w+)\.tsx$/)?.[1];
      // A component's section: the page heading it's named after (HulyMetaBrain → huly-metabrain), else its words.
      const compSlug = comp ? slugify(comp.replace(/(Section|Item|Card|Part|Content)\d*/g, "").replace(/\d+$/, ""), 4, { camel: true }) : undefined;
      const fromHeading = compSlug ? headings.find((x) => x.slug!.replace(/-/g, "") === compSlug.replace(/-/g, ""))?.slug : undefined;
      return { kind, alt, section: sectionOf(id) ?? fromHeading ?? compSlug, near: id ? titleOf(id) : undefined, own: ownName(p) };
    }
    return { kind, own: ownName(p) };
  };

  /** A file's current name, if it says something (not 0014-src, not a class name). */
  function ownName(p: string): string | undefined {
    const stem = (p.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "").replace(/^\d{3,}-/, "");
    if (!stem || /^(src|srcset|css|href|poster|data)(-\d+)?$/.test(stem) || stem.split(/[-_]/).some((w) => UTILITY.test(w))) return undefined;
    const s = slugify(stem.replace(/_/g, " "), 5);
    return s && !GENERIC.test(s) ? s : undefined;
  }

  /** Folder and stem for a file. */
  const place = (info: Info, p: string): { dir: string; stem: string; parent: string } => {
    if (info.variantOf) {
      const base = place(info.variantOf, p);
      // When the image itself has no good name, a size's own URL often does (/media/calendar.74569b09.png&w=640).
      const own = urlName(info.url)?.name;
      const stem = own && /^(image|thumbnail|icon|file)(-\d+)?$/.test(base.stem) ? own : base.stem;
      return { ...base, stem: `${stem}-${info.descriptor}` };
    }
    if (info.kind === "font" && info.font) {
      const w = String(info.font.weight).replace(/\s+/g, "-");
      return { dir: "fonts", stem: [slugify(familyName(info.font.family), 4, { camel: true }), w, info.font.style !== "normal" ? info.font.style : "", info.font.subset ?? ""].filter(Boolean).join("-"), parent: "" };
    }
    if (info.kind === "recording" && info.recording) {
      return { dir: /\.(mp4|webm)$/i.test(p) ? "videos/recordings" : "images/recordings", stem: `${info.recording.name}-${info.recording.width}`, parent: "" };
    }
    const fromUrl = urlName(info.url);
    const icon = !!info.role && ["icon", "favicon", "apple-touch-icon"].includes(info.role);
    const named =
      fromUrl?.name ??
      (info.alt ? slugify(info.alt, 5) || null : null) ??
      (icon ? iconWord(info.label) : undefined) ??
      goodLabel(info.label) ??
      (info.near && headingSlug(info.near) !== info.section ? headingSlug(info.near) : undefined) ??
      info.own ??
      null;
    if (info.kind === "video") {
      // Short names read better with their folder on the site: work-together/call → work-together-call.
      const stem = named && fromUrl?.parent && named === fromUrl.name && named.length <= 6 ? `${fromUrl.parent}-${named}` : named;
      return { dir: "videos", stem: stem ?? [info.section, "video"].filter(Boolean).join("-"), parent: stem ? fromUrl?.parent || info.section || "" : "" };
    }
    if (info.kind === "animation") return { dir: "animations", stem: named ?? [info.section, "animation"].filter(Boolean).join("-"), parent: fromUrl?.parent || "" };
    if (info.kind === "font") return { dir: "fonts", stem: named ?? "font", parent: "" };
    if (info.kind === "other") return { dir: "files", stem: named ?? "file", parent: "" };
    const roleDir = info.role ? ROLE_DIR[info.role] : undefined;
    const dir = roleDir ? `images/${roleDir}` : `images/${info.section || "shared"}`;
    return { dir, stem: named ?? (info.role && !["image", "thumbnail", "hero"].includes(info.role) ? info.role : "image"), parent: fromUrl?.parent || "" };
  };

  // Plan every move.
  const moves = new Map<string, string>(); // "/assets/0014-src.mp4" -> "/videos/launch-demo.mp4"
  const target = new Map<string, string>(); // hash -> new public path
  const taken = new Map<string, string>(); // new public path -> hash
  const keep: GeneratedFile[] = [];
  const counts: Record<string, number> = {};
  let deduped = 0;
  const movable = (f: GeneratedFile) => f.path.startsWith("public/") && typeof f.content !== "string" && !f.path.startsWith("public/doppel/islands/") && !/^public\/(favicon\.ico|robots\.txt|manifest)/.test(f.path);
  const planned = new Map<GeneratedFile, { from: string; h: string; dir: string; stem: string; parent: string; e: string; sibling?: string }>();
  const stemCount = new Map<string, Set<string>>(); // dir/stem.ext -> distinct hashes
  // Identical files share one name: take what the best-known copy says (a recorder download knows its URL; the same
  // bytes extracted from the snapshot don't).
  const fromsByHash = new Map<string, string[]>();
  for (const f of files) {
    if (!movable(f)) continue;
    const h = sha(f.content);
    (fromsByHash.get(h) ?? fromsByHash.set(h, []).get(h)!).push(`/${f.path.replace(/^public\//, "")}`);
  }
  for (const f of files) {
    if (!movable(f)) continue;
    const from = `/${f.path.replace(/^public\//, "")}`;
    const h = sha(f.content);
    const copies = fromsByHash.get(h) ?? [from];
    const rec = copies.map((x) => recordings.get(x)).find(Boolean);
    const src = copies.map((x) => replaySources.get(x)).find(Boolean);
    let info = byHash.get(h) ?? rec ?? fromCode(from, f.path);
    if (!byHash.has(h) && !rec && src) info = { ...info, url: src, siblingOf: undefined };
    // A srcset size is named by the width it really has, not the one the server's URL asked for.
    if (info.variantOf && /w$/.test(info.descriptor ?? "")) {
      const size = imageSize(f.content as Uint8Array);
      if (size) info = { ...info, descriptor: `${size.width}w` };
    }
    // A font's own name beats the one a bundler gave its @font-face (__esbuild_b38aaf → ES Build Neutral).
    if (/\.(woff2?|ttf|otf)$/i.test(f.path)) {
      const family = fontFamilyFromFile(f.content as Uint8Array);
      if (family) info = { ...info, kind: "font", font: { weight: "400", style: "normal", ...info.font, family } };
    }
    const pl = place(info, f.path);
    const e = ext(f.path);
    planned.set(f, { from, h, ...pl, stem: pl.stem || "file", e, sibling: info.siblingOf });
  }
  // Sources of one <video>/<picture> share the name of the one we know (hero.webm beside hero.mp4).
  const byFrom = new Map([...planned.values()].map((x) => [x.from, x]));
  for (const x of planned.values()) {
    const sib = x.sibling ? byFrom.get(x.sibling) : undefined;
    if (sib && !sib.sibling) Object.assign(x, { dir: sib.dir, stem: sib.stem, parent: sib.parent });
  }
  for (const x of planned.values()) {
    const k = `${x.dir}/${x.stem}.${x.e}`;
    (stemCount.get(k) ?? stemCount.set(k, new Set()).get(k)!).add(x.h);
  }
  for (const f of files) {
    const pl = planned.get(f);
    if (!pl) {
      keep.push(f);
      continue;
    }
    const { from, h, dir, parent, e } = pl;
    let { stem } = pl;
    const done = target.get(h);
    if (done) {
      moves.set(from, done);
      deduped++;
      continue;
    }
    // Two different files that would share a name both carry their folder on the site (stay-productive-waves, work-together-waves).
    if (parent && !stem.startsWith(parent) && (stemCount.get(`${dir}/${stem}.${e}`)?.size ?? 0) > 1) stem = `${parent}-${stem}`;
    let to = `/${dir}/${stem}.${e}`;
    for (let n = 2; taken.has(to); n++) to = `/${dir}/${stem}-${n}.${e}`;
    taken.set(to, h);
    target.set(h, to);
    if (to !== from) moves.set(from, to);
    f.path = `public${to}`;
    counts[dir.split("/")[0]] = (counts[dir.split("/")[0]] ?? 0) + 1;
    keep.push(f);
  }
  files.splice(0, files.length, ...keep);

  if (moves.size) {
    // Longest first, so /assets/0001-a.png never clobbers /assets/0001-a.png.webp.
    const order = [...moves.keys()].sort((a, b) => b.length - a.length);
    for (const f of files) {
      if (typeof f.content !== "string" || !/\.(tsx?|jsx?|css|json|md|html)$/.test(f.path)) continue;
      let c = f.content;
      for (const from of order) if (c.includes(from)) c = c.split(from).join(moves.get(from)!);
      f.content = c;
    }
  }
  return { renamed: moves.size - deduped, deduped, layout: counts };
}
