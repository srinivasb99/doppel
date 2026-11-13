/**
 * Streamed video, rebuilt as plain files.
 *
 * Players such as hls.js feed a <video> through MediaSource, so the element's src is a `blob:` URL that can't be read
 * back and the snapshot ends up with an empty <video>. Doppel kept every HLS playlist and segment the page loaded
 * (session.assets, kinds "stream" and "segment"); here each playlist becomes one MP4, losslessly: the segments are
 * joined (fetched through the browser context, so streams behind a login work) and ffmpeg copies them into an MP4
 * container. Each file is matched to its <video> by duration.
 *
 * Anything that isn't plain HLS (DASH, encrypted HLS, a custom MediaSource feed) is recorded straight off the element
 * instead: one full play-through through captureStream + MediaRecorder.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const FFMPEG = () => process.env.DOPPEL_FFMPEG ?? "ffmpeg";
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { maxBuffer: 1 << 26 }, (err, _o, stderr) => (err ? reject(new Error(String(stderr || err.message).slice(0, 400))) : resolve())));

/** Parses an HLS playlist: variants (master playlist) or segments with durations (media playlist). */
export function parseM3u8(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const abs = (u) => new URL(u, base).href;
  const variants = [];
  const segments = [];
  let init = null;
  let encrypted = false;
  let pendingBw = null;
  let pendingDur = null;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF")) pendingBw = Number(line.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0);
    else if (line.startsWith("#EXTINF")) pendingDur = Number.parseFloat(line.slice(8));
    else if (line.startsWith("#EXT-X-MAP")) {
      const uri = line.match(/URI="([^"]+)"/)?.[1];
      if (uri) init = abs(uri);
    } else if (line.startsWith("#EXT-X-KEY") && !/METHOD=NONE/.test(line)) encrypted = true;
    else if (!line.startsWith("#")) {
      if (pendingBw !== null) variants.push({ url: abs(line), bandwidth: pendingBw });
      else if (pendingDur !== null) segments.push({ url: abs(line), duration: pendingDur });
      pendingBw = pendingDur = null;
    }
  }
  return { variants, segments, init, encrypted, duration: segments.reduce((a, s) => a + s.duration, 0) };
}

/**
 * Rebuilds every HLS stream the page loaded and finds the <video> each one plays in.
 * Returns Map(doppelId -> { type, body, source }) for videos whose src is a blob: URL.
 */
export async function rebuildStreams(session, { log = () => {} } = {}) {
  const { page, context } = session;
  const videos = await page
    .evaluate(() =>
      [...document.querySelectorAll("video")]
        .filter((v) => (v.currentSrc || "").startsWith("blob:") && !/^(https?|data):/.test(v.getAttribute("src") || ""))
        .map((v) => ({ id: v.getAttribute("data-doppel-id"), duration: Number.isFinite(v.duration) ? v.duration : null })),
    )
    .catch(() => []);
  const out = new Map();
  if (!videos.length) return out;

  const get = async (url) => {
    const hit = session.assets.get(url);
    if (hit) return hit.body;
    const res = await context.request.get(url, { timeout: 30_000, failOnStatusCode: false, headers: { referer: page.url() } });
    if (!res.ok()) throw new Error(`${res.status()} for ${url}`);
    return res.body();
  };

  // Media playlists (a master playlist resolves to its best variant).
  const streams = [];
  const seen = new Set();
  for (const a of session.assets.values()) {
    if (a.kind !== "stream") continue;
    try {
      let url = a.url;
      let pl = parseM3u8(a.body.toString("utf8"), url);
      if (pl.variants.length) {
        url = pl.variants.sort((x, y) => y.bandwidth - x.bandwidth)[0].url;
        pl = parseM3u8((await get(url)).toString("utf8"), url);
      }
      if (seen.has(url) || !pl.segments.length || pl.encrypted) continue;
      seen.add(url);
      streams.push({ url, pl });
    } catch {
      /* a playlist we can't read: the element fallback below still covers its video */
    }
  }

  // Match by duration, closest first, one stream per video.
  const pairs = [];
  for (const v of videos) for (const s of streams) if (v.duration) pairs.push({ v, s, d: Math.abs(v.duration - s.pl.duration) });
  pairs.sort((a, b) => a.d - b.d);
  const usedV = new Set();
  const usedS = new Set();
  for (const { v, s, d } of pairs) {
    if (usedV.has(v.id) || usedS.has(s.url) || d > Math.max(0.6, v.duration * 0.05)) continue;
    usedV.add(v.id);
    usedS.add(s.url);
    const tmp = await mkdtemp(path.join(tmpdir(), "doppel-hls-"));
    try {
      const parts = [];
      if (s.pl.init) parts.push(await get(s.pl.init));
      for (const seg of s.pl.segments) parts.push(await get(seg.url));
      const fmp4 = Boolean(s.pl.init);
      const joined = path.join(tmp, fmp4 ? "joined.mp4" : "joined.ts");
      await writeFile(joined, Buffer.concat(parts));
      const mp4 = path.join(tmp, "out.mp4");
      await run(FFMPEG(), ["-y", "-v", "error", "-i", joined, "-map", "0:v?", "-map", "0:a?", "-c", "copy", ...(fmp4 ? [] : ["-bsf:a", "aac_adtstoasc"]), "-movflags", "+faststart", mp4]);
      out.set(v.id, { type: "video/mp4", body: await readFile(mp4), source: s.url });
      log(`rebuilt streamed video ${v.id} from ${s.url.split("?")[0].split("/").pop()} (${s.pl.duration.toFixed(1)}s, ${s.pl.segments.length} segments)`);
    } catch (e) {
      usedV.delete(v.id);
      log(`couldn't rebuild ${s.url.split("?")[0].split("/").pop()}: ${e?.message ?? e}`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // Fallback: record what the element plays, once through.
  const rest = videos.filter((v) => !out.has(v.id) && v.id);
  if (rest.length) {
    const recorded = await page
      .evaluate(async (ids) => {
        const toData = (blob) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(null); fr.readAsDataURL(blob); });
        const one = async (id) => {
          const v = document.querySelector(`video[data-doppel-id="${id}"]`);
          if (!v || typeof v.captureStream !== "function" || typeof MediaRecorder === "undefined") return null;
          const secs = Math.min(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 10, 30);
          const wasPaused = v.paused;
          const at = v.currentTime;
          const type = ["video/webm;codecs=vp9", "video/webm"].find((t) => MediaRecorder.isTypeSupported(t));
          if (!type) return null;
          v.muted = true;
          v.currentTime = 0;
          await v.play().catch(() => {});
          const rec = new MediaRecorder(v.captureStream(), { mimeType: type, videoBitsPerSecond: 12_000_000 });
          const chunks = [];
          rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
          const done = new Promise((r) => (rec.onstop = r));
          rec.start(250);
          await new Promise((r) => setTimeout(r, secs * 1000));
          rec.stop();
          await done;
          v.currentTime = at;
          if (wasPaused) v.pause();
          return { id, data: await toData(new Blob(chunks, { type: "video/webm" })), secs };
        };
        return (await Promise.all(ids.map(one))).filter(Boolean);
      }, rest.map((v) => v.id))
      .catch(() => []);
    for (const r of recorded) {
      if (!r.data) continue;
      out.set(r.id, { type: "video/webm", body: Buffer.from(r.data.split(",")[1], "base64"), source: "recorded from the element" });
      log(`recorded streamed video ${r.id} from the element (${r.secs.toFixed(1)}s)`);
    }
  }
  return out;
}
