// Doppel's login vault: per-site credentials in the macOS Keychain, TOTP codes for two-factor, and a small
// registry of which sites Doppel's own browser is signed in to. Secrets never leave this machine and are never
// returned to the agent: tools only ever see "remembered: true" and a masked account name.
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { SLIM_ROOT, siteKey } from "./profile.mjs";

const run = promisify(execFile);
const SERVICE = "Doppel login";
const REGISTRY = path.join(SLIM_ROOT, "sites.json");

export const keychainAvailable = () => process.platform === "darwin" && existsSync("/usr/bin/security");

/** Quote a value for `security -i`'s command line (it splits on whitespace and honours double quotes). */
const q = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Runs `security -i` with the command on stdin, so secrets never appear in the process list. */
function securityInteractive(command) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 && !/error/i.test(err) ? resolve() : reject(new Error(err.trim() || `security exited ${code}`))));
    child.stdin.end(`${command}\n`);
  });
}

/** Saved login for a site: { username, password, totp? } or null. */
export async function getCredentials(site) {
  if (!keychainAvailable()) return null;
  try {
    const { stdout } = await run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", siteKey(site), "-w"]);
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}

export async function saveCredentials(site, creds) {
  if (!keychainAvailable()) throw new Error("Remembering logins needs the macOS Keychain.");
  const value = JSON.stringify({ username: creds.username ?? "", password: creds.password ?? "", ...(creds.totp ? { totp: creds.totp } : {}) });
  await securityInteractive(`add-generic-password -U -s ${q(SERVICE)} -a ${q(siteKey(site))} -l ${q(`Doppel: ${siteKey(site)}`)} -w ${q(value)}`);
}

export async function deleteCredentials(site) {
  if (!keychainAvailable()) return false;
  try {
    await run("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", siteKey(site)]);
    return true;
  } catch {
    return false;
  }
}

/* ── TOTP (RFC 6238) ─────────────────────────────────────────────────────── */

function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Parses a setup key ("JBSW Y3DP …") or an otpauth:// URI into TOTP parameters. Throws on junk. */
export function parseTotp(input) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("Empty authenticator key");
  if (/^otpauth:\/\//i.test(raw)) {
    const u = new URL(raw);
    const secret = u.searchParams.get("secret");
    if (!secret) throw new Error("The otpauth link has no secret");
    return {
      secret: secret.replace(/\s+/g, ""),
      digits: Number(u.searchParams.get("digits") ?? 6),
      period: Number(u.searchParams.get("period") ?? 30),
      algorithm: (u.searchParams.get("algorithm") ?? "SHA1").toUpperCase(),
    };
  }
  const secret = raw.replace(/\s+/g, "");
  if (!/^[A-Z2-7=]+$/i.test(secret) || base32Decode(secret).length < 10) throw new Error("That doesn't look like an authenticator setup key (base32).");
  return { secret, digits: 6, period: 30, algorithm: "SHA1" };
}

/** The current code for a TOTP config (or raw key / otpauth URI). */
export function totpCode(config, now = Date.now()) {
  const c = typeof config === "string" ? parseTotp(config) : config;
  const counter = Math.floor(now / 1000 / c.period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(c.algorithm.replace("SHA", "sha"), base32Decode(c.secret)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const bin = ((hmac[offset] & 127) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 10 ** c.digits).padStart(c.digits, "0");
}

/** Seconds until the current TOTP code rolls over. */
export const totpSecondsLeft = (config, now = Date.now()) => {
  const c = typeof config === "string" ? parseTotp(config) : config;
  return c.period - (Math.floor(now / 1000) % c.period);
};

/* ── registry of signed-in sites (no secrets) ────────────────────────────── */

export const maskAccount = (u) => {
  if (!u) return null;
  const [name, domain] = String(u).split("@");
  const m = name.length <= 2 ? `${name[0] ?? ""}•` : `${name[0]}${"•".repeat(Math.min(6, name.length - 2))}${name.at(-1)}`;
  return domain ? `${m}@${domain}` : m;
};

export async function readRegistry() {
  try {
    return JSON.parse(await readFile(REGISTRY, "utf8"));
  } catch {
    return {};
  }
}

export async function updateRegistry(site, patch) {
  const all = await readRegistry();
  const key = siteKey(site);
  if (patch === null) delete all[key];
  else all[key] = { ...(all[key] ?? {}), ...patch, site: key };
  await mkdir(SLIM_ROOT, { recursive: true });
  await writeFile(REGISTRY, JSON.stringify(all, null, 2));
  return all[key] ?? null;
}
