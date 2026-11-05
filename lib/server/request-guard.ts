import { NextResponse, type NextRequest } from "next/server";

/**
 * The local API spawns npm, Chrome and dev servers. Without this check any web
 * page the user visits could POST a text/plain "JSON" body to localhost:3000 and
 * get `npm install` run on an attacker-controlled package.json.
 *
 * Returns a response to send back when the request must be rejected.
 */
export function rejectCrossSiteRequest(request: NextRequest): NextResponse | null {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return NextResponse.json({ error: "Cross-site requests are not allowed." }, { status: 403 });
  }

  const origin = request.headers.get("origin");
  if (origin) {
    const host = request.headers.get("host");
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      // fall through to rejection
    }
    if (!host || originHost !== host) {
      return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
    }
  }

  if (request.method === "POST") {
    const type = request.headers.get("content-type") || "";
    if (!type.toLowerCase().startsWith("application/json")) {
      return NextResponse.json({ error: "Expected an application/json body." }, { status: 415 });
    }
  }

  return null;
}

export async function readJson<T>(request: NextRequest): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}
