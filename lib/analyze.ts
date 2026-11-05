import type { ConvertEnvironment, HtmlParser } from "./converter";

export type HtmlAnalysis = {
  title: string;
  bytes: number;
  elementCount: number;
  topTags: Record<string, number>;
  isSingleFileCapture: boolean;
  baseHref?: string;
  canonicalUrl?: string;
  scripts: { inline: number; external: string[]; modules: number; jsonLd: number };
  styles: { inlineBlocks: number; linkedStylesheets: string[]; inlineStyleAttributes: number };
  dataUris: number;
  relativeResourceUrls: string[];
  inlineEventHandlers: Record<string, number>;
  forms: { count: number; actions: string[] };
  media: { images: number; videos: number; audios: number; iframes: number; svgs: number; canvases: number };
  customElements: string[];
  frameworkHints: string[];
  topLevelSections: { tag: string; id?: string; className?: string; heading?: string }[];
  suggestions: string[];
};

/** Quick structural survey of an HTML document so an agent can plan a conversion. */
export function analyzeHtml(html: string, env: ConvertEnvironment & { parseHtml: HtmlParser }): HtmlAnalysis {
  const doc = env.parseHtml(html);
  const all = [...doc.querySelectorAll("*")];

  const tagCounts = new Map<string, number>();
  const customElements = new Set<string>();
  const handlers: Record<string, number> = {};
  let inlineStyleAttributes = 0;
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    if (tag.includes("-")) customElements.add(tag);
    if (el.hasAttribute("style")) inlineStyleAttributes += 1;
    for (const attr of el.attributes) {
      const name = attr.name.toLowerCase();
      if (/^on[a-z]/.test(name)) handlers[name] = (handlers[name] || 0) + 1;
    }
  }

  const scripts = [...doc.querySelectorAll("script")];
  const external = scripts.map((s) => s.getAttribute("src") || "").filter((src) => src && !src.startsWith("data:"));
  const jsonLd = scripts.filter((s) => (s.getAttribute("type") || "").toLowerCase() === "application/ld+json").length;
  const modules = scripts.filter((s) => (s.getAttribute("type") || "").toLowerCase() === "module").length;
  const inline = scripts.filter((s) => !s.getAttribute("src") && (s.textContent || "").trim()).length - jsonLd;

  const linkedStylesheets = [...doc.querySelectorAll("link[rel~='stylesheet']")]
    .map((l) => l.getAttribute("href") || "")
    .filter((href) => href && !href.startsWith("data:"));

  const relative = new Set<string>();
  for (const el of doc.querySelectorAll("[src], [poster], [srcset], link[href]")) {
    for (const attr of ["src", "poster", "href"]) {
      const value = el.getAttribute(attr);
      if (value && isRelative(value) && !(attr === "href" && el.tagName.toLowerCase() !== "link")) relative.add(value);
    }
  }

  const htmlLower = html.slice(0, 2_000_000).toLowerCase();
  const hints: string[] = [];
  const hint = (cond: boolean, label: string) => cond && hints.push(label);
  hint(Boolean(doc.getElementById("__next")) || htmlLower.includes("__next_data__") || htmlLower.includes("/_next/"), "Next.js");
  hint(htmlLower.includes("data-reactroot") || htmlLower.includes("react-dom"), "React");
  hint(htmlLower.includes("ng-version") || htmlLower.includes("_ngcontent"), "Angular");
  hint(/\sdata-v-[0-9a-f]{6,}/.test(htmlLower) || htmlLower.includes("__nuxt"), "Vue/Nuxt");
  hint(htmlLower.includes("svelte-"), "Svelte");
  hint(htmlLower.includes("x-data=") || htmlLower.includes("alpinejs"), "Alpine.js");
  hint(htmlLower.includes("hx-get") || htmlLower.includes("hx-post") || htmlLower.includes("htmx"), "htmx");
  hint(htmlLower.includes("wp-content") || htmlLower.includes("wp-includes"), "WordPress");
  hint(htmlLower.includes("data-wf-page") || htmlLower.includes("webflow"), "Webflow");
  hint(htmlLower.includes("data-framer") || htmlLower.includes("framerusercontent"), "Framer");
  hint(htmlLower.includes("squarespace"), "Squarespace");
  hint(htmlLower.includes("wix.com") || htmlLower.includes("wixstatic"), "Wix");
  hint(htmlLower.includes("shopify"), "Shopify");
  hint(htmlLower.includes("elementor"), "Elementor");
  hint(/class="[^"]*\b(?:flex|grid|px-\d|py-\d|text-(?:sm|lg|xl)|bg-[a-z]+-\d{2,3})\b/.test(htmlLower), "Tailwind-style utility classes");
  hint(htmlLower.includes("bootstrap"), "Bootstrap");
  hint(htmlLower.includes("gsap") || htmlLower.includes("scrolltrigger"), "GSAP");
  hint(htmlLower.includes("swiper"), "Swiper");

  const isSingleFileCapture = htmlLower.includes("saved with singlefile") || htmlLower.includes("hydrate capture");
  const dataUris = (html.match(/data:[a-z]+\/[a-z0-9.+-]+[;,]/gi) || []).length;

  const forms = [...doc.querySelectorAll("form")];
  const body = doc.body;
  let sectionRoot: Element = body;
  for (let i = 0; i < 4; i += 1) {
    const kids = [...sectionRoot.children].filter((c) => !["script", "style", "noscript", "template"].includes(c.tagName.toLowerCase()));
    if (kids.length !== 1) break;
    sectionRoot = kids[0];
  }
  const topLevelSections = [...sectionRoot.children]
    .filter((c) => !["script", "style", "noscript", "template", "link", "meta"].includes(c.tagName.toLowerCase()))
    .slice(0, 40)
    .map((c) => ({
      tag: c.tagName.toLowerCase(),
      id: c.id || undefined,
      className: (c.getAttribute("class") || "").slice(0, 80) || undefined,
      heading: (c.querySelector("h1,h2,h3")?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) || undefined,
    }));

  const media = {
    images: tagCounts.get("img") || 0,
    videos: tagCounts.get("video") || 0,
    audios: tagCounts.get("audio") || 0,
    iframes: tagCounts.get("iframe") || 0,
    svgs: tagCounts.get("svg") || 0,
    canvases: tagCounts.get("canvas") || 0,
  };

  const baseHref = doc.querySelector("base[href]")?.getAttribute("href") || undefined;
  const canonicalUrl = doc.querySelector("link[rel~='canonical']")?.getAttribute("href") || undefined;

  const suggestions: string[] = [];
  if (relative.size && !isSingleFileCapture) {
    suggestions.push(
      `${relative.size} relative resource URL(s) found. Pass baseUrl (e.g. ${canonicalUrl || baseHref || "the page's original URL"}) to hydrate_convert_html, or capture the page with hydrate_capture_url so assets are inlined.`,
    );
  }
  if (inline > 0 || external.length > 0) {
    suggestions.push(
      "The page has scripts. Convert with removeScripts=false to keep behaviour via HydrateRuntime first, then port interactions to React and reconvert/clean up with removeScripts=true.",
    );
  }
  if (Object.keys(handlers).length) suggestions.push("Inline on* handlers will be stripped; re-implement them as React event props in \"use client\" components.");
  if (canvasHeavy(media)) suggestions.push("Canvas/WebGL content is drawn by scripts and will be blank without them.");
  if (hints.includes("Next.js") || hints.includes("React")) {
    suggestions.push("The source was already React-rendered: the markup converts cleanly, but client behaviour lives in the original JS bundles.");
  }
  if (topLevelSections.length >= 2) suggestions.push(`splitComponents=true will create ~${topLevelSections.length} section components.`);

  return {
    title: (doc.querySelector("head > title")?.textContent || doc.title || "").replace(/\s+/g, " ").trim(),
    bytes: html.length,
    elementCount: all.length,
    topTags: Object.fromEntries([...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)),
    isSingleFileCapture,
    baseHref,
    canonicalUrl,
    scripts: { inline: Math.max(0, inline), external: [...new Set(external)].slice(0, 30), modules, jsonLd },
    styles: { inlineBlocks: doc.querySelectorAll("style").length, linkedStylesheets: linkedStylesheets.slice(0, 30), inlineStyleAttributes },
    dataUris,
    relativeResourceUrls: [...relative].slice(0, 25),
    inlineEventHandlers: handlers,
    forms: { count: forms.length, actions: forms.map((f) => f.getAttribute("action") || "").filter(Boolean).slice(0, 10) },
    media,
    customElements: [...customElements].slice(0, 30),
    frameworkHints: hints,
    topLevelSections,
    suggestions,
  };
}

function canvasHeavy(media: { canvases: number }): boolean {
  return media.canvases > 0;
}

function isRelative(value: string): boolean {
  if (!value || value.startsWith("#") || value.startsWith("//")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(value);
}
