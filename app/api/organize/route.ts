import { NextRequest, NextResponse } from "next/server";
import type { AiRename } from "@/lib/types";
import { readJson, rejectCrossSiteRequest } from "@/lib/server/request-guard";

export const runtime = "nodejs";

type OrganizeRequest = {
  files?: Array<{
    path?: string;
    content?: string;
  }>;
  currentProjectName?: string;
};

type DeepSeekResponse = {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
};

export async function POST(request: NextRequest) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;

  const apiKey = process.env.DEEPSEEK_API_KEY;

  if (!apiKey) {
    return NextResponse.json(
      {
        error: "Missing DEEPSEEK_API_KEY. Add it to .env.local and restart the dev server.",
      },
      { status: 400 },
    );
  }

  const body = await readJson<OrganizeRequest>(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  const files = (Array.isArray(body.files) ? body.files : [])
    .filter((file) => typeof file.path === "string" && file.path.startsWith("components/generated/"))
    .slice(0, 80)
    .map((file) => ({
      path: file.path,
      content: (file.content || "").slice(0, 1800),
    }));

  if (files.length === 0) {
    return NextResponse.json({ renames: [] satisfies AiRename[], projectName: null });
  }

  const currentProjectName = typeof body.currentProjectName === "string" ? body.currentProjectName : "";

  let response: Response;
  try {
    response = await fetch("https://api.deepseek.com/chat/completions", {
    signal: AbortSignal.timeout(60_000),
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "deepseek-v4-flash",
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You rename generated React component files into clean, semantic PascalCase names AND propose a short, kebab-case project name that reflects what this app actually is. Return only strict JSON.",
        },
        {
          role: "user",
          content: JSON.stringify({
            task:
              "Create a rename plan for these generated TSX component files. Keep paths under components/generated, keep .tsx, avoid duplicates, avoid generic names like Section1 when a semantic name is possible. Do not rename app/page.tsx. Also propose a project name in kebab-case (2-4 words, lowercase, hyphens, no leading/trailing hyphens) that describes the overall page (e.g. 'acme-landing-page', 'docs-portal', 'pricing-site'). If you cannot improve on the current name, return it unchanged.",
            currentProjectName,
            responseShape: {
              projectName: "acme-landing-page",
              renames: [
                {
                  from: "components/generated/HydratePart001.tsx",
                  to: "components/generated/HeroSection.tsx",
                },
              ],
            },
            files,
          }),
        },
      ],
      temperature: 0.1,
      max_tokens: 2400,
    }),
  });
  } catch (error) {
    return NextResponse.json(
      { error: `AI request failed: ${error instanceof Error ? error.message : "network error"}` },
      { status: 502 },
    );
  }

  if (!response.ok) {
    const detail = await response.text();
    return NextResponse.json(
      { error: `AI request failed (${response.status}): ${detail.slice(0, 500)}` },
      { status: 502 },
    );
  }

  const payload = (await response.json()) as DeepSeekResponse;
  const content = payload.choices?.[0]?.message?.content || "{}";
  const parsed = parseJsonObject(content);
  const renames = sanitizeRenames(parsed.renames);
  const projectName = sanitizeProjectName(parsed.projectName);

  return NextResponse.json({ renames, projectName });
}

function parseJsonObject(content: string): { renames?: unknown; projectName?: unknown } {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed) as { renames?: unknown; projectName?: unknown };
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return {};
    try {
      return JSON.parse(match[0]) as { renames?: unknown; projectName?: unknown };
    } catch {
      return {};
    }
  }
}

function sanitizeProjectName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (cleaned.length < 2 || cleaned.length > 64) return null;
  return cleaned;
}

function sanitizeRenames(value: unknown): AiRename[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  const seenFrom = new Set<string>();
  const renames: AiRename[] = [];

  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const from = "from" in item ? item.from : undefined;
    const to = "to" in item ? item.to : undefined;
    if (typeof from !== "string" || typeof to !== "string") continue;
    if (!isGeneratedComponentPath(from) || !isGeneratedComponentPath(to)) continue;
    if (from === to || seen.has(to) || seenFrom.has(from)) continue;
    seen.add(to);
    seenFrom.add(from);
    renames.push({ from, to });
  }

  return renames;
}

function isGeneratedComponentPath(path: string): boolean {
  if (!path.startsWith("components/generated/")) return false;
  if (!path.endsWith(".tsx")) return false;
  if (path.includes("..") || path.includes("\\") || path.includes("//")) return false;

  const fileName = path.split("/").at(-1) || "";
  return /^[A-Z][A-Za-z0-9]*\.tsx$/.test(fileName);
}
