#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { startServer, VERSION } from "../lib/server.js";
import { CODECS, resolveFfmpeg, verifyFfmpeg, ffmpegEncoders, installHint } from "../lib/ffmpeg.js";

const HELP = `joseflys-overlay-generator v${VERSION}

Receives telemetry-overlay frames rendered in the José Flys replay
(https://joseflys.com/replay) and muxes them into a single transparent
video with native ffmpeg — fast encode + true alpha, ready for DaVinci
Resolve / Premiere.

Usage:
  npx joseflys-overlay-generator [options]

Options:
  -o, --output <file>     Output path (default: joseflys-overlay-<timestamp>.mov)
  -p, --port <number>     Port to listen on (default: 7842)
      --codec <name>      ${Object.keys(CODECS).join(" | ")} (default: qtrle)
                          The replay's export dialog picks the codec per job;
                          this is just the fallback.
      --ffmpeg <path>     Use a specific ffmpeg binary
      --keep              Keep running after a job (export several clips)
      --allow-origin <o>  Allow an extra browser origin (repeatable)
      --allow-any-origin  Accept any origin (loopback is always allowed)
  -h, --help              Show this help
  -v, --version           Show version

Then open the replay, pick "Native export (ProRes)" in the export dialog,
and keep this process running while it renders.`;

function timestampName() {
  // Local time, filesystem-safe: joseflys-overlay-YYYYMMDD-HHMMSS.mov
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `joseflys-overlay-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes()
  )}${p(d.getSeconds())}.mov`;
}

function formatBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        output: { type: "string", short: "o" },
        port: { type: "string", short: "p" },
        codec: { type: "string" },
        ffmpeg: { type: "string" },
        keep: { type: "boolean" },
        "allow-origin": { type: "string", multiple: true },
        "allow-any-origin": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    console.error(`error: ${err.message}\n`);
    console.error(HELP);
    process.exit(2);
  }

  const { values } = parsed;
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (values.version) {
    console.log(VERSION);
    return;
  }

  const codec = values.codec ?? "qtrle";
  if (!CODECS[codec]) {
    console.error(`error: unknown codec "${codec}" (expected ${Object.keys(CODECS).join(" | ")})`);
    process.exit(2);
  }

  const output = resolve(process.cwd(), values.output ?? timestampName());
  const port = values.port ? Number(values.port) : 7842;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`error: invalid port "${values.port}"`);
    process.exit(2);
  }

  const isTty = process.stdout.isTTY;
  let lastProgressAt = 0;

  const onEvent = (type, payload) => {
    switch (type) {
      case "listening": {
        console.log(`\njoseflys-overlay-generator v${VERSION}`);
        console.log(`  listening   http://${payload.host}:${payload.port}`);
        console.log(`  output      ${payload.output}`);
        console.log(`  codec       ${CODECS[payload.codec].label} (default; the export dialog can override)`);
        console.log(`  ffmpeg      ${payload.ffmpegPath}`);
        console.log(`\nOpen ${ANSI.cyan}https://joseflys.com/replay${ANSI.reset}, load your track, and choose`);
        console.log(`"Native export (ProRes)" in the export dialog. Waiting for frames…\n`);
        break;
      }
      case "start": {
        console.log(
          `→ receiving ${payload.frames} frames at ${payload.width}×${payload.height} ${payload.fps}fps` +
            ` → ${CODECS[payload.codec]?.label ?? payload.codec}`
        );
        break;
      }
      case "progress": {
        const now = Date.now();
        if (!isTty && payload.received % 100 !== 0 && payload.received !== payload.frames) return;
        if (isTty && now - lastProgressAt < 80 && payload.received !== payload.frames) return;
        lastProgressAt = now;
        const pct = Math.floor((payload.received / payload.frames) * 100);
        const line = `  ${payload.received}/${payload.frames} frames (${pct}%)`;
        if (isTty) process.stdout.write(`\r${line}   `);
        else console.log(line);
        break;
      }
      case "done": {
        if (isTty) process.stdout.write("\n");
        console.log(`\n${ANSI.green}✓ done${ANSI.reset}  ${payload.output}`);
        console.log(`  ${payload.frames} frames · ${formatBytes(payload.bytes)}`);
        if (!values.keep) {
          server.close().then(() => process.exit(0));
        } else {
          console.log("\nWaiting for the next export… (--keep)\n");
        }
        break;
      }
      case "error": {
        if (isTty) process.stdout.write("\n");
        console.error(`${ANSI.red}✗ ${payload.message}${ANSI.reset}`);
        if (payload.detail) console.error(payload.detail.trim().split("\n").slice(-6).join("\n"));
        if (!values.keep) {
          server.close().then(() => process.exit(1));
        }
        break;
      }
    }
  };

  // Find and vet ffmpeg up front so we can give a clear, actionable message
  // instead of a cryptic spawn failure mid-export.
  const ffmpegPath = await resolveFfmpeg(values.ffmpeg);
  if (!ffmpegPath) {
    console.error(`${ANSI.red}✗ ffmpeg not found.${ANSI.reset}`);
    console.error(`  ${installHint()}`);
    console.error(`  …or point at a binary:  --ffmpeg /path/to/ffmpeg   (or set JOSEFLYS_FFMPEG)`);
    process.exit(1);
  }
  const verified = await verifyFfmpeg(ffmpegPath);
  if (!verified.ok) {
    console.error(`${ANSI.red}✗ found ffmpeg at ${ffmpegPath} but couldn't run it${ANSI.reset} (${verified.error}).`);
    console.error(`  ${installHint()}`);
    process.exit(1);
  }
  // Warn (or fail) if the chosen codec's encoder is missing from this build.
  const encoders = await ffmpegEncoders(ffmpegPath);
  if (encoders) {
    const unavailable = Object.entries(CODECS).filter(([, c]) => !encoders.has(c.encoder));
    if (unavailable.some(([name]) => name === codec)) {
      const enc = CODECS[codec].encoder;
      console.error(`${ANSI.red}✗ this ffmpeg can't encode "${codec}"${ANSI.reset} (missing the ${enc} encoder).`);
      const ok = Object.keys(CODECS).filter((k) => !unavailable.some(([n]) => n === k));
      if (ok.length) console.error(`  Available here: ${ok.join(", ")} — pass --codec <name>.`);
      else console.error(`  ${installHint()}`);
      process.exit(1);
    }
    for (const [name, c] of unavailable) {
      console.error(`${ANSI.yellow}! note:${ANSI.reset} codec "${name}" unavailable in this ffmpeg (missing ${c.encoder}); the export dialog can't use it.`);
    }
  }

  let server;
  try {
    server = await startServer({
      output,
      port,
      codec,
      ffmpeg: ffmpegPath,
      keep: Boolean(values.keep),
      allowOrigins: values["allow-origin"] ?? [],
      allowAnyOrigin: Boolean(values["allow-any-origin"]),
      onEvent,
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }

  const shutdown = () => {
    server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const ANSI = process.stdout.isTTY
  ? { cyan: "\x1b[36m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", reset: "\x1b[0m" }
  : { cyan: "", green: "", red: "", yellow: "", reset: "" };

main();
