// Turns a raw session recording into something useful: an MP4 of the moment that matters, cropped to a region if asked,
// plus individual frames and a contact sheet of them.
import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const FFMPEG = process.env.DOPPEL_FFMPEG ?? process.env.CAPTURE_FFMPEG ?? "ffmpeg";

const even = (n) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * @param raw     the session's .webm
 * @param from    seconds into the recording to start at
 * @param to      seconds to stop at (null = end)
 * @param region  { x, y, width, height } in CSS pixels (video pixels match the viewport), or null
 */
export async function processVideo({ raw, outDir, from = 0, to = null, region = null, fps = 30, maxFrames = 120, sheetColumns = 6 }) {
  const filters = [];
  if (region) filters.push(`crop=${even(region.width)}:${even(region.height)}:${Math.max(0, Math.round(region.x))}:${Math.max(0, Math.round(region.y))}`);
  const trim = ["-ss", from.toFixed(2), ...(to != null ? ["-to", to.toFixed(2)] : [])];

  const mp4 = path.join(outDir, "motion.mp4");
  await run(FFMPEG, ["-y", "-v", "error", ...trim, "-i", raw, ...(filters.length ? ["-vf", filters.join(",")] : []), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-movflags", "+faststart", mp4]);

  const framesDir = path.join(outDir, "frames");
  await mkdir(framesDir, { recursive: true });
  await run(FFMPEG, ["-y", "-v", "error", "-i", mp4, "-vf", `fps=${fps}`, "-frames:v", String(maxFrames), path.join(framesDir, "frame-%04d.png")]);
  const frames = (await readdir(framesDir)).filter((f) => f.endsWith(".png")).length;

  // A contact sheet of up to 36 evenly spaced frames, each labelled with its time.
  const sheet = path.join(outDir, "contact-sheet.png");
  const pick = Math.max(1, Math.ceil(frames / 36));
  const rows = Math.max(1, Math.ceil(Math.min(frames, 36) / sheetColumns));
  const scale = region ? Math.min(360, even(region.width)) : 360;
  await run(FFMPEG, [
    "-y", "-v", "error", "-framerate", String(fps), "-i", path.join(framesDir, "frame-%04d.png"),
    "-vf", `select='not(mod(n\\,${pick}))',scale=${scale}:-2,drawtext=text='%{eif\\:n*${pick}*1000/${fps}\\:d} ms':x=6:y=6:fontsize=14:fontcolor=white:box=1:boxcolor=black@0.55,tile=${sheetColumns}x${rows}:padding=4:color=white`,
    "-frames:v", "1", sheet,
  ]).catch(async () => {
    // Some ffmpeg builds lack drawtext; fall back to an unlabelled sheet.
    await run(FFMPEG, ["-y", "-v", "error", "-framerate", String(fps), "-i", path.join(framesDir, "frame-%04d.png"), "-vf", `select='not(mod(n\\,${pick}))',scale=${scale}:-2,tile=${sheetColumns}x${rows}:padding=4:color=white`, "-frames:v", "1", sheet]);
  });

  return { mp4, framesDir, frames, sheet };
}
