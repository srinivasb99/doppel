import { existsSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "./process";

export type CaptureResult = {
  html: string;
  url: string;
  title?: string;
  suggestedName: string;
  metrics: { length: number; images: number; scripts: number };
};

export class CaptureError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Accept only absolute http(s) URLs. */
export function normalizeCaptureUrl(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveChromeExecutable(): string | undefined {
  const fromEnv = process.env.HYDRATE_CHROME_PATH || process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (fromEnv) return fromEnv;

  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "linux"
        ? ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
        : process.platform === "win32"
          ? ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"]
          : [];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Render a page in headless Chrome and save it as one self-contained HTML file
 * (images, fonts and CSS inlined as data: URIs) using single-file-cli.
 */
export async function captureWithSingleFile(
  rawUrl: string,
  { projectRoot, timeoutMs = 120_000 }: { projectRoot: string; timeoutMs?: number },
): Promise<CaptureResult> {
  const url = normalizeCaptureUrl(rawUrl);
  if (!url) throw new CaptureError("Enter a valid http or https URL.", 400);

  const script = join(projectRoot, "node_modules", "single-file-cli", "single-file-node.js");
  if (!existsSync(script)) {
    throw new CaptureError("single-file-cli is not installed. Run `pnpm install` in the Hydrate project root.", 501);
  }

  const loadMs = Math.max(10_000, timeoutMs - 20_000);
  const args = [
    script,
    url,
    "--dump-content",
    "--browser-headless=true",
    "--block-scripts=false",
    "--block-videos=false",
    "--block-audios=false",
    `--browser-load-max-time=${loadMs}`,
    `--browser-capture-max-time=${loadMs}`,
  ];
  const chromePath = resolveChromeExecutable();
  if (chromePath) args.push("--browser-executable-path", chromePath);

  let result;
  try {
    result = await runCommand(process.execPath, args, {
      timeoutMs,
      env: { ELECTRON_RUN_AS_NODE: undefined } as unknown as NodeJS.ProcessEnv,
    });
  } catch (error) {
    throw new CaptureError(
      `Could not start single-file-cli. Make sure Chrome or Chromium is installed (or set HYDRATE_CHROME_PATH). ${
        error instanceof Error ? error.message : ""
      }`,
      502,
    );
  }

  if (result.timedOut) throw new CaptureError("Capture timed out. Try again or raise the timeout.", 504);
  if (result.code !== 0) throw new CaptureError(result.stderr.trim() || `single-file-cli exited with code ${result.code}.`, 502);
  const html = result.stdout;
  if (!html.trim()) throw new CaptureError(result.stderr.trim() || "Capture returned empty HTML.", 502);

  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() || undefined;
  const metrics = {
    length: html.length,
    images: (html.match(/<img\b/gi) || []).length,
    scripts: (html.match(/<script\b/gi) || []).length,
  };

  return {
    html: `<!-- Hydrate capture (single-file-cli)\nurl: ${url}\nmetrics: ${JSON.stringify(metrics)}\n-->\n${html}`,
    url,
    title,
    suggestedName: slug(title || new URL(url).hostname),
    metrics,
  };
}

function slug(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-._]+|[-._]+$/g, "")
      .slice(0, 80) || "capture"
  );
}
