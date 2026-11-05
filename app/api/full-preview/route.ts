import { spawn } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import {
  appendPreviewOutput,
  getActivePreviewState,
  setActivePreviewState,
  stopActivePreviewSync,
} from "@/lib/preview-state";
import { fromWireFile, writeProjectFiles, type WireFile } from "@/lib/server/files";
import { killTree, npmCommand, runCommand } from "@/lib/server/process";
import { readJson, rejectCrossSiteRequest } from "@/lib/server/request-guard";

export const runtime = "nodejs";

const MAX_ENCODED_BYTES = 160 * 1024 * 1024;

export async function POST(request: NextRequest) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;

  const body = await readJson<{ projectName?: string; files?: WireFile[] }>(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });

  const projectName = slug(body.projectName || "hydrate-preview");
  const wireFiles = Array.isArray(body.files) ? body.files : [];
  if (wireFiles.length === 0) {
    return NextResponse.json({ error: "No generated files were provided." }, { status: 400 });
  }

  const totalBytes = wireFiles.reduce((total, file) => total + (file?.content?.length || 0), 0);
  if (totalBytes > MAX_ENCODED_BYTES) {
    return NextResponse.json({ error: "Full preview is limited to about 160MB of encoded project files." }, { status: 413 });
  }

  let files;
  try {
    files = wireFiles.map(fromWireFile);
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 400 });
  }

  stopActivePreviewSync();
  await removeStalePreviews();

  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const cwd = join(tmpdir(), "hydrate-previews", `${projectName}-${id}`);
  let child: ReturnType<typeof spawn> | undefined;

  try {
    await mkdir(cwd, { recursive: true });
    await writeProjectFiles(cwd, files);

    const install = await runCommand(npmCommand(), ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd,
      timeoutMs: 240_000,
    });
    if (install.timedOut) throw new Error("npm install timed out.");
    if (install.code !== 0) throw new Error(install.stderr.trim() || install.stdout.trim() || "npm install failed.");

    const port = await getOpenPort();
    child = spawn(npmCommand(), ["run", "dev", "--", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    });
    const spawned = child;

    setActivePreviewState({ child: spawned, cwd, port, lines: [], nextSeq: 0 });

    spawned.stdout?.on("data", (c: Buffer) => appendPreviewOutput("stdout", c.toString()));
    spawned.stderr?.on("data", (c: Buffer) => appendPreviewOutput("stderr", c.toString()));
    spawned.on("exit", () => {
      if (getActivePreviewState()?.child === spawned) setActivePreviewState(undefined);
    });

    const url = `http://127.0.0.1:${port}`;
    await waitForHttp(url, 90_000, () => spawned.exitCode !== null);

    return NextResponse.json({ url, cwd, port, message: "Full app preview is running." });
  } catch (error) {
    if (child) killTree(child);
    if (child && getActivePreviewState()?.child === child) setActivePreviewState(undefined);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    const message = error instanceof Error ? error.message : "Full app preview failed.";
    return NextResponse.json({ error: message }, { status: message.startsWith("Unsafe path") ? 400 : 500 });
  }
}

/** Only one preview runs at a time, so anything left in the previews dir is from a killed Hydrate. */
async function removeStalePreviews() {
  const root = join(tmpdir(), "hydrate-previews");
  const entries = await readdir(root).catch(() => [] as string[]);
  await Promise.all(entries.map((entry) => rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined)));
}

function getOpenPort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address?.port) resolve(address.port);
        else reject(new Error("Could not find an open preview port."));
      });
    });
    server.on("error", reject);
  });
}

async function waitForHttp(url: string, timeoutMs: number, hasExited: () => boolean) {
  const started = Date.now();
  let lastError = "";

  while (Date.now() - started < timeoutMs) {
    if (hasExited()) throw new Error("The preview dev server exited before it was ready. Check the log for the error.");
    try {
      const response = await fetch(url, { cache: "no-store" });
      // Any HTTP answer means the server is up; a 500 is a page error the user should see in the iframe.
      if (response.status < 502) return;
      lastError = `Preview server returned HTTP ${response.status}.`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Preview server is not ready.";
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  throw new Error(lastError || "Preview server did not become ready.");
}

function slug(value: string) {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-._]+|[-._]+$/g, "")
      .slice(0, 80) || "hydrate-preview"
  );
}
