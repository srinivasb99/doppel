// A slim, throwaway copy of the user's Brave profile: just enough for sites to see the user as logged in.
// The real profile is only ever read. The copy lives outside the repo (it holds session cookies).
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
