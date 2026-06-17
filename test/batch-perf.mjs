// Guards against quadratic frame handling: a single large 1080p batch arrives
// server-side in many ~64KB chunks, so any per-chunk reassembly of the growing
// buffer would blow up to minutes. The streaming, count-only handler must keep
// this near-instant — we assert a generous wall-clock bound.
import { startServer } from "../lib/server.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
const FRAMES = 24; // one ~199MB batch
const PORT = 7907;
const TIME_BUDGET_MS = 20_000;

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-perf-"));
  const output = join(dir, "perf.mov");
  const base = `http://127.0.0.1:${PORT}`;
  const { close } = await startServer({ output, port: PORT, onEvent: () => {} });

  try {
    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: WIDTH, height: HEIGHT, fps: FPS, frames: FRAMES }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");

    // One batch of FRAMES concatenated 1080p frames.
    const body = Buffer.alloc(WIDTH * HEIGHT * 4 * FRAMES);
    const t0 = Date.now();
    const res = await fetch(`${base}/frame`, { method: "POST", body }).then((r) => r.json());
    assert.equal(res.ok, true, `batch accepted: ${res.error ?? ""}`);
    assert.equal(res.received, FRAMES, "all frames counted");
    const fin = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(fin.ok, true, `finish ok: ${fin.error ?? ""}`);
    const ms = Date.now() - t0;

    assert.ok(ms < TIME_BUDGET_MS, `batch of ${FRAMES}×1080p took ${ms}ms (budget ${TIME_BUDGET_MS}ms)`);
    console.log(`ok — ${FRAMES}×1080p batch (199MB) in ${ms}ms`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
