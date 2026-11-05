import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { killTree } from "./server/process";

export type PreviewLogLine = {
  seq: number;
  stream: "stdout" | "stderr";
  text: string;
};

export type ActivePreview = {
  child: ChildProcess;
  cwd: string;
  port: number;
  lines: PreviewLogLine[];
  nextSeq: number;
};

// Stored on globalThis so the state survives Next dev-server module reloads and
// is shared by every route handler (full-preview, preview-sync, preview-logs).
const globalPreview = globalThis as typeof globalThis & {
  __hydratePreviewState?: ActivePreview;
  __hydratePreviewExitHook?: boolean;
};

const MAX_LINES = 800;

export function setActivePreviewState(state: ActivePreview | undefined) {
  globalPreview.__hydratePreviewState = state;
  installExitHook();
}

export function getActivePreviewState(): ActivePreview | undefined {
  return globalPreview.__hydratePreviewState;
}

export function appendPreviewOutput(stream: "stdout" | "stderr", chunk: string) {
  const state = globalPreview.__hydratePreviewState;
  if (!state) return;

  const text = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const line of text.split("\n")) {
    state.lines.push({ seq: ++state.nextSeq, stream, text: line });
  }

  if (state.lines.length > MAX_LINES) {
    state.lines.splice(0, state.lines.length - MAX_LINES);
  }
}

export function previewLogsSince(afterSeq: number): PreviewLogLine[] {
  const state = globalPreview.__hydratePreviewState;
  if (!state) return [];
  return state.lines.filter((l) => l.seq > afterSeq);
}

/** Stop the running preview dev server (and its children) and delete its temp dir. */
export function stopActivePreviewSync() {
  const active = globalPreview.__hydratePreviewState;
  if (!active) return;
  killTree(active.child);
  try {
    rmSync(active.cwd, { recursive: true, force: true });
  } catch {
    // best effort
  }
  globalPreview.__hydratePreviewState = undefined;
}

function installExitHook() {
  if (globalPreview.__hydratePreviewExitHook) return;
  globalPreview.__hydratePreviewExitHook = true;
  // Don't leave an orphaned `next dev` running after Hydrate itself stops.
  process.once("exit", stopActivePreviewSync);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopActivePreviewSync();
      process.kill(process.pid, signal);
    });
  }
}
