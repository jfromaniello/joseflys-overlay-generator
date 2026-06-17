import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Resolves which ffmpeg binary to use, in order of preference:
 *   1. explicit `--ffmpeg <path>` (passed in)
 *   2. `JOSEFLYS_FFMPEG` env var
 *   3. a system `ffmpeg` on PATH (fast: no extra download)
 *   4. the bundled `ffmpeg-static` binary (zero-config fallback)
 *
 * Returns the resolved path, or null when nothing usable is found.
 */
export async function resolveFfmpeg(explicit) {
  if (explicit) return explicit;
  if (process.env.JOSEFLYS_FFMPEG) return process.env.JOSEFLYS_FFMPEG;

  const onPath = findOnPath("ffmpeg");
  if (onPath) return onPath;

  // Lazy + optional: people with a system ffmpeg never need this download.
  try {
    const mod = await import("ffmpeg-static");
    const bundled = mod.default ?? mod;
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    // ffmpeg-static not installed (optional dependency) — fall through.
  }
  return null;
}

/** Finds an executable on PATH, returning its absolute path or null. */
function findOnPath(name) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Output codecs the helper knows how to mux. */
export const CODECS = {
  prores4444: {
    label: "ProRes 4444 (alpha)",
    ext: ".mov",
    args: ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0"],
  },
  qtrle: {
    label: "QuickTime Animation / qtrle (alpha)",
    ext: ".mov",
    args: ["-c:v", "qtrle", "-pix_fmt", "argb"],
  },
};

/**
 * Builds the ffmpeg argument list to read raw RGBA frames from stdin and write
 * a transparent video. Frame data is uncompressed RGBA, top-to-bottom, exactly
 * as the browser's `CanvasRenderingContext2D.getImageData()` produces it.
 *
 * `inputFps` is the rate the frames are actually sent at; `fps` is the output
 * rate. When they differ (the browser renders fewer unique frames than the
 * camera-matched output rate), ffmpeg duplicates frames to reach `fps`.
 */
export function buildFfmpegArgs({ width, height, fps, inputFps = fps, codec, output }) {
  const spec = CODECS[codec] ?? CODECS.prores4444;
  return [
    "-y",
    "-f", "rawvideo",
    "-pix_fmt", "rgba",
    "-video_size", `${width}x${height}`,
    "-framerate", String(inputFps),
    "-i", "pipe:0",
    ...spec.args,
    "-r", String(fps),
    "-an",
    output,
  ];
}
