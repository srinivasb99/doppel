import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateNextApp, htmlToJsxComponent } from "@/lib/converter";
import { parseHtmlWithJsdom } from "@/lib/node-dom";
import type { ConversionOptions, GeneratedProject } from "@/lib/types";

export const env = { parseHtml: parseHtmlWithJsdom };
export const root = join(__dirname, "..");
export const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

export function convert(html: string, options: Partial<ConversionOptions> = {}): Promise<GeneratedProject> {
  return generateNextApp(html, { projectName: "test-app", ...options }, undefined, env);
}

export function file(project: GeneratedProject, path: string): string {
  const found = project.files.find((f) => f.path === path);
  if (!found) throw new Error(`Missing ${path}. Files: ${project.files.map((f) => f.path).join(", ")}`);
  return typeof found.content === "string" ? found.content : new TextDecoder().decode(found.content);
}

/** Convert a snippet and return just the JSX body. */
export function jsx(html: string): string {
  return htmlToJsxComponent(html, { componentName: "T" }, env).tsx;
}
