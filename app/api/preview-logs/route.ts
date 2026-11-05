import { NextRequest, NextResponse } from "next/server";
import { previewLogsSince } from "@/lib/preview-state";
import { rejectCrossSiteRequest } from "@/lib/server/request-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const rejected = rejectCrossSiteRequest(request);
  if (rejected) return rejected;

  const afterSeq = Number.parseInt(request.nextUrl.searchParams.get("after") || "0", 10);
  return NextResponse.json({ lines: previewLogsSince(Number.isFinite(afterSeq) ? afterSeq : 0) });
}
