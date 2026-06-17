import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { buildFfmpegArgs, resolveFfmpeg, CODECS } from "./ffmpeg.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_BATCH_BYTES = 256 * 1024 * 1024; // safety cap on one (possibly batched) /frame request
const DEFAULT_ALLOWED_ORIGINS = ["https://joseflys.com", "https://www.joseflys.com"];

/**
 * Starts the overlay-generator HTTP server. The browser drives everything: it
 * POSTs a /start with the dimensions/fps/frame-count, streams raw RGBA frames
 * to /frame (one ordered request each, which gives both ordering and
 * backpressure), then calls /finish. Frames are piped straight into ffmpeg.
 *
 * Security: the request never controls the output path or the codec — those
 * come only from the CLI flags — so a stray cross-origin request can at worst
 * make a junk video, never write elsewhere or run arbitrary commands.
 *
 * @returns {Promise<{ server: import('node:http').Server, close: () => Promise<void> }>}
 */
export async function startServer(options) {
  const {
    output,
    port = 7842,
    host = "127.0.0.1",
    codec = "prores4444",
    ffmpeg: ffmpegOverride,
    keep = false,
    allowOrigins = [],
    allowAnyOrigin = false,
    idleTimeoutMs = 60_000,
    onEvent = () => {},
  } = options;

  const ffmpegPath = await resolveFfmpeg(ffmpegOverride);
  if (!ffmpegPath) {
    throw new Error(
      "No ffmpeg found. Install ffmpeg and put it on PATH, pass --ffmpeg <path>, " +
        "or run `npm i -g ffmpeg-static`."
    );
  }

  const allowed = new Set([...DEFAULT_ALLOWED_ORIGINS, ...allowOrigins]);

  /** @type {null | {width:number,height:number,fps:number,frames:number,received:number,ffmpeg:import('node:child_process').ChildProcess,stderr:string,startedAt:number,idleTimer:NodeJS.Timeout|null}} */
  let session = null;

  const isAllowedOrigin = (origin) => {
    if (allowAnyOrigin) return true;
    if (!origin) return true; // non-browser client (curl, the test harness)
    try {
      const { hostname } = new URL(origin);
      if (LOOPBACK_HOSTS.has(hostname)) return true;
    } catch {
      return false;
    }
    return allowed.has(origin);
  };

  const corsHeaders = (origin) => {
    const headers = {
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    if (origin && isAllowedOrigin(origin)) headers["Access-Control-Allow-Origin"] = origin;
    else if (allowAnyOrigin) headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  };

  const sendJson = (res, status, body, origin) => {
    res.writeHead(status, { "Content-Type": "application/json", ...corsHeaders(origin) });
    res.end(JSON.stringify(body));
  };

  const clearIdle = () => {
    if (session?.idleTimer) clearTimeout(session.idleTimer);
    if (session) session.idleTimer = null;
  };

  const armIdle = () => {
    clearIdle();
    if (!session || idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      abortSession("timed out waiting for frames");
    }, idleTimeoutMs);
  };

  const abortSession = (reason) => {
    if (!session) return;
    clearIdle();
    const proc = session.ffmpeg;
    const held = session.pendingRes;
    session = null;
    // Release any held (out-of-order) responses so their workers stop waiting.
    for (const { res } of held.values()) {
      try {
        res.destroy();
      } catch {
        // already gone
      }
    }
    try {
      proc.stdin.destroy();
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
    onEvent("error", { message: reason });
  };

  const server = createServer((req, res) => {
    const origin = req.headers.origin;
    const url = new URL(req.url, `http://${req.headers.host}`);
    const { pathname } = url;

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(origin));
      res.end();
      return;
    }

    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: "origin not allowed" }, origin);
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      sendJson(
        res,
        200,
        {
          name: "joseflys-overlay-generator",
          version: VERSION,
          codec,
          output,
          busy: session !== null,
        },
        origin
      );
      return;
    }

    if (req.method === "POST" && pathname === "/start") {
      readJson(req)
        .then((body) => startSession(body, res, origin))
        .catch((err) => sendJson(res, 400, { ok: false, error: String(err.message ?? err) }, origin));
      return;
    }

    if (req.method === "POST" && pathname === "/frame") {
      void handleFrame(req, res, origin, url.searchParams.get("seq"));
      return;
    }

    if (req.method === "POST" && pathname === "/finish") {
      finishSession(res, origin);
      return;
    }

    if (req.method === "POST" && pathname === "/abort") {
      abortSession("aborted by client");
      sendJson(res, 200, { ok: true }, origin);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not found" }, origin);
  });

  function startSession(body, res, origin) {
    if (session) {
      sendJson(res, 409, { ok: false, error: "a job is already running" }, origin);
      return;
    }
    const width = toInt(body.width);
    const height = toInt(body.height);
    const fps = toInt(body.fps);
    // Rate the frames are actually sent at; defaults to the output rate.
    const inputFps = body.inputFps == null ? fps : toInt(body.inputFps);
    const frames = toInt(body.frames);
    if (!inRange(width, 16, 7680) || !inRange(height, 16, 4320)) {
      sendJson(res, 400, { ok: false, error: "invalid width/height" }, origin);
      return;
    }
    if (!inRange(fps, 1, 120) || !inRange(inputFps, 1, 120) || !inRange(frames, 1, 5_000_000)) {
      sendJson(res, 400, { ok: false, error: "invalid fps/inputFps/frames" }, origin);
      return;
    }
    // The request may pick a codec, but only from the known set — never an
    // arbitrary string — so it stays a key lookup, not an ffmpeg-arg injection.
    const jobCodec = typeof body.codec === "string" && CODECS[body.codec] ? body.codec : codec;

    const args = buildFfmpegArgs({ width, height, fps, inputFps, codec: jobCodec, output });
    const proc = spawn(ffmpegPath, args, { stdio: ["pipe", "ignore", "pipe"] });
    session = {
      width,
      height,
      fps,
      frames,
      received: 0,
      ffmpeg: proc,
      stderr: "",
      startedAt: Date.now(),
      idleTimer: null,
      // Reorder state for the parallel (seq'd) path: frames may arrive out of
      // order from several workers; we write them to ffmpeg strictly in `seq`
      // order, holding each request's response until its frame is written
      // (which keeps the workers in lockstep and the buffer to ~one per worker).
      expectedSeq: 0,
      pendingFrames: new Map(),
      pendingRes: new Map(),
      draining: false,
    };

    proc.stderr.on("data", (chunk) => {
      if (session) session.stderr = (session.stderr + chunk.toString()).slice(-4000);
    });
    proc.stdin.on("error", () => {}); // EPIPE if ffmpeg dies; surfaced via 'close'.
    proc.on("error", (err) => abortSession(`failed to launch ffmpeg: ${err.message}`));
    proc.on("close", (code) => {
      // Unexpected exit while still receiving means a bad frame/codec.
      if (session && session.ffmpeg === proc) abortSession(`ffmpeg exited early (code ${code})`);
    });

    armIdle();
    onEvent("start", { width, height, fps, frames, codec: jobCodec, output });
    sendJson(res, 200, { ok: true, expectedFrameBytes: width * height * 4 }, origin);
  }

  /**
   * Drains buffered frames to ffmpeg in `seq` order, releasing each frame's
   * held HTTP response as it's written. Re-entrancy-guarded so concurrent
   * requests don't double-write.
   */
  async function drainReorder() {
    if (!session || session.draining) return;
    session.draining = true;
    try {
      while (session && session.pendingFrames.has(session.expectedSeq)) {
        const seq = session.expectedSeq;
        const buf = session.pendingFrames.get(seq);
        session.pendingFrames.delete(seq);
        await writeFrame(session.ffmpeg.stdin, buf);
        if (!session) return;
        session.received += 1;
        session.expectedSeq += 1;
        armIdle();
        const held = session.pendingRes.get(seq);
        if (held) {
          session.pendingRes.delete(seq);
          sendJson(held.res, 200, { ok: true, received: session.received }, held.origin);
        }
      }
      if (session) onEvent("progress", { received: session.received, frames: session.frames });
    } finally {
      if (session) session.draining = false;
    }
  }

  /**
   * One frame, tagged with its global `seq`, from a parallel worker. Buffered
   * and written in order by {@link drainReorder}; the response is held until
   * this frame reaches ffmpeg, which keeps the workers in lockstep.
   */
  async function handleSeqFrame(req, res, origin, seq) {
    const frameBytes = session.width * session.height * 4;
    if (session.pendingFrames.size > 512) {
      sendJson(res, 429, { ok: false, error: "too many out-of-order frames" }, origin);
      req.destroy();
      return;
    }
    let buf;
    try {
      buf = await readBinary(req, frameBytes + 1024);
    } catch {
      if (session) sendJson(res, 413, { ok: false, error: "frame too large" }, origin);
      return;
    }
    if (!session) return; // aborted while reading
    if (buf.length !== frameBytes) {
      sendJson(res, 400, { ok: false, error: `expected ${frameBytes} bytes, got ${buf.length}` }, origin);
      return;
    }
    session.pendingFrames.set(seq, buf);
    session.pendingRes.set(seq, { res, origin });
    void drainReorder();
  }

  /**
   * Accepts one OR many frames in a single request: the body is a stream of
   * back-to-back `width*height*4`-byte RGBA frames. It's processed as it
   * arrives — each complete frame is written to ffmpeg and then dropped — so
   * memory stays at ~one frame no matter how many are batched. Awaiting
   * `writeFrame` pauses the async iteration, which pauses the request, giving
   * end-to-end backpressure. A single-frame POST is just a batch of one.
   *
   * With a `?seq=` query the request takes the parallel (reordering) path
   * instead — see {@link handleSeqFrame}.
   */
  async function handleFrame(req, res, origin, seqParam) {
    if (!session) {
      sendJson(res, 409, { ok: false, error: "no active job" }, origin);
      req.resume();
      return;
    }
    if (seqParam !== null) {
      const seq = Number(seqParam);
      if (!Number.isInteger(seq) || seq < 0) {
        sendJson(res, 400, { ok: false, error: "invalid seq" }, origin);
        req.resume();
        return;
      }
      return handleSeqFrame(req, res, origin, seq);
    }
    const frameBytes = session.width * session.height * 4;
    let total = 0; // bytes received this request
    try {
      // ffmpeg reads fixed-size frames from the rawvideo pipe regardless of how
      // the writes are chunked, so we forward each network chunk straight to
      // stdin (no reassembly, no copies) and just count bytes to know when whole
      // frames have completed. Awaiting the write applies backpressure.
      for await (const chunk of req) {
        if (total + chunk.length > MAX_BATCH_BYTES) {
          sendJson(res, 413, { ok: false, error: "batch too large" }, origin);
          req.destroy();
          return;
        }
        if (!session) return; // aborted mid-stream
        const before = Math.floor(total / frameBytes);
        await writeFrame(session.ffmpeg.stdin, chunk);
        total += chunk.length;
        const completed = Math.floor(total / frameBytes) - before;
        if (completed > 0 && session) {
          session.received += completed;
          armIdle();
        }
      }
      if (!session) return;
      if (total % frameBytes !== 0) {
        sendJson(res, 400, { ok: false, error: `trailing ${total % frameBytes} bytes (not a whole ${frameBytes}-byte frame)` }, origin);
        return;
      }
      onEvent("progress", { received: session.received, frames: session.frames });
      sendJson(res, 200, { ok: true, received: session.received }, origin);
    } catch (err) {
      if (!session) return; // aborted
      sendJson(res, 500, { ok: false, error: String(err.message ?? err) }, origin);
    }
  }

  function finishSession(res, origin) {
    if (!session) {
      sendJson(res, 409, { ok: false, error: "no active job" }, origin);
      return;
    }
    const current = session;
    clearIdle();
    current.ffmpeg.removeAllListeners("close");
    current.ffmpeg.on("close", async (code) => {
      session = null;
      if (code === 0) {
        let bytes = 0;
        try {
          bytes = (await stat(output)).size;
        } catch {
          // best effort
        }
        onEvent("done", { output, bytes, frames: current.received });
        sendJson(res, 200, { ok: true, output, bytes, frames: current.received }, origin);
      } else {
        onEvent("error", { message: `ffmpeg failed (code ${code})`, detail: current.stderr });
        sendJson(res, 500, { ok: false, error: `ffmpeg failed (code ${code})`, detail: current.stderr }, origin);
      }
    });
    current.ffmpeg.stdin.end();
  }

  await new Promise((resolve) => server.listen(port, host, resolve));
  onEvent("listening", { host, port, output, codec, ffmpegPath });

  const close = () =>
    new Promise((resolve) => {
      abortSession("server closing");
      server.close(() => resolve());
    });

  return { server, close };
}

/** Writes one frame to ffmpeg's stdin, awaiting drain when the pipe is full. */
function writeFrame(stdin, buf) {
  return new Promise((resolve, reject) => {
    if (!stdin.writable) {
      reject(new Error("ffmpeg stdin is not writable"));
      return;
    }
    const ok = stdin.write(buf);
    if (ok) resolve();
    else stdin.once("drain", resolve);
  });
}

/** Reads a request body into one Buffer, rejecting past `max` bytes. */
function readBinary(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks, size)));
    req.on("error", reject);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 1_000_000) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const toInt = (v) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : NaN;
};
const inRange = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

export const VERSION = "0.1.0";
