import { isKnownReactElement, isKnownReactProp } from "./react-dom-props";
import type { ConversionOptions, ConversionStats, GeneratedFile, GeneratedProject } from "./types";

/* ════════════════════════════════════════════════════════════════════════════
   Public API
   ════════════════════════════════════════════════════════════════════════════

   The converter is isomorphic: in the browser it uses the native DOMParser, on
   the server (MCP, tests) callers pass a `parseHtml` backed by jsdom.         */

export type HtmlParser = (html: string) => Document;

export type ConvertEnvironment = {
  parseHtml?: HtmlParser;
};

export type LogFn = (kind: string, detail: string) => void;

export const DEFAULT_CONVERSION_OPTIONS: ConversionOptions = {
  projectName: "converted-next-app",
  extractAssets: true,
  removeScripts: false,
  keepComments: false,
  includeReport: true,
  splitComponents: true,
};

/** Versions written into generated package.json files. Keep in step with Hydrate's own. */
export const GENERATED_DEPENDENCY_VERSIONS = {
  next: "^16.4.5",
  react: "^19.3.1",
  "react-dom": "^19.3.1",
  "@types/node": "^26.6.6",
  "@types/react": "^19.3.0",
  "@types/react-dom": "^19.3.0",
  typescript: "^6.0.3",
} as const;

/* ════════════════════════════════════════════════════════════════════════════
   Tables
   ════════════════════════════════════════════════════════════════════════════ */

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;
const SVG_NS = "http://www.w3.org/2000/svg";

const voidTags = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);

/** Elements whose surrounding whitespace never renders, so `{" "}` next to them is noise. */
const blockTags = new Set([
  "address", "article", "aside", "blockquote", "body", "br", "caption", "colgroup", "dd",
  "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer",
  "form", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup", "hr", "html",
  "legend", "li", "link", "main", "menu", "meta", "nav", "noscript", "ol", "optgroup",
  "option", "p", "pre", "script", "section", "style", "summary", "table", "tbody", "td",
  "template", "tfoot", "th", "thead", "title", "tr", "ul",
]);

/** Text inside these is whitespace-significant. */
const preserveWhitespaceTags = new Set(["pre", "textarea", "listing", "plaintext", "xmp"]);

/** Lowercase HTML attribute → React prop name. */
const attrNameMap = new Map(
  Object.entries({
    class: "className",
    for: "htmlFor",
    "accept-charset": "acceptCharset",
    accesskey: "accessKey",
    allowfullscreen: "allowFullScreen",
    allowtransparency: "allowTransparency",
    autocapitalize: "autoCapitalize",
    autocomplete: "autoComplete",
    autocorrect: "autoCorrect",
    autofocus: "autoFocus",
    autoplay: "autoPlay",
    autosave: "autoSave",
    cellpadding: "cellPadding",
    cellspacing: "cellSpacing",
    charset: "charSet",
    classid: "classID",
    colspan: "colSpan",
    contenteditable: "contentEditable",
    contextmenu: "contextMenu",
    controlslist: "controlsList",
    crossorigin: "crossOrigin",
    datetime: "dateTime",
    disablepictureinpicture: "disablePictureInPicture",
    disableremoteplayback: "disableRemotePlayback",
    enctype: "encType",
    enterkeyhint: "enterKeyHint",
    fetchpriority: "fetchPriority",
    formaction: "formAction",
    formenctype: "formEncType",
    formmethod: "formMethod",
    formnovalidate: "formNoValidate",
    formtarget: "formTarget",
    frameborder: "frameBorder",
    hreflang: "hrefLang",
    "http-equiv": "httpEquiv",
    imagesizes: "imageSizes",
    imagesrcset: "imageSrcSet",
    inputmode: "inputMode",
    itemid: "itemID",
    itemprop: "itemProp",
    itemref: "itemRef",
    itemscope: "itemScope",
    itemtype: "itemType",
    marginheight: "marginHeight",
    marginwidth: "marginWidth",
    maxlength: "maxLength",
    mediagroup: "mediaGroup",
    minlength: "minLength",
    nomodule: "noModule",
    novalidate: "noValidate",
    playsinline: "playsInline",
    popovertarget: "popoverTarget",
    popovertargetaction: "popoverTargetAction",
    radiogroup: "radioGroup",
    readonly: "readOnly",
    referrerpolicy: "referrerPolicy",
    rowspan: "rowSpan",
    spellcheck: "spellCheck",
    srcdoc: "srcDoc",
    srclang: "srcLang",
    srcset: "srcSet",
    tabindex: "tabIndex",
    usemap: "useMap",
    "xlink:actuate": "xlinkActuate",
    "xlink:arcrole": "xlinkArcrole",
    "xlink:href": "xlinkHref",
    "xlink:role": "xlinkRole",
    "xlink:show": "xlinkShow",
    "xlink:title": "xlinkTitle",
    "xlink:type": "xlinkType",
    "xml:base": "xmlBase",
    "xml:lang": "xmlLang",
    "xml:space": "xmlSpace",
    "xmlns:xlink": "xmlnsXlink",
  }),
);

const svgTagNameMap = new Map(
  Object.entries({
    altglyph: "altGlyph",
    altglyphdef: "altGlyphDef",
    altglyphitem: "altGlyphItem",
    animatecolor: "animateColor",
    animatemotion: "animateMotion",
    animatetransform: "animateTransform",
    clippath: "clipPath",
    feblend: "feBlend",
    fecolormatrix: "feColorMatrix",
    fecomponenttransfer: "feComponentTransfer",
    fecomposite: "feComposite",
    feconvolvematrix: "feConvolveMatrix",
    fediffuselighting: "feDiffuseLighting",
    fedisplacementmap: "feDisplacementMap",
    fedistantlight: "feDistantLight",
    fedropshadow: "feDropShadow",
    feflood: "feFlood",
    fefunca: "feFuncA",
    fefuncb: "feFuncB",
    fefuncg: "feFuncG",
    fefuncr: "feFuncR",
    fegaussianblur: "feGaussianBlur",
    feimage: "feImage",
    femerge: "feMerge",
    femergenode: "feMergeNode",
    femorphology: "feMorphology",
    feoffset: "feOffset",
    fepointlight: "fePointLight",
    fespecularlighting: "feSpecularLighting",
    fespotlight: "feSpotLight",
    fetile: "feTile",
    feturbulence: "feTurbulence",
    foreignobject: "foreignObject",
    glyphref: "glyphRef",
    lineargradient: "linearGradient",
    radialgradient: "radialGradient",
    textpath: "textPath",
  }),
);

const booleanAttrs = new Set([
  "allowFullScreen", "async", "autoFocus", "autoPlay", "checked", "controls", "default",
  "defaultChecked", "defer", "disabled", "disablePictureInPicture", "disableRemotePlayback",
  "formNoValidate", "hidden", "inert", "itemScope", "loop", "multiple", "muted", "noModule",
  "noValidate", "open", "playsInline", "readOnly", "required", "reversed", "selected",
]);

/** Input types where React accepts a plain `value` without onChange. */
const valueSafeInputTypes = new Set(["button", "checkbox", "hidden", "image", "radio", "reset", "submit"]);

/** Attributes holding a URL we may need to rewrite (data URI extraction / base URL resolution). */
const urlAttrs = new Set(["href", "src", "poster", "action", "formaction", "xlink:href", "background", "data"]);
/** URL attributes that load a resource (a broken relative path here means a missing image/video). */
const resourceUrlAttrs = new Set(["src", "poster", "srcset", "background", "data"]);
/** Elements whose href loads a resource rather than navigating. */
const resourceHrefTags = new Set(["link", "use", "image", "feimage"]);

const validJsxAttrName = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

/** HTML props typed as `number` in @types/react — a string value fails the type check. */
const numericProps = new Set([
  "tabIndex", "rows", "cols", "colSpan", "rowSpan", "maxLength", "minLength", "size", "span",
  "start", "marginHeight", "marginWidth", "high", "low", "optimum",
]);

/** Enumerated props typed as string unions in @types/react; anything else is dropped. */
const enumeratedProps: Record<string, string[]> = {
  loading: ["eager", "lazy"],
  decoding: ["async", "auto", "sync"],
  fetchPriority: ["high", "low", "auto"],
  crossOrigin: ["", "anonymous", "use-credentials"],
  referrerPolicy: [
    "", "no-referrer", "no-referrer-when-downgrade", "origin", "origin-when-cross-origin",
    "same-origin", "strict-origin", "strict-origin-when-cross-origin", "unsafe-url",
  ],
  inputMode: ["none", "text", "tel", "url", "email", "numeric", "decimal", "search"],
  enterKeyHint: ["enter", "done", "go", "next", "previous", "search", "send"],
};

const mimeExt = new Map(
  Object.entries({
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/svg+xml": "svg",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
    "font/woff": "woff",
    "font/woff2": "woff2",
    "font/ttf": "ttf",
    "font/otf": "otf",
    "application/font-woff": "woff",
    "application/font-woff2": "woff2",
    "application/x-font-ttf": "ttf",
    "application/pdf": "pdf",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "text/css": "css",
    "text/plain": "txt",
    "application/octet-stream": "bin",
  }),
);

const extensionElementNames = new Set([
  "grammarly-desktop-integration",
  "grammarly-extension",
  "next-route-announcer",
]);

const extensionAttributeNames = new Set([
  "data-gr-ext-installed",
  "data-new-gr-c-s-check-loaded",
  "data-grammarly-shadow-root",
  "data-jam-capture",
]);

/** Component names we must never emit because they clash with generated code or React. */
const reservedComponentNames = new Set([
  "Page", "RootLayout", "HydrateRuntime", "Fragment", "React", "Component", "Suspense",
  "Image", "Link", "Script", "Head", "Html", "Body", "Metadata",
]);

/* ════════════════════════════════════════════════════════════════════════════
   Context
   ════════════════════════════════════════════════════════════════════════════ */

const WARN = {
  handlers: "Inline event handlers were removed — re-implement them as React event props",
  jsUrls: "`javascript:` URLs were removed (React blocks them)",
  important: "`!important` was dropped from inline styles (React inline styles cannot express it)",
  badAttrs: "Attributes that are not valid React props were dropped",
  relative: "Relative resource URLs were left as-is and will 404 unless the files are copied into /public — pass baseUrl to resolve them",
  remoteScripts: "Remote scripts are loaded at runtime by HydrateRuntime",
  inlineScripts: "Inline scripts were extracted to /public/hydrate-scripts and replayed by HydrateRuntime — port the behaviour to React and delete them",
  dataUriFailed: "Some data: URIs could not be decoded and were kept inline",
  forms: "Forms submit to their original endpoints — wire them to a Server Action or route handler",
  iframes: "Embedded iframes point at third-party pages",
} as const;

type WarnKey = keyof typeof WARN;

type Ctx = {
  options: ConversionOptions;
  assets: GeneratedFile[];
  assetCache: Map<string, string>;
  stats: ConversionStats;
  warnings: Map<WarnKey, Map<string, number>>;
  /** Tags React's JSX types don't know (custom elements, obsolete HTML); declared in types/hydrate-elements.d.ts. */
  undeclaredTags: Set<string>;
  baseUrl?: URL;
  log?: LogFn;
};

function createContext(options: ConversionOptions, log?: LogFn): Ctx {
  return {
    options,
    assets: [],
    assetCache: new Map(),
    stats: {
      assetCount: 0,
      styleBlockCount: 0,
      scriptCount: 0,
      removedEventAttrs: 0,
      nodeCount: 0,
      dataUriCount: 0,
      componentCount: 0,
    },
    warnings: new Map(),
    undeclaredTags: new Set(),
    baseUrl: parseBaseUrl(options.baseUrl),
    log,
  };
}

function warn(ctx: Ctx, key: WarnKey, detail = "") {
  let bucket = ctx.warnings.get(key);
  if (!bucket) {
    bucket = new Map();
    ctx.warnings.set(key, bucket);
  }
  bucket.set(detail, (bucket.get(detail) || 0) + 1);
}

function formatWarnings(ctx: Ctx): string[] {
  const lines: string[] = [];
  for (const [key, bucket] of ctx.warnings) {
    const details = [...bucket.entries()]
      .filter(([detail]) => detail)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([detail, count]) => (count > 1 ? `${detail} ×${count}` : detail));
    const total = [...bucket.values()].reduce((sum, count) => sum + count, 0);
    lines.push(`${WARN[key]} (${total})${details.length ? `: ${details.join(", ")}` : ""}`);
  }
  return lines;
}

function resolveParser(env?: ConvertEnvironment): HtmlParser {
  if (env?.parseHtml) return env.parseHtml;
  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    return (html) => parser.parseFromString(html, "text/html");
  }
  throw new Error("No HTML parser available. In Node, pass { parseHtml } (see lib/node-dom.ts).");
}

function parseBaseUrl(value?: string): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   Full project generation
   ════════════════════════════════════════════════════════════════════════════ */

export async function generateNextApp(
  html: string,
  partialOptions: Partial<ConversionOptions> & { projectName: string },
  log?: LogFn,
  env?: ConvertEnvironment,
): Promise<GeneratedProject> {
  const options: ConversionOptions = { ...DEFAULT_CONVERSION_OPTIONS, ...partialOptions };
  options.projectName = slugProjectName(options.projectName);

  const doc = resolveParser(env)(html);
  const parseError = doc.querySelector("parsererror");
  if (parseError) {
    throw new Error(parseError.textContent?.trim().slice(0, 220) || "The HTML parser could not read this file.");
  }

  // A <base href> in the document is the page's own idea of its base URL.
  if (!options.baseUrl) {
    const baseHref = doc.querySelector("base[href]")?.getAttribute("href") || "";
    if (/^https?:\/\//i.test(baseHref)) options.baseUrl = baseHref;
  }

  const ctx = createContext(options, log);
  const title = cleanTitle(doc.querySelector("head > title")?.textContent || doc.querySelector("title")?.textContent) || "Converted App";

  /* ── CSS ── */
  const styleElements = [...doc.querySelectorAll("style")];
  ctx.stats.styleBlockCount = styleElements.length;
  const styleBlocks = styleElements.map((style) => style.textContent || "");
  const linked = collectStylesheetLinks(doc, ctx);
  const rawCss = [...linked.inlineCss, ...styleBlocks].filter((css) => css.trim()).join("\n\n");
  const preservedCss = hoistCssAtRules(
    [...linked.inlineCss, ...styleBlocks]
      .map((css) => rewriteCssUrls(css, ctx))
      .filter((css) => css.trim())
      .join("\n\n"),
  );

  /* ── Head metadata (must run before <head> is torn down) ── */
  const metadata = extractMetadata(doc, title, ctx);

  /* ── Scripts ── */
  const scriptElements = [...doc.querySelectorAll("script")];
  ctx.stats.scriptCount = scriptElements.length;
  const jsonLd = extractJsonLd(scriptElements);
  const extractedScripts = options.removeScripts
    ? { files: [] as GeneratedFile[], references: [] as ScriptReference[] }
    : extractScripts(scriptElements, ctx);
  if (options.removeScripts) scriptElements.forEach((script) => script.remove());

  recoverDetachedMediaSources(doc, log);

  const viewerHtml = buildViewerHtml(doc, title, rawCss);

  doc.querySelectorAll("script, style, base, link[rel~='stylesheet']").forEach((node) => node.remove());

  const htmlAttrs = withRequiredRootAttrs(serializeAttributes(doc.documentElement, ctx), doc.documentElement);
  const bodyAttrs = withAttr(serializeAttributes(doc.body, ctx), "suppressHydrationWarning");

  /* ── Body → JSX ── */
  const componentized = options.splitComponents ? buildComponentizedPage(doc.body, ctx) : null;
  const bodyChildren =
    componentized?.bodyChildren ||
    serializeChildren([...doc.body.childNodes], 3, ctx, false).join("\n");

  const hasRuntime = extractedScripts.references.length > 0;
  const pageImports = [
    ...(componentized?.imports || []),
    ...(hasRuntime ? ['import { HydrateRuntime } from "@/components/HydrateRuntime";'] : []),
  ];

  const pageTsx = buildPageTsx({
    imports: pageImports,
    bodyChildren,
    jsonLd,
    runtimeScripts: hasRuntime ? extractedScripts.references : null,
  });

  const layoutTsx = buildLayoutTsx({ metadata, htmlAttrs, bodyAttrs, stylesheetHrefs: linked.hrefs });

  const files: GeneratedFile[] = [
    { path: "package.json", content: buildPackageJson(options.projectName) },
    { path: "tsconfig.json", content: buildTsconfig() },
    {
      path: "next-env.d.ts",
      content: '/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n',
    },
    { path: "next.config.ts", content: buildNextConfig() },
    { path: "app/layout.tsx", content: layoutTsx },
    { path: "app/page.tsx", content: pageTsx },
    { path: "app/globals.css", content: "html,\nbody {\n  margin: 0;\n  min-height: 100%;\n}\n" },
    { path: "public/styles/site.css", content: preservedCss },
    { path: ".gitignore", content: "node_modules\n.next\nout\ntsconfig.tsbuildinfo\n.env*.local\n.DS_Store\n" },
    ...(hasRuntime ? [{ path: "components/HydrateRuntime.tsx", content: buildHydrateRuntimeComponent() }] : []),
    ...(ctx.undeclaredTags.size ? [{ path: "types/hydrate-elements.d.ts", content: buildElementDeclarations(ctx.undeclaredTags) }] : []),
    ...(componentized?.files || []),
    ...extractedScripts.files,
    ...ctx.assets,
  ];

  ctx.stats.assetCount = ctx.assets.length;
  ctx.stats.componentCount = componentized?.files.length || 0;
  const warnings = formatWarnings(ctx);

  files.push({ path: "README.md", content: buildProjectReadme(options.projectName, title, hasRuntime) });
  if (options.includeReport) {
    files.push({
      path: "CONVERSION_REPORT.md",
      content: buildReport({ title, stats: ctx.stats, assets: ctx.assets, options, warnings, components: componentized?.names || [] }),
    });
  }

  return { projectName: options.projectName, title, files, stats: ctx.stats, warnings, viewerHtml };
}

export function slugProjectName(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-._]+|[-._]+$/g, "")
      .slice(0, 214) || "converted-next-app"
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Fragment → single component (used by the MCP `html_to_jsx` tool)
   ════════════════════════════════════════════════════════════════════════════ */

export type JsxComponentResult = {
  componentName: string;
  tsx: string;
  css: string;
  warnings: string[];
  assets: GeneratedFile[];
  /** Type declarations needed for custom/obsolete elements used by the component, if any. */
  declarations?: string;
};

export function htmlToJsxComponent(
  html: string,
  opts: { componentName?: string; baseUrl?: string; extractAssets?: boolean; keepComments?: boolean } = {},
  env?: ConvertEnvironment,
): JsxComponentResult {
  const options: ConversionOptions = {
    ...DEFAULT_CONVERSION_OPTIONS,
    extractAssets: opts.extractAssets ?? false,
    keepComments: opts.keepComments ?? false,
    baseUrl: opts.baseUrl,
  };
  const ctx = createContext(options);
  const doc = resolveParser(env)(html);

  const css = hoistCssAtRules(
    [...doc.querySelectorAll("style")].map((style) => rewriteCssUrls(style.textContent || "", ctx)).join("\n\n"),
  );
  const scripts = doc.querySelectorAll("script");
  if (scripts.length) warn(ctx, "inlineScripts", `${scripts.length} script tag(s) dropped`);
  doc.querySelectorAll("script, style, base, link[rel~='stylesheet'], title, meta").forEach((node) => node.remove());

  const roots = [...doc.body.childNodes].filter((node) => isRenderableNode(node, options));
  const singleRoot = roots.length === 1 && roots[0].nodeType === ELEMENT_NODE;
  const children = serializeChildren([...doc.body.childNodes], singleRoot ? 2 : 3, ctx, false);

  const name = toComponentName(opts.componentName || "") ||
    (singleRoot ? inferComponentName(roots[0] as Element, 1) : "ConvertedFragment");

  const body = singleRoot
    ? children.join("\n")
    : `    <>\n${children.join("\n") || "      {null}"}\n    </>`;

  const tsx = `export function ${name}() {\n  return (\n${body}\n  );\n}\n`;
  return {
    componentName: name,
    tsx,
    css,
    warnings: formatWarnings(ctx),
    assets: ctx.assets,
    declarations: ctx.undeclaredTags.size ? buildElementDeclarations(ctx.undeclaredTags) : undefined,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   Generated file builders
   ════════════════════════════════════════════════════════════════════════════ */

function buildPackageJson(projectName: string): string {
  const v = GENERATED_DEPENDENCY_VERSIONS;
  return `${JSON.stringify(
    {
      name: projectName,
      version: "0.1.0",
      private: true,
      scripts: {
        dev: "next dev",
        build: "next build",
        start: "next start",
        typecheck: "tsc --noEmit",
      },
      dependencies: { next: v.next, react: v.react, "react-dom": v["react-dom"] },
      devDependencies: {
        "@types/node": v["@types/node"],
        "@types/react": v["@types/react"],
        "@types/react-dom": v["@types/react-dom"],
        typescript: v.typescript,
      },
    },
    null,
    2,
  )}\n`;
}

function buildTsconfig(): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2017",
        lib: ["dom", "dom.iterable", "esnext"],
        allowJs: false,
        skipLibCheck: true,
        strict: true,
        noEmit: true,
        esModuleInterop: true,
        module: "esnext",
        moduleResolution: "bundler",
        resolveJsonModule: true,
        isolatedModules: true,
        jsx: "react-jsx",
        incremental: true,
        plugins: [{ name: "next" }],
        paths: { "@/*": ["./*"] },
      },
      include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts", ".next/dev/types/**/*.ts"],
      exclude: ["node_modules"],
    },
    null,
    2,
  )}\n`;
}

function buildNextConfig(): string {
  return `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    root: process.cwd(),
  },
  // Let \`next dev\` serve its client code to http://127.0.0.1 too (it only trusts localhost by default), or the
  // page never hydrates there.
  allowedDevOrigins: ["127.0.0.1"],
  // No dev-mode badge drawn over the page: the clone should look exactly like the original, even in \`next dev\`.
  devIndicators: false,
};

export default nextConfig;
`;
}

function buildPageTsx({
  imports,
  bodyChildren,
  jsonLd,
  runtimeScripts,
}: {
  imports: string[];
  bodyChildren: string;
  jsonLd: unknown[];
  runtimeScripts: ScriptReference[] | null;
}): string {
  const header = imports.length ? `${imports.join("\n")}\n\n` : "";
  const jsonLdConst = jsonLd.length
    ? `const jsonLd = ${JSON.stringify(jsonLd.length === 1 ? jsonLd[0] : jsonLd, null, 2)};\n\n`
    : "";
  const runtimeConst = runtimeScripts
    ? `const capturedScripts = ${JSON.stringify(runtimeScripts, null, 2)};\n\n`
    : "";
  const extras = [
    jsonLd.length
      ? `      <script\n        type="application/ld+json"\n        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\\\u003c") }}\n      />`
      : "",
    runtimeScripts ? "      <HydrateRuntime scripts={capturedScripts} />" : "",
  ].filter(Boolean);

  return `${header}${jsonLdConst}${runtimeConst}export default function Page() {
  return (
    <>
${bodyChildren || "      <main />"}${extras.length ? `\n${extras.join("\n")}` : ""}
    </>
  );
}
`;
}

type ExtractedMetadata = {
  object: Record<string, unknown>;
  themeColor?: string;
  metadataBase?: string;
};

function buildLayoutTsx({
  metadata,
  htmlAttrs,
  bodyAttrs,
  stylesheetHrefs,
}: {
  metadata: ExtractedMetadata;
  htmlAttrs: string;
  bodyAttrs: string;
  stylesheetHrefs: { href: string; media?: string }[];
}): string {
  const metadataBody = JSON.stringify(metadata.object, null, 2).slice(1, -1).replace(/\n$/, "");
  const metadataBase = metadata.metadataBase ? `\n  metadataBase: new URL(${JSON.stringify(metadata.metadataBase)}),` : "";
  const viewportBlock = metadata.themeColor
    ? `\nexport const viewport: Viewport = {\n  themeColor: ${JSON.stringify(metadata.themeColor)},\n};\n`
    : "";
  const links = [
    ...stylesheetHrefs.map(
      (link) =>
        `        <link rel="stylesheet" href={${JSON.stringify(link.href)}}${link.media ? ` media={${JSON.stringify(link.media)}}` : ""} />`,
    ),
    '        <link rel="stylesheet" href="/styles/site.css" />',
  ];

  return `import type { Metadata${metadata.themeColor ? ", Viewport" : ""} } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {${metadataBase}${metadataBody}${metadataBody.trim() ? "," : ""}
};
${viewportBlock}
export default function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html${htmlAttrs ? ` ${htmlAttrs}` : ""}>
      <head>
${links.join("\n")}
      </head>
      <body${bodyAttrs ? ` ${bodyAttrs}` : ""}>
        {children}
      </body>
    </html>
  );
}
`;
}

/** Let TS accept custom elements (<my-widget>) and obsolete tags (<font>) that React renders fine. */
export function buildElementDeclarations(tags: Iterable<string>): string {
  const entries = [...new Set(tags)]
    .sort()
    .map((tag) => `      ${JSON.stringify(tag)}: HydrateLooseElement;`)
    .join("\n");
  return `import type { DetailedHTMLProps, HTMLAttributes } from "react";

type HydrateLooseElement = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & Record<string, unknown>;

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
${entries}
    }
  }
}
`;
}

function withAttr(attrs: string, attr: string): string {
  return attrs.split(" ").includes(attr) ? attrs : [attrs, attr].filter(Boolean).join(" ");
}

function withRequiredRootAttrs(attrs: string, html: Element): string {
  let next = attrs;
  if (!html.hasAttribute("lang")) next = [`lang="en"`, next].filter(Boolean).join(" ");
  return withAttr(next, "suppressHydrationWarning");
}

/* ════════════════════════════════════════════════════════════════════════════
   Metadata
   ════════════════════════════════════════════════════════════════════════════ */

function extractMetadata(doc: Document, title: string, ctx: Ctx): ExtractedMetadata {
  const metas = new Map<string, string>();
  for (const meta of doc.querySelectorAll("meta")) {
    const key = (meta.getAttribute("name") || meta.getAttribute("property") || "").trim().toLowerCase();
    const content = meta.getAttribute("content")?.trim();
    if (key && content && !metas.has(key)) metas.set(key, content);
  }

  const object: Record<string, unknown> = { title };
  const description = metas.get("description");
  if (description) object.description = description;
  const keywords = metas.get("keywords");
  if (keywords) object.keywords = keywords.split(",").map((k) => k.trim()).filter(Boolean);
  const robots = metas.get("robots");
  if (robots) object.robots = robots;

  const og: Record<string, unknown> = {};
  const ogMap: Record<string, string> = {
    "og:title": "title",
    "og:description": "description",
    "og:url": "url",
    "og:site_name": "siteName",
    "og:type": "type",
    "og:locale": "locale",
  };
  for (const [prop, key] of Object.entries(ogMap)) {
    const value = metas.get(prop);
    if (value) og[key] = key === "url" ? resolveMetaUrl(value, ctx) : value;
  }
  // Next only accepts a handful of og:type values; anything else breaks the type check.
  if (og.type && !["website", "article", "book", "profile"].includes(String(og.type))) delete og.type;
  const ogImage = metas.get("og:image") || metas.get("og:image:url");
  if (ogImage) og.images = [resolveMetaUrl(ogImage, ctx)];
  if (Object.keys(og).length) object.openGraph = og;

  const twitter: Record<string, unknown> = {};
  const card = metas.get("twitter:card");
  if (card && ["summary", "summary_large_image", "player", "app"].includes(card)) twitter.card = card;
  for (const key of ["title", "description", "site", "creator"]) {
    const value = metas.get(`twitter:${key}`);
    if (value) twitter[key] = value;
  }
  const twitterImage = metas.get("twitter:image");
  if (twitterImage) twitter.images = [resolveMetaUrl(twitterImage, ctx)];
  if (Object.keys(twitter).length) object.twitter = twitter;

  const canonical = doc.querySelector("link[rel~='canonical'][href]")?.getAttribute("href");
  if (canonical) object.alternates = { canonical: resolveMetaUrl(canonical, ctx) };

  const icon: string[] = [];
  const apple: string[] = [];
  for (const link of doc.querySelectorAll("link[rel][href]")) {
    const rel = (link.getAttribute("rel") || "").toLowerCase().split(/\s+/);
    const href = link.getAttribute("href") || "";
    if (rel.includes("apple-touch-icon")) apple.push(processIconHref(href, ctx));
    else if (rel.includes("icon")) icon.push(processIconHref(href, ctx));
  }
  if (icon.length || apple.length) {
    object.icons = {
      ...(icon.length ? { icon: dedupe(icon) } : {}),
      ...(apple.length ? { apple: dedupe(apple) } : {}),
    };
  }

  return {
    object,
    themeColor: metas.get("theme-color"),
    metadataBase: ctx.baseUrl ? ctx.baseUrl.origin : undefined,
  };
}

function resolveMetaUrl(value: string, ctx: Ctx): string {
  if (ctx.baseUrl && isRelativeUrl(value)) {
    try {
      return new URL(value, ctx.baseUrl).href;
    } catch {
      return value;
    }
  }
  return value;
}

function processIconHref(href: string, ctx: Ctx): string {
  if (href.startsWith("data:")) return ctx.options.extractAssets ? replaceDataUriValue(href, "icon", ctx) : href;
  return resolveMetaUrl(href, ctx);
}

function dedupe<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/* ════════════════════════════════════════════════════════════════════════════
   CSS
   ════════════════════════════════════════════════════════════════════════════ */

function collectStylesheetLinks(doc: Document, ctx: Ctx): { inlineCss: string[]; hrefs: { href: string; media?: string }[] } {
  const inlineCss: string[] = [];
  const hrefs: { href: string; media?: string }[] = [];

  for (const link of doc.querySelectorAll("link[rel~='stylesheet']")) {
    const href = (link.getAttribute("href") || "").trim();
    const media = link.getAttribute("media") || undefined;
    if (!href) continue;

    if (href.startsWith("data:")) {
      try {
        const css = new TextDecoder().decode(decodeDataUri(href).bytes);
        inlineCss.push(media && media !== "all" ? `@media ${media} {\n${css}\n}` : css);
      } catch {
        warn(ctx, "dataUriFailed", "stylesheet");
      }
      continue;
    }

    let resolved = href;
    if (isRelativeUrl(href)) {
      if (ctx.baseUrl) resolved = new URL(href, ctx.baseUrl).href;
      else warn(ctx, "relative", href);
    }
    hrefs.push({ href: resolved, media: media && media !== "all" ? media : undefined });
  }

  return { inlineCss, hrefs: dedupeBy(hrefs, (h) => `${h.href}|${h.media || ""}`) };
}

function dedupeBy<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const k = key(value);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** `@import` is only honoured before any other rule, and `@charset` only as the very first bytes. */
export function hoistCssAtRules(css: string): string {
  const imports: string[] = [];
  const rest = css
    .replace(/@charset\s+(?:"[^"]*"|'[^']*')\s*;/gi, "")
    .replace(/@import\s+(?:url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)|"[^"]*"|'[^']*')[^;{}]*;/gi, (match) => {
      imports.push(match.trim());
      return "";
    });
  return imports.length ? `${dedupe(imports).join("\n")}\n\n${rest.trim()}\n` : rest;
}

function rewriteCssUrls(css: string, ctx: Ctx): string {
  if (!css.includes("url(") && !css.includes("@import")) return css;

  let next = css.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/g,
    (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const value = (dq ?? sq ?? bare ?? "").trim();
      if (!value || value.startsWith("#")) return match;
      if (value.startsWith("data:")) {
        if (!ctx.options.extractAssets) return match;
        const replacement = replaceDataUriValue(value, "css", ctx);
        return replacement === value ? match : `url("${replacement}")`;
      }
      if (ctx.baseUrl && isRelativeUrl(value)) {
        try {
          return `url("${new URL(value, ctx.baseUrl).href}")`;
        } catch {
          return match;
        }
      }
      return match;
    },
  );

  if (ctx.baseUrl) {
    next = next.replace(/@import\s+(["'])([^"']+)\1/g, (match, quote: string, value: string) =>
      isRelativeUrl(value) ? `@import ${quote}${new URL(value, ctx.baseUrl).href}${quote}` : match,
    );
  }

  return next;
}

/* ════════════════════════════════════════════════════════════════════════════
   Scripts
   ════════════════════════════════════════════════════════════════════════════ */

type ScriptReference = {
  src: string;
  type?: string;
};

function extractJsonLd(scripts: HTMLScriptElement[]): unknown[] {
  const data: unknown[] = [];
  for (const script of scripts) {
    if ((script.getAttribute("type") || "").toLowerCase() !== "application/ld+json") continue;
    try {
      data.push(JSON.parse(script.textContent || ""));
    } catch {
      // Malformed JSON-LD is useless to crawlers too; drop it.
    }
  }
  return data;
}

function extractScripts(scripts: HTMLScriptElement[], ctx: Ctx): { files: GeneratedFile[]; references: ScriptReference[] } {
  const files: GeneratedFile[] = [];
  const references: ScriptReference[] = [];

  scripts.forEach((script, index) => {
    const type = script.getAttribute("type") || undefined;
    const normalizedType = (type || "").toLowerCase();
    if (normalizedType === "application/ld+json" || normalizedType === "importmap" || normalizedType === "speculationrules") return;
    if (script.hasAttribute("nomodule")) return;

    const src = (script.getAttribute("src") || "").trim();
    const fileName = `hydrate-scripts/script-${String(index + 1).padStart(3, "0")}.js`;

    if (src.startsWith("data:")) {
      try {
        files.push({ path: `public/${fileName}`, content: decodeDataUri(src).bytes, binary: true });
        references.push({ src: `/${fileName}`, type });
        warn(ctx, "inlineScripts");
      } catch {
        warn(ctx, "dataUriFailed", "script");
      }
      return;
    }

    if (src) {
      let resolved = src;
      if (isRelativeUrl(src)) {
        if (ctx.baseUrl) resolved = new URL(src, ctx.baseUrl).href;
        else warn(ctx, "relative", src);
      }
      references.push({ src: resolved, type });
      warn(ctx, "remoteScripts", safeHost(resolved));
      return;
    }

    const content = script.textContent || "";
    if (!content.trim()) return;
    files.push({ path: `public/${fileName}`, content });
    references.push({ src: `/${fileName}`, type });
    warn(ctx, "inlineScripts");
  });

  return { files, references };
}

function safeHost(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function recoverDetachedMediaSources(doc: Document, log?: LogFn) {
  for (const media of doc.querySelectorAll<HTMLMediaElement>("video,audio")) {
    if (media.getAttribute("src") || media.querySelector("source[src]")) continue;

    const sourceUrl = findNearbyMediaUrl(media);
    if (!sourceUrl) continue;

    const source = doc.createElement("source");
    source.setAttribute("src", sourceUrl);
    const type = mediaTypeFromUrl(sourceUrl);
    if (type) source.setAttribute("type", type);
    media.appendChild(source);

    if (media.tagName.toLowerCase() === "video" && media.hasAttribute("loop")) {
      media.setAttribute("autoplay", "");
      media.setAttribute("muted", "");
      media.setAttribute("playsinline", "");
    }

    log?.("motion", `Recovered media source ${sourceUrl}`);
  }
}

function findNearbyMediaUrl(media: HTMLMediaElement): string | null {
  const searchRoots = [media.parentElement, media.parentElement?.parentElement, media.closest("section,article,div")];

  for (const root of searchRoots) {
    if (!root) continue;
    for (const link of root.querySelectorAll("a[href]")) {
      const href = link.getAttribute("href") || "";
      if (isLikelyMediaUrl(href)) return href;
    }
  }

  return null;
}

function isLikelyMediaUrl(value: string): boolean {
  return /\.(mp4|webm|mov|m4v|ogg|ogv|mp3|wav|m4a)(?:[?#].*)?$/i.test(value);
}

function mediaTypeFromUrl(value: string): string | null {
  const clean = value.split(/[?#]/)[0]?.toLowerCase() || "";
  if (clean.endsWith(".mp4") || clean.endsWith(".m4v")) return "video/mp4";
  if (clean.endsWith(".webm")) return "video/webm";
  if (clean.endsWith(".ogg") || clean.endsWith(".ogv")) return "video/ogg";
  if (clean.endsWith(".mp3")) return "audio/mpeg";
  if (clean.endsWith(".wav")) return "audio/wav";
  if (clean.endsWith(".m4a")) return "audio/mp4";
  return null;
}

/* ════════════════════════════════════════════════════════════════════════════
   Componentisation
   ════════════════════════════════════════════════════════════════════════════ */

type SectionPlan =
  | { kind: "component"; node: Element; name: string }
  | { kind: "inline"; node: ChildNode }
  | { kind: "expand"; chain: Element[]; children: SectionPlan[] };

function buildComponentizedPage(
  body: HTMLElement,
  ctx: Ctx,
): { imports: string[]; bodyChildren: string; files: GeneratedFile[]; names: string[] } | null {
  // Many sites wrap everything in one root (<div id="__next">, <div class="page">…);
  // split inside it so each component is a meaningful section.
  const top = descendWrappers(body, ctx);
  if (top.nodes.length < 2) return null;

  const imports: string[] = [];
  const files: GeneratedFile[] = [];
  const names: string[] = [];
  const used = new Set<string>();

  const plan = (nodes: ChildNode[], depth: number): SectionPlan[] =>
    nodes.map((node): SectionPlan => {
      if (node.nodeType !== ELEMENT_NODE) return { kind: "inline", node };
      const element = node as Element;
      if (shouldSkipElement(element) || !isSubstantialSection(element)) return { kind: "inline", node };

      // A <main> holding several real sections is split one level further (Hero, Pricing, FAQ…).
      if (depth === 0 && isMainLandmark(element)) {
        const inner = descendWrappers(element, ctx);
        const substantial = inner.nodes.filter((n) => n.nodeType === ELEMENT_NODE && isSubstantialSection(n as Element));
        if (substantial.length >= 2) {
          return { kind: "expand", chain: [element, ...inner.chain], children: plan(inner.nodes, depth + 1) };
        }
      }

      const jsx = serializeNode(element, 2, ctx, false);
      if (!jsx.trim()) return { kind: "inline", node };
      const name = uniqueName(inferComponentName(element, names.length + 1), used);
      names.push(name);
      imports.push(`import { ${name} } from "@/components/generated/${name}";`);
      files.push({
        path: `components/generated/${name}.tsx`,
        content: `export function ${name}() {\n  return (\n${jsx}\n  );\n}\n`,
      });
      return { kind: "component", node: element, name };
    });

  const sections = plan(top.nodes, 0);
  if (files.length < 2) return null;

  const render = (items: SectionPlan[], depth: number): string =>
    items
      .map((item) => {
        const indent = "  ".repeat(depth);
        if (item.kind === "component") return `${indent}<${item.name} />`;
        if (item.kind === "inline") return serializeNode(item.node, depth, ctx, false);
        return wrapInChain(item.chain, depth, ctx, (innerDepth) => render(item.children, innerDepth));
      })
      .filter(Boolean)
      .join("\n");

  // Re-emit the wrapper chain down to the split point so ids/classes on #__next etc. survive.
  const bodyChildren = top.chain.length
    ? wrapInChain(top.chain, 3, ctx, (innerDepth) => render(sections, innerDepth))
    : render(sections, 3);

  return { imports, bodyChildren, files, names };
}

/** Follow single-child wrapper elements down to the first level with several children. */
function descendWrappers(root: Element, ctx: Ctx): { chain: Element[]; nodes: ChildNode[] } {
  const chain: Element[] = [];
  let nodes = [...root.childNodes].filter((node) => isRenderableNode(node, ctx.options));
  for (let guard = 0; guard < 6; guard += 1) {
    if (nodes.length !== 1 || nodes[0].nodeType !== ELEMENT_NODE) break;
    const only = nodes[0] as Element;
    const tag = only.tagName.toLowerCase();
    if (voidTags.has(tag) || preserveWhitespaceTags.has(tag) || tag === "template" || tag === "select" || only.namespaceURI === SVG_NS) break;
    const inner = [...only.childNodes].filter((node) => isRenderableNode(node, ctx.options));
    if (inner.length === 0) break;
    chain.push(only);
    nodes = inner;
  }
  // Keep the full child list (including whitespace) at the split level for faithful inline rendering.
  const parent = chain.length ? chain[chain.length - 1] : root;
  return { chain, nodes: chain.length || nodes.length > 1 ? [...parent.childNodes] : nodes };
}

function wrapInChain(chain: Element[], depth: number, ctx: Ctx, inner: (depth: number) => string): string {
  const open = chain.map((el, i) => {
    const attrs = serializeAttributes(el, ctx);
    return `${"  ".repeat(depth + i)}<${jsxTagName(el)}${attrs ? ` ${attrs}` : ""}>`;
  });
  const close = chain.map((el, i) => `${"  ".repeat(depth + i)}</${jsxTagName(el)}>`).reverse();
  return [...open, inner(depth + chain.length), ...close].join("\n");
}

function isMainLandmark(element: Element): boolean {
  return element.tagName.toLowerCase() === "main" || element.getAttribute("role") === "main";
}

/** Worth its own component file? Hidden pixels, spacers and empty live regions are not. */
function isSubstantialSection(element: Element): boolean {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") return false;
  if (/display\s*:\s*none/i.test(element.getAttribute("style") || "")) return false;
  const text = (element.textContent || "").replace(/\s+/g, " ").trim();
  return element.querySelectorAll("*").length >= 3 || text.length >= 40;
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  let n = 2;
  while (used.has(name) || reservedComponentNames.has(name)) {
    name = `${base}${n}`;
    n += 1;
  }
  used.add(name);
  return name;
}

const landmarkNames: Record<string, string> = {
  header: "SiteHeader",
  nav: "Navigation",
  footer: "SiteFooter",
  main: "MainContent",
  aside: "Sidebar",
  form: "ContactForm",
  dialog: "Dialog",
};

const genericTokens = new Set([
  "container", "wrapper", "wrap", "inner", "outer", "row", "col", "column", "grid", "flex",
  "section", "block", "box", "content", "relative", "absolute", "fixed", "sticky", "hidden",
  "mx", "my", "px", "py", "w", "h", "max", "min", "bg", "text", "font", "div", "el", "item",
  "component", "module", "layout", "framer", "elementor", "wp", "js", "is", "has", "u",
  "sf", "auto", "full", "screen", "mt", "mb", "ml", "mr", "pt", "pb", "pl", "pr", "p", "m",
  "gap", "items", "justify", "self", "z", "top", "left", "right", "bottom", "inset", "overflow",
  "rounded", "border", "shadow", "opacity", "transition", "duration", "ease", "transform",
  "translate", "scale", "hover", "focus", "group", "peer", "dark", "sm", "md", "lg", "xl",
  "sr", "only", "visible", "invisible", "static", "block", "inline", "center", "start", "end",
  "between", "around", "wrapper", "main", "root", "outer", "clearfix", "cf", "visually",
]);

/** Best-effort semantic PascalCase name for a top-level section. */
export function inferComponentName(element: Element, index: number): string {
  const tag = element.tagName.toLowerCase();
  const role = (element.getAttribute("role") || "").toLowerCase();

  const fromLabel =
    toComponentName(element.getAttribute("aria-label") || "") ||
    toComponentName(labelledByText(element) || "");

  if (landmarkNames[tag] && !fromLabel) return landmarkNames[tag];
  if (role === "banner") return "SiteHeader";
  if (role === "contentinfo") return "SiteFooter";
  if (role === "navigation") return "Navigation";

  const candidates = [
    fromLabel,
    toComponentName(meaningfulId(element.getAttribute("id") || "")),
    toComponentName(firstHeadingText(element)),
    toComponentName(meaningfulClassToken(element.getAttribute("class") || "")),
  ].filter(Boolean);

  // A piece with no heading is named for what it holds: its first labelled control ("Open menu" → OpenMenu).
  const control = toComponentName(element.querySelector("[aria-label]")?.getAttribute("aria-label") || "");
  const base = candidates[0];
  if (!base) return control || `Section${index}`;

  const suffix = landmarkNames[tag] ? landmarkNames[tag].replace(/^Site/, "") : "Section";
  return /(Section|Header|Footer|Nav|Navigation|Bar|Banner|Hero|Form|Sidebar|Grid|List|Content)$/.test(base)
    ? base
    : `${base}${suffix}`;
}

function labelledByText(element: Element): string {
  const id = element.getAttribute("aria-labelledby");
  if (!id) return "";
  return element.ownerDocument.getElementById(id.split(/\s+/)[0])?.textContent || "";
}

function meaningfulId(id: string): string {
  if (!id || id.length > 48 || /^(__next|__nuxt|root|app|main|page|wrapper|container|content)$/i.test(id)) return "";
  // Keep words, drop hash/number segments: "features-7f3a9c21" → "features", "section_123" → "section".
  const words = id
    .split(/[-_:.\s]+/)
    .filter((part) => part && !/\d/.test(part) && part.length > 1 && !genericTokens.has(part.toLowerCase()));
  return words.join(" ");
}

const TRAILING_FILLER = /^(a|an|the|and|or|for|of|to|in|on|at|with|your|our|my|by|from|is|are)$/i;
/** A section's heading as a name: its first sentence, up to three words, no trailing filler ("Everything App for your teams" → "Everything App"). */
function firstHeadingText(element: Element): string {
  const heading = element.querySelector("h1, h2, h3");
  const text = (heading?.textContent || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const words = text.split(/[.!?:|–—]\s/)[0].split(" ").filter((w) => /[a-z0-9]/i.test(w)).slice(0, 3);
  while (words.length > 1 && TRAILING_FILLER.test(words.at(-1)!)) words.pop();
  return words.join(" ");
}

function meaningfulClassToken(className: string): string {
  for (const token of className.split(/\s+/)) {
    if (!token || token.length < 4 || token.length > 32 || token.startsWith("-")) continue;
    if (/[:[\]/!@.%#]/.test(token)) continue; // tailwind variants & arbitrary values
    if (/\d/.test(token)) continue; // hashed / utility classes
    const parts = token.toLowerCase().split(/[-_]+/).filter(Boolean);
    if (parts.length === 0 || parts.every((part) => genericTokens.has(part))) continue;
    if (parts.length === 1 && parts[0].length < 4) continue;
    return parts.filter((part) => !genericTokens.has(part)).join(" ");
  }
  return "";
}

/** Turn arbitrary text into a safe PascalCase identifier (or "" if nothing usable is left). */
export function toComponentName(value: string): string {
  const words = value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 1 || /\d/.test(word))
    .slice(0, 4);
  if (words.length === 0) return "";
  const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join("");
  if (!/^[A-Za-z]/.test(name)) return "";
  return name.slice(0, 48);
}

/* ════════════════════════════════════════════════════════════════════════════
   DOM → JSX serialisation
   ════════════════════════════════════════════════════════════════════════════ */

function isRenderableNode(node: ChildNode, options: ConversionOptions): boolean {
  if (node.nodeType === ELEMENT_NODE) return !shouldSkipElement(node as Element);
  if (node.nodeType === TEXT_NODE) return Boolean(node.textContent?.trim());
  if (node.nodeType === COMMENT_NODE) return options.keepComments && Boolean(node.textContent?.trim());
  return false;
}

function jsxTagName(element: Element): string {
  const tag = element.tagName.toLowerCase();
  return element.namespaceURI === SVG_NS ? svgTagNameMap.get(tag) || tag : tag;
}

function shouldSkipElement(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (extensionElementNames.has(tag)) return true;
  if (tag.includes("grammarly")) return true;
  if ((element.id || "").toLowerCase().includes("grammarly")) return true;
  return false;
}

function serializeChildren(nodes: ChildNode[], depth: number, ctx: Ctx, preserve: boolean): string[] {
  return nodes.map((child) => serializeNode(child, depth, ctx, preserve)).filter(Boolean);
}

function serializeNode(node: ChildNode, depth: number, ctx: Ctx, preserve: boolean): string {
  ctx.stats.nodeCount += 1;
  const indent = "  ".repeat(depth);

  if (node.nodeType === TEXT_NODE) return serializeText(node as Text, indent, preserve);

  if (node.nodeType === COMMENT_NODE) {
    if (!ctx.options.keepComments) return "";
    const text = (node.textContent || "").replace(/\*\//g, "* /").trim();
    return text ? `${indent}{/* ${text} */}` : "";
  }

  if (node.nodeType !== ELEMENT_NODE) return "";

  const element = node as Element;
  if (shouldSkipElement(element)) return "";

  const tag = jsxTagName(element);
  const lowerTag = tag.toLowerCase();
  if (lowerTag === "script" || lowerTag === "style" || lowerTag === "base") return "";
  if (!isKnownReactElement(tag, element.namespaceURI === SVG_NS)) ctx.undeclaredTags.add(tag);
  if (lowerTag === "iframe") {
    const src = element.getAttribute("src") || "";
    if (/^https?:/i.test(src)) warn(ctx, "iframes", safeHost(src));
  }
  if (lowerTag === "form" && element.getAttribute("action")) warn(ctx, "forms", element.getAttribute("action") || "");

  const attrs = serializeAttributes(element, ctx);
  const open = `<${tag}${attrs ? ` ${attrs}` : ""}`;

  if (voidTags.has(lowerTag)) return `${indent}${open} />`;
  // textarea content became defaultValue in serializeAttributes.
  if (lowerTag === "textarea") return `${indent}${open} />`;

  const childPreserve = preserve || preserveWhitespaceTags.has(lowerTag);
  const sourceChildren =
    lowerTag === "template" && (element as HTMLTemplateElement).content
      ? [...(element as HTMLTemplateElement).content.childNodes]
      : [...element.childNodes];
  const children = serializeChildren(sourceChildren, depth + 1, ctx, childPreserve);

  if (children.length === 0) return `${indent}${open} />`;

  if (children.length === 1 && !children[0].includes("\n") && children[0].trim().length < 90) {
    return `${indent}${open}>${children[0].trim()}</${tag}>`;
  }

  return `${indent}${open}>\n${children.join("\n")}\n${indent}</${tag}>`;
}

function serializeText(node: Text, indent: string, preserve: boolean): string {
  const raw = (node.textContent || "").replace(/\u0000/g, "");
  if (!raw) return "";

  // Whitespace-significant context: emit an exact JS string so JSX can't collapse it.
  if (preserve) return `${indent}{${JSON.stringify(raw)}}`;

  const collapsed = raw.replace(/[\t\n\f\r ]+/g, " ");
  if (collapsed === " ") {
    return keepsBoundarySpace(node, "prev") && keepsBoundarySpace(node, "next") ? `${indent}{" "}` : "";
  }

  const lead = collapsed.startsWith(" ") && keepsBoundarySpace(node, "prev") ? '{" "}' : "";
  const trail = collapsed.endsWith(" ") && keepsBoundarySpace(node, "next") ? '{" "}' : "";
  return `${indent}${lead}${escapeJsxText(collapsed.trim())}${trail}`;
}

/**
 * JSX drops whitespace that touches a newline, which silently glues inline
 * words together ("Hello <b>world</b>" → "Helloworld"). Decide whether the
 * space at one edge of a text node would actually render in the browser.
 */
function keepsBoundarySpace(node: Node, direction: "prev" | "next"): boolean {
  let sibling = direction === "prev" ? node.previousSibling : node.nextSibling;
  while (
    sibling &&
    (sibling.nodeType === COMMENT_NODE ||
      (sibling.nodeType === TEXT_NODE && !(sibling.textContent || "").trim()) ||
      (sibling.nodeType === ELEMENT_NODE && isInvisibleElement(sibling as Element)))
  ) {
    sibling = direction === "prev" ? sibling.previousSibling : sibling.nextSibling;
  }
  if (sibling) return !isBlockLike(sibling);
  const parent = node.parentNode;
  return Boolean(parent && parent.nodeType === ELEMENT_NODE && !isBlockLike(parent));
}

function isInvisibleElement(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  return tag === "script" || tag === "style" || tag === "template" || shouldSkipElement(element);
}

function isBlockLike(node: Node): boolean {
  if (node.nodeType !== ELEMENT_NODE) return false;
  return blockTags.has((node as Element).tagName.toLowerCase());
}

function serializeAttributes(element: Element | null, ctx: Ctx): string {
  if (!element?.attributes) return "";

  const tag = element.tagName.toLowerCase();
  const jsxTag = jsxTagName(element);
  const isSvg = element.namespaceURI === SVG_NS;
  const isCustomElement = tag.includes("-");
  // Undeclared/custom tags are typed as accepting anything, so only known tags need prop checks.
  const typedElement = !isCustomElement && isKnownReactElement(jsxTag, isSvg);
  const attrs: string[] = [];
  const untyped: [string, string][] = [];
  const seen = new Set<string>();

  for (const attr of [...element.attributes]) {
    const rawName = attr.name;
    const lower = rawName.toLowerCase();
    if (shouldSkipAttribute(lower)) continue;

    if (/^on[a-z]/.test(lower)) {
      ctx.stats.removedEventAttrs += 1;
      warn(ctx, "handlers", lower);
      continue;
    }

    let name = jsxAttributeName(rawName, isSvg, isCustomElement);
    if (!validJsxAttrName.test(name)) {
      warn(ctx, "badAttrs", rawName);
      continue;
    }
    let value = attr.value;

    if (tag === "input") {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      if (name === "value" && !valueSafeInputTypes.has(type)) name = "defaultValue";
      if (name === "checked") name = "defaultChecked";
    }
    if (tag === "option" && name === "selected") continue; // lifted onto <select defaultValue>
    if (tag === "textarea" && name === "value") continue;

    if (name === "style") {
      const style = styleStringToObject(rewriteCssUrls(value, ctx), ctx);
      if (style) attrs.push(`style={${style}}`);
      seen.add("style");
      continue;
    }

    if (name === "srcDoc" && value.length > 2048) {
      name = "src";
      value = extractSrcDoc(value, ctx);
    } else if (urlAttrs.has(lower) || (lower === "content" && value.startsWith("data:"))) {
      const processed = processUrlValue(value, lower, ctx, tag);
      if (processed === null) continue;
      value = processed;
    } else if (lower === "srcset" || lower === "imagesrcset") {
      value = processSrcSet(value, ctx);
    }

    if (seen.has(name)) continue;

    if (typedElement && !isKnownReactProp(tag, name, isSvg)) {
      // Valid in the DOM but not in React's types (e.g. width on <div>): React renders it, TS would reject it.
      seen.add(name);
      untyped.push([rawName, value]);
      continue;
    }

    if (typedElement && numericProps.has(name)) {
      seen.add(name);
      if (/^\s*-?\d+\s*$/.test(value)) attrs.push(`${name}={${Number.parseInt(value, 10)}}`);
      else warn(ctx, "badAttrs", `${rawName}="${attr.value}"`);
      continue;
    }

    if (!isSvg && !isCustomElement) {
      const allowed = enumeratedProps[name];
      if (allowed) {
        value = value.trim().toLowerCase();
        if (!allowed.includes(value)) {
          warn(ctx, "badAttrs", `${rawName}="${attr.value}"`);
          continue;
        }
      }
      if (tag === "button" && name === "type") {
        value = value.trim().toLowerCase();
        if (!["submit", "reset", "button"].includes(value)) value = "button";
      }
    }
    seen.add(name);

    if (booleanAttrs.has(name) && (value === "" || value.toLowerCase() === lower)) {
      attrs.push(name);
    } else {
      attrs.push(`${name}={${JSON.stringify(value)}}`);
    }
  }

  if (tag === "select") {
    const selected = [...element.querySelectorAll("option")].filter((option) => option.hasAttribute("selected"));
    if (selected.length) {
      const values = selected.map((option) => option.getAttribute("value") ?? (option.textContent || "").replace(/\s+/g, " ").trim());
      attrs.push(
        element.hasAttribute("multiple")
          ? `defaultValue={${JSON.stringify(values)}}`
          : `defaultValue={${JSON.stringify(values[values.length - 1])}}`,
      );
    }
  }

  if (tag === "textarea") {
    const text = element.textContent || "";
    if (text) attrs.push(`defaultValue={${JSON.stringify(text)}}`);
  }

  if (seen.has("contentEditable")) attrs.push("suppressContentEditableWarning");
  if (untyped.length) attrs.push(`{...${JSON.stringify(Object.fromEntries(untyped))}}`);

  return attrs.join(" ");
}

function jsxAttributeName(name: string, isSvg: boolean, isCustomElement: boolean): string {
  const lower = name.toLowerCase();
  if (lower.startsWith("data-") || lower.startsWith("aria-")) return lower;
  if (lower === "class") return "className";
  // React 19 passes attributes straight through to custom elements.
  if (isCustomElement) return name;
  const mapped = attrNameMap.get(lower);
  if (mapped) return mapped;
  if (isSvg) {
    if (name.includes(":")) return toCamel(name.replace(/:/g, "-"));
    if (name.includes("-")) return toCamel(name);
    return name; // the HTML parser already restores SVG camelCase (viewBox, preserveAspectRatio…)
  }
  // Unknown dashed attributes (hx-get, x-data…) must keep their dashes so React renders them verbatim.
  return name;
}

function shouldSkipAttribute(name: string): boolean {
  return extensionAttributeNames.has(name) || name.includes("grammarly");
}

function processUrlValue(value: string, attrName: string, ctx: Ctx, tag = ""): string | null {
  const trimmed = value.trim();
  if (/^\s*javascript:/i.test(trimmed)) {
    warn(ctx, "jsUrls", attrName);
    return null;
  }
  if (trimmed.startsWith("data:")) {
    return ctx.options.extractAssets ? replaceDataUriValue(trimmed, attrName.replace(/[^a-z]/g, ""), ctx) : value;
  }
  // Only resources are resolved: relative <a href>/<form action> stay relative so they can become routes.
  const isResource = resourceUrlAttrs.has(attrName) || (attrName.endsWith("href") && resourceHrefTags.has(tag));
  if (isResource && isRelativeUrl(trimmed)) {
    if (ctx.baseUrl) {
      try {
        return new URL(trimmed, ctx.baseUrl).href;
      } catch {
        return value;
      }
    }
    warn(ctx, "relative", trimmed.slice(0, 80));
  }
  return value;
}

function processSrcSet(value: string, ctx: Ctx): string {
  return splitSrcSet(value)
    .map((entry) => {
      const match = entry.match(/^(\S+)(\s+.*)?$/);
      if (!match) return entry;
      const processed = processUrlValue(match[1], "srcset", ctx);
      return `${processed ?? match[1]}${match[2] || ""}`;
    })
    .join(", ");
}

/** Split a srcset per the HTML spec: URLs are whitespace-delimited, so data: URIs may contain commas. */
function splitSrcSet(value: string): string[] {
  const out: string[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && (/\s/.test(value[i]) || value[i] === ",")) i += 1;
    if (i >= n) break;
    const start = i;
    while (i < n && !/\s/.test(value[i])) i += 1;
    let url = value.slice(start, i);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      const descriptorStart = i;
      let depth = 0;
      while (i < n) {
        const char = value[i];
        if (char === "(") depth += 1;
        else if (char === ")") depth = Math.max(0, depth - 1);
        else if (char === "," && depth === 0) break;
        i += 1;
      }
      descriptor = value.slice(descriptorStart, i).trim();
      i += 1;
    }
    if (url) out.push(descriptor ? `${url} ${descriptor}` : url);
  }
  return out;
}

function isRelativeUrl(value: string): boolean {
  if (!value) return false;
  if (value.startsWith("#") || value.startsWith("//")) return false;
  // Doppel's own files in the generated project's public/doppel/ (recorded media): already local, never the original site's.
  if (value.startsWith("/doppel/")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(value);
}

function extractSrcDoc(value: string, ctx: Ctx): string {
  const fileName = `srcdoc-${String(ctx.assets.length + 1).padStart(4, "0")}.html`;
  ctx.assets.push({ path: `public/hydrate-srcdoc/${fileName}`, content: value });
  return `/hydrate-srcdoc/${fileName}`;
}

function escapeJsxText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/{/g, "&#123;")
    .replace(/}/g, "&#125;");
}

function styleStringToObject(style: string, ctx: Ctx): string {
  const entries = splitCssDeclarations(style)
    .map((part) => {
      const colon = part.indexOf(":");
      if (colon === -1) return null;
      const rawProp = part.slice(0, colon).trim();
      let rawValue = part.slice(colon + 1).trim();
      if (/!\s*important\s*$/i.test(rawValue)) {
        warn(ctx, "important", rawProp);
        rawValue = rawValue.replace(/\s*!\s*important\s*$/i, "");
      }
      if (!rawProp || !rawValue) return null;
      if (rawProp.startsWith("--")) return `${JSON.stringify(rawProp)}: ${JSON.stringify(rawValue)}`;
      const prop = cssPropToReact(rawProp.toLowerCase());
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(prop)) return null;
      return `${prop}: ${JSON.stringify(rawValue)}`;
    })
    .filter(Boolean);

  if (entries.length === 0) return "";
  // Custom properties are not part of React's CSSProperties type.
  const needsCast = entries.some((entry) => entry!.startsWith('"--'));
  const object = `{ ${entries.join(", ")} }`;
  return needsCast ? `${object} as React.CSSProperties` : object;
}

function splitCssDeclarations(style: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote = "";
  let depth = 0;

  for (let index = 0; index < style.length; index += 1) {
    const char = style[index];
    if (quote) {
      current += char;
      if (char === quote && style[index - 1] !== "\\") quote = "";
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }

    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);

    if (char === ";" && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }

  if (current.trim()) parts.push(current);
  return parts;
}

/** React wants WebkitX / MozX / msX for vendor-prefixed properties. */
function cssPropToReact(prop: string): string {
  if (prop.startsWith("-ms-")) return `ms${capitalize(toCamel(prop.slice(4)))}`;
  if (prop.startsWith("-")) return capitalize(toCamel(prop.slice(1)));
  return toCamel(prop);
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function toCamel(value: string): string {
  return value.replace(/-([a-z0-9])/gi, (_, letter: string) => letter.toUpperCase());
}

/* ════════════════════════════════════════════════════════════════════════════
   Data URIs
   ════════════════════════════════════════════════════════════════════════════ */

function replaceDataUriValue(value: string, context: string, ctx: Ctx): string {
  if (!ctx.options.extractAssets || !value.startsWith("data:")) return value;

  const cached = ctx.assetCache.get(value);
  if (cached) return cached;

  try {
    const decoded = decodeDataUri(value);
    const mime = decoded.mime === "application/octet-stream" || !decoded.mime.includes("/") ? sniffMime(decoded.bytes) : decoded.mime;
    const ext = mimeExt.get(mime) || mime.split("/").pop()?.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
    const fileName = `${String(ctx.assets.length + 1).padStart(4, "0")}-${context || "asset"}.${ext}`;
    const publicPath = `/assets/${fileName}`;

    ctx.assets.push({ path: `public/assets/${fileName}`, content: decoded.bytes, binary: true });
    ctx.assetCache.set(value, publicPath);
    ctx.stats.dataUriCount += 1;
    return publicPath;
  } catch (error) {
    warn(ctx, "dataUriFailed");
    ctx.log?.("Skipped data URI", error instanceof Error ? error.message : "Unknown data URI error.");
    return value;
  }
}

/** Identify common binary formats from their magic bytes (SingleFile often writes octet-stream). */
function sniffMime(bytes: Uint8Array): string {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    return brand.startsWith("avi") ? "image/avif" : "video/mp4";
  }
  if (starts(0x77, 0x4f, 0x46, 0x32)) return "font/woff2";
  if (starts(0x77, 0x4f, 0x46, 0x46)) return "font/woff";
  if (starts(0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  const head = new TextDecoder().decode(bytes.slice(0, 256)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return "application/octet-stream";
}

function decodeDataUri(uri: string): { mime: string; bytes: Uint8Array } {
  const comma = uri.indexOf(",");
  if (comma === -1) throw new Error("Data URI has no comma separator.");

  const meta = uri.slice(5, comma);
  const data = uri.slice(comma + 1);
  const mime = (meta.split(";")[0] || "application/octet-stream").toLowerCase();

  if (/;base64/i.test(meta)) {
    const binary = atob(data.replace(/\s/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return { mime, bytes };
  }

  return { mime, bytes: new TextEncoder().encode(decodeURIComponent(data)) };
}

/* ════════════════════════════════════════════════════════════════════════════
   Viewer + docs
   ════════════════════════════════════════════════════════════════════════════ */

function cleanTitle(value?: string | null): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

function buildViewerHtml(doc: Document, title: string, css: string): string {
  const htmlAttrs = serializeHtmlAttributes(doc.documentElement);
  const bodyAttrs = serializeHtmlAttributes(doc.body);

  return `<!doctype html>
<html${htmlAttrs ? ` ${htmlAttrs}` : ""}>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>${escapeStyleText(css)}</style>
  </head>
  <body${bodyAttrs ? ` ${bodyAttrs}` : ""}>${doc.body.innerHTML}</body>
</html>`;
}

function serializeHtmlAttributes(element: Element | null): string {
  if (!element?.attributes) return "";
  return [...element.attributes]
    .filter((attr) => !attr.name.toLowerCase().startsWith("on"))
    .map((attr) => `${attr.name}="${escapeHtml(attr.value)}"`)
    .join(" ");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeStyleText(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style");
}

function buildProjectReadme(projectName: string, title: string, hasRuntime: boolean): string {
  return `# ${projectName}

Next.js (App Router) project generated by Hydrate from "${title}".

\`\`\`bash
npm install
npm run dev        # http://localhost:3000
npm run typecheck
npm run build
\`\`\`

## Layout

- \`app/layout.tsx\` — root layout, metadata, stylesheet links
- \`app/page.tsx\` — the page, composed from section components
- \`components/generated/\` — one component per top-level section
- \`public/styles/site.css\` — the original page's CSS, unchanged
- \`public/assets/\` — images/fonts extracted from inline data: URIs
${hasRuntime ? "- `components/HydrateRuntime.tsx` + `public/hydrate-scripts/` — the original scripts, replayed after mount\n" : ""}
See \`CONVERSION_REPORT.md\` for what needs a human (or agent) pass.
`;
}

function buildReport({
  title,
  stats,
  assets,
  options,
  warnings,
  components,
}: {
  title: string;
  stats: ConversionStats;
  assets: GeneratedFile[];
  options: ConversionOptions;
  warnings: string[];
  components: string[];
}): string {
  return `# Conversion Report

- Project: ${options.projectName}
- Page title: ${title}
- Base URL: ${options.baseUrl || "(none — relative URLs left as-is)"}
- Nodes converted: ${stats.nodeCount}
- Generated components: ${stats.componentCount}${components.length ? ` (${components.join(", ")})` : ""}
- Style blocks preserved: ${stats.styleBlockCount}
- Scripts found: ${stats.scriptCount}
- Event-handler attributes removed: ${stats.removedEventAttrs}
- Data URIs extracted: ${stats.dataUriCount}
- Assets written: ${assets.length}
- Preserve scripts/effects: ${!options.removeScripts}
- Keep comments: ${options.keepComments}
- Split components: ${options.splitComponents}

## Needs review

${warnings.length ? warnings.map((w) => `- ${w}`).join("\n") : "- Nothing flagged."}

## Making it idiomatic

1. Rename components and move repeated markup (cards, list items, nav links) into arrays rendered with \`.map()\`.
2. Replace behaviour in \`public/hydrate-scripts\` with React state/effects in \`"use client"\` components, then remove \`HydrateRuntime\`.
3. Internal \`<a href="/…">\` → \`next/link\`; images with known sizes → \`next/image\`.
4. Move rules you own out of \`public/styles/site.css\` into CSS Modules or Tailwind; delete unused rules.
5. Run \`npm run typecheck && npm run build\` after each step.

## How it works

CSS is served unchanged from public/styles/site.css so animations and media queries keep working. When script preservation is on, captured scripts are written to public/hydrate-scripts and replayed by components/HydrateRuntime.tsx after React mounts; the runtime also restarts CSS animations, nudges audio/video and dispatches lifecycle events used by carousels. Some saved-page scripts depend on services of the original site and will not work offline.
`;
}

/* ════════════════════════════════════════════════════════════════════════════
   Runtime component (written into generated projects)
   ════════════════════════════════════════════════════════════════════════════ */

function buildHydrateRuntimeComponent(): string {
  return `"use client";

import { useEffect, useState } from "react";

type ScriptReference = {
  src: string;
  type?: string;
};

// Captured scripts mutate the global DOM, so they must only ever run once per page load
// (React Strict Mode mounts effects twice in development).
const replayed = new Set<string>();

export function HydrateRuntime({ scripts }: { scripts: ScriptReference[] }) {
  const [needsGesture, setNeedsGesture] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const key = window.location.pathname;

    async function replayScripts() {
      if (replayed.has(key)) return;
      replayed.add(key);

      for (const scriptRef of scripts) {
        if (cancelled || !shouldReplayScript(scriptRef.type)) continue;

        await new Promise<void>((resolve) => {
          const script = document.createElement("script");
          script.async = false;
          if (scriptRef.type) script.type = scriptRef.type;
          script.src = scriptRef.src;
          script.dataset.hydrateRuntime = "true";
          script.onload = () => resolve();
          script.onerror = () => resolve();
          document.body.appendChild(script);
        });
      }

      if (!cancelled) reviveMotionAndMedia(setNeedsGesture);
    }

    const frame = requestAnimationFrame(() => {
      void replayScripts();
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [scripts]);

  if (!needsGesture) return null;

  return (
    <button
      type="button"
      onClick={() => {
        setNeedsGesture(false);
        reviveMotionAndMedia(setNeedsGesture, true);
      }}
      style={{
        position: "fixed",
        right: 16,
        bottom: 16,
        zIndex: 2147483647,
        border: 0,
        borderRadius: 999,
        padding: "10px 14px",
        background: "#111827",
        color: "white",
        font: "600 13px system-ui, sans-serif",
        boxShadow: "0 12px 30px rgba(0,0,0,.22)",
        cursor: "pointer",
      }}
    >
      Enable motion
    </button>
  );
}

function shouldReplayScript(type?: string) {
  if (!type) return true;
  const normalized = type.toLowerCase();
  return (
    normalized === "text/javascript" ||
    normalized === "application/javascript" ||
    normalized === "module" ||
    normalized === "text/ecmascript" ||
    normalized === "application/ecmascript"
  );
}

function reviveMotionAndMedia(onBlockedMedia?: (blocked: boolean) => void, userGesture = false) {
  synthesizeKnownLogoLoops();
  restartCssAnimations();
  resumeWebAnimations();
  reviveMedia(onBlockedMedia, userGesture);
  dispatchLifecycleEvents();
}

function resumeWebAnimations() {
  for (const animation of document.getAnimations()) {
    try {
      if (animation.playState === "idle" || animation.playState === "paused") animation.play();
    } catch {
      // Ignore browser-specific animation failures.
    }
  }
}

function restartCssAnimations() {
  for (const element of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
    if (window.getComputedStyle(element).animationName === "none") continue;
    const previousAnimation = element.style.animation;
    element.style.animation = "none";
    void element.offsetHeight;
    element.style.animation = previousAnimation;
  }
}

function reviveMedia(onBlockedMedia?: (blocked: boolean) => void, userGesture = false) {
  for (const media of Array.from(document.querySelectorAll<HTMLMediaElement>("video,audio"))) {
    try {
      if (!(media.autoplay || media.hasAttribute("autoplay"))) continue;
      if (!userGesture) media.muted = media.muted || media.hasAttribute("muted");
      if (media.paused) void media.play().catch(() => onBlockedMedia?.(true));
    } catch {
      // Some captured media elements are cross-origin or browser-blocked.
    }
  }
}

function synthesizeKnownLogoLoops() {
  const tracks = Array.from(document.querySelectorAll<HTMLElement>(".logoloop-track,[class*='logoloop-track']"));

  for (const track of tracks) {
    if (track.dataset.hydrateMarquee === "true" || track.children.length < 2) continue;

    track.dataset.hydrateMarquee = "true";
    track.style.display = "flex";
    track.style.width = "max-content";
    track.style.transform = "translate3d(0,0,0)";
    track.style.animation = "hydrate-marquee 32s linear infinite";

    const container = track.closest<HTMLElement>(".logoloop,[class*='logoloop']");
    if (container) container.style.overflow = "hidden";
  }

  if (tracks.length) ensureMarqueeStyle();
}

function ensureMarqueeStyle() {
  if (document.getElementById("hydrate-marquee-style")) return;
  const style = document.createElement("style");
  style.id = "hydrate-marquee-style";
  style.textContent = "@keyframes hydrate-marquee{from{transform:translate3d(0,0,0)}to{transform:translate3d(-50%,0,0)}}";
  document.head.appendChild(style);
}

function dispatchLifecycleEvents() {
  document.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
  window.dispatchEvent(new Event("load"));
  window.dispatchEvent(new Event("resize"));
  window.dispatchEvent(new Event("scroll"));
}
`;
}
