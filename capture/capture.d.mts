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

export type Auth = "auto" | "doppel" | "brave" | "none";
type Common = { url: string; name?: string; steps?: Step[]; waitMs?: number; outputRoot?: string; auth?: Auth };

export const CAPTURE_ROOT: string;

export type BlueprintSummary = {
  folder: string;
  guide: string;
  screens: Record<string, string>;
  sections: number;
  elements: number;
  assets: number;
  assetsByRole: Record<string, number>;
  missingAssets: number;
  fonts: number;
  colors: number;
  breakpoints: string[];
};

export type AnimationSummary = {
  timeline: string;
  replayAssets: number;
  liveCanvasIsland: boolean;
  entrances: { section: string; trigger: "load" | "visible"; seconds: number; changes: number }[];
  widths: {
    width: number;
    sectionsInspected: number;
    canvases: { canvas: string; as: string; file: string }[];
    animatedSections: { section: string; seconds: number; loopSeconds: number | null; loop: string; domChanges: number; scrolls: number; webAnimations: number; frames: number }[];
    hoverInteractions: number;
    clickInteractions: number;
  }[];
};

export function capturePage(
  args: Common & { fullPage?: boolean; assets?: boolean; blueprint?: boolean; widths?: number[]; viewportHeight?: number; animations?: boolean; animationSeconds?: number; interactions?: boolean; liveCanvas?: boolean; log?: (m: string) => void },
): Promise<
  { folder: string; tool: "capture_page"; url: string; auth: Auth; title: string; steps: StepLog[]; assets: SavedAsset[]; blueprint: BlueprintSummary | null; animations: AnimationSummary | null } & Moment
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

export function loginStatus(args: { url: string; auth?: Auth }): Promise<{
  url: string;
  landedOn: string;
  title: string;
  loggedIn: boolean;
  access: "ok" | "logged-out" | "no-access";
  pageSays: string | null;
}>;
