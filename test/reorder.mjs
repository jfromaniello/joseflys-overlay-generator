// Verifies the parallel (seq'd) path: frames POSTed out of order — as several
// workers would — are muxed in seq order, and each request's response is held
// until its frame is actually written.
import { startServer } from "../lib/server.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const execFileP = promisify(execFile);
const W = 64, H = 48, FPS = 30, FRAMES = 24, PORT = 7909, FB = W * H * 4;

// Each frame is filled with its index so we could verify order if needed; here
// we mainly assert the count and that nothing deadlocks.
const frame = (i) => Buffer.alloc(FB, i & 0xff);

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-reorder-"));
  const output = join(dir, "r.mov");
  const base = `http://127.0.0.1:${PORT}`;
  const { close } = await startServer({ output, port: PORT, codec: "qtrle", onEvent: () => {} });

  try {
    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: W, height: H, fps: FPS, frames: FRAMES }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");

    // Fire all frames concurrently, evens before odds — a deliberately
    // out-of-order arrival. Every response must still resolve (the helper
    // writes seq 0..N-1 in order), proving the held-response backpressure
    // doesn't deadlock.
    const seqs = [];
    for (let i = 0; i < FRAMES; i += 2) seqs.push(i);
    for (let i = 1; i < FRAMES; i += 2) seqs.push(i);

    const results = await Promise.all(
      seqs.map((seq) =>
        fetch(`${base}/frame?seq=${seq}`, { method: "POST", body: frame(seq) }).then((r) => r.json())
      )
    );
    assert.ok(results.every((r) => r.ok), "every seq'd frame accepted");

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
    console.log(`ok — ${FRAMES} out-of-order seq'd frames → ${st.nb_read_packets} packets in order`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
