import { NextRequest, NextResponse } from "next/server";
import { getActivePreviewState } from "@/lib/preview-state";
import { fromWireFile, writeProjectFiles, type WireFile } from "@/lib/server/files";
import { readJson, rejectCrossSiteRequest } from "@/lib/server/request-guard";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;

  const active = getActivePreviewState();
  if (!active) {
    return NextResponse.json({ error: "No active preview to sync. Start the live preview first." }, { status: 409 });
  }

  const body = await readJson<{ files?: WireFile[] }>(request);
  const wireFiles = Array.isArray(body?.files) ? body.files : [];
  if (wireFiles.length === 0) {
    return NextResponse.json({ error: "No files supplied." }, { status: 400 });
  }

  try {
    await writeProjectFiles(active.cwd, wireFiles.map(fromWireFile));
    return NextResponse.json({ synced: wireFiles.length, cwd: active.cwd, url: `http://127.0.0.1:${active.port}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sync failed.";
    return NextResponse.json({ error: message }, { status: message.startsWith("Unsafe path") ? 400 : 500 });
  }
}
