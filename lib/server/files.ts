import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { GeneratedFile } from "../types";

/**
 * Resolve `path` inside `root`, refusing anything that would escape it
 * (absolute paths, drive letters, `..` segments, NUL bytes).
 */
export function safeJoin(root: string, path: string): string {
  if (!path || path.includes("\0")) throw new Error(`Unsafe path: ${JSON.stringify(path)}`);
  if (isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.startsWith("\\")) {
    throw new Error(`Unsafe path (absolute): ${path}`);
  }
  const base = resolve(root);
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
    throw new Error(`Unsafe path (escapes project): ${path}`);
  }
  return target;
}

export type WireFile = {
  path: string;
  content: string;
  binary?: boolean;
  encoding?: "base64" | "utf8";
};

/** Decode the JSON-safe file shape the web UI posts (binary files as base64). */
export function fromWireFile(file: WireFile): GeneratedFile {
  if (typeof file?.path !== "string" || typeof file?.content !== "string") {
    throw new Error("Each file needs a string path and content.");
  }
  const binary = file.binary || file.encoding === "base64";
  return binary
    ? { path: file.path, content: new Uint8Array(Buffer.from(file.content, "base64")), binary: true }
    : { path: file.path, content: file.content };
}

export async function writeProjectFiles(root: string, files: GeneratedFile[]): Promise<number> {
  let bytes = 0;
  for (const file of files) {
    const target = safeJoin(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    const data = typeof file.content === "string" ? file.content : Buffer.from(file.content);
    bytes += typeof data === "string" ? Buffer.byteLength(data) : data.length;
    await writeFile(target, data);
  }
  return bytes;
}

export async function isEmptyDir(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir);
    return entries.filter((e) => e !== ".DS_Store").length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}
