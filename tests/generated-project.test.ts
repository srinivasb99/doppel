import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeProjectFiles } from "@/lib/server/files";
import { convert, fixture, root } from "./helpers";

// Generated projects are written inside the repo so `next`/`react` types resolve
// from Hydrate's own node_modules without a per-project install.
const outRoot = join(root, ".hydrate-test-out");
const tsc = join(root, "node_modules", ".bin", "tsc");

function typecheck(dir: string): string {
  try {
    execFileSync(tsc, ["--noEmit", "-p", join(dir, "tsconfig.json")], { encoding: "utf8", stdio: "pipe" });
    return "";
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    return `${e.stdout || ""}${e.stderr || ""}`.trim();
  }
}

afterAll(() => rmSync(outRoot, { recursive: true, force: true }));

describe("generated projects type-check", () => {
  const cases: { name: string; html: () => string; options?: Record<string, unknown> }[] = [
    { name: "kitchen-sink", html: () => fixture("kitchen-sink.html") },
    { name: "kitchen-sink-nosplit", html: () => fixture("kitchen-sink.html"), options: { splitComponents: false, removeScripts: true } },
    { name: "kitchen-sink-base", html: () => fixture("kitchen-sink.html"), options: { baseUrl: "https://acme.test/" } },
  ];

  // Real SingleFile captures, when present locally.
  const capturesDir = join(root, "out", "aside-captures");
  if (existsSync(capturesDir)) {
    for (const entry of readdirSync(capturesDir).filter((f) => f.endsWith(".html")).slice(0, 4)) {
      cases.push({ name: `capture-${entry.replace(/\.html$/, "")}`, html: () => readFileSync(join(capturesDir, entry), "utf8") });
    }
  }

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const project = await convert(testCase.html(), { projectName: testCase.name, ...testCase.options });
      const dir = join(outRoot, testCase.name);
      rmSync(dir, { recursive: true, force: true });
      await writeProjectFiles(dir, project.files);
      expect(typecheck(dir)).toBe("");
    });
  }
});
