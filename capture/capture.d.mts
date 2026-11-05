// Types for the capture engine (capture.mjs), so the TypeScript MCP server can call it.

export type Step = {
  do: "click" | "press" | "type" | "hover" | "scroll" | "wait" | "waitFor" | "goto" | "snapshot" | "mark";
  target?: string;
  key?: string;
  text?: string;
  url?: string;
  ms?: number;
  y?: number;
  name?: string;
  snapshot?: string;
  settleMs?: number;
};

export type StepLog = { step: number; did: string; atSeconds: number };
export type Moment = { name: string; screenshot: string | null; html: string | null };
export type SavedAsset = { kind: string; file: string; url: string };

type Common = { url: string; name?: string; steps?: Step[]; waitMs?: number; outputRoot?: string };

export const CAPTURE_ROOT: string;

export function capturePage(args: Common & { fullPage?: boolean; assets?: boolean }): Promise<
  { folder: string; tool: "capture_page"; url: string; title: string; steps: StepLog[]; assets: SavedAsset[] } & Moment
>;

export function captureFlow(args: Common & { steps: Step[]; everyStep?: boolean; html?: boolean }): Promise<{
  folder: string;
  tool: "capture_flow";
  url: string;
  steps: StepLog[];
  moments: Moment[];
  assets: SavedAsset[];
}>;

export function recordMotion(
  args: Common & { fromStep?: number; tailMs?: number; region?: string | null; fps?: number; viewport?: { width: number; height: number } },
): Promise<{
  folder: string;
  tool: "record_motion";
  url: string;
  steps: StepLog[];
  video: { mp4: string; frames: string; frameCount: number; fps: number; contactSheet: string; raw: string | null } | null;
  motionSpec: string;
  motionSummary: { animations: number; named: string[]; keyframeRules: string[]; styleSamples: number } | null;
}>;

export function grabAssets(args: Common & { kinds?: string[] }): Promise<{
  folder: string;
  tool: "grab_assets";
  url: string;
  counts: Record<string, number>;
  assets: { kind: string; url: string; file: string; bytes: number; type: string }[];
}>;

export function loginStatus(args: { url: string }): Promise<{
  url: string;
  landedOn: string;
  title: string;
  loggedIn: boolean;
  access: "ok" | "logged-out" | "no-access";
  pageSays: string | null;
}>;
