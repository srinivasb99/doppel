// Browser profiles for capture sessions. Two sources of logins:
//  - "brave": a slim, throwaway copy of the user's own Brave profile (their everyday logins). The real profile is only read.
//  - "doppel": Doppel's own browser, one persistent profile per site, signed in through doppel_login.
// Each session runs on a fresh copy, so parallel captures never share a profile lock. Copies live outside the repo.
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const BRAVE_APP = process.env.DOPPEL_BRAVE_APP ?? process.env.CAPTURE_BRAVE_APP ?? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
export const BRAVE_DATA = process.env.DOPPEL_BRAVE_DATA ?? process.env.CAPTURE_BRAVE_DATA ?? path.join(homedir(), "Library/Application Support/BraveSoftware/Brave-Browser");
export const BRAVE_PROFILE = process.env.DOPPEL_BRAVE_PROFILE ?? process.env.CAPTURE_BRAVE_PROFILE ?? "Default";
export const SLIM_ROOT = process.env.DOPPEL_PROFILE_DIR ?? process.env.CAPTURE_PROFILE_DIR ?? path.join(homedir(), ".doppel");

/** Files and folders copied from the profile: cookies, site settings and local storage. */
const PROFILE_ENTRIES = ["Cookies", "Cookies-journal", "Preferences", "Secure Preferences", "Local Storage"];

/** IndexedDB folders are named like `https_www.turbo.ai_0.indexeddb.leveldb`; copy only the sites being captured. */
const indexedDbFor = (name, hosts) => hosts.some((h) => name.includes(`_${h}_`) || name.includes(`_${h.replace(/^www\./, "")}_`) || name.includes(`.${h.replace(/^www\./, "")}_`));

/**
 * Rebuilds the slim copy from the live profile and returns its path (a Chromium user-data dir).
 * Each session gets its own copy, so parallel captures never share a profile lock.
 */
export async function freshProfile(hosts, sessionId) {
  if (!existsSync(BRAVE_APP)) throw new Error(`Brave not found at ${BRAVE_APP} (set DOPPEL_BRAVE_APP).`);
  const source = path.join(BRAVE_DATA, BRAVE_PROFILE);
  if (!existsSync(source)) throw new Error(`Brave profile not found at ${source} (set DOPPEL_BRAVE_DATA / DOPPEL_BRAVE_PROFILE).`);

  const dir = path.join(SLIM_ROOT, "sessions", sessionId);
  await rm(dir, { recursive: true, force: true });
  const target = path.join(dir, "Default");
  await mkdir(target, { recursive: true });

  // Local State carries the cookie-encryption metadata.
  await cp(path.join(BRAVE_DATA, "Local State"), path.join(dir, "Local State")).catch(() => {});
  for (const entry of PROFILE_ENTRIES) {
    const from = path.join(source, entry);
    if (existsSync(from)) await cp(from, path.join(target, entry), { recursive: true, force: true }).catch(() => {});
  }
  const idb = path.join(source, "IndexedDB");
  if (existsSync(idb) && hosts.length) {
    for (const name of await readdir(idb)) {
      if (indexedDbFor(name, hosts)) await cp(path.join(idb, name), path.join(target, "IndexedDB", name), { recursive: true, force: true }).catch(() => {});
    }
  }
  // Locks copied mid-write would make the browser refuse the profile.
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) await rm(path.join(dir, lock), { force: true });
  return dir;
}

/** Folders that are only caches; never worth copying into a session. */
const CACHE_DIRS = new Set(["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "CacheStorage", "Crashpad", "component_crx_cache", "optimization_guide_model_store", "BrowserMetrics"]);

/** Doppel's own per-site browser profiles (persistent; written by doppel_login). */
export const SITE_PROFILES = path.join(SLIM_ROOT, "profiles");

const MULTI_PART_TLDS = /\.(co|com|net|org|gov|edu|ac|ne|or)\.[a-z]{2}$/i;
/** The site a host belongs to (app.example.co.uk → example.co.uk), so one login covers its subdomains. */
export function siteKey(hostOrUrl) {
  let host = hostOrUrl;
  try {
    host = new URL(hostOrUrl).hostname;
  } catch {
    /* already a host */
  }
  host = host.toLowerCase().replace(/^www\./, "");
  if (/^[\d.]+$/.test(host) || host === "localhost") return host;
  const parts = host.split(".");
  return parts.slice(MULTI_PART_TLDS.test(host) ? -3 : -2).join(".");
}

export const siteProfileDir = (site) => path.join(SITE_PROFILES, siteKey(site));
/** True once doppel_login has saved a signed-in profile for this site. */
export const hasSiteProfile = (site) => existsSync(path.join(siteProfileDir(site), "doppel-site.json"));

/** Copies a Doppel site profile into a throwaway session profile and returns its path. */
export async function sessionFromSite(site, sessionId) {
  const source = siteProfileDir(site);
  const dir = path.join(SLIM_ROOT, "sessions", sessionId);
  await rm(dir, { recursive: true, force: true });
  await cp(source, dir, {
    recursive: true,
    force: true,
    filter: (from) => !CACHE_DIRS.has(path.basename(from)) && !/^Singleton/.test(path.basename(from)),
  });
  return dir;
}

/** A brand-new empty profile (no logins at all). */
export async function emptyProfile(sessionId) {
  const dir = path.join(SLIM_ROOT, "sessions", sessionId);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Brave if installed, else Chrome / Chromium / Edge. Override with DOPPEL_BRAVE_APP or DOPPEL_CHROME. */
export function browserExecutable() {
  const candidates = [
    process.env.DOPPEL_CHROME,
    BRAVE_APP,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/brave-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error("No Chromium-based browser found. Install Brave or Chrome, or set DOPPEL_CHROME.");
  return found;
}

export async function dropProfile(dir) {
  await rm(dir, { recursive: true, force: true });
}

export async function profileInfo() {
  const source = path.join(BRAVE_DATA, BRAVE_PROFILE);
  const cookies = path.join(source, "Cookies");
  return {
    brave: BRAVE_APP,
    profile: source,
    cookiesUpdated: existsSync(cookies) ? (await stat(cookies)).mtime.toISOString() : null,
    copies: SLIM_ROOT,
  };
}
