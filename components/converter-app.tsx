"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { getFluentEmojiCDN } from "@lobehub/fluent-emoji";
import { motion } from "framer-motion";
import {
  ArrowUUpLeft,
  ArrowUUpRight,
  ArrowsClockwise,
  ArrowsIn,
  ArrowsOut,
  Broom,
  CircleNotch,
  Clipboard,
  Code,
  Desktop,
  DownloadSimple,
  Eye,
  FileCode,
  FloppyDisk,
  FolderOpen,
  Globe,
  MagicWand,
  Moon,
  Play,
  Sparkle,
  Sun,
  Terminal,
  TextAlignLeft,
} from "@phosphor-icons/react";
import type * as Monaco from "monaco-editor";
import { generateNextApp, slugProjectName } from "@/lib/converter";
import { createZipBlob } from "@/lib/zip";
import type { AiRename, GeneratedFile, GeneratedProject, LogEntry } from "@/lib/types";

/* ── Monaco (CSR only) ──────────────────────────────────────────────────── */
const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
  loading: () => (
    <div className="editor-loading">
      <CircleNotch size={16} className="spin" />
      <span>Loading editor…</span>
    </div>
  ),
});

type AutoSaveStatus = "idle" | "saving" | "saved" | "error";

/* ── FS API shims ───────────────────────────────────────────────────────── */
type FSWritable = { write(d: string | Uint8Array): Promise<void>; close(): Promise<void> };
type FSFile    = { createWritable(): Promise<FSWritable> };
type FSDir     = {
  getDirectoryHandle(n: string, o?: { create?: boolean }): Promise<FSDir>;
  getFileHandle(n: string, o?: { create?: boolean }): Promise<FSFile>;
};
declare global {
  interface Window { showDirectoryPicker?(o?: { mode?: string }): Promise<FSDir> }
}

/* ── Types ──────────────────────────────────────────────────────────────── */
type Theme         = "system" | "light" | "dark";
type ResolvedTheme = "light" | "dark";
type TabId         = "tree" | "editor" | "viewer" | "log";

/* ── Constants ──────────────────────────────────────────────────────────── */
const DEFAULT_OPTIONS = {
  extractAssets: true,
  removeScripts: false,
  keepComments: false,
  includeReport: true,
  splitComponents: true,
};

const TABS: { id: TabId; label: string; Icon: React.ElementType }[] = [
  { id: "tree",   label: "Files",  Icon: FileCode  },
  { id: "editor", label: "Editor", Icon: Code      },
  { id: "viewer", label: "Viewer", Icon: Eye       },
  { id: "log",    label: "Log",    Icon: Terminal  },
];

/* ── Helpers ────────────────────────────────────────────────────────────── */
function getLang(path: string) {
  if (/\.(tsx|ts)$/.test(path))  return "typescript";
  if (/\.(jsx|js)$/.test(path))  return "javascript";
  if (/\.css$/.test(path))       return "css";
  if (/\.json$/.test(path))      return "json";
  if (/\.mdx?$/.test(path))      return "markdown";
  if (/\.html?$/.test(path))     return "html";
  return "plaintext";
}

function extClass(path: string) {
  const e = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (e === "tsx" || e === "ts") return "ext-tsx";
  if (e === "jsx" || e === "js") return "ext-jsx";
  if (e === "css")               return "ext-css";
  if (e === "json")              return "ext-json";
  if (e === "md" || e === "mdx") return "ext-md";
  return "ext-bin";
}

function fmtBytes(b: number) {
  if (b < 1024) return `${b} B`;
  const u = ["KB", "MB", "GB"];
  let v = b / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 ? 1 : 2)} ${u[i]}`;
}

function contentBytes(c: string | Uint8Array) {
  return typeof c === "string" ? new TextEncoder().encode(c).byteLength : c.byteLength;
}

function groupByDir(files: GeneratedFile[]): Map<string, GeneratedFile[]> {
  const g = new Map<string, GeneratedFile[]>();
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const dir = f.path.includes("/") ? f.path.split("/").slice(0, -1).join("/") : "";
    const key = dir || "(root)";
    if (!g.has(key)) g.set(key, []);
    g.get(key)!.push(f);
  }
  return g;
}

function logColor(kind: string): string {
  const k = kind.toLowerCase();
  if (k.includes("error"))  return "log-kind-error";
  if (k.includes("stderr")) return "log-kind-warn";
  if (k.includes("done") || k.includes("ready")) return "log-kind-done";
  if (k.includes("warn"))   return "log-kind-warn";
  if (k.includes("ai"))     return "log-kind-ai";
  return "log-kind-info";
}

/* ════════════════════════════════════════════════════════════════════════════
   Root
   ════════════════════════════════════════════════════════════════════════════ */
export function ConverterApp() {
  /* ── State ── */
  const [sourceFile, setSourceFile]     = useState<File | null>(null);
  const [sourceHtml, setSourceHtml]     = useState("");
  const [sourceLabel, setSourceLabel]   = useState("");
  const [captureUrl, setCaptureUrl]     = useState("");
  const [projectName, setProjectName]   = useState("converted-next-app");
  const [options, setOptions]           = useState(DEFAULT_OPTIONS);
  const [generated, setGenerated]       = useState<GeneratedProject | null>(null);
  const [logs, setLogs]                 = useState<LogEntry[]>([]);
  const [progress, setProgress]         = useState(0);
  const [status, setStatus]             = useState("Waiting for an HTML file.");
  const [activeTab, setActiveTab]       = useState<TabId>("tree");
  const [previewPath, setPreviewPath]   = useState("");
  const [isDragging, setIsDragging]     = useState(false);
  const [isBusy, setIsBusy]             = useState(false);
  const [isCapturing, setIsCapturing]   = useState(false);
  const [isStartingPreview, setIsStartingPreview] = useState(false);
  const [fullPreviewUrl, setFullPreviewUrl]       = useState("");
  const [isOrganizing, setIsOrganizing]           = useState(false);
  const [viewerExpanded, setViewerExpanded]       = useState(false);
  const [modifiedPaths, setModifiedPaths]         = useState<Set<string>>(new Set());

  /* ── Theme: system / light / dark ── */
  const [theme, setTheme]               = useState<Theme>("system");
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>("light");

  useEffect(() => {
    const stored = localStorage.getItem("hydrate-theme") as Theme | null;
    setTheme(stored === "light" || stored === "dark" || stored === "system" ? stored : "system");
  }, []);

  useEffect(() => {
    localStorage.setItem("hydrate-theme", theme);

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const resolve = () => {
      const r: ResolvedTheme = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
      setResolvedTheme(r);
      document.documentElement.setAttribute("data-theme", r);
    };

    resolve();
    if (theme === "system") {
      mq.addEventListener("change", resolve);
      return () => mq.removeEventListener("change", resolve);
    }
  }, [theme]);

  useEffect(() => {
    const h = () => { if (!document.fullscreenElement) setViewerExpanded(false); };
    document.addEventListener("fullscreenchange", h);
    return () => document.removeEventListener("fullscreenchange", h);
  }, []);

  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>("idle");
  const [wordWrap, setWordWrap]             = useState(false);
  const [iframeKey, setIframeKey]           = useState(0);

  const viewerRef    = useRef<HTMLDivElement>(null);
  const logEndRef    = useRef<HTMLDivElement>(null);
  const monacoRef    = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const autoSaveRef  = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const iframeElRef  = useRef<HTMLIFrameElement>(null);
  const previewLogSeqRef = useRef(0);
  const previewLogPollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  /* Auto-scroll log */
  useEffect(() => {
    if (activeTab === "log") logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs, activeTab]);

  /* Reset dev-server log cursor when preview is cleared */
  useEffect(() => {
    if (!fullPreviewUrl) previewLogSeqRef.current = 0;
  }, [fullPreviewUrl]);

  /* Stream Next.js dev server stdout/stderr into the log while preview is active */
  useEffect(() => {
    clearInterval(previewLogPollRef.current);
    if (!fullPreviewUrl || isStartingPreview) return;

    const poll = async () => {
      try {
        const res = await fetch(`/api/preview-logs?after=${previewLogSeqRef.current}`);
        const data = (await res.json()) as {
          lines?: { seq: number; stream: string; text: string }[];
        };
        const lines = data.lines ?? [];
        if (lines.length === 0) return;

        for (const line of lines) {
          previewLogSeqRef.current = Math.max(previewLogSeqRef.current, line.seq);
        }

        setLogs((prev) => {
          const next = [...prev];
          for (const line of lines) {
            if (!line.text.trim()) continue;
            const isErr = line.stream === "stderr";
            next.push({
              kind: isErr ? "App stderr" : "App stdout",
              detail: line.text,
            });
          }
          return next;
        });
      } catch {
        /* ignore transient poll errors */
      }
    };

    void poll();
    previewLogPollRef.current = setInterval(poll, 1500);
    return () => clearInterval(previewLogPollRef.current);
  }, [fullPreviewUrl, isStartingPreview]);

  /* Ctrl/Cmd+S → save current file */
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveCurrentFile();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generated, modifiedPaths, previewPath]);

  /* Auto-save modified files to sessionStorage with 1.5s debounce */
  useEffect(() => {
    if (!generated || modifiedPaths.size === 0) return;
    setAutoSaveStatus("saving");
    clearTimeout(autoSaveRef.current);
    autoSaveRef.current = setTimeout(() => {
      try {
        const edits = generated.files
          .filter((f) => modifiedPaths.has(f.path) && typeof f.content === "string")
          .map((f) => ({ path: f.path, content: f.content as string }));
        sessionStorage.setItem(
          `hydrate-autosave-${generated.projectName}`,
          JSON.stringify(edits),
        );
        setAutoSaveStatus("saved");
        setTimeout(() => setAutoSaveStatus("idle"), 2000);
      } catch {
        setAutoSaveStatus("error");
      }
    }, 1500);
    return () => clearTimeout(autoSaveRef.current);
  }, [generated, modifiedPaths]);

  /* ── Derived ── */
  const textFiles = useMemo(
    () => generated?.files.filter((f) => !f.binary).sort((a, b) => a.path.localeCompare(b.path)) ?? [],
    [generated],
  );
  const previewFile    = textFiles.find((f) => f.path === previewPath) ?? textFiles[0];
  const logCount       = logs.length;
  const errorCount     = logs.filter((l) => l.kind.toLowerCase().includes("error")).length;

  const statItems = [
    { label: "Files",      value: generated?.files.length ?? 0 },
    { label: "Components", value: generated?.stats.componentCount ?? 0 },
    { label: "Assets",     value: generated?.stats.assetCount ?? 0 },
    { label: "Scripts",    value: generated?.stats.scriptCount ?? 0 },
  ];

  /* ── Helpers ── */
  function addLog(kind: string, detail: string) {
    setLogs((l) => [...l, { kind, detail }]);
    if (kind.toLowerCase().includes("error")) setActiveTab("log");
  }

  function selectFile(file: File) {
    setSourceFile(file);
    setSourceHtml("");
    setSourceLabel(file.name);
    setGenerated(null);
    setFullPreviewUrl("");
    setLogs([]);
    setModifiedPaths(new Set());
    setProjectName(slugProjectName(file.name.replace(/\.[^.]+$/, "")));
    setProgress(0);
    setStatus("Ready to convert.");
    setPreviewPath("");
  }

  function updateFileContent(path: string, content: string) {
    setGenerated((g) =>
      g ? { ...g, files: g.files.map((f) => f.path === path ? { ...f, content } : f) } : g,
    );
    setModifiedPaths((s) => new Set(s).add(path));
  }

  function openInEditor(path: string) {
    setPreviewPath(path);
    setActiveTab("editor");
  }

  /* ── Async actions ── */
  async function convert() {
    if (!sourceFile && !sourceHtml) return;
    setIsBusy(true);
    setGenerated(null);
    setFullPreviewUrl("");
    setLogs([]);
    setModifiedPaths(new Set());
    setProgress(8);
    setStatus("Reading HTML…");
    try {
      const html = sourceHtml || (sourceFile ? await sourceFile.text() : "");
      addLog("Read", `${sourceLabel || sourceFile?.name || "Captured page"} — ${fmtBytes(html.length)}`);
      setProgress(22);
      setStatus("Parsing & converting…");
      await raf();
      const result = await generateNextApp(
        html,
        { projectName: slugProjectName(projectName), ...options },
        addLog,
      );
      /* Restore any auto-saved edits from a previous session */
      let restored = result;
      try {
        const saved = sessionStorage.getItem(`hydrate-autosave-${result.projectName}`);
        if (saved) {
          const edits: { path: string; content: string }[] = JSON.parse(saved);
          restored = {
            ...result,
            files: result.files.map((f) => {
              const edit = edits.find((e) => e.path === f.path);
              return edit ? { ...f, content: edit.content } : f;
            }),
          };
          const newMods = new Set(edits.map((e) => e.path));
          setModifiedPaths(newMods);
          addLog("Info", `Restored ${edits.length} auto-saved edit${edits.length !== 1 ? "s" : ""}.`);
        }
      } catch { /* corrupt save — ignore */ }
      setGenerated(restored);
      setPreviewPath(restored.files.find((f) => f.path === "app/page.tsx")?.path ?? "");
      setProgress(100);
      setStatus(`Done — ${result.stats.nodeCount.toLocaleString()} nodes → ${result.files.length} files`);
      addLog("Done", `${result.stats.assetCount} assets · ${result.stats.componentCount} components · ${result.stats.scriptCount} scripts`);
      for (const warning of result.warnings) addLog("Review", warning);
      setActiveTab("viewer");
      /* Primary path: spin up the Next.js dev server in the background.
         Static srcDoc shows immediately as a fallback while it boots. */
      void startFullPreview(restored);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Conversion failed.";
      setProgress(0);
      setStatus(`Error: ${msg}`);
      addLog("Error", msg);
    } finally {
      setIsBusy(false);
    }
  }

  async function downloadZip() {
    if (!generated) return;
    setProgress(78);
    setStatus("Packing ZIP…");
    await raf();
    const blob = await createZipBlob(generated.files);
    const url  = URL.createObjectURL(blob);
    Object.assign(document.createElement("a"), { href: url, download: `${generated.projectName}.zip` }).click();
    URL.revokeObjectURL(url);
    setProgress(100);
    setStatus("ZIP downloaded.");
  }

  async function writeFolder() {
    if (!generated) return;
    if (typeof window.showDirectoryPicker !== "function") {
      const reason = !window.isSecureContext
        ? "Folder export needs a secure context (https:// or localhost)."
        : "Your browser blocked the File System Access API. In Brave, lower Shields for this site or enable brave://flags/#file-system-access-api. Otherwise, use Download ZIP.";
      setStatus(reason);
      addLog("Error", reason);
      return;
    }
    try {
      const root = await window.showDirectoryPicker({ mode: "readwrite" });
      const dir  = await root.getDirectoryHandle(generated.projectName, { create: true });
      for (const f of generated.files) await writePath(dir, f.path, f.content);
      setProgress(100);
      setStatus(`Wrote ${generated.files.length} files.`);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      const msg = e instanceof Error ? e.message : "Folder export failed.";
      addLog("Error", msg);
      setStatus(`Error: ${msg}`);
    }
  }

  async function copyCurrentFile() {
    if (!previewFile || typeof previewFile.content !== "string") return;
    await navigator.clipboard.writeText(previewFile.content);
    setStatus("Copied to clipboard.");
  }

  function formatDocument() {
    monacoRef.current?.getAction("editor.action.formatDocument")?.run();
  }

  function undo() {
    monacoRef.current?.trigger("keyboard", "undo", null);
    monacoRef.current?.focus();
  }

  function redo() {
    monacoRef.current?.trigger("keyboard", "redo", null);
    monacoRef.current?.focus();
  }

  function saveCurrentFile() {
    if (!previewFile || !generated) return;
    try {
      const edits = generated.files
        .filter((f) => modifiedPaths.has(f.path) && typeof f.content === "string")
        .map((f) => ({ path: f.path, content: f.content as string }));
      sessionStorage.setItem(
        `hydrate-autosave-${generated.projectName}`,
        JSON.stringify(edits),
      );
      setModifiedPaths((s) => {
        const next = new Set(s);
        next.delete(previewFile.path);
        return next;
      });
      setAutoSaveStatus("saved");
      setStatus(`Saved ${previewFile.path}`);
      setTimeout(() => setAutoSaveStatus("idle"), 2000);
    } catch {
      setAutoSaveStatus("error");
    }
  }

  async function refreshViewer() {
    if (fullPreviewUrl && generated) {
      /* Push edits into the running Next.js preview cwd; HMR picks them up. */
      setStatus("Syncing edits to preview…");
      try {
        const res = await fetch("/api/preview-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: generated.files.map(toPreviewPayload) }),
        });
        const payload = (await res.json()) as { synced?: number; error?: string };
        if (!res.ok) throw new Error(payload.error ?? "Sync failed.");
        addLog("Preview", `Synced ${payload.synced} files — HMR will reload.`);
        setStatus(`Synced ${payload.synced} files to preview.`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Sync failed.";
        addLog("Error", msg);
        /* No active preview on the server — fall back to a fresh start. */
        await startFullPreview();
        return;
      }
    }

    /* Hard-reload the iframe: route through about:blank first to reset its
       origin in case it's stuck on a chrome-error://chromewebdata/ page from a
       prior failed load (Chrome blocks navigation between mismatched origins). */
    const el = iframeElRef.current;
    if (el && fullPreviewUrl) {
      el.src = "about:blank";
      requestAnimationFrame(() => {
        if (iframeElRef.current) iframeElRef.current.src = fullPreviewUrl;
      });
    } else {
      setIframeKey((k) => k + 1);
    }
  }

  async function organizeWithAi() {
    if (!generated) return;
    const files = generated.files
      .filter((f) => f.path.startsWith("components/generated/") && typeof f.content === "string")
      .map((f) => ({ path: f.path, content: f.content as string }));
    if (!files.length) { addLog("AI", "No generated components found."); return; }
    setIsOrganizing(true);
    setStatus("AI is organizing project…");
    try {
      const res = await fetch("/api/organize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files, currentProjectName: generated.projectName }),
      });
      const payload = (await res.json()) as {
        renames?: AiRename[];
        projectName?: string | null;
        error?: string;
      };
      if (!res.ok) throw new Error(payload.error ?? "AI organize failed.");

      const renames = payload.renames ?? [];
      const suggestedName = payload.projectName ? slugProjectName(payload.projectName) : null;
      const nameChanged = Boolean(suggestedName) && suggestedName !== generated.projectName;

      if (!renames.length && !nameChanged) {
        addLog("AI", "No safe renames or name suggestions.");
        return;
      }

      let next = renames.length ? applyAiRenames(generated, renames) : generated;
      if (nameChanged && suggestedName) {
        next = { ...next, projectName: suggestedName };
        setProjectName(suggestedName);
      }
      setGenerated(next);
      setFullPreviewUrl("");
      setPreviewPath((p) => remapPath(p, renames));

      const parts: string[] = [];
      if (renames.length) parts.push(`renamed ${renames.length} component${renames.length !== 1 ? "s" : ""}`);
      if (nameChanged && suggestedName) parts.push(`project → ${suggestedName}`);
      const summary = parts.join(" · ");
      setStatus(`AI ${summary}.`);
      addLog("AI", summary);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "AI failed.";
      addLog("Error", msg);
    } finally {
      setIsOrganizing(false);
    }
  }

  async function fetchUrlWithSingleFile() {
    setIsCapturing(true);
    setGenerated(null); setFullPreviewUrl(""); setLogs([]); setProgress(6);
    setStatus("Saving page with Hydrate");
    try {
      const res = await fetch("/api/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: captureUrl }),
      });
      const payload = (await res.json()) as {
        error?: string; html?: string;
        metrics?: Record<string, number>;
        suggestedName?: string; title?: string; url?: string;
      };
      if (!res.ok || !payload.html) throw new Error(payload.error ?? "Hydrate save failed.");
      setSourceFile(null);
      setSourceHtml(payload.html);
      setSourceLabel(payload.url ?? captureUrl);
      setProjectName(slugProjectName(
        payload.suggestedName ?? payload.title ?? new URL(captureUrl).hostname,
      ));
      setProgress(18);
      setStatus(" HTML ready — convert when you want.");
      addLog(
        "File",
        `${payload.title ?? captureUrl} · ${fmtBytes(payload.html.length)} · ${payload.metrics?.images ?? 0} img · ${payload.metrics?.scripts ?? 0} scripts`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : "File save failed.";
      setProgress(0); addLog("Error", msg);
    } finally {
      setIsCapturing(false);
    }
  }

  async function toggleFullscreen() {
    if (!generated) return;
    if (!viewerExpanded) {
      setViewerExpanded(true);
      await viewerRef.current?.requestFullscreen?.().catch(() => undefined);
    } else {
      setViewerExpanded(false);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    }
  }

  async function startFullPreview(project?: GeneratedProject) {
    const p = project ?? generated;
    if (!p) return;
    previewLogSeqRef.current = 0;
    setIsStartingPreview(true);
    setStatus("Installing deps and starting Next.js…");
    addLog("Preview", "Running npm install + next dev in a temp directory.");
    try {
      const res = await fetch("/api/full-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectName: p.projectName, files: p.files.map(toPreviewPayload) }),
      });
      const payload = (await res.json()) as { url?: string; cwd?: string; error?: string };
      if (!res.ok || !payload.url) throw new Error(payload.error ?? "Preview failed.");
      setFullPreviewUrl(payload.url);
      setStatus(`Running at ${payload.url}`);
      addLog("Preview", `Live at ${payload.url}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Preview failed.";
      addLog("Error", msg);
    } finally {
      setIsStartingPreview(false);
    }
  }

  /* ══════════════════ RENDER ══════════════════ */
  return (
    <div className="app-root">

      {/* ── Topbar ── */}
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-icon">
            <HydrateEmoji emoji="💧" size={26} />
          </div>
          <span className="brand-name">Hydrate</span>
        </div>

        <div className="topbar-actions">
          {/* 3-state theme toggle */}
          <div className="theme-switcher" role="group" aria-label="Color theme">
            {(["system", "light", "dark"] as Theme[]).map((t) => (
              <button
                key={t}
                className={`theme-btn${theme === t ? " active" : ""}`}
                title={t === "system" ? "Follow system" : t === "light" ? "Light mode" : "Dark mode"}
                onClick={() => setTheme(t)}
              >
                {t === "system" ? <Desktop size={14} weight={theme === "system" ? "fill" : "regular"} />
                 : t === "light" ? <Sun     size={14} weight={theme === "light"  ? "fill" : "regular"} />
                 :                 <Moon    size={14} weight={theme === "dark"   ? "fill" : "regular"} />}
              </button>
            ))}
          </div>

          <div className="topbar-divider" />

          <button
            className="btn btn-secondary"
            disabled={!generated || isOrganizing}
            title="AI rename generated components"
            onClick={organizeWithAi}
          >
            {isOrganizing
              ? <CircleNotch size={14} className="spin" />
              : <MagicWand   size={14} />}
            AI Organize
          </button>

          <button
            className="btn btn-secondary"
            disabled={!generated}
            title="Export to local folder"
            onClick={writeFolder}
          >
            <FolderOpen size={14} />
            Export Folder
          </button>

          <button
            className="btn btn-primary"
            disabled={!generated}
            onClick={downloadZip}
          >
            <DownloadSimple size={14} />
            Download ZIP
          </button>
        </div>
      </header>

      {/* ── Workspace ── */}
      <div className="workspace">

        {/* ────── LEFT SIDEBAR ────── */}
        <aside className="input-panel">
          <div className="sidebar-scroll">

            {/* Source */}
            <div className="panel-section">
              <div className="section-label">Source file</div>
              <label
                className={`drop-zone${isDragging ? " dragging" : ""}`}
                htmlFor="fileInput"
                onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault(); setIsDragging(false);
                  const [f] = e.dataTransfer.files; if (f) selectFile(f);
                }}
              >
                <input
                  id="fileInput" type="file" accept=".html,.htm,text/html"
                  onChange={(e) => { const [f] = e.currentTarget.files ?? []; if (f) selectFile(f); }}
                />
                <HydrateEmoji emoji="📄" size={36} />
                <span className="drop-title">
                  {sourceHtml || sourceFile ? "File loaded" : "Drop HTML file here"}
                </span>
                <span className="drop-meta">
                  {sourceHtml
                    ? `${sourceLabel} · ${fmtBytes(sourceHtml.length)}`
                    : sourceFile
                      ? `${sourceFile.name} · ${fmtBytes(sourceFile.size)}`
                      : "or click to browse"}
                </span>
              </label>
            </div>

            {/* URL → saved HTML via SingleFile CLI */}
            <div className="panel-section">
              <div className="section-label">URL</div>
              <div className="url-row">
                <input
                  className="field-input"
                  type="url"
                  value={captureUrl}
                  placeholder="https://example.com"
                  spellCheck={false}
                  onChange={(e) => setCaptureUrl(e.currentTarget.value)}
                  onKeyDown={(e) => e.key === "Enter" && !isCapturing && captureUrl.trim() && fetchUrlWithSingleFile()}
                />
                <button
                  className="btn btn-secondary"
                  disabled={isCapturing || !captureUrl.trim()}
                  onClick={fetchUrlWithSingleFile}
                >
                  {isCapturing
                    ? <CircleNotch size={14} className="spin" />
                    : <Globe size={14} />}
                  {isCapturing ? "Saving…" : "Save page"}
                </button>
              </div>
            </div>

            {/* Project name */}
            <div className="panel-section">
              <div className="field-row">
                <label className="field-label" htmlFor="projectName">Project name</label>
                <input
                  id="projectName" className="field-input" type="text"
                  value={projectName} spellCheck={false}
                  onChange={(e) => setProjectName(e.currentTarget.value)}
                />
              </div>
            </div>

            {/* Options */}
            <div className="panel-section">
              <div className="section-label">Options</div>
              <div className="toggle-grid">
                <ToggleRow label="Extract base64 assets"      checked={options.extractAssets}  onChange={(v) => setOptions((o) => ({ ...o, extractAssets: v }))} />
                <ToggleRow label="Preserve scripts / effects" checked={!options.removeScripts} onChange={(v) => setOptions((o) => ({ ...o, removeScripts: !v }))} />
                <ToggleRow label="Split into components"      checked={options.splitComponents} onChange={(v) => setOptions((o) => ({ ...o, splitComponents: v }))} />
                <ToggleRow label="Include conversion report"  checked={options.includeReport}  onChange={(v) => setOptions((o) => ({ ...o, includeReport: v }))} />
                <ToggleRow label="Keep HTML comments"         checked={options.keepComments}   onChange={(v) => setOptions((o) => ({ ...o, keepComments: v }))} />
              </div>
            </div>
          </div>

          {/* ── Sticky footer: convert + progress ── */}
          <div className="sidebar-footer">
            <button
              className="btn btn-primary btn-full"
              disabled={(!sourceFile && !sourceHtml) || isBusy}
              onClick={convert}
            >
              {isBusy
                ? <CircleNotch size={16} className="spin" />
                : <Sparkle size={16} weight="fill" />}
              {isBusy ? "Hydrating…" : "Convert"}
            </button>

            <div className="progress-row">
              <div className="meter">
                <div
                  className="meter-fill"
                  style={{ width: `${progress}%`, opacity: progress === 0 ? 0 : 1 }}
                />
              </div>
              <span className="progress-pct">{progress > 0 ? `${progress}%` : ""}</span>
            </div>

            <div className="status-text" role="status" aria-live="polite">
              {isBusy && <CircleNotch size={11} className="spin status-spinner" />}
              {status}
            </div>
          </div>
        </aside>

        {/* ────── RIGHT: OUTPUT PANEL ────── */}
        <section className="output-panel">

          {/* Stats bar */}
          <div className="stats-bar">
            {statItems.map((item, i) => (
              <span key={item.label} style={{ display: "contents" }}>
                {i > 0 && <div className="stat-divider" />}
                <div className="stat-item">
                  <span className="stat-value">{item.value.toLocaleString()}</span>
                  <span className="stat-label">{item.label}</span>
                </div>
              </span>
            ))}
          </div>

          {/* Tab bar */}
          <div className="tab-bar" role="tablist">
            {TABS.map(({ id, label, Icon }) => (
              <button
                key={id}
                className={`tab-btn${activeTab === id ? " active" : ""}`}
                type="button"
                role="tab"
                aria-selected={activeTab === id}
                onClick={() => setActiveTab(id)}
              >
                <Icon size={13} weight={activeTab === id ? "bold" : "regular"} />
                {label}
                {id === "log" && logCount > 0 && (
                  <span className={`tab-badge${errorCount > 0 ? " error" : ""}`}>
                    {errorCount > 0 ? errorCount : logCount}
                  </span>
                )}
              </button>
            ))}
          </div>

          {/* ── Files pane ── */}
          <div className={`tab-pane${activeTab === "tree" ? " active" : ""}`} role="tabpanel">
            <FileTreePane
              files={generated?.files ?? []}
              selectedPath={previewPath}
              onSelect={openInEditor}
            />
          </div>

          {/* ── Editor pane ── */}
          <div className={`tab-pane${activeTab === "editor" ? " active" : ""}`} role="tabpanel">
            {generated ? (
              <>
                <div className="editor-topbar">
                  {/* Breadcrumb path */}
                  <div className="editor-breadcrumb">
                    {previewFile?.path?.split("/").map((seg, i, arr) => (
                      <span key={i} className="breadcrumb-seg">
                        <span className={i === arr.length - 1 ? "breadcrumb-file" : "breadcrumb-dir"}>
                          {seg}
                        </span>
                        {i < arr.length - 1 && <span className="breadcrumb-sep">/</span>}
                      </span>
                    ))}
                  </div>

                  <div className="editor-topbar-right">
                    {modifiedPaths.has(previewFile?.path ?? "") && (
                      <span className="modified-pill">
                        <span className="modified-dot" />
                        modified
                      </span>
                    )}

                    {/* Undo / Redo / Save group */}
                    <div className="editor-tool-group">
                      <button
                        className="btn btn-ghost btn-icon"
                        title="Undo (Ctrl+Z)"
                        onClick={undo}
                      >
                        <ArrowUUpLeft size={14} />
                      </button>
                      <button
                        className="btn btn-ghost btn-icon"
                        title="Redo (Ctrl+Shift+Z)"
                        onClick={redo}
                      >
                        <ArrowUUpRight size={14} />
                      </button>
                      <button
                        className="btn btn-ghost btn-icon"
                        disabled={!modifiedPaths.has(previewFile?.path ?? "")}
                        title="Save (Ctrl+S)"
                        onClick={saveCurrentFile}
                      >
                        <FloppyDisk size={14} weight={modifiedPaths.has(previewFile?.path ?? "") ? "fill" : "regular"} />
                      </button>
                    </div>

                    {/* File picker */}
                    <select
                      className="editor-file-select"
                      value={previewFile?.path ?? ""}
                      onChange={(e) => setPreviewPath(e.currentTarget.value)}
                      title="Switch file"
                    >
                      {textFiles.map((f) => (
                        <option key={f.path} value={f.path}>
                          {f.path}{modifiedPaths.has(f.path) ? " ●" : ""}
                        </option>
                      ))}
                    </select>

                    <button
                      className={`btn btn-ghost btn-icon${wordWrap ? " active-tool" : ""}`}
                      title={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                      onClick={() => setWordWrap((w) => !w)}
                    >
                      <TextAlignLeft size={14} />
                    </button>

                    <button
                      className="btn btn-ghost btn-icon"
                      title="Format document (Shift+Alt+F)"
                      onClick={formatDocument}
                    >
                      <Broom size={14} />
                    </button>

                    <button
                      className="btn btn-ghost btn-icon"
                      disabled={!previewFile}
                      title="Copy file to clipboard"
                      onClick={copyCurrentFile}
                    >
                      <Clipboard size={14} />
                    </button>
                  </div>
                </div>

                <div className="editor-body">
                  <MonacoEditor
                    height="100%"
                    language={getLang(previewFile?.path ?? "")}
                    value={typeof previewFile?.content === "string" ? previewFile.content : ""}
                    theme={resolvedTheme === "dark" ? "vs-dark" : "vs"}
                    options={{
                      minimap: { enabled: false },
                      fontSize: 12.5,
                      lineHeight: 1.7,
                      padding: { top: 16, bottom: 24 },
                      scrollBeyondLastLine: false,
                      wordWrap: wordWrap ? "on" : "off",
                      automaticLayout: true,
                      fontFamily: '"SFMono-Regular","SF Mono",Menlo,Consolas,"Liberation Mono",monospace',
                      renderLineHighlight: "line",
                      smoothScrolling: true,
                      cursorBlinking: "smooth",
                      cursorSmoothCaretAnimation: "on",
                      tabSize: 2,
                      folding: true,
                      foldingHighlight: false,
                      bracketPairColorization: { enabled: true },
                      scrollbar: {
                        verticalScrollbarSize: 6,
                        horizontalScrollbarSize: 6,
                        useShadows: false,
                      },
                      overviewRulerLanes: 0,
                      hideCursorInOverviewRuler: true,
                      renderLineHighlightOnlyWhenFocus: true,
                    }}
                    onMount={(editor) => { monacoRef.current = editor; }}
                    onChange={(v) => {
                      if (v !== undefined && previewFile) updateFileContent(previewFile.path, v);
                    }}
                  />
                </div>

                {/* Editor status bar */}
                <div className="editor-statusbar">
                  <span>{getLang(previewFile?.path ?? "")}</span>
                  <span className="statusbar-sep" />
                  <span>{previewFile ? fmtBytes(contentBytes(previewFile.content)) : "—"}</span>
                  <span className="statusbar-sep" />
                  <span>UTF-8</span>
                  <span className="statusbar-sep" />
                  <span>Spaces: 2</span>
                  {wordWrap && <><span className="statusbar-sep" /><span>Wrap On</span></>}
                  <span className="statusbar-autosave">
                    {autoSaveStatus === "saving" && <><CircleNotch size={10} className="spin" /> Saving…</>}
                    {autoSaveStatus === "saved"  && "✓ Saved"}
                    {autoSaveStatus === "error"  && "⚠ Save failed"}
                  </span>
                </div>
              </>
            ) : (
              <EmptyPane
                emoji="📝"
                title="No files yet"
                sub="Convert an HTML file to open the code editor."
              />
            )}
          </div>

          {/* ── Viewer pane ── */}
          <div className={`tab-pane${activeTab === "viewer" ? " active" : ""}`} role="tabpanel">
            {generated ? (
              <div
                className={`viewer-wrap${viewerExpanded ? " fullscreen-mode" : ""}`}
                ref={viewerRef}
              >
                <div className="viewer-bar">
                  <div className="viewer-bar-left">
                    <Eye size={14} weight="regular" />
                    <span className="viewer-bar-label">
                      {fullPreviewUrl ? (
                        <a href={fullPreviewUrl} target="_blank" rel="noreferrer" className="viewer-url-link">
                          {fullPreviewUrl}
                        </a>
                      ) : "Static preview"}
                    </span>
                  </div>
                  <div className="viewer-actions">
                    <button
                      className="btn btn-ghost btn-icon"
                      title="Refresh preview"
                      onClick={refreshViewer}
                    >
                      <ArrowsClockwise size={14} />
                    </button>
                    {fullPreviewUrl && !isStartingPreview ? (
                      <span className="preview-running-pill" title="Next.js dev server is running">
                        <span className="preview-running-dot" aria-hidden />
                        Running
                      </span>
                    ) : null}
                    <button
                      className="btn btn-secondary"
                      disabled={isStartingPreview}
                      onClick={() => startFullPreview()}
                    >
                      {isStartingPreview ? <CircleNotch size={14} className="spin" /> : <Play size={14} weight="fill" />}
                      {isStartingPreview ? "Starting…" : fullPreviewUrl ? "Restart app" : "Run app"}
                    </button>
                    <button
                      className="btn btn-ghost btn-icon"
                      title={viewerExpanded ? "Exit fullscreen" : "Fullscreen"}
                      onClick={toggleFullscreen}
                    >
                      {viewerExpanded ? <ArrowsIn size={14} /> : <ArrowsOut size={14} />}
                    </button>
                  </div>
                </div>
                <div className="viewer-body">
                  <iframe
                    key={iframeKey}
                    ref={iframeElRef}
                    className="viewer-iframe"
                    title="Generated app preview"
                    src={fullPreviewUrl || undefined}
                    srcDoc={fullPreviewUrl ? undefined : generated.viewerHtml}
                    sandbox={fullPreviewUrl
                      ? undefined
                      : "allow-scripts allow-same-origin allow-forms allow-popups allow-modals"}
                    onError={() => addLog("Preview", "Preview iframe failed to load (network or blocked).")}
                  />
                </div>
              </div>
            ) : (
              <EmptyPane
                emoji="👁️"
                title="No preview yet"
                sub="Convert a page to see it rendered here."
              />
            )}
          </div>

          {/* ── Log pane ── */}
          <div className={`tab-pane${activeTab === "log" ? " active" : ""}`} role="tabpanel">
            {logs.length === 0 ? (
              <EmptyPane
                emptyImage="log"
                title="No logs yet"
                sub="Convert a page to see logs here."
              />
            ) : (
              <div className="log-pane">
                <div className="log-header">
                  <span>{logCount} event{logCount !== 1 ? "s" : ""}</span>
                  {errorCount > 0 && (
                    <span className="log-error-count">{errorCount} error{errorCount !== 1 ? "s" : ""}</span>
                  )}
                  <button className="btn btn-ghost log-clear-btn" onClick={() => setLogs([])}>
                    Clear
                  </button>
                </div>
                <div className="log-list-wrap">
                  {logs.map((entry, i) => (
                    <div key={`${entry.kind}-${i}`} className="log-entry">
                      <span className={`log-kind ${logColor(entry.kind)}`}>{entry.kind}</span>
                      <span className="log-detail">{entry.detail}</span>
                    </div>
                  ))}
                  <div ref={logEndRef} />
                </div>
              </div>
            )}
          </div>

        </section>
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Sub-components
   ════════════════════════════════════════════════════════════════════════════ */

function ToggleRow({ label, checked, onChange }: {
  label: string; checked: boolean; onChange(v: boolean): void;
}) {
  return (
    <label className="toggle-row">
      <input
        type="checkbox" checked={checked}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
      {label}
    </label>
  );
}

function FileTreePane({ files, selectedPath, onSelect }: {
  files: GeneratedFile[];
  selectedPath: string;
  onSelect(p: string): void;
}) {
  if (!files.length) {
    return (
      <EmptyPane
        emoji="📁"
        title="No files generated"
        sub="Convert an HTML file to see the generated project structure."
      />
    );
  }

  const groups = groupByDir(files);
  return (
    <div className="file-tree">
      {[...groups.entries()].map(([dir, dirFiles]) => (
        <div className="tree-section" key={dir}>
          {dir !== "(root)" && (
            <div className="tree-dir-label">
              <FolderOpen size={12} weight="fill" className="tree-dir-icon" />
              {dir}
            </div>
          )}
          {dirFiles.map((f) => {
            const name  = f.path.split("/").at(-1) ?? f.path;
            const rawExt = name.startsWith(".") || !name.includes(".")
              ? name.replace(/^\./, "")
              : name.split(".").at(-1) ?? "";
            const ext = rawExt.slice(0, 4);
            const selected = f.path === selectedPath;
            return (
              <motion.div
                key={f.path}
                className={`tree-row${selected ? " selected" : ""}${f.binary ? " binary" : ""}`}
                onClick={() => !f.binary && onSelect(f.path)}
                initial={{ opacity: 0, x: -4 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.1 }}
                title={f.path}
              >
                <span className={`tree-ext-badge ${extClass(f.path)}`}>{ext}</span>
                <span className="tree-filename">{name}</span>
                <span className="tree-filesize">{fmtBytes(contentBytes(f.content))}</span>
              </motion.div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function EmptyPane({
  emoji = "💯",
  title,
  sub,
  emptyImage,
}: {
  emoji?: string;
  title: string;
  sub: string;
  emptyImage?: "log";
}) {
  return (
    <div className="empty-state">
      {emptyImage === "log" ? (
        <img
          src="/icons/log-panel-icon.png"
          alt=""
          width={48}
          height={48}
          className="log-empty-icon"
          draggable={false}
        />
      ) : (
        <HydrateEmoji emoji={emoji} size={48} />
      )}
      <div className="empty-state-title">{title}</div>
      <div className="empty-state-sub">{sub}</div>
    </div>
  );
}

function HydrateEmoji({ emoji, size }: { emoji: string; size: number }) {
  const src = getFluentEmojiCDN(emoji, { cdn: "unpkg", type: "anim" });
  return (
    <img
      className="fluent-emoji-img"
      src={src} width={size} height={size}
      alt="" loading="lazy" decoding="async"
    />
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   Pure utilities
   ════════════════════════════════════════════════════════════════════════════ */

function toPreviewPayload(f: GeneratedFile) {
  if (typeof f.content === "string")
    return { path: f.path, content: f.content, encoding: "utf8", binary: false };
  return { path: f.path, content: u8ToBase64(f.content), encoding: "base64", binary: true };
}

function u8ToBase64(bytes: Uint8Array) {
  let bin = ""; const cs = 0x8000;
  for (let i = 0; i < bytes.length; i += cs)
    bin += String.fromCharCode(...bytes.subarray(i, i + cs));
  return btoa(bin);
}

function applyAiRenames(project: GeneratedProject, renames: AiRename[]): GeneratedProject {
  const existing = new Set(project.files.map((f) => f.path));
  const movingAway = new Set(renames.map((r) => r.from));
  const targets = new Set<string>();
  // Drop renames that point at a missing file or would overwrite a file that stays put.
  const safe = renames.filter((r) => {
    if (!existing.has(r.from) || targets.has(r.to)) return false;
    if (existing.has(r.to) && !movingAway.has(r.to)) return false;
    targets.add(r.to);
    return true;
  });
  if (!safe.length) return project;

  const pMap = new Map(safe.map((r) => [r.from, r.to]));
  const names = safe.map((r, i) => ({ from: namePart(r.from), to: namePart(r.to), token: `\u0000HYDRATE_RENAME_${i}\u0000` }));
  return {
    ...project,
    files: project.files.map((f) => {
      const np = pMap.get(f.path) ?? f.path;
      if (typeof f.content !== "string") return { ...f, path: np };
      // Two passes through unique tokens so swaps/chains (A→B, B→C) can't cascade.
      let c = f.content;
      for (const n of names)
        c = c.replace(new RegExp(`\\b${n.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g"), n.token);
      for (const n of names) c = c.split(n.token).join(n.to);
      return { ...f, path: np, content: c };
    }),
  };
}

function namePart(p: string) { return (p.split("/").at(-1) ?? "").replace(/\.tsx$/, ""); }
function remapPath(p: string, rs: AiRename[]) { return rs.find((r) => r.from === p)?.to ?? p; }

async function writePath(root: FSDir, path: string, content: string | Uint8Array) {
  const parts = path.split("/");
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const handle = await dir.getFileHandle(parts.at(-1) ?? "file", { create: true });
  const w = await handle.createWritable();
  await w.write(content);
  await w.close();
}

function raf(): Promise<void> { return new Promise((r) => requestAnimationFrame(() => r())); }
