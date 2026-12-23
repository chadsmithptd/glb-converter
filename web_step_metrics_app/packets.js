// Packet uploads for Rhino's intake: customer packets too big for email (or for Xano's upload
// limit) are uploaded from the browser straight to this service, unpacked here, and handed to
// Xano one file at a time. Xano then runs its normal per-file intake on each member.
//
//   POST   /api/packets                                   key    new packet + upload token
//   POST   /api/packets/upload                            token  browser upload of one or more .zip files
//   GET    /api/packets/:id                               key    packet + uploaded files
//   POST   /api/packets/:id/close                         key    stop accepting uploads (Xano submit)
//   POST   /api/packets/:id/files/:fileId/expand          key    unpack one zip -> manifest (202 while running)
//   GET    /api/packets/:id/files/:fileId/members/:index  key    one unpacked file
//   DELETE /api/packets/:id                               key    remove everything
//   POST   /api/packets/import                            key    {url, filename, reference?}: new closed
//                                                                packet holding one zip downloaded from Xano
//                                                                storage (emailed zips Xano can't unpack)
//
// "key" = X-Converter-Key, which these routes require even if CONVERTER_API_KEY were unset (they
// serve customer files). The upload route takes the packet's own bearer token instead, because the
// browser calls it and must never hold the converter key. Packets live under PACKETS_DIR (a Railway
// volume) and are deleted 7 days after creation if Xano hasn't deleted them first.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const multer = require("multer");

const PACKETS_DIR = process.env.PACKETS_DIR || path.join(__dirname, "packets");
const EXPAND_SCRIPT = path.resolve(__dirname, "..", "packet_expand", "expand_zip.py");
const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const PACKET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILES_PER_PACKET = 50;
const EXPAND_TIMEOUT_MS = 10 * 60 * 1000;
const EXPAND_WAIT_MS = 20000;
const ID_RE = /^[a-f0-9]{32}$/;
const IMPORT_TIMEOUT_MS = 5 * 60 * 1000;
const IMPORT_MAX_REDIRECTS = 3;
// Hosts /api/packets/import may download from: Xano instances, and Xano's file storage bucket
// (a vault link answers 303 to storage.googleapis.com/<instance host>/vault/...).
const DEFAULT_IMPORT_HOSTS = "*.xano.io";

function newId() {
  return crypto.randomBytes(16).toString("hex");
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function packetDir(id) {
  if (!ID_RE.test(String(id || ""))) return null;
  return path.join(PACKETS_DIR, id);
}

async function readPacket(id) {
  const dir = packetDir(id);
  if (!dir) return null;
  try {
    return JSON.parse(await fs.promises.readFile(path.join(dir, "packet.json"), "utf8"));
  } catch (_) {
    return null;
  }
}

async function writePacket(packet) {
  const file = path.join(packetDir(packet.id), "packet.json");
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(packet));
  await fs.promises.rename(tmp, file);
}

// One writer at a time per packet (uploads can arrive in parallel).
const locks = new Map();
async function withPacketLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => mine);
  locks.set(id, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(id) === tail) locks.delete(id);
  }
}

function publicFile(file) {
  return { file_id: file.file_id, filename: file.filename, size: file.size, uploaded_at: file.uploaded_at };
}

function publicPacket(packet) {
  return {
    packet_id: packet.id,
    reference: packet.reference || null,
    created_at: packet.created_at,
    closed: Boolean(packet.closed),
    token_expires_at: packet.token_expires_at,
    files: (packet.files || []).map(publicFile)
  };
}

function hostMatches(host, patterns) {
  const h = String(host || "").toLowerCase();
  return patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

// https only, and only from an allowed Xano host or that host's folder in Google Cloud Storage.
function importUrlAllowed(url) {
  const patterns = (process.env.PACKET_IMPORT_HOSTS || DEFAULT_IMPORT_HOSTS)
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  if (hostMatches(url.hostname, patterns)) return true;
  if (url.hostname.toLowerCase() === "storage.googleapis.com") {
    return hostMatches(url.pathname.split("/")[1] || "", patterns);
  }
  return false;
}

// Downloads url to dest (following up to 3 redirects, each re-checked), capped at MAX_UPLOAD_BYTES.
async function downloadTo(startUrl, dest) {
  const { Readable, Transform } = require("stream");
  const { pipeline } = require("stream/promises");
  let url = startUrl;
  const signal = AbortSignal.timeout(IMPORT_TIMEOUT_MS);
  for (let hop = 0; hop <= IMPORT_MAX_REDIRECTS; hop += 1) {
    if (!importUrlAllowed(url)) {
      throw Object.assign(new Error(`Downloads are not allowed from ${url.hostname}.`), { statusCode: 400 });
    }
    const resp = await fetch(url, { redirect: "manual", signal });
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get("location")) {
      url = new URL(resp.headers.get("location"), url);
      continue;
    }
    if (!resp.ok || !resp.body) {
      throw Object.assign(new Error(`Download failed (HTTP ${resp.status}).`), { statusCode: 502 });
    }
    if (Number(resp.headers.get("content-length") || 0) > MAX_UPLOAD_BYTES) {
      throw Object.assign(new Error("File is too large."), { statusCode: 413 });
    }
    let size = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > MAX_UPLOAD_BYTES) return cb(Object.assign(new Error("File is too large."), { statusCode: 413 }));
        return cb(null, chunk);
      }
    });
    await pipeline(Readable.fromWeb(resp.body), counter, fs.createWriteStream(dest));
    return size;
  }
  throw Object.assign(new Error("Too many redirects."), { statusCode: 502 });
}

module.exports = function mountPackets(app, { keysMatch, runAsUid }) {
  fs.mkdirSync(PACKETS_DIR, { recursive: true });
  // On Railway, packets must sit on a mounted volume: the container's own disk is wiped on every
  // deploy, which would lose packets Xano is still reading.
  const missingVolume = Boolean(process.env.RAILWAY_ENVIRONMENT) && !process.env.PACKETS_DIR;
  if (missingVolume) console.error("PACKETS_DIR is not set: packet endpoints are disabled until a volume is mounted.");

  function requireKey(req, res, next) {
    const expected = (process.env.CONVERTER_API_KEY || "").trim();
    if (missingVolume) return res.status(503).json({ error: "Packet endpoints need PACKETS_DIR (a mounted volume)." });
    if (!expected) return res.status(503).json({ error: "Packet endpoints need CONVERTER_API_KEY to be set." });
    if (keysMatch(req.get("X-Converter-Key"), expected)) return next();
    return res.status(401).json({ error: "Missing or invalid X-Converter-Key header." });
  }

  // Optional comma-separated allow-list of browser origins for the upload route.
  function checkOrigin(req, res, next) {
    const allowed = (process.env.PACKET_UPLOAD_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const origin = req.get("Origin");
    if (allowed.length && origin && !allowed.includes(origin)) {
      return res.status(403).json({ error: "Uploads are not accepted from this site." });
    }
    return next();
  }

  // Resolves the bearer token to an open packet BEFORE any upload bytes are read.
  async function requireToken(req, res, next) {
    if (missingVolume) return res.status(503).json({ error: "Packet uploads are not available right now." });
    const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(req.get("Authorization") || "");
    const id = String(req.get("X-Packet-Id") || req.query.packet_id || "");
    const packet = match ? await readPacket(id) : null;
    if (!packet || !packet.token_sha256 || !keysMatch(sha256(match[1]), packet.token_sha256)) {
      return res.status(401).json({ error: "Invalid upload token or packet id." });
    }
    if (packet.closed) return res.status(409).json({ error: "This packet has already been submitted." });
    if (Date.parse(packet.token_expires_at) < Date.now()) return res.status(401).json({ error: "Upload token has expired." });
    if ((packet.files || []).length >= MAX_FILES_PER_PACKET) {
      return res.status(409).json({ error: `A packet holds at most ${MAX_FILES_PER_PACKET} files.` });
    }
    req.packet = packet;
    return next();
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const dir = path.join(packetDir(req.packet.id), "uploads");
        fs.promises.mkdir(dir, { recursive: true }).then(() => cb(null, dir), cb);
      },
      filename: (req, file, cb) => cb(null, `${newId()}.zip`)
    }),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 20 },
    fileFilter: (req, file, cb) => {
      if (path.extname(file.originalname || "").toLowerCase() !== ".zip") {
        const err = new Error(`Only .zip files can be uploaded (got ${file.originalname}).`);
        err.statusCode = 400;
        return cb(err);
      }
      return cb(null, true);
    }
  });

  app.post("/api/packets", requireKey, async (req, res) => {
    try {
      const id = newId();
      const token = crypto.randomBytes(32).toString("base64url");
      await fs.promises.mkdir(path.join(packetDir(id), "uploads"), { recursive: true });
      const packet = {
        id,
        reference: String((req.body && req.body.reference) || "").slice(0, 200) || null,
        created_at: new Date().toISOString(),
        token_sha256: sha256(token),
        token_expires_at: new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
        closed: false,
        files: []
      };
      await writePacket(packet);
      return res.status(201).json({ ...publicPacket(packet), upload_token: token, upload_path: `/api/packets/upload?packet_id=${id}` });
    } catch (err) {
      return res.status(500).json({ error: "Could not create packet", details: err.message });
    }
  });

  // An emailed zip already stored in Xano, handed over when Xano's own unzip fails. The packet is
  // closed from the start (no upload token); Xano then uses /expand and /members like any packet.
  app.post("/api/packets/import", requireKey, async (req, res) => {
    const body = req.body || {};
    let url;
    try {
      url = new URL(String(body.url || ""));
    } catch (_) {
      return res.status(400).json({ error: "url must be a full https link." });
    }
    if (!importUrlAllowed(url)) return res.status(400).json({ error: `Downloads are not allowed from ${url.hostname || "that link"}.` });
    const id = newId();
    const fileId = newId();
    const dir = packetDir(id);
    try {
      await fs.promises.mkdir(path.join(dir, "uploads"), { recursive: true });
      const size = await downloadTo(url, path.join(dir, "uploads", `${fileId}.zip`));
      const now = new Date().toISOString();
      const packet = {
        id,
        reference: String(body.reference || "").slice(0, 200) || null,
        created_at: now,
        token_sha256: null,
        token_expires_at: now,
        closed: true,
        imported_from: url.hostname,
        files: [{ file_id: fileId, filename: path.basename(String(body.filename || "import.zip")).slice(0, 255) || "import.zip", size, uploaded_at: now }]
      };
      await writePacket(packet);
      return res.status(201).json(publicPacket(packet));
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      const status = err.statusCode || (err.name === "TimeoutError" ? 504 : 502);
      return res.status(status).json({ error: "Could not import the zip.", details: err.message });
    }
  });

  app.post("/api/packets/upload", checkOrigin, requireToken, (req, res) => {
    upload.array("files", 20)(req, res, async (err) => {
      const received = req.files || [];
      if (err) {
        received.forEach((f) => fs.unlink(f.path, () => {}));
        const status = err.statusCode || (err.code === "LIMIT_FILE_SIZE" ? 413 : 400);
        return res.status(status).json({ error: err.message });
      }
      if (!received.length) return res.status(400).json({ error: "No files uploaded. Use form field 'files'." });
      try {
        const added = await withPacketLock(req.packet.id, async () => {
          const packet = await readPacket(req.packet.id);
          if (!packet || packet.closed) throw Object.assign(new Error("This packet has already been submitted."), { statusCode: 409 });
          const files = received.map((f) => ({
            file_id: path.basename(f.filename, ".zip"),
            filename: path.basename(String(f.originalname || "upload.zip")).slice(0, 255),
            size: f.size,
            uploaded_at: new Date().toISOString()
          }));
          packet.files = (packet.files || []).concat(files);
          await writePacket(packet);
          return files;
        });
        return res.status(201).json({ packet_id: req.packet.id, files: added.map(publicFile) });
      } catch (e) {
        received.forEach((f) => fs.unlink(f.path, () => {}));
        return res.status(e.statusCode || 500).json({ error: e.message });
      }
    });
  });

  app.get("/api/packets/:id", requireKey, async (req, res) => {
    const packet = await readPacket(req.params.id);
    if (!packet) return res.status(404).json({ error: "Packet not found." });
    return res.json(publicPacket(packet));
  });

  app.post("/api/packets/:id/close", requireKey, async (req, res) => {
    const result = await withPacketLock(req.params.id, async () => {
      const packet = await readPacket(req.params.id);
      if (!packet) return null;
      packet.closed = true;
      packet.token_sha256 = null;
      await writePacket(packet);
      return packet;
    });
    if (!result) return res.status(404).json({ error: "Packet not found." });
    return res.json(publicPacket(result));
  });

  const running = new Map();

  function runExpand(packet, file) {
    const key = `${packet.id}/${file.file_id}`;
    if (running.has(key)) return running.get(key);
    const dir = packetDir(packet.id);
    const zipPath = path.join(dir, "uploads", `${file.file_id}.zip`);
    const outDir = path.join(dir, "expanded", file.file_id);
    const job = (async () => {
      await fs.promises.rm(outDir, { recursive: true, force: true });
      await fs.promises.mkdir(outDir, { recursive: true });
      if (runAsUid !== null) await fs.promises.chown(outDir, runAsUid, runAsUid);
      const hasPrlimit = fs.existsSync("/usr/bin/prlimit");
      const args = ["-I", "-S", "-B", EXPAND_SCRIPT, zipPath, outDir];
      const [cmd, cmdArgs] = hasPrlimit
        ? ["prlimit", ["--as=2147483648", `--fsize=${MAX_UPLOAD_BYTES}`, "--", "python3", ...args]]
        : ["python3", args];
      const options = { cwd: outDir, timeout: EXPAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: "C.UTF-8" } };
      if (runAsUid !== null) { options.uid = runAsUid; options.gid = runAsUid; }
      const out = await new Promise((resolve) => {
        execFile(cmd, cmdArgs, options, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }));
      });
      if (out.err) {
        const failed = { ok: false, error: out.err.killed ? "timeout" : "expand_failed", message: out.stderr.slice(-1000) };
        await fs.promises.writeFile(path.join(outDir, "manifest.json"), JSON.stringify(failed)).catch(() => {});
      }
    })().finally(() => running.delete(key));
    running.set(key, job);
    return job;
  }

  async function readManifest(packetId, fileId) {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(packetDir(packetId), "expanded", fileId, "manifest.json"), "utf8"));
    } catch (_) {
      return null;
    }
  }

  function manifestResponse(res, packet, file, manifest) {
    const body = { packet_id: packet.id, file_id: file.file_id, filename: file.filename, ...manifest };
    if (!manifest.ok) return res.status(manifest.error === "timeout" || manifest.error === "expand_failed" ? 500 : 422).json(body);
    return res.json(body);
  }

  app.post("/api/packets/:id/files/:fileId/expand", requireKey, async (req, res) => {
    const packet = await readPacket(req.params.id);
    const file = packet && (packet.files || []).find((f) => f.file_id === req.params.fileId);
    if (!file) return res.status(404).json({ error: "Packet file not found." });
    const key = `${packet.id}/${file.file_id}`;
    let manifest = running.has(key) ? null : await readManifest(packet.id, file.file_id);
    // A run that crashed or timed out is tried again; a guardrail rejection (422) is final.
    const crashed = manifest && !manifest.ok && (manifest.error === "timeout" || manifest.error === "expand_failed");
    if (manifest && !crashed) return manifestResponse(res, packet, file, manifest);

    const job = runExpand(packet, file);
    const finished = await Promise.race([job.then(() => true), new Promise((r) => setTimeout(() => r(false), EXPAND_WAIT_MS))]);
    if (!finished) return res.status(202).json({ packet_id: packet.id, file_id: file.file_id, status: "expanding" });
    manifest = await readManifest(packet.id, file.file_id);
    if (!manifest) return res.status(500).json({ error: "Unpacking produced no manifest." });
    return manifestResponse(res, packet, file, manifest);
  });

  app.get("/api/packets/:id/files/:fileId/members/:index", requireKey, async (req, res) => {
    const packet = await readPacket(req.params.id);
    const file = packet && (packet.files || []).find((f) => f.file_id === req.params.fileId);
    const index = Number.parseInt(req.params.index, 10);
    if (!file || !/^\d+$/.test(req.params.index)) return res.status(404).json({ error: "Packet file not found." });
    const manifest = await readManifest(packet.id, file.file_id);
    const member = manifest && manifest.ok && manifest.members.find((m) => m.index === index);
    if (!member) return res.status(404).json({ error: "Member not found." });
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(member.size));
    res.setHeader("X-Member-Name", encodeURIComponent(member.name));
    res.setHeader("X-Member-Sha256", member.sha256);
    const stream = fs.createReadStream(path.join(packetDir(packet.id), "expanded", file.file_id, String(index)));
    stream.on("error", () => res.destroy());
    return stream.pipe(res);
  });

  app.delete("/api/packets/:id", requireKey, async (req, res) => {
    const dir = packetDir(req.params.id);
    if (!dir) return res.status(404).json({ error: "Packet not found." });
    await fs.promises.rm(dir, { recursive: true, force: true });
    return res.json({ packet_id: req.params.id, deleted: true });
  });

  async function sweep() {
    try {
      for (const id of await fs.promises.readdir(PACKETS_DIR)) {
        const packet = await readPacket(id);
        const created = packet ? Date.parse(packet.created_at) : NaN;
        if (packetDir(id) && (!packet || !(created > Date.now() - PACKET_TTL_MS))) {
          const stat = await fs.promises.stat(path.join(PACKETS_DIR, id)).catch(() => null);
          // A dir without packet.json may be a packet still being created; give it an hour.
          if (packet || (stat && stat.mtimeMs < Date.now() - 60 * 60 * 1000)) {
            await fs.promises.rm(path.join(PACKETS_DIR, id), { recursive: true, force: true });
          }
        }
      }
    } catch (err) {
      console.error("packet sweep failed:", err.message);
    }
  }
  setInterval(sweep, 60 * 60 * 1000).unref();
  sweep();
};
