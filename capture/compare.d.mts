export type CompareRegion = {
  rank: number;
  box: [number, number, number, number];
  differingPixels: number;
  percentOfRegion: number;
  crop: string | null;
  reference: { sel: string; tag: string; text?: string; box: number[]; style: Record<string, unknown> } | null;
  clone: { sel: string; tag: string; text?: string; box: number[]; style: Record<string, unknown> } | null;
  differences: string[];
};
export type CompareResult = {
  folder: string;
  reference: string;
  candidate: string;
  identical: boolean;
  visuallyIdentical: boolean;
  seconds: Record<string, number>;
  motionMatches: boolean | null;
  interactionsMatch: boolean | null;
  canvasPointerMatches: boolean | null;
  interactions: { width: number; trigger: string; targetId: string; label?: string; matches: boolean; worstPercent?: number; problem?: string }[] | null;
  canvasPointer: { width: number; section: string; matches: boolean; reacts?: boolean; detail: string }[] | null;
  motion: { width: number; section: string; matches: boolean; frames: number; meanPercent: number; maxPercent: number; offsetMs: number; worst?: string | null; problem?: string }[] | null;
  summary: string[];
  /** How the project ran: "start" (production build) or "dev" (the build failed; `log` says why). */
  build?: { mode: "start" | "dev"; log: string | null } | null;
  cssEquivalence?: { equal: boolean; differing: { width: number; element: string; detail: string }[] } | null;
  results: {
    width: number;
    verdict: string;
    percentDifferent: number;
    differingPixels: number;
    anyChangePixels: number;
    pageHeight: { reference: number; clone: number; delta: number };
    pageWidth: { reference: number; clone: number };
    firstDifferentRow: number;
    regionCount: number;
    files: { reference: string; clone: string; diff: string };
    regions: CompareRegion[];
  }[];
};
export function compare(args: {
  reference: string;
  candidate: string;
  widths?: number[];
  height?: number;
  threshold?: number;
  ignore?: string[];
  ignoreRegions?: { x: number; y: number; width: number; height: number }[];
  outDir?: string;
  auth?: "auto" | "doppel" | "brave" | "none";
  path?: string;
  motion?: boolean;
  checks?: Partial<Record<"static" | "motion" | "entrances" | "interactions" | "pointer", boolean>>;
  /** Prove a pruned stylesheet (served at `path`) renders exactly like `full`; if not, the full CSS is written back and served. */
  cssEquivalence?: { path: string; full: string };
  log?: (message: string) => void;
}): Promise<CompareResult>;
export function summarize(report: Omit<CompareResult, "folder" | "summary">): string[];
export function writeReport(folder: string, report: Omit<CompareResult, "folder">): Promise<void>;
