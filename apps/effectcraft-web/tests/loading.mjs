// The webxdc page's loading bar and start error reports (webxdc.html, fork fixes 95d53b39,
// 9acec689/4450cfec) under Node with a fake DOM, no browser or Wasm build needed:
//
//   node apps/effectcraft-web/tests/loading.mjs
//
// Runs the page's classic script, walks it through the startup stages and checks the stage log
// (shown on the page and in Help ▸ About), the bar, the ready time and a failed start's report.
// Also checks the parts package.sh and the Rust side rely on. Exits non-zero on failure.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// Objects from the page's context have its own prototypes: compare them as JSON.
const plain = (v) => JSON.parse(JSON.stringify(v));
const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "webxdc.html"), "utf8");

// The page: the messenger's webxdc.js, the classic loading script, then the module.
assert.match(html, /<script src="webxdc\.js"><\/script>/, "the messenger's webxdc.js is loaded");
assert.ok(html.includes('Number("@WASM_GZ_BYTES@")'), "package.sh fills in the .gz size here");
assert.ok(html.includes('fetch("effectcraft_web_bg.wasm.gz")'), "the wasm is stored gzipped");
assert.ok(html.includes('new DecompressionStream("gzip")'));
assert.ok(!/serviceWorker|manifest\.webmanifest/.test(html), "no service worker or app manifest in a messenger");
const classic = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.equal(classic.length, 1, "one classic script: the loading bar");

let now = 100;
const els = {};
const el = (id) => (els[id] ??= { id, textContent: "", className: "", style: {}, removed: false });
const listeners = {};
let interval = null;
const window = {
  performance: { now: () => now },
  document: { getElementById: (id) => (els[id] === null ? null : el(id)) },
  addEventListener: (type, f) => (listeners[type] ??= []).push(f),
  setInterval: (f) => (interval = f),
  clearInterval: () => (interval = null),
};
window.window = window;
for (const id of ["status", "bar", "log"]) el(id);
vm.runInNewContext(classic[0], window);

const load = window.effectcraftLoad;
const stage = window.effectcraftStage;
assert.ok(load && typeof stage === "function", "effectcraftLoad / effectcraftStage are defined");
assert.deepEqual(plain(load.stages), [{ name: "page", ms: 100 }]);
assert.ok(interval, "the bar ticks while loading");

// The bootstrap's stages, then the Rust side's (src/app.rs `load_stage`).
now = 400;
stage("download");
stage.progress(0.5, "7.5 of 15.0 MB");
now = 900;
interval();
assert.equal(els.status.textContent, "Downloading the app: 7.5 of 15.0 MB · 0.5\u00a0s");
assert.equal(els.bar.style.width, "32.5%", "half way between download (5 %) and compile (60 %)");
for (const [name, t] of [["compile", 1400], ["instantiate", 2000], ["workers", 2100], ["storage", 2200], ["gpu", 2300], ["restore", 2600], ["ui", 2700], ["first frame", 2800]]) {
  now = t;
  stage(name);
}
assert.equal(load.stage, "first frame");
now = 3300;
stage("ready");
assert.equal(load.readyMs, 3300, "Help ▸ About shows the start time");
assert.equal(interval, null, "the bar stops ticking once ready");
assert.deepEqual(
  plain(load.stages.map((s) => s.name)),
  ["page", "js", "download", "compile", "instantiate", "workers", "storage", "gpu", "restore", "ui", "first frame"],
);
assert.equal(load.stages.find((s) => s.name === "download").detail, "7.5 of 15.0 MB", "the bytes go into the log");
assert.ok(load.log.startsWith("page\u00a00.1\u00a0s · js\u00a00.3\u00a0s · download\u00a01.0\u00a0s (7.5 of 15.0 MB)"), load.log);
assert.ok(!load.log.includes("…"), "nothing running once ready");
assert.equal(els.log.textContent, load.log, "the page shows the log for copying");

// A failed start keeps the log up, marks the running stage and shows the error with its stack.
{
  for (const k of Object.keys(els)) delete els[k];
  for (const id of ["status", "bar", "log"]) el(id);
  const w = { ...window };
  w.window = w;
  for (const k of Object.keys(listeners)) delete listeners[k];
  now = 50;
  vm.runInNewContext(classic[0], w);
  now = 80;
  w.effectcraftStage("download");
  const e = new Error("boom");
  e.stack = "at start (effectcraft_web.js:1:2)"; // Safari: the frames only
  assert.equal(w.effectcraftStage.describe(e), "Error: boom\nat start (effectcraft_web.js:1:2)");
  e.stack = "Error: boom\n  at x"; // Chromium: starts with the message
  assert.equal(w.effectcraftStage.describe(e), "Error: boom\n  at x");
  assert.equal(w.effectcraftStage.describe(null), "unknown error");
  // An uncaught error while starting is reported once…
  listeners.error[0]({ error: new Error("trap"), filename: "effectcraft_web.js", lineno: 7 });
  assert.equal(els.status.className, "err");
  assert.match(els.status.textContent, /^EffectCraft failed to start:\nError: trap/);
  assert.match(els.status.textContent, /\(effectcraft_web\.js:7\)$/);
  assert.match(w.effectcraftLoad.log, /download\u00a0[\d.]+\u00a0s FAILED$/, "the running stage is marked failed");
  // …and a later one doesn't replace that report.
  listeners.unhandledrejection[0]({ reason: "later" });
  assert.match(els.status.textContent, /Error: trap/);
}

console.log("loading.mjs: ok");
