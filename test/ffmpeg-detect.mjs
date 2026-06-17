// Tests ffmpeg detection: a bogus path is reported as broken, a real one
// verifies and lists the encoders we need (qtrle, prores_ks).
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveFfmpeg, verifyFfmpeg, ffmpegEncoders, installHint, CODECS } from "../lib/ffmpeg.js";

test("a broken ffmpeg path is reported, not thrown", async () => {
  const bad = await verifyFfmpeg("/definitely/not/ffmpeg");
  assert.equal(bad.ok, false, "bogus path should not verify");
  assert.ok(typeof installHint() === "string" && installHint().length > 0, "install hint present");
});

test("a real ffmpeg verifies and supports our codecs", async () => {
  const path = await resolveFfmpeg();
  assert.ok(path, "an ffmpeg should be resolvable in the test env");
  const v = await verifyFfmpeg(path);
  assert.equal(v.ok, true, `resolved ffmpeg should run: ${v.error ?? ""}`);

  const encoders = await ffmpegEncoders(path);
  assert.ok(encoders instanceof Set && encoders.size > 0, "encoders listed");
  for (const [name, c] of Object.entries(CODECS)) {
    assert.ok(encoders.has(c.encoder), `ffmpeg supports ${name} (${c.encoder})`);
  }
});
