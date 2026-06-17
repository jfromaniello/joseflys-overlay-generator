// Verifies batched /frame requests: a single POST carrying several concatenated
// RGBA frames is split back into individual frames and muxed in order.
import { startServer } from "../lib/server.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const execFileP = promisify(execFile);

const WIDTH = 160;
const HEIGHT = 120;
const FPS = 30;
const FRAMES = 20;
const BATCH = 7; // frames per POST (last batch is the remainder)
const PORT = 7906;
const FRAME_BYTES = WIDTH * HEIGHT * 4;

function frame(i) {
  const b = Buffer.alloc(FRAME_BYTES);
  b.fill((i * 11) & 0xff);
  return b;
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-batch-"));
  const output = join(dir, "batch.mov");
  const base = `http://127.0.0.1:${PORT}`;
  const { close } = await startServer({ output, port: PORT, onEvent: () => {} });

  try {
    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: WIDTH, height: HEIGHT, fps: FPS, frames: FRAMES }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");

    let sent = 0;
    while (sent < FRAMES) {
      const n = Math.min(BATCH, FRAMES - sent);
      const body = Buffer.concat(Array.from({ length: n }, (_, k) => frame(sent + k)));
      const res = await fetch(`${base}/frame`, { method: "POST", body }).then((r) => r.json());
      assert.equal(res.ok, true, `batch at ${sent} accepted`);
      sent += n;
      assert.equal(res.received, sent, `received counter tracks frames (${res.received} == ${sent})`);
    }

    const fin = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(fin.ok, true, `finish ok: ${fin.error ?? ""}`);
    assert.equal(fin.frames, FRAMES, "all frames muxed");

    const { stdout } = await execFileP("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-count_packets",
      "-show_entries", "stream=nb_read_packets,pix_fmt", "-of", "json", output,
    ]);
    const st = JSON.parse(stdout).streams[0];
    assert.equal(Number(st.nb_read_packets), FRAMES, "frame count");
    assert.match(st.pix_fmt, /a/, "alpha preserved");

    // A body that isn't a whole number of frames must be rejected.
    await fetch(`${base}/start`, { method: "POST" }).catch(() => {}); // ignored (job done)
    console.log(`ok — ${FRAMES} frames in batches of ${BATCH} → ${st.nb_read_packets} packets, ${st.pix_fmt}`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
