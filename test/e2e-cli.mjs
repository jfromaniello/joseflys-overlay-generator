// Spawns the actual CLI binary, drives it like the browser would, and asserts
// it writes the file and exits 0 — exercising arg parsing, the event output,
// and the auto-shutdown path on top of the server/ffmpeg flow.
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "bin", "cli.js");

const WIDTH = 160;
const HEIGHT = 120;
const FPS = 25;
const FRAMES = 10;
const PORT = 7904;

const frame = (i) => {
  const b = Buffer.alloc(WIDTH * HEIGHT * 4);
  b.fill((i * 25) & 0xff);
  return b;
};

const waitForHealth = async (base) => {
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("server never became healthy");
};

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "joseflys-overlay-cli-"));
  const output = join(dir, "cli.mov");
  const base = `http://127.0.0.1:${PORT}`;

  const proc = spawn("node", [cli, "-o", output, "-p", String(PORT)], { stdio: "ignore" });
  const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));

  try {
    await waitForHealth(base);

    const start = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ width: WIDTH, height: HEIGHT, fps: FPS, frames: FRAMES }),
    }).then((r) => r.json());
    assert.equal(start.ok, true, "start ok");

    for (let i = 0; i < FRAMES; i += 1) {
      const r = await fetch(`${base}/frame`, { method: "POST", body: frame(i) }).then((x) => x.json());
      assert.equal(r.ok, true, `frame ${i}`);
    }

    const fin = await fetch(`${base}/finish`, { method: "POST" }).then((r) => r.json());
    assert.equal(fin.ok, true, `finish ok: ${fin.error ?? ""}`);

    const code = await Promise.race([
      exited,
      new Promise((_, rej) => setTimeout(() => rej(new Error("CLI did not exit")), 10_000)),
    ]);
    assert.equal(code, 0, "CLI exits 0 after one job");
    assert.ok((await stat(output)).size > 0, "output file written");

    console.log("ok — CLI binary ran a job end-to-end and exited cleanly");
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
