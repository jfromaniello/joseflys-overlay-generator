// End-to-end smoke test: drive the server like the browser would (start →
// stream raw RGBA frames → finish) and assert ffmpeg produced a valid
// transparent ProRes file. Uses the system ffprobe to inspect the output.
import { startServer } from "../lib/server.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const execFileP = promisify(execFile);

const WIDTH = 320;
const HEIGHT = 240;
const FPS = 30;
const FRAMES = 12;
const PORT = 7903;

function makeFrame(i) {
  // A diagonal gradient with a frame-varying alpha ramp, so every byte channel
  // is exercised and alpha is non-trivial.
  const buf = Buffer.alloc(WIDTH * HEIGHT * 4);
  let o = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      buf[o++] = (x + i * 8) & 0xff; // R
      buf[o++] = (y + i * 4) & 0xff; // G
      buf[o++] = (x + y) & 0xff; // B
      buf[o++] = (i * 20 + x) & 0xff; // A
    }
  }
  return buf;
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-"));
  const output = join(dir, "out.mov");
  const base = `http://127.0.0.1:${PORT}`;
  const { close } = await startServer({ output, port: PORT, onEvent: () => {} });

  try {
    const startRes = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: WIDTH, height: HEIGHT, fps: FPS, frames: FRAMES }),
    }).then((r) => r.json());
    assert.equal(startRes.ok, true, "start should succeed");
    assert.equal(startRes.expectedFrameBytes, WIDTH * HEIGHT * 4, "expected frame size");

    for (let i = 0; i < FRAMES; i += 1) {
      const res = await fetch(`${base}/frame`, { method: "POST", body: makeFrame(i) }).then((r) => r.json());
      assert.equal(res.ok, true, `frame ${i} should be accepted`);
    }

    const finish = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(finish.ok, true, `finish should succeed: ${finish.error ?? ""} ${finish.detail ?? ""}`);
    assert.equal(finish.frames, FRAMES, "all frames muxed");

    // Inspect with ffprobe: dimensions, frame count, and an alpha-bearing pix_fmt.
    const { stdout } = await execFileP("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,width,height,pix_fmt,nb_read_packets",
      "-count_packets",
      "-of", "json",
      output,
    ]);
    const stream = JSON.parse(stdout).streams[0];
    assert.equal(stream.width, WIDTH, "width");
    assert.equal(stream.height, HEIGHT, "height");
    assert.equal(stream.codec_name, "prores", "codec is ProRes");
    assert.match(stream.pix_fmt, /a/, `pix_fmt should carry alpha, got ${stream.pix_fmt}`);
    assert.equal(Number(stream.nb_read_packets), FRAMES, "frame count");

    console.log(`ok — ${FRAMES} frames → ${stream.codec_name}/${stream.pix_fmt} ${stream.width}×${stream.height}`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
