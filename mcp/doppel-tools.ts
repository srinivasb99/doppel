/**
 * Doppel's capture side: logged-in SingleFile captures with a measured blueprint (labelled assets, design tokens,
 * per-element layout at every breakpoint), interaction flows, motion recordings and asset grabs; doppel_login, which
 * signs Doppel's own browser in to a site (asking the user for credentials and 2FA in a local page, never in chat);
 * doppel_compare, which pixel-diffs a clone against the original; and doppel_clone, live page → Next.js project.
 */
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { captureFlow, capturePage, CAPTURE_ROOT, grabAssets, loginStatus, recordMotion, type Step } from "../capture/capture.mjs";
import { compare, summarize, writeReport } from "../capture/compare.mjs";
import { PLAYER_TSX } from "../capture/animations.mjs";
import { imageSize } from "./image-size";
import { tidyAssets } from "./tidy";
import { pruneCss, statesFromTimeline } from "./prune-css";
import { compileMotion } from "./compile-motion";
import { restructure } from "./structure";
import { forgetSite, login } from "../capture/login.mjs";
import { LoginRequiredError } from "../capture/session.mjs";
import { HumanCheckError, passHumanCheck } from "../capture/human-check.mjs";
import { keychainAvailable, readRegistry } from "../capture/vault.mjs";
import { motionReport } from "../capture/motion-report.mjs";
import { STEP_HELP } from "../capture/steps.mjs";
import { DEFAULT_CONVERSION_OPTIONS, generateNextApp, slugProjectName } from "../lib/converter";
import { parseHtmlWithJsdom } from "../lib/node-dom";
import { isEmptyDir, writeProjectFiles } from "../lib/server/files";

const env = { parseHtml: parseHtmlWithJsdom };

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (error: unknown): CallToolResult => ({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });

const step = z
  .object({
    do: z.enum(["click", "press", "type", "hover", "scroll", "wait", "waitFor", "goto", "snapshot", "mark"]),
    target: z.string().optional().describe('Playwright selector or CSS, e.g. "text=Check", "role=button[name=/Continue/]", ".learn-blank"'),
    key: z.string().optional(),
    text: z.string().optional(),
    url: z.string().optional(),
    ms: z.number().optional(),
    y: z.number().optional(),
    name: z.string().optional(),
    snapshot: z.string().optional().describe("Save a snapshot with this name right after the step"),
    settleMs: z.number().optional().describe("Wait this long before that snapshot (default 450)"),
  })
  .passthrough();
const steps = z.array(step).describe(STEP_HELP);
const auth = z
  .enum(["auto", "doppel", "brave", "none"])
  .optional()
  .describe('Whose login to browse with. "auto" (default): Doppel\'s own login for the site if doppel_login saved one, else the user\'s Brave cookies. "doppel", "brave", or "none" (logged out).');
const loginMode = z
  .enum(["auto", "never"])
  .optional()
  .describe('If the page turns out to need a login: "auto" (default) runs doppel_login (asks the user in a secure local page) and retries; "never" fails instead.');
const common = {
  url: z.string().url(),
  name: z.string().optional().describe("Folder name for this capture"),
  outputRoot: z.string().optional().describe(`Where captures go (default ${CAPTURE_ROOT}, or DOPPEL_CAPTURE_DIR)`),
  waitMs: z.number().optional().describe("Extra wait after the page settles (default 2500)"),
  auth,
  login: loginMode,
};
const widths = z.array(z.number().int().min(240).max(3840)).optional().describe("Breakpoint widths for the blueprint, first = main (default [1440, 768, 390])");
const animations = z
  .boolean()
  .optional()
  .describe("Record what the page's scripts animate (typing demos, carousels, charts, JS tweens, canvas) section by section so the clone can replay it exactly (default true; adds a few seconds per animated section)");
const interactions = z.boolean().optional().describe("Also find and record hover effects (desktop widths) and safe clicks (tabs, menus, accordions, toggles, carousel arrows; never links away, forms or account actions) so the clone responds the same way (default true)");
const liveCanvas = z.boolean().optional().describe("Canvases/WebGL: by default a canvas becomes a recording of what it drew (still or looping video), except canvases that follow the pointer, which run the original page's own scripts in a cropped frame (a live island) because nothing else can match them. true = use islands for every canvas");
const animationSeconds = z.number().int().min(2).max(60).optional().describe("Longest recording per animated section, in seconds (default 16; recording stops earlier once the animation loops)");

export const DOPPEL_INSTRUCTIONS = `Capture tools (doppel_*) open pages logged in: with Doppel's own browser login for the site (made with doppel_login) or a fresh copy of the user's Brave cookies.
Logins:
- doppel_login: signs Doppel's own browser in to a site. It opens a browser window and a Doppel sign-in page where the USER types their username, password and 2FA code (or Doppel fills 2FA from a saved authenticator key). Handles identifier-first forms, split code boxes, "approve on your phone", SSO, CAPTCHAs (the user solves them). The login is kept per site; with "remember" Doppel re-signs in silently when it expires.
- NEVER ask the user to paste a password, code or cookie into the chat. Call doppel_login instead; credentials never pass through you.
- Capture tools run doppel_login automatically when a page turns out to need a login (login="auto").
- doppel_logins: list or forget saved logins.
- Human checks (Cloudflare, CAPTCHAs, press-and-hold, access blocks): Doppel never solves them. Capture tools stop and open Doppel's window so the USER completes the check once (doppel_pass_check); the clearance is kept per site and the capture continues. Rate limits get an automatic wait and retry.
Capture:
- doppel_capture_page: SingleFile HTML + screenshot + a blueprint/ folder for exact rebuilds: screens at each breakpoint, section crops, every asset downloaded and named by role (logos/, icons/, hero/, backgrounds/…), layout.json (every element's box and computed styles per breakpoint), brand.json (palette, type scale, font files, CSS variables, breakpoints) and BLUEPRINT.md.
- doppel_capture_flow: run steps (click, press, type, wait…) and snapshot every marked state — picked, wrong, success, finish.
- doppel_record_motion: video + frames + contact sheet + motion-spec.json (every CSS animation/transition/Web Animation with keyframes, duration, delay, easing).
- doppel_grab_assets: download every Lottie, Rive, video, font, image file a page uses.
- doppel_clone: capture → Next.js project in one go, with MOTION.md, the motion spec and animation files inside the project.
- doppel_login_status: check whether Doppel's logins get past a site's login wall.
- doppel_compare: pixel-diffs a clone (URL, .html file or Next.js project folder, started for you) against the original (capture folder, PNG or URL) at every breakpoint. Lists the differing regions with the element and the CSS that differs on each side.
Behaviour: captures also record, at every breakpoint, script-driven motion per section (DOM changes, inner scrolling, Web Animations, with timing and loop length), hover effects, safe clicks (tabs, menus, accordions, toggles, carousel arrows) and canvases (the original's own code as a live island, else video). doppel_clone wires it in as components/DoppelMotion.tsx, which replays it; doppel_compare checks motion, every interaction and canvas pointer behaviour against the original. When rebuilding by hand, keep data-doppel-id on the elements the timeline names and mount DoppelMotion, or port blueprint/motion/timeline.json.
Exact clones: capture with doppel_capture_page (or doppel_clone), build from blueprint/ (fonts first, then tokens, then sections top to bottom using layout.json numbers and the real assets), then loop doppel_compare → fix the listed regions → doppel_compare until it says identical at every width. Don't stop at "close".
Recording flows that answer questions changes progress on the user's account on that site; say so before doing it.`;

async function copyIfExists(from: string, to: string) {
  if (existsSync(from)) await cp(from, to, { recursive: true, force: true });
}

type GeneratedFile = { path: string; content: string | Uint8Array; binary?: boolean };

/**
 * A <video>/<audio> the snapshot saved without any source (its script streamed it in) gets the file the blueprint
 * downloaded for that exact element, copied into the project as /doppel/media/<file>.
 */
async function fillMissingMedia(html: string, captureDir: string): Promise<{ html: string; files: { from: string; to: string }[] }> {
  type Asset = { kind: string; file: string | null; usedAt?: { el: string | null }[] };
  let assets: Asset[] = [];
  try {
    assets = JSON.parse(await readFile(join(captureDir, "blueprint", "assets.json"), "utf8"));
  } catch {
    return { html, files: [] };
  }
  const doc = parseHtmlWithJsdom(html);
  const files: { from: string; to: string }[] = [];
  for (const el of [...doc.querySelectorAll("video, audio")]) {
    if (el.getAttribute("src") || el.querySelector("source[src]")) continue;
    const id = el.getAttribute("data-doppel-id");
    const a = assets.find((x) => x.kind === "video" && x.file && x.usedAt?.some((u) => String(u.el) === id));
    if (!a?.file) continue;
    const name = a.file.split("/").pop()!;
    el.setAttribute("src", `/doppel/media/${name}`);
    files.push({ from: join(captureDir, "blueprint", a.file), to: name });
  }
  // Images with several sizes: every size the original offers, as local files, so each screen gets the sharp one.
  type Responsive = { el: string; tag: string; current?: string; candidates: { url: string; d: string; file: string | null }[] };
  let responsive: Responsive[] = [];
  try {
    responsive = JSON.parse(await readFile(join(captureDir, "blueprint", "responsive.json"), "utf8"));
  } catch {
    /* older captures have none */
  }
  for (const r of responsive) {
    const el = doc.querySelector(`[data-doppel-id="${r.el}"]`);
    if (!el) continue;
    // The width a server labels a size with isn't always what it sends (some ignore ?w= and send the original; some
    // send a smaller webp): describe each distinct file by its real width, so the browser picks the sharp one.
    const seen = new Map<string, { c: (typeof r.candidates)[number]; d: string; w: number }>();
    for (const c of r.candidates) {
      if (!c.file || !existsSync(join(captureDir, "blueprint", c.file))) continue;
      const bytes = await readFile(join(captureDir, "blueprint", c.file));
      const h = createHash("sha1").update(bytes).digest("hex");
      const size = imageSize(bytes);
      const d = c.d.endsWith("w") && size ? `${size.width}w` : c.d;
      if (!seen.has(h)) seen.set(h, { c, d, w: size?.width ?? Number.parseFloat(c.d) });
    }
    const local = [...new Map([...seen.values()].map((x) => [x.d, x])).values()].sort((a, b) => a.w - b.w);
    if (!local.length) continue;
    const href = (c: { file: string | null }) => `/doppel/media/${c.file!.replace(/^assets\//, "")}`;
    for (const { c } of local) files.push({ from: join(captureDir, "blueprint", c.file!), to: c.file!.replace(/^assets\//, "") });
    el.setAttribute("srcset", local.map(({ c, d }) => `${href(c)} ${d}`).join(", "));
    // src: the largest file (what a browser without srcset support should get).
    if (r.tag === "img") el.setAttribute("src", href(local.at(-1)!.c));
  }
  return { html: files.length ? `<!DOCTYPE html>\n${doc.documentElement.outerHTML}` : html, files };
}

/**
 * Puts each entrance section's initial markup (what the original shows on first paint, before its load or reveal
 * animation) into the captured HTML, so the clone's server HTML starts there too: no flash of the finished page.
 * The player plays the entrance and settles on the finished state.
 */
async function applyEntranceStarts(html: string, motionDir: string): Promise<string> {
  type Snap = { html: string; attrs: Record<string, string> };
  let entrances: { rootId: string; initial: Snap }[] = [];
  try {
    entrances = (JSON.parse(await readFile(join(motionDir, "timeline.json"), "utf8")) as { entrances?: { rootId: string; initial: Snap }[] }).entrances ?? [];
  } catch {
    return html;
  }
  if (!entrances.length) return html;
  const doc = parseHtmlWithJsdom(html);
  const done = new Set<string>();
  for (const e of entrances) {
    if (done.has(e.rootId)) continue;
    const root = doc.querySelector(`[data-doppel-id="${e.rootId}"]`);
    if (!root) continue;
    done.add(e.rootId);
    root.innerHTML = e.initial.html;
    for (const a of [...root.attributes]) if (a.name !== "data-doppel-id" && !(a.name in e.initial.attrs)) root.removeAttribute(a.name);
    for (const [k, v] of Object.entries(e.initial.attrs)) root.setAttribute(k, v);
  }
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

/**
 * Wires recorded animations into a generated project: adds components/DoppelMotion.tsx, mounts it in app/page.tsx,
 * and keeps `data-doppel-id` only on the sections it animates (the blueprint stamps every element; the rest are noise).
 * Returns false (and strips every stamp) when nothing was recorded.
 */
async function addMotionPlayer(files: GeneratedFile[], timelineObj: unknown): Promise<boolean> {
  const roots = new Set<string>();
  try {
    type Rec = { tracks: { rootId: string }[]; interactions?: { rootId: string; targetId: string }[] };
    const timeline = timelineObj as { byWidth: Record<string, Rec>; entrances?: { rootId: string }[] };
    if (!timeline?.byWidth) throw new Error("no timeline");
    for (const e of timeline.entrances ?? []) roots.add(String(e.rootId));
    for (const rec of Object.values(timeline.byWidth ?? {})) {
      for (const t of rec.tracks) roots.add(String(t.rootId));
      for (const i of rec.interactions ?? []) {
        roots.add(String(i.rootId));
        roots.add(String(i.targetId));
      }
    }
  } catch {
    /* no recording */
  }
  for (const f of files) {
    if (typeof f.content !== "string" || !/\.(tsx|jsx)$/.test(f.path)) continue;
    f.content = f.content.replace(/ data-doppel-id=\{"(\d+)"\}/g, (m, id: string) => (roots.has(id) ? m : ""));
  }
  if (!roots.size) return false;
  files.push({ path: "components/DoppelMotion.tsx", content: PLAYER_TSX });
  const page = files.find((f) => f.path === "app/page.tsx");
  if (page && typeof page.content === "string") {
    let c = page.content;
    c = `import { DoppelMotion } from "@/components/DoppelMotion";\n${c}`;
    const close = c.lastIndexOf("</>");
    c = close > -1 ? `${c.slice(0, close)}  <DoppelMotion />\n    ${c.slice(close)}` : c;
    page.content = c;
  }
  return true;
}

/**
 * The player's runtime data, slimmed: no reference frames, clips or boxes (those are for doppel_compare and stay in the
 * capture), and only the recorded media the timeline actually uses.
 */
/**
 * The player's runtime data as project files: a slimmed timeline (public/doppel/motion/timeline.json) and the media
 * it plays (recordings, swapped-in images), so naming and layout cover them like any other file. Live canvas islands
 * are folders of the original page and are copied as they are, after the project is written (see copyIslands).
 */
async function motionRuntimeFiles(timelineObj: unknown, motionDir: string): Promise<{ files: GeneratedFile[]; islands: string[] }> {
  if (!timelineObj) return { files: [], islands: [] };
  const strip = (o: unknown): unknown => {
    if (Array.isArray(o)) return o.map(strip);
    if (!o || typeof o !== "object") return o;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (["frames", "pointer", "clip", "clipAt", "clipView", "checks", "box", "key", "section", "label", "domChanges", "scrolls", "webAnimations", "dropped", "startsWhen", "period", "fcp"].includes(k)) continue;
      out[k] = strip(v);
    }
    return out;
  };
  const timeline = strip(timelineObj);
  // The same markup recurs (each loop cycle, each width): store each distinct string once and refer to it by number.
  const strings: string[] = [];
  const index = new Map<string, number>();
  const intern = (o: unknown): unknown => {
    if (Array.isArray(o)) return o.map(intern);
    if (!o || typeof o !== "object") return o;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "html" && typeof v === "string" && v.length > 64) {
        let i = index.get(v);
        if (i === undefined) {
          i = strings.length;
          strings.push(v);
          index.set(v, i);
        }
        out.h = i;
      } else out[k] = intern(v);
    }
    return out;
  };
  const text = JSON.stringify({ ...(intern(timeline) as object), strings });
  const files: GeneratedFile[] = [{ path: "public/doppel/motion/timeline.json", content: text }];
  const used = new Set([...text.matchAll(/\/doppel\/(replay|islands)\/([\w.@%+-]+)/g)].map((m) => `${m[1]}/${decodeURIComponent(m[2])}`));
  const islands: string[] = [];
  for (const rel of used) {
    const from = join(motionDir, rel);
    if (!existsSync(from)) continue;
    if (rel.startsWith("islands/")) islands.push(rel);
    else files.push({ path: `public/doppel/${rel}`, content: await readFile(from), binary: true });
  }
  return { files, islands };
}

type ProgressExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; message?: string } }) => Promise<void>;
};

/** Sends progress notifications (when the client asked for them), which also keeps long tool calls alive. */
function progress(extra: unknown) {
  const e = extra as ProgressExtra;
  const token = e?._meta?.progressToken;
  let n = 0;
  return (message: string) => {
    n += 1;
    if (token !== undefined) void e.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: n, message } }).catch(() => undefined);
  };
}

/**
 * Runs a capture. If the page needs a login (and login="auto"), signs in with doppel_login, asking the user. If the
 * site puts a human check in front of it, opens Doppel's window for the user to pass it once. Then runs it again.
 */
async function withLogin<T extends object>(args: { login?: "auto" | "never"; auth?: string }, extra: unknown, run: () => Promise<T>): Promise<T & { signedIn?: unknown; passedCheck?: unknown }> {
  const report = progress(extra);
  const extras: { signedIn?: unknown; passedCheck?: unknown } = {};
  for (let attempt = 0; ; attempt++) {
    try {
      return { ...(await run()), ...extras };
    } catch (e) {
      if (attempt >= 3 || args.login === "never") throw e;
      if (e instanceof LoginRequiredError && args.auth !== "brave" && args.auth !== "none") {
        report(`${e.site} needs a login: opening Doppel's sign-in window for the user…`);
        const signedIn = await login({ url: e.url, onStatus: report });
        extras.signedIn = { site: signedIn.site, account: signedIn.account, remembered: signedIn.remembered };
        continue;
      }
      if (e instanceof HumanCheckError) {
        report(`${e.site} shows ${e.vendor ?? "a human check"}: opening Doppel's window for the user to complete it…`);
        const passed = await passHumanCheck({ url: e.url, onStatus: report });
        extras.passedCheck = passed;
        // Use the browser profile that now holds the clearance.
        if (args.auth === "brave" || args.auth === "none") args.auth = "auto";
        continue;
      }
      throw e;
    }
  }
}

export function registerDoppelTools(server: McpServer) {
  server.registerTool(
    "doppel_capture_page",
    {
      title: "Capture a page exactly (logged in, SingleFile + blueprint)",
      description:
        "Opens the page logged in, optionally runs steps, and saves SingleFile HTML + a full-page screenshot + the Lottie/Rive/video/font files it loaded, plus blueprint/: deterministic screenshots at each breakpoint, one crop per section, every image/icon/logo/background/video/font/inline SVG downloaded and named by role and place, layout.json (every visible element's box at each width and its computed styles), brand.json (palette, type scale, @font-face files, radii, shadows, spacing, gradients, CSS variables, breakpoints) and BLUEPRINT.md with the rebuild order. This is the input for a pixel-exact clone; verify the clone with doppel_compare.",
      inputSchema: {
        ...common,
        steps: steps.optional(),
        fullPage: z.boolean().optional(),
        blueprint: z.boolean().optional().describe("Measure the blueprint (default true)"),
        widths,
        viewportHeight: z.number().int().optional().describe("Viewport height in px (default 900)"),
        animations,
        animationSeconds,
        interactions,
        liveCanvas,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        return ok(await withLogin(args, extra, () => capturePage(args as Parameters<typeof capturePage>[0])));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_capture_flow",
    {
      title: "Capture every state of an interaction",
      description:
        "Runs steps on a logged-in page and saves SingleFile HTML + a screenshot at each moment marked with `snapshot` (or after every step). For interactive states: menus, selections, wrong/right answers, success bars, finish screens.",
      inputSchema: { ...common, steps, everyStep: z.boolean().optional(), html: z.boolean().optional().describe("Save SingleFile HTML per moment (default true; false = screenshots only)") },
      annotations: { openWorldHint: true },
    },
    async (args, extra) => {
      try {
        return ok(await withLogin(args, extra, () => captureFlow(args as Parameters<typeof captureFlow>[0])));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_record_motion",
    {
      title: "Record an animation (video, frames, motion spec)",
      description:
        "Records a flow on a logged-in page: motion.mp4 trimmed to the moment (optionally cropped to one element), every frame at `fps`, a contact sheet, motion-spec.json (each CSS animation / transition / Web Animation with target, keyframes, duration, delay, easing; @keyframes rules; JS-driven style changes) and MOTION.md, a readable summary. Also keeps any Lottie/Rive files loaded.",
      inputSchema: {
        ...common,
        steps: steps.optional(),
        fromStep: z.number().int().min(1).optional().describe("1-based step where the recorded moment begins (default 1)"),
        tailMs: z.number().optional().describe("Keep recording this long after the last step (default 2500)"),
        region: z.string().optional().describe("Selector of the element to crop the video to"),
        fps: z.number().int().min(1).max(60).optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
      },
      annotations: { openWorldHint: true },
    },
    async ({ width, height, ...args }, extra) => {
      try {
        const result = await withLogin(args, extra, () => recordMotion({ ...(args as Parameters<typeof recordMotion>[0]), viewport: width && height ? { width, height } : undefined }));
        const spec = JSON.parse(await readFile(resolve(result.motionSpec), "utf8"));
        const report = join(resolve(result.folder), "MOTION.md");
        await writeFile(report, motionReport(spec, { title: `Motion: ${args.name ?? args.url}`, video: "motion.mp4", sheet: "contact-sheet.png" }));
        return ok({ ...result, motionReport: join(result.folder, "MOTION.md") });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_grab_assets",
    {
      title: "Download a page's animation and media files",
      description: "Saves every Lottie, Rive, video, font, image and audio file a logged-in page loads (optionally after steps), with an assets.json index.",
      inputSchema: { ...common, steps: steps.optional(), kinds: z.array(z.enum(["lottie", "rive", "video", "font", "image", "audio"])).optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        return ok(await withLogin(args, extra, () => grabAssets(args as Parameters<typeof grabAssets>[0])));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_login_status",
    {
      title: "Check a login reaches a site",
      description: "Opens a URL with Doppel's logins (its own for the site if saved, else the Brave cookies) and reports ok / logged-out / no-access (signed in, but this account can't open it). If logged out, run doppel_login.",
      inputSchema: { url: z.string().url(), auth },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return ok(await loginStatus(args));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_login",
    {
      title: "Sign Doppel in to a site (asks the user)",
      description:
        "Signs Doppel's own browser in to the site behind `url` and keeps the login for later captures. Opens a browser window plus a Doppel sign-in page (a tab in that window) where the USER enters their username and password; Doppel types them into the site, handles identifier-first forms, retries with the site's error message, two-factor codes (asked on the Doppel page, or generated from an authenticator key the user can save), 'approve on your phone', SSO and passkeys (the user finishes in the window), and CAPTCHAs (the user solves them). Waits until signed in (up to timeoutSeconds), checks the login by opening `checkUrl`, and returns the site, a masked account name and whether it was remembered. Credentials never reach you. Pass the page you want to capture (or the login page) as `url`. With interactive=false it only uses a login remembered in the macOS Keychain.",
      inputSchema: {
        url: z.string().url().describe("A page behind the login (best) or the login page itself"),
        checkUrl: z.string().url().optional().describe("Page that proves the login works (default: url)"),
        successUrl: z.string().optional().describe("Optional: text the URL contains once signed in, e.g. /dashboard"),
        successSelector: z.string().optional().describe("Optional: selector visible only when signed in"),
        interactive: z.boolean().optional().describe("Ask the user (default true). false = silent re-login with the remembered credentials only"),
        timeoutSeconds: z.number().int().min(30).max(1800).optional().describe("How long to wait for the user (default 600)"),
      },
      annotations: { openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const report = progress(extra);
        report("Opening Doppel's sign-in window; the user enters their credentials there.");
        const result = await login({ ...args, timeoutMs: (args.timeoutSeconds ?? 600) * 1000, onStatus: report });
        return ok({ ...result, next: `Captures of ${result.site} now use this login automatically (auth="auto").` });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_pass_check",
    {
      title: "Let the user pass a site's human check",
      description:
        "Opens Doppel's own browser window on a page that shows a human check (Cloudflare, CAPTCHA, press-and-hold, access block) so the USER can complete it. Doppel never solves checks itself. The site's clearance is kept in Doppel's profile for that site, so later captures go straight through. Capture tools call this automatically when they hit a check (login=\"auto\").",
      inputSchema: { url: z.string().url(), timeoutSeconds: z.number().int().min(30).max(1800).optional() },
      annotations: { openWorldHint: true },
    },
    async ({ url, timeoutSeconds }, extra) => {
      try {
        return ok(await passHumanCheck({ url, timeoutMs: (timeoutSeconds ?? 600) * 1000, onStatus: progress(extra) }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_logins",
    {
      title: "List or forget Doppel's saved logins",
      description: "Lists the sites Doppel's own browser is signed in to (masked account, when, remembered in Keychain, automatic 2FA), or forgets one: deletes its browser profile, Keychain entry and record.",
      inputSchema: { forget: z.string().optional().describe("Site or URL to forget (omit to list)") },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ forget }) => {
      try {
        if (forget) return ok(await forgetSite(forget));
        return ok({ keychain: keychainAvailable(), sites: Object.values(await readRegistry()) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_compare",
    {
      title: "Pixel-compare a clone with the original",
      description:
        "Screenshots the original and the clone the same way (same widths, lazy content loaded, fonts ready, animations settled) and diffs them pixel by pixel at each breakpoint. If the capture recorded script animations, it also plays each animated section in the clone and compares it frame by frame, lined up in time, with the original's recorded frames (motion: matches / differs, average and worst % per frame, time offset). Returns the percent different, whether the page heights match, the first row that differs, and the differing regions ranked by size; for each region the element on both sides, its text, box, and the CSS properties that differ (e.g. 'font-size: 18px → clone has 16px', 'height: 512px → clone has 498px (-14)'). Writes diff images and reference|clone|diff crops. Loop: fix the top regions (top of the page first), compare again, until identical.",
      inputSchema: {
        reference: z.string().describe("The original: a doppel capture folder (with blueprint/), a PNG, or a URL (captured live with Doppel's logins)"),
        candidate: z.string().describe("The clone: a URL (e.g. http://localhost:3000), an .html file, or a Next.js project folder (installed and started for you)"),
        widths: z.array(z.number().int()).optional().describe("Widths to compare (default: the reference's breakpoints)"),
        path: z.string().optional().describe("Route to open when candidate is a project folder (default /)"),
        threshold: z.number().min(0).max(1).optional().describe("Per-pixel color tolerance, 0 = exact (default 0.1, like pixelmatch)"),
        ignore: z.array(z.string()).optional().describe("Selectors to mask on both sides (live clocks, rotating testimonials)"),
        ignoreRegions: z.array(z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })).optional(),
        outDir: z.string().optional(),
        motion: z.boolean().optional().describe("Also compare recorded animations over time (default true when the capture recorded any)"),
        auth,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const report = progress(extra);
        const r = await compare({ ...args, log: report });
        // Keep the reply readable: top regions only; the full report is on disk.
        return ok({
          folder: r.folder,
          identical: r.identical,
          visuallyIdentical: r.visuallyIdentical,
          motionMatches: r.motionMatches,
          interactionsMatch: r.interactionsMatch,
          canvasPointerMatches: r.canvasPointerMatches,
          summary: r.summary,
          motion: r.motion,
          interactions: r.interactions?.filter((i) => !i.matches).slice(0, 20),
          canvasPointer: r.canvasPointer,
          results: r.results.map((x) => ({ ...x, regions: x.regions.slice(0, 8) })),
          report: join(r.folder, "COMPARE.md"),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_clone",
    {
      title: "Clone a live page into a Next.js project, motion included",
      description:
        "One shot: captures the page logged in (after optional steps, e.g. to reach a state) with its blueprint, converts it into a Next.js App Router + TypeScript project in outputDir (same converter as hydrate_convert_html), copies the page's Lottie/Rive/video/font files into public/doppel/ and the blueprint (screens, sections, layout.json, brand.json, named assets) into doppel/blueprint/, and with recordMotion=true also records the motion and adds doppel/motion-spec.json, doppel/motion.mp4, doppel/contact-sheet.png and MOTION.md. With compare=true it also starts the project and pixel-compares it with the original. Then run hydrate_verify_project and doppel_compare.",
      inputSchema: {
        ...common,
        outputDir: z.string().describe("Directory for the new project (must be empty unless overwrite=true)"),
        overwrite: z.boolean().optional(),
        projectName: z.string().optional(),
        steps: steps.optional().describe(`Steps to run before capturing (reach the state to clone). ${STEP_HELP}`),
        recordMotion: z.boolean().optional().describe("Also record motion (default true)"),
        motionSteps: steps.optional().describe("Steps to replay while recording motion (default: the same steps)"),
        splitComponents: z.boolean().optional(),
        widths,
        animations,
        animationSeconds,
        interactions,
        liveCanvas,
        restructure: z.boolean().optional().describe("Turn repeated markup into components with typed data and long sections into named subcomponents (default true; undone automatically if the compare shows it changed anything)"),
        pruneCss: z.boolean().optional().describe("Prune the page's CSS to what some state of the page uses (default true; undone automatically if the compare shows it changed anything)"),
        compare: z.boolean().optional().describe("After generating, install and start the project and pixel-compare it with the original (default false; takes a minute or two)"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      try {
        const outputDir = resolve(args.outputDir);
        if (!args.overwrite && !(await isEmptyDir(outputDir))) throw new Error(`${outputDir} is not empty. Choose an empty directory or pass overwrite=true.`);
        const report = progress(extra);

        report("Capturing the page and measuring the blueprint…");
        const page = await withLogin(args, extra, () =>
          capturePage({ url: args.url, name: args.name, steps: args.steps as Step[] | undefined, waitMs: args.waitMs, outputRoot: args.outputRoot, auth: args.auth, widths: args.widths, animations: args.animations, animationSeconds: args.animationSeconds, interactions: args.interactions, liveCanvas: args.liveCanvas, log: report }),
        );
        if (!page.html) throw new Error("The capture produced no HTML.");
        // Sections with an entrance start in the state the original's own HTML has on first paint.
        const motionDirEarly = join(resolve(page.folder), "blueprint", "motion");
        const recorded = await readFile(join(motionDirEarly, "timeline.json"), "utf8").then((t) => JSON.parse(t)).catch(() => null);
        const mediaFixed = await fillMissingMedia(await readFile(resolve(page.html), "utf8"), resolve(page.folder));
        const startHtml = await applyEntranceStarts(mediaFixed.html, motionDirEarly);
        // Motion that's only style changes becomes CSS @keyframes on named classes; the player keeps the rest.
        const motionCode = recorded ? compileMotion(startHtml, recorded) : null;
        const html = motionCode?.html ?? startHtml;
        const runtimeTimeline = motionCode?.timeline ?? recorded;
        if (motionCode?.compiled.length) report(`Compiled ${motionCode.compiled.length} element animation(s) to CSS keyframes`);

        const projectName = slugProjectName(args.projectName || args.name || page.title || new URL(args.url).hostname);
        const project = await generateNextApp(
          html,
          {
            ...DEFAULT_CONVERSION_OPTIONS,
            projectName,
            baseUrl: args.url,
            // SingleFile already strips scripts; the clone is the rendered state.
            removeScripts: true,
            ...(args.splitComponents !== undefined && { splitComponents: args.splitComponents }),
          },
          undefined,
          env,
        );
        const captureDir = resolve(page.folder);
        const motionDir = join(captureDir, "blueprint", "motion");
        const motionPlayer = await addMotionPlayer(project.files, runtimeTimeline);
        const cssOut = project.files.find((f) => f.path === "public/styles/site.css");
        if (cssOut && typeof cssOut.content === "string" && motionCode?.css) cssOut.content += motionCode.css;
        // Only what the app runs on goes into the project; media gets readable names, duplicates collapse.
        // The player's timeline and media, and media the snapshot couldn't hold (streamed video, every srcset size),
        // join the project's files, so naming and layout cover them.
        const runtime = motionPlayer ? await motionRuntimeFiles(runtimeTimeline, motionDir) : { files: [], islands: [] as string[] };
        project.files.push(...runtime.files);
        // Lottie / Rive files are loaded by script, so they aren't in the HTML: they join the project (and get named).
        for (const kind of ["lottie", "rive"]) {
          const dir = join(captureDir, "assets", kind);
          if (existsSync(dir)) for (const name of await readdir(dir)) project.files.push({ path: `public/assets/${kind}/${name}`, content: await readFile(join(dir, name)), binary: true });
        }
        for (const m of mediaFixed.files) if (existsSync(m.from)) project.files.push({ path: `public/doppel/media/${m.to}`, content: await readFile(m.from), binary: true });
        const tidy = await tidyAssets(project.files, captureDir);
        // Real components: repeated markup → one component + typed data + .map(); long components split by heading.
        const generatedBefore = project.files.filter((f) => f.path.startsWith("components/generated/") || f.path === "app/page.tsx").map((f) => ({ path: f.path, content: f.content }));
        const structure = args.restructure === false ? null : restructure(project.files);
        if (structure) report(`Restructured into ${structure.components} components (${structure.lists} data-driven lists, ${structure.splits} splits)`);
        // The page's CSS, pruned to what some state of the page can use (original text of every kept rule).
        let cssPrune: ReturnType<typeof pruneCss> | null = null;
        let fullCss: string | null = null;
        const cssFile = project.files.find((f) => f.path === "public/styles/site.css");
        // Pruning ships only when the compare can prove it renders identically (see cssEquivalence in compare.mjs).
        if (cssFile && typeof cssFile.content === "string" && args.pruneCss !== false && args.compare) {
          fullCss = cssFile.content;
          cssPrune = pruneCss(cssFile.content, html, statesFromTimeline(recorded ?? {}));
          cssFile.content = cssPrune.css;
          report(`CSS pruned to what the page uses: ${Math.round(cssPrune.before / 1024)} KB → ${Math.round(cssPrune.after / 1024)} KB`);
        }
        await mkdir(outputDir, { recursive: true });
        const bytes = await writeProjectFiles(outputDir, project.files);
        for (const rel of runtime.islands) await copyIfExists(join(motionDir, rel), join(outputDir, "public", "doppel", rel));
        // Lottie / Rive files are loaded by script, so they aren't in the HTML: keep them next to the app.
        // The capture (screens, frames, blueprint, recordings) stays where it is; the project just knows where.
        await writeFile(join(outputDir, "doppel.json"), JSON.stringify({ source: args.url, capture: captureDir, capturedAt: new Date().toISOString(), compare: `doppel_compare reference=${captureDir} candidate=${outputDir}` }, null, 2) + "\n");

        let motion: Awaited<ReturnType<typeof recordMotion>> | null = null;
        if (args.recordMotion !== false) {
          report("Recording motion…");
          motion = await recordMotion({
            auth: args.auth,
            url: args.url,
            name: `${args.name ?? projectName}-motion`,
            steps: (args.motionSteps ?? args.steps) as Step[] | undefined,
            waitMs: args.waitMs,
            outputRoot: args.outputRoot,
          });
          const motionDir = resolve(motion.folder);
          const spec = JSON.parse(await readFile(join(motionDir, "motion-spec.json"), "utf8"));
          for (const kind of ["lottie", "rive"]) await copyIfExists(join(motionDir, "assets", kind), join(outputDir, "public", "assets", kind));
          await writeFile(join(outputDir, "MOTION.md"), motionReport(spec, { title: `Motion: ${page.title || args.url}`, video: join(motionDir, "motion.mp4"), sheet: join(motionDir, "contact-sheet.png") }));
        }

        let comparison: Awaited<ReturnType<typeof compare>> | null = null;
        const gate: string[] = [];
        if (args.compare) {
          report("Installing and starting the project to compare it with the original…");
          comparison = await compare({ reference: captureDir, candidate: outputDir, log: report, cssEquivalence: fullCss && cssPrune ? { path: "/styles/site.css", full: fullCss } : undefined });
          if (comparison.cssEquivalence && !comparison.cssEquivalence.equal) {
            gate.push("shipped the full CSS: the pruned CSS changed how some elements render");
            cssPrune = null;
          }
          // A restructure must never cost the production build: if it doesn't build, go back to the generated components.
          if (comparison.build?.mode === "dev" && structure && (structure.lists || structure.splits)) {
            report("The production build failed with the restructured components; going back to the generated ones…");
            const restructured = project.files.filter((f) => f.path.startsWith("components/generated/") || f.path === "app/page.tsx");
            for (const f of restructured) await rm(join(outputDir, f.path), { force: true });
            for (const f of generatedBefore) await writeFile(join(outputDir, f.path), f.content);
            gate.push(`undid the component restructure: the build failed (${(comparison.build.log ?? "").split("\n").find((l) => /error/i.test(l))?.trim().slice(0, 200) ?? "see the build log"})`);
            structure.lists = structure.splits = 0;
            comparison = await compare({ reference: captureDir, candidate: outputDir, log: report, cssEquivalence: fullCss && cssPrune ? { path: "/styles/site.css", full: fullCss } : undefined });
            if (comparison.cssEquivalence && !comparison.cssEquivalence.equal) cssPrune = null;
          }
          // Gate: a clean-up step that costs fidelity is undone, one at a time, keeping whatever is closest.
          const regressed = (c: typeof comparison) => !!c && (!c.visuallyIdentical || c.interactionsMatch === false);
          const score = (c: NonNullable<typeof comparison>) => c.results.reduce((a, r) => a + r.percentDifferent, 0) + (c.interactions?.filter((i) => !i.matches).length ?? 0) * 0.5;
          const steps: { name: string; undo: () => Promise<void>; redo: () => Promise<void> }[] = [];
          if (structure && (structure.lists || structure.splits)) {
            const after = project.files.filter((f) => f.path.startsWith("components/generated/") || f.path === "app/page.tsx").map((f) => ({ path: f.path, content: f.content }));
            steps.push({
              name: "component restructure",
              undo: async () => {
                for (const f of after) await rm(join(outputDir, f.path), { force: true });
                for (const f of generatedBefore) await writeFile(join(outputDir, f.path), f.content);
              },
              redo: async () => {
                for (const f of generatedBefore) await rm(join(outputDir, f.path), { force: true });
                for (const f of after) await writeFile(join(outputDir, f.path), f.content);
              },
            });
          }
          for (const step of steps) {
            if (!regressed(comparison)) break;
            report(`Not one-to-one yet: checking whether the ${step.name} changed anything…`);
            await step.undo();
            // Re-check only what a clean-up step can change (still frames, interactions), only at the widths that failed.
            const failedWidths = [...new Set([...comparison!.results.filter((r) => r.verdict === "different").map((r) => r.width), ...(comparison!.interactions ?? []).filter((i) => !i.matches).map((i) => i.width)])];
            const partial = await compare({ reference: captureDir, candidate: outputDir, log: report, widths: failedWidths, checks: { motion: false, entrances: false, pointer: false } });
            const merged = {
              ...comparison!,
              results: comparison!.results.map((r) => partial.results.find((x) => x.width === r.width) ?? r),
              interactions: [...(comparison!.interactions ?? []).filter((i) => !failedWidths.includes(i.width)), ...(partial.interactions ?? [])],
            };
            merged.visuallyIdentical = merged.results.every((r) => r.verdict !== "different");
            merged.interactionsMatch = merged.interactions.length ? merged.interactions.every((i) => i.matches) : null;
            merged.identical = merged.results.every((r) => r.verdict === "identical");
            merged.summary = summarize(merged);
            const without: Awaited<ReturnType<typeof compare>> = merged;
            if (score(without) < score(comparison!) - 0.0005) {
              comparison = without;
              gate.push(`undid the ${step.name}: it changed the page`);
              report(`Undid the ${step.name}: the clone matches better without it`);
              const { folder: _f, ...rest } = comparison;
              await writeReport(comparison.folder, rest);
            } else {
              await step.redo();
              gate.push(`kept the ${step.name}: undoing it didn't bring the clone closer`);
              report(`Kept the ${step.name}: undoing it didn't bring the clone closer`);
            }
          }
        }

        return ok({
          outputDir,
          comparison: comparison && { seconds: comparison.seconds, identical: comparison.identical, visuallyIdentical: comparison.visuallyIdentical, motionMatches: comparison.motionMatches, interactionsMatch: comparison.interactionsMatch, canvasPointerMatches: comparison.canvasPointerMatches, summary: comparison.summary, report: join(comparison.folder, "COMPARE.md"), topRegions: comparison.results.map((r) => ({ width: r.width, regions: r.regions.slice(0, 5) })) },
          animations: motionPlayer
            ? { player: "components/DoppelMotion.tsx", timeline: "public/doppel/motion/timeline.json", entrances: page.animations?.entrances ?? [], perWidth: page.animations?.widths ?? [], liveCanvasIsland: page.animations?.liveCanvasIsland ?? false, note: "Recorded motion, hover and click behaviour replay exactly at each width. Add ?doppel-freeze to the URL to see the static capture." }
            : { sections: [], note: "No script-driven animation found (CSS animations are in the CSS and play by themselves)." },
          blueprint: page.blueprint ? { ...page.blueprint, guide: "doppel/blueprint/BLUEPRINT.md", folder: "doppel/blueprint", screens: undefined } : null,
          projectName: project.projectName,
          title: project.title,
          stats: project.stats,
          bytesWritten: bytes,
          components: project.files.filter((f) => f.path.startsWith("components/generated/")).map((f) => f.path),
          animationFiles: page.assets.map((a) => `public/doppel/${a.file}`),
          motion: motion ? { summary: motion.motionSummary, report: "MOTION.md", spec: "doppel/motion-spec.json", video: motion.video ? "doppel/motion.mp4" : null } : null,
          capture: { folder: page.folder, pointer: "doppel.json" },
          motionAsCss: motionCode?.compiled ?? [],
          structure,
          tidy: { ...tidy, css: cssPrune ? { beforeKB: Math.round(cssPrune.before / 1024), afterKB: Math.round(cssPrune.after / 1024), rulesKept: cssPrune.rulesKept, rulesDropped: cssPrune.rulesDropped } : "full (not pruned)", gate },
          warnings: project.warnings,
          nextSteps: [
            `Run hydrate_verify_project with projectDir=${outputDir}.`,
            `Run doppel_compare with reference=${captureDir} and candidate=${outputDir}; fix the regions it lists (top of the page first) until it reports identical at every width. doppel/blueprint/ has the measured numbers, fonts and named assets.`,
            "Compare the app with doppel/reference.png; read MOTION.md and port the listed animations (durations, delays, easings, keyframes) into the components.",
            "Lottie files in public/doppel/lottie can be played with lottie-web or @lottiefiles/dotlottie-react.",
          ],
        });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
