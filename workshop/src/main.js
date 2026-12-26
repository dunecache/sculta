/**
 * Workshop app: sliders + expressions -> worker build -> three.js view.
 */

import cappySource from "../../packages/sculta-cozy/models/cappy.cozy?raw";
import { Viewer } from "./viewer.js";

const BUDGET = 20000;

/** Slider handles that exist as scalars at the top of cappy.cozy. */
const SLIDERS = [
  { key: "head_size", label: "head size", min: 0.85, max: 1.15, step: 0.01, value: 1 },
  { key: "body_round", label: "body round", min: 0.9, max: 1.1, step: 0.01, value: 1 },
  { key: "ear_angle", label: "ear angle", min: 0, max: 40, step: 1, value: 24 },
  { key: "ear_scale", label: "ear size", min: 0.8, max: 1.2, step: 0.01, value: 1 },
  { key: "eye_size", label: "eye size", min: 0.85, max: 1.2, step: 0.01, value: 1 },
  { key: "smile", label: "smile", min: -0.012, max: 0.012, step: 0.001, value: 0 },
  { key: "blush_amount", label: "blush", min: 0, max: 1, step: 0.01, value: 0.6 },
];

const EXPRESSIONS = {
  happy: { emoji: "🙂", label: "Happy", params: { eye_open: 1, wink: 0, smile: 0.004, blush_amount: 0.6, ear_angle: 24 } },
  excited: { emoji: "😄", label: "Excited", params: { eye_open: 1.18, wink: 0, smile: 0.011, blush_amount: 0.85, ear_angle: 31 } },
  wink: { emoji: "😉", label: "Wink", params: { eye_open: 1, wink: 1, smile: 0.007, blush_amount: 0.7, ear_angle: 27 } },
  sad: { emoji: "🥺", label: "Sad", params: { eye_open: 0.78, wink: 0, smile: -0.009, blush_amount: 0.35, ear_angle: 10 } },
  surprised: { emoji: "😮", label: "Surprised", params: { eye_open: 1.32, wink: 0, smile: 0.001, blush_amount: 0.45, ear_angle: 35 } },
};

const state = {
  params: Object.fromEntries(SLIDERS.map((s) => [s.key, s.value])),
  expression: "happy",
  source: cappySource,
  glb: null,
  compiling: false,
  pending: false,
  requestId: 0,
};

/* --------------------------------------------------------------------- dom */
const $ = (id) => document.getElementById(id);
const canvas = $("stage");

/** The studio degrades to exports-only if the browser cannot give us WebGL. */
let viewer = null;
try {
  viewer = new Viewer(canvas);
  viewer.setView("three_quarter");
} catch (error) {
  console.error(error);
  canvas.style.display = "none";
  const note = document.createElement("div");
  note.className = "webgl-fallback";
  note.innerHTML =
    "<strong>WebGL unavailable</strong><span>The model still builds, and .glb / .cozy exports keep working.</span>";
  canvas.parentElement.appendChild(note);
  showMessages([{ level: "warn", text: `viewer disabled: ${error.message}` }]);
}

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
worker.onmessage = handleWorkerMessage;

function handleWorkerMessage(event) {
  const data = event.data ?? {};
  if (data.type === "result") {
    if (data.requestId !== state.requestId) return;
    state.glb = data.glb;
    state.lastBlob = new Blob([data.glb], { type: "model/gltf-binary" });
    if (viewer) {
      viewer
        .load(data.glb.slice(0))
        .then(() => {
          viewer.setAnchors(data.anchors);
          if (!state.framed) {
            viewer.frame();
            state.framed = true;
          }
        })
        .catch((error) => showMessages([{ level: "error", text: `viewer: ${error.message}` }]));
    }
    renderStats(data);
    $("compiled").textContent = data.code;
    setBusy(false);
    showMessages([
      { level: "ok", text: `built in ${data.stats.ms} ms · ${data.stats.passes} pass${data.stats.passes > 1 ? "es" : ""} · ${data.stats.anchors} anchors` },
      ...data.warnings.map((text) => ({ level: "warn", text })),
    ]);
  } else if (data.type === "error") {
    if (data.requestId !== state.requestId) return;
    setBusy(false);
    state.glb = null;
    showMessages([{ level: "error", text: `${data.code ? data.code + ": " : ""}${data.message}` }]);
  }
}

/* ----------------------------------------------------------------- controls */
function buildExpressionButtons() {
  const host = $("expressions");
  for (const [key, expression] of Object.entries(EXPRESSIONS)) {
    const button = document.createElement("button");
    button.className = "expression";
    button.dataset.expression = key;
    button.innerHTML = `<span class="emoji">${expression.emoji}</span><span>${expression.label}</span>`;
    button.addEventListener("click", () => {
      state.expression = key;
      Object.assign(state.params, expression.params);
      for (const slider of SLIDERS) {
        if (slider.key in expression.params) state.params[slider.key] = expression.params[slider.key];
      }
      syncSliders();
      syncExpressionButtons();
      scheduleBuild();
    });
    host.appendChild(button);
  }
  syncExpressionButtons();
}

function syncExpressionButtons() {
  for (const button of document.querySelectorAll(".expression")) {
    button.classList.toggle("active", button.dataset.expression === state.expression);
  }
}

function buildSliders() {
  const host = $("sliders");
  for (const slider of SLIDERS) {
    const row = document.createElement("label");
    row.className = "slider-row";
    row.innerHTML = `<span>${slider.label}</span>`;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(slider.min);
    input.max = String(slider.max);
    input.step = String(slider.step);
    input.value = String(state.params[slider.key] ?? slider.value);
    input.dataset.key = slider.key;
    const output = document.createElement("output");
    const format = (value) =>
      Math.abs(value) < 0.1 && value !== 0 ? value.toFixed(3) : value.toFixed(2);
    output.textContent = format(Number(input.value));
    input.addEventListener("input", () => {
      const value = Number(input.value);
      state.params[slider.key] = value;
      output.textContent = format(value);
      state.expression = "custom";
      syncExpressionButtons();
      scheduleBuild();
    });
    row.append(input, output);
    host.appendChild(row);
  }
}

function syncSliders() {
  for (const input of document.querySelectorAll(".slider-row input")) {
    const value = state.params[input.dataset.key];
    if (value === undefined) continue;
    input.value = String(value);
    const output = input.parentElement.querySelector("output");
    output.textContent = Math.abs(value) < 0.1 && value !== 0 ? value.toFixed(3) : value.toFixed(2);
  }
}

function renderStats(data) {
  const { stats } = data;
  const rows = [
    ["parts", stats.parts],
    ["triangles", stats.tris.toLocaleString()],
    ["vertices", stats.verts.toLocaleString()],
    ["anchors", stats.anchors],
    ["build", `${stats.ms} ms`],
    ["passes", stats.passes],
  ];
  $("stats").innerHTML = rows
    .map(([k, v]) => `<div class="stat"><span>${k}</span><span>${v}</span></div>`)
    .join("");
  const ratio = Math.min(1, stats.tris / BUDGET);
  $("budget-fill").style.width = `${(ratio * 100).toFixed(1)}%`;
  $("budget-fill").style.background =
    ratio > 0.95 ? "linear-gradient(90deg,#d1495b,#ef8c3c)" : "linear-gradient(90deg,#6a8b49,#ef8c3c)";
  $("budget-label").textContent = `${stats.tris.toLocaleString()} / ${BUDGET.toLocaleString()} triangle budget (character)`;
  $("stat-badge").textContent = `${stats.parts} parts · ${stats.tris.toLocaleString()} tris · ${stats.ms} ms`;
}

function showMessages(items) {
  $("messages").innerHTML = items
    .map((item) => `<li class="${item.level}">${escapeHtml(item.text)}</li>`)
    .join("");
}

function escapeHtml(text) {
  return String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}

/* --------------------------------------------------------------- build loop */
let timer = null;

function scheduleBuild(delay = 180) {
  clearTimeout(timer);
  timer = setTimeout(() => build(), delay);
}

function build() {
  if (state.compiling) {
    state.pending = true;
    return;
  }
  state.compiling = true;
  state.pending = false;
  const requestId = ++state.requestId;
  setBusy(true);
  worker.postMessage({
    type: "build",
    requestId,
    source: state.source,
    params: { ...state.params },
  });
}

function setBusy(busy) {
  if (!busy) state.compiling = false;
  $("spinner").hidden = !busy;
  $("build-label").textContent = busy ? "building…" : "ready";
  if (!busy && state.pending) build();
}

/* --------------------------------------------------------------------- tabs */
for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    for (const other of document.querySelectorAll(".tab")) {
      other.classList.toggle("active", other === tab);
    }
    for (const panel of document.querySelectorAll("[data-panel]")) {
      panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    }
    if (tab.dataset.tab === "studio") {
      requestAnimationFrame(() => viewer?.resize());
    }
  });
}

/* --------------------------------------------------------------- stage chips */
for (const chip of document.querySelectorAll("[data-view]")) {
  chip.addEventListener("click", () => {
    for (const other of document.querySelectorAll("[data-view]")) {
      other.classList.toggle("active", other === chip);
    }
    viewer?.setView(chip.dataset.view);
  });
}

$("turntable").addEventListener("change", (event) => {
  viewer?.setTurntable(event.target.checked);
});

$("anchors").addEventListener("change", (event) => {
  viewer?.setAnchorsVisible(event.target.checked);
});

$("show-reference").addEventListener("change", (event) => {
  $("reference").hidden = !event.target.checked;
});

/* ------------------------------------------------------------------ exports */
$("export-glb").addEventListener("click", () => {
  if (!state.lastBlob) return;
  download(state.lastBlob, "cappy.glb");
});

$("export-png").addEventListener("click", () => {
  if (!viewer) {
    showMessages([{ level: "warn", text: "PNG snapshots need WebGL — use the .glb export instead" }]);
    return;
  }
  const url = viewer.snapshot();
  const link = document.createElement("a");
  link.href = url;
  link.download = "cappy.png";
  link.click();
});

$("reset").addEventListener("click", () => {
  state.params = Object.fromEntries(SLIDERS.map((s) => [s.key, s.value]));
  state.expression = "happy";
  Object.assign(state.params, EXPRESSIONS.happy.params);
  syncSliders();
  syncExpressionButtons();
  state.framed = false;
  scheduleBuild(0);
});

/* ------------------------------------------------------------------- script */
const sourceArea = $("source");
sourceArea.value = cappySource;
sourceArea.addEventListener("input", () => {
  state.source = sourceArea.value;
  scheduleBuild(400);
});

$("rebuild").addEventListener("click", () => build());

$("download-source").addEventListener("click", () => {
  download(new Blob([state.source], { type: "text/plain" }), "cappy.cozy");
});

$("copy-pipe").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("compiled").textContent ?? "");
  $("copy-pipe").textContent = "Copied";
  setTimeout(() => ($("copy-pipe").textContent = "Copy"), 1200);
});

$("download-pipe").addEventListener("click", () => {
  download(new Blob([$("compiled").textContent ?? ""], { type: "text/plain" }), "cappy.pipe");
});

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* --------------------------------------------------------------------- boot */
buildExpressionButtons();
buildSliders();
$("reference-img").src = new URL("./reference/cappy-sheet.webp", import.meta.url).href;
build();
