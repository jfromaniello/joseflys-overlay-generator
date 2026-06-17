// Verifies frame duplication: send frames at inputFps and assert the output
// reaches the (higher) output fps with duplicated frames — the "medium"/
// "stepped" overlay-motion path where the browser renders fewer unique frames.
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
const OUTPUT_FPS = 30;
const INPUT_FPS = 15; // half — "medium"
const SENT = 30; // 30 unique frames at 15fps = 2s
const EXPECTED_OUT = (SENT / INPUT_FPS) * OUTPUT_FPS; // 60 output frames
const PORT = 7905;

const frame = (i) => {
  const b = Buffer.alloc(WIDTH * HEIGHT * 4);
  b.fill((i * 8) & 0xff);
  return b;
};

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-up-"));
  const output = join(dir, "up.mov");
  const base = `http://127.0.0.1:${PORT}`;
  const { close } = await startServer({ output, port: PORT, onEvent: () => {} });

  try {
    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: WIDTH, height: HEIGHT, fps: OUTPUT_FPS, inputFps: INPUT_FPS, frames: SENT }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");

    for (let i = 0; i < SENT; i += 1) {
      const r = await fetch(`${base}/frame`, { method: "POST", body: frame(i) }).then((x) => x.json());
      assert.equal(r.ok, true, `frame ${i}`);
    }

    const fin = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(fin.ok, true, `finish ok: ${fin.error ?? ""}`);

    const { stdout } = await execFileP("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-count_packets",
      "-show_entries", "stream=r_frame_rate,nb_read_packets",
      "-of", "json",
      output,
    ]);
    const stream = JSON.parse(stdout).streams[0];
    assert.equal(stream.r_frame_rate, `${OUTPUT_FPS}/1`, "output frame rate");
    assert.equal(Number(stream.nb_read_packets), EXPECTED_OUT, `duplicated to ${EXPECTED_OUT} frames`);

    console.log(`ok — sent ${SENT}@${INPUT_FPS}fps → ${stream.nb_read_packets}@${stream.r_frame_rate} (duplicated)`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
