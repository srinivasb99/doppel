import { NextRequest, NextResponse } from "next/server";
import { CaptureError, captureWithSingleFile } from "@/lib/server/singlefile";
import { readJson, rejectCrossSiteRequest } from "@/lib/server/request-guard";

export const runtime = "nodejs";
export const maxDuration = 180;

export async function POST(request: NextRequest) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;

  const body = await readJson<{ url?: string }>(request);
  try {
    const result = await captureWithSingleFile(body?.url || "", {
      projectRoot: /* turbopackIgnore: true */ process.cwd(),
    });
    return NextResponse.json(result);
  } catch (error) {
    const status = error instanceof CaptureError ? error.status : 502;
    return NextResponse.json({ error: error instanceof Error ? error.message : "Capture failed." }, { status });
  }
}
