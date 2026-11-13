// SingleFile inside our own browser session: captures the page exactly as it is right now (after any clicks),
// with SingleFile's default options, and fetches blocked resources through the session's cookies.
import { script as SINGLEFILE_SCRIPT } from "single-file-cli/lib/single-file-bundle.js";

const DEFAULT_OPTIONS = {
  blockAudios: true,
  blockScripts: true,
  blockStylesheets: false,
  blockVideos: false,
  loadDeferredContent: true,
  loadDeferredContentDispatchScrollEvent: true,
  loadDeferredContentMaxIdleTime: 1500,
  maxResourceSize: 25,
  maxParallelRequestsPerHost: 6,
  compressHTML: true,
  removeHiddenElements: true,
  removeUnusedStyles: true,
  removeUnusedFonts: true,
  removeAlternativeFonts: true,
  removeAlternativeMedias: true,
  blockAlternativeImages: true,
  removeNoScriptTags: true,
  groupDuplicateImages: true,
  maxSizeDuplicateImages: 524288,
  imageReductionFactor: 1,
  imageQuality: 0.8,
  insertCanonicalLink: true,
  insertMetaCSP: true,
  insertSingleFileComment: true,
  resolveLinks: true,
  includeInfobar: false,
  maxParallelWorkers: 8,
};

/**
 * For exact, responsive clones: keep everything another breakpoint needs. SingleFile's defaults drop CSS rules and
 * elements that don't apply at the capture width (mobile nav, @media blocks, srcset alternatives), which is fine for
 * an archive of one width and fatal for a clone that must match at 390px too.
 */
export const RESPONSIVE_OPTIONS = {
  removeHiddenElements: false,
  removeUnusedStyles: false,
  removeUnusedFonts: false,
  removeAlternativeFonts: false,
  removeAlternativeMedias: false,
  removeAlternativeImages: false,
  blockAlternativeImages: false,
  compressHTML: false,
};

const bound = new WeakSet();

/** The bridge SingleFile falls back to when the page's own fetch is refused (CORS and the like). */
async function bindFetch(context) {
  if (bound.has(context)) return;
  bound.add(context);
  await context.exposeBinding("__cmFetch", async (_source, url, referrer) => {
    try {
      const res = await context.request.get(url, { headers: referrer ? { referer: referrer } : {}, failOnStatusCode: false, timeout: 30_000 });
      const body = await res.body();
      return { status: res.status(), url: res.url(), headers: res.headers(), data: body.toString("base64") };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  });
}

/** Returns the SingleFile HTML of the page's current state. */
export async function snapshot(page, options = {}) {
  await bindFetch(page.context());
  await page.evaluate((source) => {
    if (!window.singlefile) (0, eval)(source);
    if (window.__cmSingleFileReady) return;
    const nativeFetch = window.fetch.bind(window);
    window.singlefile.init({
      fetch: async (url, opts) => {
        try {
          return await nativeFetch(url, opts);
        } catch {
          const r = await window.__cmFetch(url, location.href);
          if (r.error) throw new Error(r.error);
          const bin = atob(r.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return { status: r.status, url: r.url, headers: new Headers(r.headers), arrayBuffer: async () => bytes.buffer };
        }
      },
    });
    window.__cmSingleFileReady = true;
  }, SINGLEFILE_SCRIPT);

  const data = await page.evaluate(async (opts) => {
    const d = await window.singlefile.getPageData(opts);
    return { content: typeof d.content === "string" ? d.content : null, title: d.title };
  }, { ...DEFAULT_OPTIONS, ...options });
  if (!data.content) throw new Error("SingleFile returned no HTML");
  return data;
}
