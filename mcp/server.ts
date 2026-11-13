/**
 * Doppel MCP server — captures any page as you see it (logged in, every state, every animation) and turns it
 * into a Next.js (App Router, TypeScript) project, then verifies that it type-checks and builds.
 * The converter half is Hydrate (hydrate_* tools); the capture half is in ./doppel-tools.ts.
 *
 * Transport: stdio. Never write to stdout except through the transport.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, Icon } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { analyzeHtml } from "../lib/analyze";
import { DEFAULT_CONVERSION_OPTIONS, generateNextApp, htmlToJsxComponent, slugProjectName } from "../lib/converter";
import { parseHtmlWithJsdom } from "../lib/node-dom";
import { isEmptyDir, safeJoin, writeProjectFiles } from "../lib/server/files";
import { npmCommand, runCommand } from "../lib/server/process";
import { captureWithSingleFile } from "../lib/server/singlefile";
import { DOPPEL_INSTRUCTIONS, registerDoppelTools } from "./doppel-tools";

const VERSION = "0.3.0";
const MAX_HTML_BYTES = 150 * 1024 * 1024;
const MAX_FETCH_BYTES = 30 * 1024 * 1024;
const env = { parseHtml: parseHtmlWithJsdom };

/** Hydrate's install dir (single-file-cli lives in its node_modules). Set by bin/hydrate-mcp.mjs. */
const HYDRATE_ROOT = process.env.HYDRATE_ROOT || process.cwd();

const INSTRUCTIONS = `Doppel captures live pages and converts them into Next.js App Router projects (TypeScript, React 19).

${DOPPEL_INSTRUCTIONS}

Converter (Hydrate):

Recommended workflow:
1. hydrate_inspect_html — survey the page (scripts, relative URLs, frameworks, sections).
   If it references relative assets, either pass baseUrl when converting or use hydrate_capture_url
   (headless Chrome + single-file) to get a self-contained HTML first.
2. hydrate_convert_html with outputDir — writes a complete project (package.json, app/layout.tsx with
   metadata, app/page.tsx, components/generated/* per section, public/ assets, CONVERSION_REPORT.md).
3. hydrate_verify_project — npm install + tsc (+ optional next build). Fix anything it reports.
4. Make it idiomatic by editing the generated files: name components well, turn repeated markup into
   arrays + .map(), port behaviour from public/hydrate-scripts into "use client" components with state,
   use next/link for internal links and next/image where sizes are known, then re-run verify.
   Work through the "Needs review" list in CONVERSION_REPORT.md.
Use hydrate_html_to_jsx for converting a single snippet into a component inside an existing codebase.`;

/* ── helpers ─────────────────────────────────────────────────────────────── */

const sourceShape = {
  html: z.string().optional().describe("Raw HTML markup."),
  path: z.string().optional().describe("Path to a local .html file (absolute, or relative to the server's cwd)."),
  url: z
    .string()
    .optional()
    .describe("http(s) URL to fetch as-is (no JavaScript rendering). For JS-rendered pages use hydrate_capture_url first."),
};

type Source = { html?: string; path?: string; url?: string };

async function loadSource(source: Source): Promise<{ html: string; label: string; baseUrl?: string; suggestedName?: string }> {
  const provided = [source.html, source.path, source.url].filter((v) => typeof v === "string" && v.length > 0);
  if (provided.length !== 1) throw new Error("Provide exactly one of `html`, `path` or `url`.");

  if (source.html) return { html: source.html, label: "inline HTML" };

  if (source.path) {
    const file = resolve(source.path);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw new Error(`No such file: ${file}`);
    if (info.size > MAX_HTML_BYTES) throw new Error(`File is ${(info.size / 1e6).toFixed(1)}MB; the limit is ${MAX_HTML_BYTES / 1e6}MB.`);
    const html = await readFile(file, "utf8");
    return { html, label: file, suggestedName: file.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") };
  }

  const url = new URL(source.url!);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http(s) URLs are supported.");
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
    headers: { "User-Agent": `Mozilla/5.0 (compatible; Hydrate/${VERSION}; html-to-nextjs)`, Accept: "text/html,*/*;q=0.8" },
  });
  if (!response.ok) throw new Error(`Fetching ${url} failed with HTTP ${response.status}.`);
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_FETCH_BYTES) throw new Error(`Response is too large (${declared} bytes).`);
  const html = await response.text();
  if (html.length > MAX_FETCH_BYTES) throw new Error("Response is too large.");
  return { html, label: response.url, baseUrl: response.url, suggestedName: url.hostname };
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function fail(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

function byteLength(content: string | Uint8Array): number {
  return typeof content === "string" ? Buffer.byteLength(content) : content.length;
}

function tail(text: string, max = 6000): string {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, "").trim();
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
}

type ProgressExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification: (n: { method: "notifications/progress"; params: { progressToken: string | number; progress: number; total?: number; message?: string } }) => Promise<void>;
};

function progressReporter(extra: unknown, total: number) {
  const e = extra as ProgressExtra;
  const token = e?._meta?.progressToken;
  let step = 0;
  return async (message: string) => {
    step += 1;
    if (token === undefined) return;
    await e.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: step, total, message } }).catch(() => undefined);
  };
}

/* ── server ──────────────────────────────────────────────────────────────── */

/** Brand icons for clients that show them (serverInfo.icons), inlined as data URIs so stdio installs need no hosting. */
function loadIcons(): Icon[] | undefined {
  const dir = join(HYDRATE_ROOT, "assets", "brand");
  const icons: Icon[] = [];
  const add = (file: string, mimeType: string, sizes: string[]) => {
    const path = join(dir, file);
    if (!existsSync(path)) return;
    icons.push({ src: `data:${mimeType};base64,${readFileSync(path).toString("base64")}`, mimeType, sizes });
  };
  add("doppel-icon.svg", "image/svg+xml", ["any"]);
  add("doppel-128.png", "image/png", ["128x128"]);
  add("doppel-48.png", "image/png", ["48x48"]);
  return icons.length ? icons : undefined;
}

export function createHydrateServer(): McpServer {
  const server = new McpServer(
    {
      name: "doppel",
      title: "Doppel",
      version: VERSION,
      description: "Capture any page as you see it and turn it into a clean Next.js project.",
      icons: loadIcons(),
    },
    { instructions: INSTRUCTIONS },
  );
  registerDoppelTools(server);

  server.registerTool(
    "hydrate_inspect_html",
    {
      title: "Inspect HTML",
      description:
        "Survey an HTML document before converting it: title, size, scripts, stylesheets, relative asset URLs, inline event handlers, forms, media, framework hints (Next.js, Webflow, Framer, Tailwind…) and the top-level sections that will become components. Returns concrete suggestions for conversion options.",
      inputSchema: sourceShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const source = await loadSource(args);
        return ok({ source: source.label, ...analyzeHtml(source.html, env) });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "hydrate_convert_html",
    {
      title: "Convert HTML to a Next.js project",
      description:
        "Convert an HTML page into a complete Next.js App Router + TypeScript project. Produces app/layout.tsx (Next metadata from <head>: title, description, Open Graph, icons, canonical), app/page.tsx, one component per top-level section in components/generated/ (semantically named), original CSS in public/styles/site.css, data: URIs extracted to public/assets, and CONVERSION_REPORT.md listing everything that needs review. JSX is correct React: className/htmlFor, style objects, defaultValue/defaultChecked for form fields, preserved inline whitespace and <pre> content, invalid attributes and javascript: URLs removed. With outputDir the project is written to disk; without it the main source files are returned inline (dry run).",
      inputSchema: {
        ...sourceShape,
        outputDir: z
          .string()
          .optional()
          .describe("Directory to write the project into (created if missing). Must be empty unless overwrite=true. Omit for a dry run."),
        overwrite: z.boolean().optional().describe("Allow writing into a non-empty outputDir (existing files with the same paths are replaced; nothing is deleted)."),
        projectName: z.string().optional().describe("npm package name; defaults to the page title / file name."),
        baseUrl: z
          .string()
          .optional()
          .describe("Original page URL. Relative src/srcset/poster/stylesheet/url() references are resolved against it. Set automatically when converting from `url`."),
        splitComponents: z.boolean().optional().describe("One component file per top-level section (default true)."),
        removeScripts: z
          .boolean()
          .optional()
          .describe("Drop the page's scripts (default false = keep them and replay them after mount via components/HydrateRuntime.tsx)."),
        extractAssets: z.boolean().optional().describe("Write data: URIs to public/assets (default true)."),
        keepComments: z.boolean().optional().describe("Keep HTML comments as JSX comments (default false)."),
        includeReport: z.boolean().optional().describe("Write CONVERSION_REPORT.md (default true)."),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const progress = progressReporter(extra, 3);
      try {
        const source = await loadSource(args);
        await progress(`Loaded ${source.label}`);

        const projectName = slugProjectName(args.projectName || source.suggestedName || "converted-next-app");
        const project = await generateNextApp(
          source.html,
          {
            ...DEFAULT_CONVERSION_OPTIONS,
            projectName,
            baseUrl: args.baseUrl || source.baseUrl,
            ...(args.splitComponents !== undefined && { splitComponents: args.splitComponents }),
            ...(args.removeScripts !== undefined && { removeScripts: args.removeScripts }),
            ...(args.extractAssets !== undefined && { extractAssets: args.extractAssets }),
            ...(args.keepComments !== undefined && { keepComments: args.keepComments }),
            ...(args.includeReport !== undefined && { includeReport: args.includeReport }),
          },
          undefined,
          env,
        );
        await progress(`Converted ${project.stats.nodeCount} nodes into ${project.files.length} files`);

        const components = project.files
          .filter((f) => f.path.startsWith("components/generated/"))
          .map((f) => f.path.replace(/^components\/generated\//, "").replace(/\.tsx$/, ""));
        const summary = {
          projectName: project.projectName,
          title: project.title,
          source: source.label,
          stats: project.stats,
          components,
          warnings: project.warnings,
        };

        if (!args.outputDir) {
          // Dry run: return the source files an agent cares about, skip assets/captured CSS.
          const interesting = project.files.filter(
            (f) => typeof f.content === "string" && /^(app\/|components\/generated\/)/.test(f.path),
          );
          let budget = 80_000;
          const files = interesting.map((f) => {
            const text = f.content as string;
            const slice = text.slice(0, Math.max(0, budget));
            budget -= slice.length;
            return { path: f.path, content: slice.length < text.length ? `${slice}\n/* …truncated (${text.length} chars) */` : text };
          });
          return ok({
            ...summary,
            dryRun: true,
            note: "Nothing was written. Pass outputDir to write the full project (including public/ assets and CSS).",
            allFiles: project.files.map((f) => ({ path: f.path, bytes: byteLength(f.content) })),
            files,
          });
        }

        const outputDir = resolve(args.outputDir);
        if (!args.overwrite && !(await isEmptyDir(outputDir))) {
          throw new Error(`${outputDir} is not empty. Choose an empty directory or pass overwrite=true.`);
        }
        await mkdir(outputDir, { recursive: true });
        const bytes = await writeProjectFiles(outputDir, project.files);
        await progress(`Wrote ${project.files.length} files to ${outputDir}`);

        return ok({
          ...summary,
          outputDir,
          bytesWritten: bytes,
          files: project.files.slice(0, 300).map((f) => ({ path: f.path, bytes: byteLength(f.content) })),
          nextSteps: [
            `Run hydrate_verify_project with projectDir=${outputDir} to install deps and type-check.`,
            "Read CONVERSION_REPORT.md and fix every item under 'Needs review'.",
            "Refactor components/generated/* into idiomatic React (props, .map() over data, client components for interactivity).",
          ],
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "hydrate_html_to_jsx",
    {
      title: "Convert an HTML snippet to a React component",
      description:
        "Convert an HTML fragment (a card, navbar, section…) into a single typed React function component (TSX) for pasting into an existing React/Next.js codebase. <style> blocks are returned separately as CSS; scripts and inline handlers are dropped and reported.",
      inputSchema: {
        html: z.string().describe("HTML fragment or full document."),
        componentName: z.string().optional().describe("PascalCase component name; inferred from the markup if omitted."),
        baseUrl: z.string().optional().describe("Resolve relative resource URLs against this URL."),
        keepComments: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const result = htmlToJsxComponent(
          args.html,
          { componentName: args.componentName, baseUrl: args.baseUrl, keepComments: args.keepComments, extractAssets: false },
          env,
        );
        return ok({ componentName: result.componentName, tsx: result.tsx, css: result.css || undefined, warnings: result.warnings });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "hydrate_capture_url",
    {
      title: "Capture a rendered web page",
      description:
        "Load a URL in headless Chrome (runs its JavaScript) and save it as ONE self-contained HTML file with images, fonts and CSS inlined, via single-file-cli. Use this before hydrate_convert_html for JS-rendered sites or when assets must work offline. Requires Chrome/Chromium on this machine (or HYDRATE_CHROME_PATH). Takes up to a couple of minutes.",
      inputSchema: {
        url: z.string().describe("http(s) URL to capture."),
        outputPath: z.string().optional().describe("Where to save the .html (default: ./hydrate-captures/<name>.html under the server's cwd)."),
        timeoutSeconds: z.number().int().min(20).max(600).optional().describe("Default 120."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, extra) => {
      const progress = progressReporter(extra, 2);
      try {
        await progress(`Capturing ${args.url}`);
        const result = await captureWithSingleFile(args.url, {
          projectRoot: HYDRATE_ROOT,
          timeoutMs: (args.timeoutSeconds || 120) * 1000,
        });
        const outputPath = resolve(args.outputPath || join("hydrate-captures", `${result.suggestedName}.html`));
        await mkdir(dirname(outputPath), { recursive: true });
        await writeFile(outputPath, result.html);
        await progress(`Saved ${outputPath}`);
        return ok({
          path: outputPath,
          url: result.url,
          title: result.title,
          suggestedProjectName: result.suggestedName,
          metrics: result.metrics,
          next: `Call hydrate_convert_html with path=${outputPath} and baseUrl=${result.url}.`,
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "hydrate_verify_project",
    {
      title: "Verify a generated project",
      description:
        "Check that a Next.js project actually works: installs dependencies if node_modules is missing (npm), runs `tsc --noEmit`, and optionally `next build`. Returns pass/fail per step with the tail of the output so errors can be fixed. Can take several minutes on first install.",
      inputSchema: {
        projectDir: z.string().describe("Project root (contains package.json)."),
        build: z.boolean().optional().describe("Also run `next build` (slower, catches runtime/prerender errors). Default false."),
        install: z.boolean().optional().describe("Run npm install even if node_modules exists. Default: only when missing."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const progress = progressReporter(extra, args.build ? 3 : 2);
      try {
        const projectDir = resolve(args.projectDir);
        if (!existsSync(join(projectDir, "package.json"))) throw new Error(`No package.json in ${projectDir}`);

        const steps: { step: string; ok: boolean; seconds: number; output?: string }[] = [];
        const run = async (step: string, command: string, commandArgs: string[], timeoutMs: number) => {
          const started = Date.now();
          await progress(`${step}…`);
          const result = await runCommand(command, commandArgs, { cwd: projectDir, timeoutMs });
          const passed = result.code === 0 && !result.timedOut;
          steps.push({
            step,
            ok: passed,
            seconds: Math.round((Date.now() - started) / 100) / 10,
            output: passed ? undefined : tail(`${result.timedOut ? "[timed out]\n" : ""}${result.stdout}\n${result.stderr}`),
          });
          return passed;
        };

        let passed = true;
        if (args.install || !existsSync(join(projectDir, "node_modules"))) {
          passed = await run("npm install", npmCommand(), ["install", "--no-audit", "--no-fund", "--loglevel=error"], 600_000);
        }
        if (passed) {
          const tsc = join(projectDir, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
          passed = await run("typecheck (tsc --noEmit)", existsSync(tsc) ? tsc : "npx", existsSync(tsc) ? ["--noEmit"] : ["tsc", "--noEmit"], 300_000);
        }
        if (passed && args.build) {
          const next = join(projectDir, "node_modules", ".bin", process.platform === "win32" ? "next.cmd" : "next");
          passed = await run("next build", existsSync(next) ? next : "npx", existsSync(next) ? ["build"] : ["next", "build"], 900_000);
        }

        return { ...ok({ projectDir, ok: passed, steps }), isError: !passed };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "hydrate_read_report",
    {
      title: "Read a project's conversion report",
      description: "Return CONVERSION_REPORT.md from a generated project: stats, the 'Needs review' list and the idiomatic-refactor checklist.",
      inputSchema: { projectDir: z.string() },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        return ok(await readFile(safeJoin(resolve(args.projectDir), "CONVERSION_REPORT.md"), "utf8"));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerPrompt(
    "convert-html-to-nextjs",
    {
      title: "Convert a page to a production-ready Next.js app",
      description: "Step-by-step plan for turning an HTML file or URL into an idiomatic Next.js project with Hydrate.",
      argsSchema: {
        source: z.string().describe("Path to an .html file, or a URL."),
        outputDir: z.string().describe("Where the project should be created."),
      },
    },
    ({ source, outputDir }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Convert ${source} into a Next.js App Router project in ${outputDir} using the Hydrate tools.

1. Run hydrate_inspect_html on the source. If it is a URL for a JavaScript-rendered site, or it has relative asset URLs you cannot resolve, run hydrate_capture_url first and use the saved file.
2. Run hydrate_convert_html with outputDir=${outputDir} (keep scripts for now; pass baseUrl when you know the original URL).
3. Run hydrate_verify_project. Fix every error before continuing.
4. Open CONVERSION_REPORT.md and the generated components. Make the code idiomatic:
   - give components clear names and props; extract repeated markup (cards, list items, nav links, logos) into typed arrays rendered with .map() and stable keys
   - port interactive behaviour (menus, tabs, accordions, carousels, forms) from public/hydrate-scripts into "use client" components with useState/useEffect; once nothing depends on the captured scripts, remove HydrateRuntime and public/hydrate-scripts
   - use next/link for internal links and next/image where intrinsic sizes are known
   - keep public/styles/site.css unless you are deliberately moving styles to CSS Modules/Tailwind
5. Re-run hydrate_verify_project with build=true and report what changed and anything you could not carry over.`,
          },
        },
      ],
    }),
  );

  return server;
}

async function main() {
  const server = createHydrateServer();
  await server.connect(new StdioServerTransport());
  process.stderr.write(`doppel-mcp ${VERSION} ready (stdio)\n`);
}

main().catch((error) => {
  process.stderr.write(`doppel-mcp failed to start: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
