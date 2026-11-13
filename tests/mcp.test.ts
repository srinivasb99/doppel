import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { root } from "./helpers";

let client: Client;
const work = mkdtempSync(join(tmpdir(), "hydrate-mcp-test-"));
const fixturePath = join(root, "tests", "fixtures", "kitchen-sink.html");

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };
async function call(name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as TextResult;
  const text = result.content[0]?.text || "";
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // plain-text result
  }
  return { result, text, json };
}

beforeAll(async () => {
  client = new Client({ name: "hydrate-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [join(root, "bin", "hydrate-mcp.mjs")], cwd: work, stderr: "ignore" }),
  );
});

afterAll(async () => {
  await client?.close();
  rmSync(work, { recursive: true, force: true });
});

describe("hydrate MCP server", () => {
  it("lists its tools and prompt", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "doppel_capture_flow",
      "doppel_capture_page",
      "doppel_clone",
      "doppel_compare",
      "doppel_grab_assets",
      "doppel_login",
      "doppel_login_status",
      "doppel_logins",
      "doppel_pass_check",
      "doppel_record_motion",
      "hydrate_capture_url",
      "hydrate_convert_html",
      "hydrate_html_to_jsx",
      "hydrate_inspect_html",
      "hydrate_read_report",
      "hydrate_verify_project",
    ]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("convert-html-to-nextjs");
    expect(client.getInstructions()).toContain("hydrate_verify_project");
    expect(client.getInstructions()).toContain("NEVER ask the user to paste a password");
    expect(client.getServerVersion()?.icons?.length).toBeGreaterThan(0);
  });

  it("inspects a file", async () => {
    const { json } = await call("hydrate_inspect_html", { path: fixturePath });
    expect(json.title).toBe("Acme — Ship faster");
    expect(json.scripts.jsonLd).toBe(1);
    expect(json.inlineEventHandlers.onclick).toBe(2);
    expect(json.relativeResourceUrls).toContain("img/hero.png");
    expect(json.topLevelSections.length).toBe(5);
  });

  it("converts a snippet to a component", async () => {
    const { json } = await call("hydrate_html_to_jsx", { html: '<div class="card"><h3>Hi</h3><p>Text <b>bold</b></p></div>', componentName: "Card" });
    expect(json.tsx).toContain("export function Card()");
    expect(json.tsx).toContain('className={"card"}');
    expect(json.tsx).toContain('Text{" "}');
  });

  it("dry-runs a conversion without writing", async () => {
    const { json } = await call("hydrate_convert_html", { html: "<main><h1>Hi</h1><p>there</p></main>" });
    expect(json.dryRun).toBe(true);
    expect(json.files.some((f: { path: string }) => f.path === "app/page.tsx")).toBe(true);
  });

  it("writes a project, refuses to clobber it, and reads the report", async () => {
    const outputDir = join(work, "site");
    const first = await call("hydrate_convert_html", { path: fixturePath, outputDir, baseUrl: "https://acme.test/" });
    expect(first.result.isError).toBeFalsy();
    expect(first.json.components).toEqual(["SiteHeader", "Hero", "FeaturesSection", "ContactForm", "SiteFooter"]);
    expect(existsSync(join(outputDir, "app", "layout.tsx"))).toBe(true);
    expect(readFileSync(join(outputDir, "package.json"), "utf8")).toContain('"name": "kitchen-sink"');

    const second = await call("hydrate_convert_html", { path: fixturePath, outputDir });
    expect(second.result.isError).toBe(true);
    expect(second.text).toMatch(/not empty/);

    const report = await call("hydrate_read_report", { projectDir: outputDir });
    expect(report.text).toContain("## Needs review");
  });

  it("rejects ambiguous sources and bad paths", async () => {
    expect((await call("hydrate_convert_html", { html: "<p/>", path: fixturePath })).result.isError).toBe(true);
    expect((await call("hydrate_inspect_html", { path: join(work, "missing.html") })).text).toMatch(/No such file/);
    expect((await call("hydrate_verify_project", { projectDir: work })).text).toMatch(/No package.json/);
  });
});
