// Browser services for the EffectCraft web app (imported by the wasm module through
// wasm-bindgen; see src/persist.rs, src/audio.rs and src/worker.rs):
//
// - storage: the Origin Private File System, or IndexedDB where OPFS can't write;
// - audio: a Web Audio output (AudioWorklet, ScriptProcessorNode fallback) fed stereo blocks;
// - workers: a pool of Web Workers, each running its own instance of the engine.
//
// Plain functions only: the Rust side owns the logic.

// ------------------------------------------------------------------ shortcuts

/// Keep Duplicate on the app canvas instead of also opening the browser's bookmarks.
/// The physical D key counts on layouts where it types no ASCII letter (e.g. Cyrillic), because
/// eframe falls back to the key code there; it does not on Dvorak, where it types E.
/// eframe still receives the key; other chords and HTML inputs keep their browser behavior.
export function installCanvasShortcuts(canvas) {
  canvas.addEventListener("keydown", (event) => {
    if (event.target === canvas && (event.ctrlKey || event.metaKey)
      && !event.shiftKey && !event.altKey && !event.isComposing
      && (event.key.toLowerCase() === "d"
        || (event.code === "KeyD" && !/^[a-z]$/i.test(event.key)))) {
      event.preventDefault();
    }
  }, { capture: true });
}

// ------------------------------------------------------------------ storage

const DIR = "effectcraft";
const DB = "effectcraft";
const STORE = "entries";
let backend = null;

// OPFS file names can't hold "/": keys are percent-encoded.
const enc = (k) => encodeURIComponent(k);
const dec = (n) => decodeURIComponent(n);

async function opfs() {
  if (!navigator.storage?.getDirectory) throw new Error("no OPFS");
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DIR, { create: true });
  // Probe a write: some browsers expose OPFS but only write it from workers.
  const probe = await dir.getFileHandle(".probe", { create: true });
  if (!probe.createWritable) throw new Error("OPFS is read-only on this thread");
  const w = await probe.createWritable();
  await w.write(new Uint8Array([1]));
  await w.close();
  await dir.removeEntry(".probe");
  return {
    name: "opfs",
    async loadAll() {
      const out = [];
      for await (const [name, h] of dir.entries()) {
        if (h.kind !== "file" || name.startsWith(".") || name.endsWith(".crswap")) continue;
        const f = await h.getFile();
        out.push({ key: dec(name), data: new Uint8Array(await f.arrayBuffer()), modified: f.lastModified });
      }
      return out;
    },
    async put(key, data) {
      // createWritable writes a swap file and replaces the entry on close: atomic.
      const h = await dir.getFileHandle(enc(key), { create: true });
      const w = await h.createWritable();
      await w.write(data);
      await w.close();
    },
    async del(key) {
      try { await dir.removeEntry(enc(key)); } catch (e) { if (e.name !== "NotFoundError") throw e; }
    },
  };
}

function req(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

// Run `op` on `store` in a readwrite transaction of its own; resolves once the transaction has
// committed. A request's success doesn't mean the write is stored: the transaction can still
// abort afterwards (quota at commit, the browser closing), rolling it back, and a write
// reported as saved then is never retried (#1242). A failed request aborts the transaction
// with its error; an explicit abort leaves no error, hence the AbortError.
function write(db, store, op) {
  return new Promise((res, rej) => {
    let tx = null;
    try {
      tx = db.transaction(store, "readwrite");
      tx.oncomplete = () => res();
      tx.onabort = () => rej(tx.error ?? new DOMException("the storage transaction was aborted", "AbortError"));
      op(tx.objectStore(store));
    } catch (e) {
      try { tx?.abort(); } catch {}
      rej(e);
    }
  });
}

async function idb() {
  if (!self.indexedDB) throw new Error("no IndexedDB");
  const open = indexedDB.open(DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "key" });
  const db = await req(open);
  const tx = (mode) => db.transaction(STORE, mode).objectStore(STORE);
  return {
    name: "indexeddb",
    async loadAll() {
      const all = await req(tx("readonly").getAll());
      return all.map((r) => ({ key: r.key, data: new Uint8Array(r.data), modified: r.modified }));
    },
    async put(key, data, modified) {
      await write(db, STORE, (s) => s.put({ key, data: data.slice().buffer, modified }));
    },
    async del(key) {
      await write(db, STORE, (s) => s.delete(key));
    },
  };
}

function memory() {
  const m = new Map();
  return {
    name: "memory",
    async loadAll() { return [...m.values()]; },
    async put(key, data, modified) { m.set(key, { key, data: data.slice(), modified }); },
    async del(key) { m.delete(key); },
  };
}

/// Open the store: OPFS, else IndexedDB, else memory (nothing persists). Resolves with the
/// backend's name. `prefer` ("opfs" | "indexeddb" | "memory") forces one (tests).
export async function storeOpen(prefer) {
  const order = { opfs: [opfs, idb, memory], indexeddb: [idb, memory], memory: [memory] }[prefer] ?? [opfs, idb, memory];
  for (const make of order) {
    try { backend = await make(); break; } catch (e) { console.info(`storage: ${make.name}: ${e.message ?? e}`); }
  }
  // Ask the browser not to evict the store under storage pressure (granted for installed apps).
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
  return backend.name;
}

/// Every stored entry: [{key, data: Uint8Array, modified}].
export async function storeLoadAll() { return backend.loadAll(); }
export async function storePut(key, data, modified) { return backend.put(key, data, modified); }
export async function storeDelete(key) { return backend.del(key); }

/// Ask the browser to keep the origin's storage under pressure; resolves with whether it is.
export async function storePersist() {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch {}
  return false;
}

/// {usage, quota, persisted, backend}.
export async function storeEstimate() {
  const out = { backend: backend ? backend.name : null };
  try {
    const e = await navigator.storage.estimate();
    out.usage = e.usage; out.quota = e.quota;
    out.persisted = await navigator.storage.persisted();
  } catch {}
  return out;
}

// ------------------------------------------------------------------ audio

// One AudioContext for the page. Browsers start it suspended until the user interacts with the
// page, so the first pointer/key event resumes it ("unlock").
let ctx = null;
let node = null;
let kind = null;
// Sample frames handed to the output since `audioStart`, and the context time it started at.
let posted = 0;
let startTime = 0;
let underruns = 0;
// ScriptProcessor fallback: the queue lives on this thread.
let spQueue = [];
let spOffset = 0;
// Blocks pushed while the output node is being created.
let starting = false;
let pendingPush = [];
// Bumped by every start/stop: a start superseded while it awaited the worklet gives up.
let generation = 0;

function context() {
  if (!ctx) {
    const AC = self.AudioContext || self.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC({ latencyHint: "interactive" });
  }
  return ctx;
}

function unlock() {
  const c = context();
  if (c && c.state !== "running") c.resume().catch(() => {});
}

/// Install the user-gesture unlock (called once at startup).
export function audioInstallUnlock() {
  for (const ev of ["pointerdown", "keydown", "touchend"]) {
    self.addEventListener(ev, unlock, { capture: true, passive: true });
  }
}

/// {state, sampleRate, backend, posted, played, underruns, baseLatency, outputLatency}.
export function audioState() {
  const c = ctx;
  return {
    state: c ? c.state : "none",
    sampleRate: c ? c.sampleRate : 0,
    backend: kind,
    posted,
    played: audioPlayed(),
    underruns,
    baseLatency: c ? c.baseLatency || 0 : 0,
    outputLatency: c ? c.outputLatency || 0 : 0,
  };
}

/// The output's sample rate (creates the context; 0 without Web Audio).
export function audioSampleRate() {
  const c = context();
  return c ? c.sampleRate : 0;
}

/// Start an output node; resolves when it is ready. Samples pushed before then queue up.
export async function audioStart(workletUrl) {
  audioStop();
  const c = context();
  if (!c) throw new Error("Web Audio is not available");
  unlock();
  posted = 0;
  underruns = 0;
  spQueue = [];
  spOffset = 0;
  starting = true;
  pendingPush = [];
  const gen = ++generation;
  if (c.audioWorklet && workletUrl) {
    try {
      if (!c.__ecWorklet) {
        await c.audioWorklet.addModule(workletUrl);
        c.__ecWorklet = true;
      }
      if (gen !== generation) return;
      node = new AudioWorkletNode(c, "effectcraft-output", { numberOfInputs: 0, outputChannelCount: [2] });
      node.port.onmessage = (e) => { if (e.data?.underrun) underruns += e.data.underrun; };
      kind = "worklet";
    } catch (e) {
      console.warn("audio: AudioWorklet unavailable, using ScriptProcessorNode", e);
      node = null;
    }
  }
  if (!node) {
    node = c.createScriptProcessor(2048, 0, 2);
    node.onaudioprocess = (e) => {
      const l = e.outputBuffer.getChannelData(0);
      const r = e.outputBuffer.getChannelData(1);
      let i = 0;
      while (i < l.length && spQueue.length) {
        const b = spQueue[0];
        const n = Math.min(l.length - i, (b.length - spOffset) >> 1);
        for (let k = 0; k < n; k++) { l[i + k] = b[spOffset + 2 * k]; r[i + k] = b[spOffset + 2 * k + 1]; }
        i += n; spOffset += 2 * n;
        if (spOffset >= b.length) { spQueue.shift(); spOffset = 0; }
      }
      if (i < l.length) { underruns += l.length - i; l.fill(0, i); r.fill(0, i); }
    };
    kind = "scriptProcessor";
  }
  starting = false;
  if (!node) return;
  node.connect(c.destination);
  startTime = c.currentTime;
  const p = pendingPush;
  pendingPush = [];
  for (const b of p) send(b);
}

function send(samples) {
  if (kind === "worklet") node.port.postMessage(samples, [samples.buffer]);
  else spQueue.push(samples);
}

/// Queue interleaved stereo samples (Float32Array) for output.
export function audioPush(samples) {
  posted += samples.length >> 1;
  if (node && !starting) send(samples);
  else if (starting) pendingPush.push(samples);
}

/// Sample frames played since `audioStart`, by the context clock (AudioContext.currentTime).
export function audioPlayed() {
  if (!ctx || !node || starting) return 0;
  return Math.max(0, Math.round((ctx.currentTime - startTime) * ctx.sampleRate));
}

/// Output latency in sample frames (what's handed over but not audible yet comes on top).
export function audioOutputLatency() {
  if (!ctx) return 0;
  return Math.round(((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * ctx.sampleRate);
}

export function audioStop() {
  generation++;
  starting = false;
  pendingPush = [];
  if (node) {
    try { node.disconnect(); } catch {}
    if (kind === "worklet") node.port.postMessage("stop");
  }
  node = null;
  spQueue = [];
}

// ------------------------------------------------------------------ workers

// Idle workers are reused; each keeps the files it was sent (path → version) so a file goes to a
// worker once, and again when it was replaced (even by one of the same size, #218).
const idle = [];
const running = new Map(); // job id → {worker, done}
// Job workers open a WebGPU device of their own (unless `?nogpuworkers`): their jobs' frames
// render on it. `jobGpu`: what the last started worker reported; `jobStats`: the last jobs'
// {kind, gpu, passes, readbacks, ms}.
let jobWorkerGpu = true;
let jobGpu = null;
const jobStats = [];

export function setJobWorkerGpu(on) {
  jobWorkerGpu = !!on;
}

function spawn(base) {
  const worker = new Worker(new URL("worker.js", base), { type: "module", name: "effectcraft-worker" });
  const w = { worker, files: new Map(), ready: null, gpu: null };
  w.ready = new Promise((res, rej) => {
    worker.onmessage = (e) => {
      if (e.data?.type === "gpu") {
        w.gpu = e.data.gpu ? { adapter: e.data.gpu } : { cpu: e.data.error || "no GPU" };
        jobGpu = w.gpu;
      }
      if (e.data?.type === "ready") res();
    };
    // Handled here: `preventDefault` keeps it from reaching the page's `error` listeners (the
    // webxdc page reports those as a failed start).
    worker.onerror = (e) => {
      e.preventDefault?.();
      rej(new Error(e.message || "worker failed to start"));
    };
  });
  worker.postMessage({ type: "init", module: self.effectcraftModule ?? null, base, gpu: jobWorkerGpu });
  return w;
}

/// Run a job in a worker. `files`: [[path, Uint8Array, version]] the job reads (`version`
/// changes with every write of the file); `onMessage(type, json,
/// path, bytes)` receives "reply" (json), "file" (path, bytes: a rendered file to download),
/// "store" (path, bytes: a file to keep in browser storage) and "error" (json = message).
export function workerRun(id, json, files, base, onMessage) {
  let w;
  try {
    w = idle.pop() ?? spawn(base);
  } catch (e) {
    // `new Worker` throws at once when the page's origin is opaque (a sandboxed iframe): the job
    // fails like one whose worker didn't start.
    setTimeout(() => onMessage("error", String(e?.message || e), null, null));
    return;
  }
  running.set(id, w);
  w.ready.then(() => {
    if (running.get(id) !== w) return;
    w.worker.onmessage = (e) => {
      // Stop can race an already queued transfer or Done.
      if (running.get(id) !== w) return;
      const m = e.data;
      if (m.type === "reply") {
        onMessage("reply", m.json, null, null);
        if (m.done) {
          running.delete(id);
          idle.push(w);
        }
      } else if (m.type === "module") {
        // One event: neither Stop nor the next download flush can split a sequence.
        // "module" first lets the page download earlier outputs before taking this one.
        // Check the whole module before the page copies even its first frame.
        const size = m.files.reduce((n, [, bytes]) => n + bytes.byteLength, 0);
        onMessage("module", size, null, null);
        for (const [path, bytes] of m.files) onMessage("file", null, path, new Uint8Array(bytes));
        // Seal it too, so a page export cannot join this module's download batch.
        onMessage("sealed", null, null, null);
      } else if (m.type === "file") {
        onMessage("file", null, m.path, new Uint8Array(m.bytes));
      } else if (m.type === "store") {
        onMessage("store", null, m.path, new Uint8Array(m.bytes));
      } else if (m.type === "stats") {
        jobStats.push({ kind: m.kind, gpu: m.gpu, passes: m.passes, readbacks: m.readbacks, ms: m.ms });
        if (jobStats.length > 16) jobStats.shift();
      }
    };
    // A transfer the receiver cannot deserialize must fail the job before Done.
    w.worker.onmessageerror = w.worker.onerror = (e) => {
      if (running.get(id) !== w) return;
      e.preventDefault?.();
      running.delete(id);
      onMessage("error", String(e.message || "worker error"), null, null);
      w.worker.terminate();
    };
    for (const [path, bytes, version] of files) {
      const tag = version ?? bytes.length;
      if (w.files.get(path) === tag) continue;
      w.files.set(path, tag);
      w.worker.postMessage({ type: "file", path, bytes });
    }
    w.worker.postMessage({ type: "job", json });
  }, (e) => {
    // The worker didn't start (#216): the job fails and the worker goes.
    if (running.get(id) !== w) return;
    running.delete(id);
    w.worker.terminate();
    onMessage("error", String(e.message || e), null, null);
  });
}

/// Stop a job: its worker is terminated (it can't be interrupted mid-job).
export function workerCancel(id) {
  const w = running.get(id);
  if (!w) return;
  running.delete(id);
  w.worker.terminate();
}

/// {running, idle, gpu, jobs: [{kind, gpu, passes, readbacks, ms}]}.
export function workerStats() {
  return { running: running.size, idle: idle.length, gpu: jobGpu, jobs: jobStats.slice() };
}

// ------------------------------------------------------------------ frame workers

// Long-lived workers that render viewer frames from a project replica (src/frames.rs). Unlike job
// workers they are never terminated between requests; the page sends one frame at a time each.
const frameWorkers = [];

/// Start a frame worker; returns its index. `onMessage(index, json, bytes, error)` receives each
/// `frameReply` (JSON, pixels as a Uint8Array) or, if the worker dies, the error. `gpu`: the
/// worker opens its own WebGPU device (when the browser has WebGPU in workers) and renders
/// GPU effects on it.
export function frameWorkerStart(base, onMessage, gpu) {
  const index = frameWorkers.length;
  let worker;
  try {
    worker = new Worker(new URL("worker.js", base), { type: "module", name: `effectcraft-frames-${index}` });
  } catch (e) {
    // The constructor throws at once when the page's origin is opaque (a sandboxed iframe). The
    // slot stays, and the failure is reported like a worker that died, after the caller has
    // recorded the index: frames then render on the page's thread (as with `?noworkers`).
    frameWorkers.push(null);
    setTimeout(() => onMessage(index, undefined, undefined, String(e?.message || e || "frame worker failed")));
    return index;
  }
  worker.onmessage = (e) => {
    const m = e.data;
    if (m?.type === "frameReply") onMessage(index, m.json, m.bytes ? new Uint8Array(m.bytes) : null, undefined);
  };
  // Handled here (the app carries on without this worker): not the page's `error` listeners'.
  worker.onerror = (e) => {
    e.preventDefault?.();
    onMessage(index, undefined, undefined, String(e.message || "frame worker failed"));
    worker.terminate();
  };
  worker.postMessage({ type: "init", module: self.effectcraftModule ?? null, base, frames: true, gpu: !!gpu });
  frameWorkers.push(worker);
  return index;
}

// ------------------------------------------------------------------ disk cache (OPFS)

// The disk cache (src/diskcache.rs): one file per frame under
// effectcraft-cache/v1/frames/<32 hex>.ecc and one per layer buffer under
// effectcraft-cache/v1/layers/<32 hex>.ecc in the Origin Private File System (entry names with a
// `layers/` prefix are layer buffers). Frame workers write them with synchronous access handles
// (a temporary file moved into place, so a reader never sees a partial entry; every entry also
// ends in a checksum) and read the layer buffers they prefetch; the page lists, reads and
// deletes.
const CACHE_ROOT = "effectcraft-cache";
const CACHE_KINDS = ["frames", "layers", "mattes"];
const cacheDirHandles = {};

async function cacheDir(kind = "frames") {
  if (cacheDirHandles[kind]) return cacheDirHandles[kind];
  if (!navigator.storage?.getDirectory) throw new Error("no Origin Private File System");
  let d = await navigator.storage.getDirectory();
  for (const n of [CACHE_ROOT, "v1", kind]) d = await d.getDirectoryHandle(n, { create: true });
  cacheDirHandles[kind] = d;
  return d;
}

/// The folder and file name of an entry name (`layers/<hex>.ecc` or `<hex>.ecc`).
async function entryDir(name) {
  if (name.startsWith("layers/")) return [await cacheDir("layers"), name.slice(7)];
  if (name.startsWith("mattes/")) return [await cacheDir("mattes"), name.slice(7)];
  return [await cacheDir("frames"), name];
}

/// Every cached entry: [{name, size, modified}] (layer buffers named `layers/…`). Temporaries
/// older than ten minutes (a writer that died) are removed.
export async function cacheList() {
  const out = [];
  for (const kind of CACHE_KINDS) {
    const dir = await cacheDir(kind);
    const prefix = kind === "frames" ? "" : `${kind}/`;
    const stale = [];
    for await (const [name, h] of dir.entries()) {
      if (h.kind !== "file") continue;
      const f = await h.getFile();
      if (name.includes(".tmp")) {
        if (Date.now() - f.lastModified > 600000) stale.push(name);
        continue;
      }
      out.push({ name: prefix + name, size: f.size, modified: f.lastModified });
    }
    for (const n of stale) { try { await dir.removeEntry(n); } catch {} }
  }
  return out;
}

/// An entry's bytes.
export async function cacheRead(name) {
  const [dir, file] = await entryDir(name);
  const f = await (await dir.getFileHandle(file)).getFile();
  return new Uint8Array(await f.arrayBuffer());
}

/// Write an entry (in a worker: a synchronous access handle; elsewhere a writable stream);
/// resolves with its size.
export async function cacheWrite(fullName, bytes) {
  const [dir, name] = await entryDir(fullName);
  const canMove =
    typeof FileSystemHandle !== "undefined" &&
    "move" in FileSystemHandle.prototype &&
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function";
  const tmp = canMove ? `${name}.tmp.${crypto.randomUUID()}` : name;
  const fh = await dir.getFileHandle(tmp, { create: true });
  if (fh.createSyncAccessHandle) {
    const h = await fh.createSyncAccessHandle();
    try {
      h.truncate(0);
      h.write(bytes, { at: 0 });
      h.flush();
    } finally {
      h.close();
    }
  } else {
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
  }
  if (canMove) {
    try { await fh.move(dir, name); } catch (e) { try { await dir.removeEntry(tmp); } catch {} throw e; }
  }
  return bytes.length;
}

/// Delete entries (names); missing ones are ignored.
export async function cacheDelete(names) {
  for (const n of names) {
    try {
      const [dir, file] = await entryDir(n);
      await dir.removeEntry(file);
    } catch {}
  }
}

/// Delete the whole cache.
export async function cacheClear() {
  for (const k of CACHE_KINDS) delete cacheDirHandles[k];
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(CACHE_ROOT, { recursive: true });
  } catch (e) {
    if (e.name !== "NotFoundError") throw e;
  }
}

/// Whether this thread has WebGPU (`navigator.gpu`).
export function hasWebGpu() {
  return !!self.navigator?.gpu;
}

/// Post a message ({type: "frame", json} or {type: "file", path, bytes}) to frame worker `index`.
export function frameWorkerPost(index, msg, transfer) {
  const w = frameWorkers[index];
  if (w) w.postMessage(msg, transfer ?? []);
}

// ------------------------------------------------------------------ media browser

// Folders opened with the File System Access API (src/browse.rs): name → {handle, files: Map of
// "name/sub/file" → FileSystemFileHandle}. Their handles are remembered in IndexedDB so the
// folders come back on the next visit (once the browser grants access again).
const folders = new Map();
const HANDLES_DB = "effectcraft-handles";
const MAX_ENTRIES = 20000;

async function handlesDb() {
  const open = indexedDB.open(HANDLES_DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore("folders", { keyPath: "name" });
  return req(open);
}

async function enumerate(dir, prefix, out, files, depth) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith(".") || out.length >= MAX_ENTRIES) continue;
    const rel = `${prefix}/${name}`;
    if (h.kind === "directory") {
      out.push({ path: rel, dir: true, size: 0, modified: 0 });
      if (depth < 8) await enumerate(h, rel, out, files, depth + 1);
    } else {
      const f = await h.getFile();
      out.push({ path: rel, dir: false, size: f.size, modified: Math.floor(f.lastModified / 1000) });
      files.set(rel, h);
    }
  }
}

async function openFolder(handle, remember) {
  const name = handle.name;
  const entries = [];
  const files = new Map();
  await enumerate(handle, name, entries, files, 0);
  folders.set(name, { handle, files });
  if (remember) {
    try {
      const db = await handlesDb();
      await write(db, "folders", (s) => s.put({ name, handle }));
    } catch (e) { console.info("media browser: cannot remember the folder", e); }
  }
  return { name, entries };
}

/// Whether the browser can open folders (File System Access API).
export function browseCanPickFolder() {
  return typeof self.showDirectoryPicker === "function";
}

/// Ask for a folder; resolves with {name, entries: [{path, dir, size, modified}]}.
export async function browsePickFolder() {
  const handle = await self.showDirectoryPicker({ id: "effectcraft-media", mode: "read" });
  return openFolder(handle, true);
}

/// Folders opened on earlier visits: [{name, granted, entries?}] (entries when access is granted).
export async function browseRestore() {
  if (!self.indexedDB || !browseCanPickFolder()) return [];
  let all = [];
  try {
    const db = await handlesDb();
    all = await req(db.transaction("folders", "readonly").objectStore("folders").getAll());
  } catch { return []; }
  const out = [];
  for (const { name, handle } of all) {
    let granted = false;
    try { granted = (await handle.queryPermission({ mode: "read" })) === "granted"; } catch {}
    if (granted) {
      try { out.push({ granted, ...(await openFolder(handle, false)) }); continue; } catch {}
    }
    out.push({ name, granted: false });
  }
  return out;
}

/// Ask for access to a remembered folder again (needs a user gesture); resolves like
/// browsePickFolder.
export async function browseReconnect(name) {
  const db = await handlesDb();
  const rec = await req(db.transaction("folders", "readonly").objectStore("folders").get(name));
  if (!rec) throw new Error(`${name} is not remembered`);
  if ((await rec.handle.requestPermission({ mode: "read" })) !== "granted") throw new Error(`access to ${name} was not granted`);
  return openFolder(rec.handle, false);
}

/// Forget a remembered folder.
export async function browseForget(name) {
  folders.delete(name);
  try {
    const db = await handlesDb();
    await write(db, "folders", (s) => s.delete(name));
  } catch {}
}

/// A file of an opened folder ("/Folders/name/sub/file"): its bytes.
export async function browseRead(path) {
  const rel = path.replace(/^\/Folders\//, "");
  const folder = folders.get(rel.split("/")[0]);
  const h = folder?.files.get(rel);
  if (!h) throw new Error(`${path}: its folder is not open (reconnect it)`);
  return new Uint8Array(await (await h.getFile()).arrayBuffer());
}

/// The fallback where folders can't be opened: pick files (or a whole folder, `directory`) with a
/// plain file input; resolves with [{path, bytes}] (path relative to the picked folder). A file
/// that can't be read is listed as {path, error} instead (#226); cancelling resolves with [].
export function browsePickFiles(directory) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (directory) input.webkitdirectory = true;
    input.oncancel = () => resolve([]);
    input.onchange = async () => {
      const out = [];
      for (const f of input.files) {
        const path = (directory && f.webkitRelativePath) || f.name;
        try {
          out.push({ path, bytes: new Uint8Array(await f.arrayBuffer()) });
        } catch (e) {
          out.push({ path, error: String((e && (e.message || e.name)) || e) });
        }
      }
      resolve(out);
    };
    input.click();
  });
}

/// The page's WebGPU device was lost (#225): the canvas can't show anything new while the project
/// stays open and editable. Say so over the stale picture, and offer to save the project (a
/// download) and to reload; the reload first writes pending changes to browser storage, from
/// which the session comes back when it is `kept` there.
export function showDeviceLost(message, kept) {
  if (document.getElementById("device-lost")) return;
  const box = document.createElement("div");
  box.id = "device-lost";
  box.setAttribute("role", "alertdialog");
  const title = document.createElement("strong");
  title.textContent = "The graphics device was lost";
  const text = document.createElement("p");
  text.textContent =
    "EffectCraft can't update the display any more. Your project is still open. " +
    (kept ? "Reload to continue: the project and its unsaved changes come back." : "This session isn't kept in browser storage: save the project before you reload.");
  const detail = document.createElement("small");
  detail.textContent = message;
  const save = document.createElement("button");
  save.textContent = "Save Project";
  save.onclick = () =>
    self.effectcraft
      .execute("file.save", {})
      .catch(() => self.effectcraft.execute("file.saveAs", { path: "/Untitled Project.ecproj" }))
      .catch((e) => (text.textContent = `Saving failed: ${e?.message || e}`));
  const reload = document.createElement("button");
  reload.textContent = "Reload";
  reload.onclick = async () => {
    reload.disabled = true;
    try {
      await self.effectcraft.flush();
    } catch (e) {
      text.textContent = `Writing to browser storage failed (${e?.message || e}). Save the project, or reload anyway and lose the changes.`;
      reload.textContent = "Reload Anyway";
      reload.disabled = false;
      reload.onclick = () => location.reload();
      return;
    }
    location.reload();
  };
  const buttons = document.createElement("div");
  buttons.append(save, reload);
  box.append(title, text, detail, buttons);
  document.body.append(box);
}

// ------------------------------------------------------------------ typing on touch screens

// iOS opens the on-screen keyboard only for a text field focused by the user's own tap, and eframe
// focuses its hidden text input (the `<input>` it puts right after the canvas) a frame after the
// tap, from script: the keyboard stays down. So on touch screens the input lies over the text
// fields and the values a tap types into (src/touch.rs: `touchCover`), where a tap focuses it
// natively; once it has the focus the tap goes to egui (`onTap`). A touch on the input that turns
// into a drag or a long press goes to egui too (`onTouch`), and the browser's own handling of it
// (text selection, its menus, the focus) is prevented.

// How far (CSS px) a tap may move: farther, it's a drag.
const TAP_SLOP = 10;
let touchCanvas = null;
// `path()` clips (not in Android WebView before Chrome 88): without them the input would cover
// everything between the fields, so it covers none.
let touchClips = false;
// What `touchCover` last laid out.
let covered = "";

const touchInput = () => {
  const el = touchCanvas && touchCanvas.nextElementSibling;
  return el && el.tagName === "INPUT" ? el : null;
};

/// On a touch screen (a coarse pointer), listen for touches on eframe's text input over `canvas`:
/// `onTap(x, y)` once a tap on it gave it the focus, `onTouch(kind, id, x, y)` for a drag
/// ("start", "move", "end", "cancel") or a long press ("long", then "gone") that began on it.
/// Positions are CSS px from the canvas's top left; a long press is `holdMs` held still. Returns
/// whether it listens.
export function touchInstall(canvas, holdMs, onTap, onTouch) {
  if (!self.matchMedia || !self.matchMedia("(pointer: coarse)").matches) return false;
  touchCanvas = canvas;
  touchClips = !!(self.CSS && CSS.supports && CSS.supports("clip-path", "path('M0 0')"));
  const at = (x, y) => {
    const r = canvas.getBoundingClientRect();
    return [x - r.left, y - r.top];
  };
  const onInput = (e) => e.target != null && e.target === touchInput();
  // The touch that began on the input: {id, x, y (where it is), gesture: tap | drag | long, timer}.
  let touch = null;
  // Where the input was tapped, until it has the focus.
  let tapped = null;
  const longPress = () => {
    if (!touch || touch.gesture !== "tap") return;
    touch.gesture = "long";
    onTouch("long", touch.id, ...at(touch.x, touch.y));
  };
  const find = (e, id) => [...e.changedTouches].find((t) => t.identifier === id);
  // Capturing, ahead of eframe's listeners on the document, and not passive, so the browser's
  // handling can be prevented.
  const opts = { capture: true, passive: false };
  document.addEventListener("touchstart", (e) => {
    tapped = null;
    // Another finger makes a waiting tap or a drag a pinch, which eframe's own listeners handle.
    if (touch && touch.gesture !== "long") {
      clearTimeout(touch.timer);
      if (touch.gesture === "drag") onTouch("cancel", touch.id, ...at(touch.x, touch.y));
      touch = null;
    }
    const t = e.changedTouches[0];
    if (t && onInput(e) && e.touches.length === 1) {
      touch = { id: t.identifier, x: t.clientX, y: t.clientY, gesture: "tap", timer: setTimeout(longPress, holdMs) };
    }
  }, opts);
  document.addEventListener("touchmove", (e) => {
    const now = touch && find(e, touch.id);
    if (!now) return;
    if (touch.gesture === "tap") {
      if (Math.abs(now.clientX - touch.x) <= TAP_SLOP && Math.abs(now.clientY - touch.y) <= TAP_SLOP) return;
      clearTimeout(touch.timer);
      touch.gesture = "drag";
      onTouch("start", touch.id, ...at(touch.x, touch.y));
    }
    if (touch.gesture === "drag") {
      onTouch("move", touch.id, ...at(now.clientX, now.clientY));
      touch.x = now.clientX;
      touch.y = now.clientY;
    }
    e.preventDefault();
    e.stopPropagation();
  }, opts);
  const end = (e) => {
    const now = touch && find(e, touch.id);
    if (!now) return;
    const t = touch;
    touch = null;
    if (t.gesture === "tap") {
      clearTimeout(t.timer);
      // The browser focuses the input after this (where `focusin` reports the tap). Where the
      // finger came down: it's on a field, where it lifts (up to TAP_SLOP away) may not be.
      if (e.type === "touchend") tapped = at(t.x, t.y);
      return;
    }
    if (t.gesture === "drag") onTouch(e.type === "touchcancel" ? "cancel" : "end", t.id, ...at(now.clientX, now.clientY));
    else onTouch("gone", t.id, ...at(now.clientX, now.clientY));
    // No focus (and keyboard) or text menu after it, and eframe's own listeners skip it.
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("touchend", end, opts);
  document.addEventListener("touchcancel", end, opts);
  // Android's own long press comes sooner than egui's (a `contextmenu`, then the text field's
  // popup): it makes a waiting tap a long press at once, without the popup.
  document.addEventListener("contextmenu", (e) => {
    if (!onInput(e)) return;
    // A mouse's right click on it: no text field menu (eframe blocks its own on the canvas only).
    if (touch) {
      clearTimeout(touch.timer);
      longPress();
    }
    e.preventDefault();
    e.stopPropagation();
  }, opts);
  // eframe's `pointerup` on the document would release a forwarded drag ahead of its `touchend`
  // (with moves still queued): the `touchend` alone releases it.
  document.addEventListener("pointerup", (e) => {
    if (e.pointerType === "touch" && touch && touch.gesture === "drag") e.stopPropagation();
  }, opts);
  // A mouse or trackpad on a touch screen (an iPad's) fires no touch events, and focuses the input
  // on the press itself. Only its primary button taps: a right click isn't a tap.
  // ponytail: a mouse press on the input is a tap (no drag-scrub, no right-click menu on a field);
  // forward it to egui as a press if mice on touch screens matter.
  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") tapped = onInput(e) && e.button === 0 ? at(e.clientX, e.clientY) : null;
  }, opts);
  document.addEventListener("focusin", (e) => {
    if (!onInput(e) || !tapped) return;
    const [x, y] = tapped;
    tapped = null;
    onTap(x, y);
  }, true);
  // iOS pans the page to keep a natively focused input above the keyboard, and doesn't always pan
  // back once the keyboard hides: the canvas stays pushed up with the page background below it.
  // The page itself never scrolls, so any pan left once no input has the focus is undone (not on
  // `focusout`: eframe blurs and refocuses its input on every tap while typing).
  const unpan = () => {
    const typing = document.activeElement && document.activeElement.tagName === "INPUT";
    if (!typing && (self.scrollX || self.scrollY)) self.scrollTo(0, 0);
  };
  self.addEventListener("scroll", unpan);
  // The keyboard hiding resizes the visual viewport, also when the pan itself fired no scroll.
  self.visualViewport?.addEventListener("resize", unpan);
  self.visualViewport?.addEventListener("scroll", unpan);
  return true;
}

/// Lay eframe's text input over `rects` ([x, y, width, height, …] in CSS px from the canvas's top
/// left), clipped to them so that a tap between them still reaches the canvas; with none, shrink it
/// back to the 1px field eframe moves to the text cursor.
export function touchCover(rects) {
  const input = touchInput();
  if (!input) return;
  const n = touchClips ? Math.floor(rects.length / 4) : 0;
  let [l, t, r, b] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    l = Math.min(l, rects[4 * i]);
    t = Math.min(t, rects[4 * i + 1]);
    r = Math.max(r, rects[4 * i] + rects[4 * i + 2]);
    b = Math.max(b, rects[4 * i + 1] + rects[4 * i + 3]);
  }
  let path = "";
  for (let i = 0; i < n; i++) {
    const [x, y, w, h] = [rects[4 * i] - l, rects[4 * i + 1] - t, rects[4 * i + 2], rects[4 * i + 3]];
    path += `M${x} ${y}h${w}v${h}h${-w}z`;
  }
  const key = n ? `${l} ${t} ${path}` : "";
  if (key === covered) return;
  covered = key;
  const s = input.style;
  if (!n) {
    s.width = "1px";
    s.height = "1px";
    s.removeProperty("clip-path");
    s.setProperty("pointer-events", "none");
    return;
  }
  // eframe makes its input `pointer-events: none`; over the fields it must take the touches, so
  // a tap focuses it inside the gesture (iOS raises the keyboard only then) and `touchInstall`
  // sees it. The clip path keeps the gaps on the canvas.
  s.setProperty("pointer-events", "auto");
  // No iOS callout on a long press. (Not `user-select: none`: iOS then types nothing into it.)
  s.setProperty("-webkit-touch-callout", "none");
  s.left = `${touchCanvas.offsetLeft + l}px`;
  s.top = `${touchCanvas.offsetTop + t}px`;
  s.width = `${r - l}px`;
  s.height = `${b - t}px`;
  s.setProperty("clip-path", `path('${path}')`);
}

// ------------------------------------------------------------------ loading

// A startup stage reached on the Rust side (src/app.rs: "storage", "gpu", …): the webxdc page
// shows it on its loading bar (webxdc.html). The web build's page defines no hook.
export function loadStage(name) {
  // Never throws into the wasm caller (it would unwind past Rust, leaving eframe's state borrowed).
  try {
    globalThis.effectcraftStage?.(name);
  } catch {}
}
