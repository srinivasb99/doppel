/**
 * Doppel's capture side: logged-in SingleFile captures, interaction flows, motion recordings and asset grabs
 * (driven through a slim copy of the user's Brave profile), plus doppel_clone, which goes from a live page to a
 * Next.js project with its motion and animation files attached.
 */
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { captureFlow, capturePage, CAPTURE_ROOT, grabAssets, loginStatus, recordMotion, type Step } from "../capture/capture.mjs";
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
const common = {
  url: z.string().url(),
  name: z.string().optional().describe("Folder name for this capture"),
  outputRoot: z.string().optional().describe(`Where captures go (default ${CAPTURE_ROOT}, or DOPPEL_CAPTURE_DIR)`),
  waitMs: z.number().optional().describe("Extra wait after the page settles (default 2500)"),
};

export const DOPPEL_INSTRUCTIONS = `Capture tools (doppel_*) open pages in the user's own Brave, logged in through a fresh copy of its cookies, so pages behind a login work:
- doppel_capture_page: SingleFile HTML + screenshot (+ Lottie/Rive/video/font files the page loaded).
- doppel_capture_flow: run steps (click, press, type, wait…) and snapshot every marked state — picked, wrong, success, finish.
- doppel_record_motion: video + frames + contact sheet + motion-spec.json (every CSS animation/transition/Web Animation with keyframes, duration, delay, easing).
- doppel_grab_assets: download every Lottie, Rive, video, font, image file a page uses.
- doppel_clone: capture → Next.js project in one go, with MOTION.md, the motion spec and animation files inside the project.
- doppel_login_status: check the Brave login gets past a site's login wall.
Recording flows that answer questions changes progress on the user's account on that site; say so before doing it.`;

async function copyIfExists(from: string, to: string) {
  if (existsSync(from)) await cp(from, to, { recursive: true, force: true });
}

export function registerDoppelTools(server: McpServer) {
  server.registerTool(
    "doppel_capture_page",
    {
      title: "Capture a page (logged in, SingleFile)",
      description:
        "Opens the page in the user's Brave (logged in), optionally runs steps, and saves SingleFile HTML + a full-page screenshot, plus every Lottie, Rive, video and font file it loaded. Use instead of hydrate_capture_url when the page needs a login or you want its animation files.",
      inputSchema: { ...common, steps: steps.optional(), fullPage: z.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return ok(await capturePage(args as Parameters<typeof capturePage>[0]));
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
    async (args) => {
      try {
        return ok(await captureFlow(args as Parameters<typeof captureFlow>[0]));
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
    async ({ width, height, ...args }) => {
      try {
        const result = await recordMotion({ ...(args as Parameters<typeof recordMotion>[0]), viewport: width && height ? { width, height } : undefined });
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
    async (args) => {
      try {
        return ok(await grabAssets(args as Parameters<typeof grabAssets>[0]));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "doppel_login_status",
    {
      title: "Check the Brave login reaches a site",
      description: "Opens a URL with the copied Brave login and reports ok / logged-out / no-access (signed in, but this account can't open it).",
      inputSchema: { url: z.string().url() },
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
    "doppel_clone",
    {
      title: "Clone a live page into a Next.js project, motion included",
      description:
        "One shot: captures the page logged in (after optional steps, e.g. to reach a state), converts it into a Next.js App Router + TypeScript project in outputDir (same converter as hydrate_convert_html), copies the page's Lottie/Rive/video/font files into public/doppel/, and with recordMotion=true also records the motion and adds doppel/motion-spec.json, doppel/motion.mp4, doppel/contact-sheet.png and MOTION.md. Then run hydrate_verify_project.",
      inputSchema: {
        ...common,
        outputDir: z.string().describe("Directory for the new project (must be empty unless overwrite=true)"),
        overwrite: z.boolean().optional(),
        projectName: z.string().optional(),
        steps: steps.optional().describe(`Steps to run before capturing (reach the state to clone). ${STEP_HELP}`),
        recordMotion: z.boolean().optional().describe("Also record motion (default true)"),
        motionSteps: steps.optional().describe("Steps to replay while recording motion (default: the same steps)"),
        splitComponents: z.boolean().optional(),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const outputDir = resolve(args.outputDir);
        if (!args.overwrite && !(await isEmptyDir(outputDir))) throw new Error(`${outputDir} is not empty. Choose an empty directory or pass overwrite=true.`);

        const page = await capturePage({ url: args.url, name: args.name, steps: args.steps as Step[] | undefined, waitMs: args.waitMs, outputRoot: args.outputRoot });
        if (!page.html) throw new Error("The capture produced no HTML.");
        const html = await readFile(resolve(page.html), "utf8");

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
        await mkdir(outputDir, { recursive: true });
        const bytes = await writeProjectFiles(outputDir, project.files);

        const captureDir = resolve(page.folder);
        await copyIfExists(join(captureDir, "assets"), join(outputDir, "public", "doppel"));
        await mkdir(join(outputDir, "doppel"), { recursive: true });
        await copyIfExists(join(captureDir, "page.png"), join(outputDir, "doppel", "reference.png"));
        await copyIfExists(join(captureDir, "manifest.json"), join(outputDir, "doppel", "capture-manifest.json"));

        let motion: Awaited<ReturnType<typeof recordMotion>> | null = null;
        if (args.recordMotion !== false) {
          motion = await recordMotion({
            url: args.url,
            name: `${args.name ?? projectName}-motion`,
            steps: (args.motionSteps ?? args.steps) as Step[] | undefined,
            waitMs: args.waitMs,
            outputRoot: args.outputRoot,
          });
          const motionDir = resolve(motion.folder);
          const spec = JSON.parse(await readFile(join(motionDir, "motion-spec.json"), "utf8"));
          await copyIfExists(join(motionDir, "motion-spec.json"), join(outputDir, "doppel", "motion-spec.json"));
          await copyIfExists(join(motionDir, "motion.mp4"), join(outputDir, "doppel", "motion.mp4"));
          await copyIfExists(join(motionDir, "contact-sheet.png"), join(outputDir, "doppel", "contact-sheet.png"));
          await copyIfExists(join(motionDir, "assets"), join(outputDir, "public", "doppel"));
          await writeFile(join(outputDir, "MOTION.md"), motionReport(spec, { title: `Motion: ${page.title || args.url}`, video: "doppel/motion.mp4", sheet: "doppel/contact-sheet.png" }));
        }

        return ok({
          outputDir,
          projectName: project.projectName,
          title: project.title,
          stats: project.stats,
          bytesWritten: bytes,
          components: project.files.filter((f) => f.path.startsWith("components/generated/")).map((f) => f.path),
          animationFiles: page.assets.map((a) => `public/doppel/${a.file}`),
          motion: motion ? { summary: motion.motionSummary, report: "MOTION.md", spec: "doppel/motion-spec.json", video: motion.video ? "doppel/motion.mp4" : null } : null,
          capture: { folder: page.folder, reference: "doppel/reference.png" },
          warnings: project.warnings,
          nextSteps: [
            `Run hydrate_verify_project with projectDir=${outputDir}.`,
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
