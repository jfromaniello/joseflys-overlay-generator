// Verifies the per-job codec override: a /start with codec:"qtrle" produces a
// QuickTime Animation stream (the browser default), and an unknown codec falls
// back to the server default rather than reaching ffmpeg as a raw arg.
import { startServer } from "../lib/server.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";

const execFileP = promisify(execFile);
const W = 160, H = 120, FPS = 30, FRAMES = 8, PORT = 7908;

async function run(requestCodec, expectCodecName) {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-codec-"));
  const output = join(dir, "c.mov");
  const base = `http://127.0.0.1:${PORT}`;
  // Server default is qtrle here; the request may override it.
  const { close } = await startServer({ output, port: PORT, codec: "qtrle", onEvent: () => {} });
  try {
    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: W, height: H, fps: FPS, frames: FRAMES, codec: requestCodec }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");
    for (let i = 0; i < FRAMES; i += 1) {
      const r = await fetch(`${base}/frame`, { method: "POST", body: Buffer.alloc(W * H * 4) }).then((x) => x.json());
      assert.equal(r.ok, true, `frame ${i}`);
    }
    const fin = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(fin.ok, true, `finish ok: ${fin.error ?? ""}`);
    const { stdout } = await execFileP("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,pix_fmt", "-of", "json", output,
    ]);
    const st = JSON.parse(stdout).streams[0];
    assert.equal(st.codec_name, expectCodecName, `codec for request "${requestCodec}"`);
    assert.match(st.pix_fmt, /a/, "alpha preserved");
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("per-job codec override (qtrle / prores4444 / unknown→default)", async () => {
  await run("qtrle", "qtrle"); // explicit qtrle
  await run("prores4444", "prores"); // explicit override to ProRes
  await run("bogus", "qtrle"); // unknown → falls back to the server default (no injection)
});
