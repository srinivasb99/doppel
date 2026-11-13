// The page Doppel shows the user while it signs in to a site: a tiny localhost-only web app that asks for the
// username, password and two-factor code, and reports progress. Answers go straight from this page to the login
// driver in this process — never to the agent, never to disk (unless the user ticks "remember", which uses the
// macOS Keychain).
import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let ICON = "";
try {
  ICON = `data:image/svg+xml;base64,${readFileSync(path.join(ROOT, "assets", "brand", "doppel-icon.svg")).toString("base64")}`;
} catch {
  /* page works without the icon */
}
/** The page itself lives next to this file (login-page.html) so it can be edited and previewed as plain HTML. */
const PAGE = () => readFileSync(path.join(ROOT, "capture", "login-page.html"), "utf8").replaceAll("__ICON__", ICON);

/**
 * Starts the prompt server. `show(state)` changes what the page displays; `take()` returns the user's latest
 * answer (or null) and clears it. Phases: credentials, code, working, approve, captcha, manual, done, failed.
 */
export async function startPrompt({ site, canRemember = false }) {
  const token = randomBytes(18).toString("base64url");
  // A short code shown on the page and reported to the agent, so the user can tell this page is the one they asked for.
  const code = Array.from(randomBytes(4), (b) => "ACDEFGHJKLMNPQRTUVWXY34679"[b % 26]).join("");
  let state = { phase: "working", site, code, message: "Opening the sign-in page…", canRemember, seq: 0 };
  let answer = null;
  const waiters = new Set();

  const server = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const send = (code, type, body) => {
      res.writeHead(code, {
        "content-type": type,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: https:; connect-src 'self'; form-action 'none'; base-uri 'none'",
      });
      res.end(body);
    };
    const [, tok, route = ""] = (req.url ?? "").split("?")[0].split("/");
    if (tok !== token) return send(404, "text/plain", "Not found");
    if (req.method === "GET" && route === "") return send(200, "text/html; charset=utf-8", PAGE());
    if (req.method === "GET" && route === "state") return send(200, "application/json", JSON.stringify(state));
    if (req.method === "POST" && route === "answer") {
      if (req.headers.origin !== origin || !/json/.test(req.headers["content-type"] ?? "")) return send(403, "text/plain", "Forbidden");
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 20_000) req.destroy();
      });
      req.on("end", () => {
        try {
          answer = JSON.parse(body);
          if (["credentials", "code"].includes(answer?.type)) state = { ...state, phase: "working", message: "Signing in…", error: null, seq: state.seq + 1 };
          for (const w of waiters) w();
          send(200, "application/json", '{"ok":true}');
        } catch {
          send(400, "text/plain", "Bad request");
        }
      });
      return;
    }
    send(404, "text/plain", "Not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/${token}/`;

  return {
    url,
    code,
    get phase() {
      return state.phase;
    },
    /** With a `phase`, replaces what the page shows; without one, merges (e.g. a favicon). */
    show(next) {
      const merged = "phase" in next ? { ...pick(state), error: null, hint: null, fields: null, message: "", ...next } : { ...state, ...next };
      const changed = Object.keys({ ...state, ...merged }).some((k) => k !== "seq" && JSON.stringify(state[k]) !== JSON.stringify(merged[k]));
      if (changed) state = { ...merged, seq: state.seq + 1 };
    },
    /** Adds a line to the activity log the page shows ("Typed the username", …). */
    log(text) {
      const log = [...(state.log ?? []), { t: Date.now(), text }].slice(-40);
      state = { ...state, log, seq: state.seq + 1 };
    },
    take() {
      const a = answer;
      answer = null;
      return a;
    },
    /** Resolves when an answer arrives or after `ms`. */
    wait(ms) {
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(t);
          waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, ms);
        waiters.add(done);
      });
    },
    close() {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

const pick = (s) => ({ site: s.site, code: s.code, canRemember: s.canRemember, favicon: s.favicon, target: s.target, log: s.log, account: s.account });
