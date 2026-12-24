#!/usr/bin/env node
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startControlServer } from "./panel-server.mjs";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 9341;
const DEFAULT_CONTROL_PORT = 9342;
const DEFAULT_PANEL_ALPHA = 0.3;
const DEFAULT_BG_BRIGHTNESS = 1;
const DEFAULT_IDLE_PAUSE_MS = 30000;
const CONFIG_FILE = path.join(HERE, "config.json");
const BG_ID = "codex-starry-bg";
const STYLE_ID = "codex-starry-style";
const MIME_BY_EXT = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
const ASSET_CACHE = new Map();
const ASSET_CACHE_LIMIT = 8;

function log(message) {
  const time = new Date().toISOString().replace("T", " ").slice(0, 19);
  console.log(`[codex-starry ${time}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  console.log(`Usage: node injector.mjs [mode] [options]

Modes:
  --once                 Inject once, verify, and exit (default)
  --watch                Stay connected and re-inject after reloads
  --probe                Print renderer diagnostics without injecting
  --verify               Inject once and exit non-zero if not visible
  --restore              Remove the skin from the running renderer

Options:
  --port <number>        CDP port (default ${DEFAULT_PORT})
  --theme <dir>          Theme folder: background.* plus optional motion.mp4/webm (default ./themes/minecraft)
  --control-port <n>     Local control panel port (default ${DEFAULT_CONTROL_PORT})
  --no-control           Do not start the control panel server
  --panel-alpha <0-1>    Panel opacity, 0 disables overrides (default ${DEFAULT_PANEL_ALPHA})
  --bg-brightness <0-1>  Background wallpaper brightness, 1 = original (default ${DEFAULT_BG_BRIGHTNESS})
  --motion <mode>        auto | off | video (default auto)
  --video <path>         Override the theme's motion loop file
  --idle-pause <ms>      Pause video after losing focus for this long (default ${DEFAULT_IDLE_PAUSE_MS})
  --hold <seconds>       Keep the process alive after --once/--verify
  --bench                Measure CPU for --seconds, then restore
  --seconds <number>     Bench duration (default 30)
  --shot <path>          Save a PNG screenshot after injecting
  --help                 Show this help`);
}

function parseArgs(argv) {
  const options = {
    mode: "once",
    port: DEFAULT_PORT,
    controlPort: DEFAULT_CONTROL_PORT,
    control: true,
    themeDir: path.join(HERE, "themes", "minecraft"),
    panelAlpha: DEFAULT_PANEL_ALPHA,
    bgBrightness: DEFAULT_BG_BRIGHTNESS,
    shot: null,
    motion: "auto",
    videoPath: null,
    idlePauseMs: DEFAULT_IDLE_PAUSE_MS,
    hold: null,
    benchSeconds: 30,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[index];
    };
    if (arg === "--once") options.mode = "once";
    else if (arg === "--watch") options.mode = "watch";
    else if (arg === "--probe") options.mode = "probe";
    else if (arg === "--verify") options.mode = "verify";
    else if (arg === "--restore") options.mode = "restore";
    else if (arg === "--port") options.port = Number(value());
    else if (arg === "--control-port") options.controlPort = Number(value());
    else if (arg === "--no-control") options.control = false;
    else if (arg === "--theme") options.themeDir = path.resolve(value());
    else if (arg === "--panel-alpha") options.panelAlpha = Number(value());
    else if (arg === "--bg-brightness") options.bgBrightness = Number(value());
    else if (arg === "--motion") options.motion = value();
    else if (arg === "--video") options.videoPath = path.resolve(value());
    else if (arg === "--idle-pause") options.idlePauseMs = Number(value());
    else if (arg === "--hold") options.hold = Number(value());
    else if (arg === "--bench") options.mode = "bench";
    else if (arg === "--seconds") options.benchSeconds = Number(value());
    else if (arg === "--shot") options.shot = path.resolve(value());
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("--port must be an integer between 1 and 65535");
  }
  if (!Number.isInteger(options.controlPort) || options.controlPort < 1 || options.controlPort > 65535) {
    throw new Error("--control-port must be an integer between 1 and 65535");
  }
  if (!Number.isFinite(options.panelAlpha) || options.panelAlpha < 0 || options.panelAlpha > 1) {
    throw new Error("--panel-alpha must be a number between 0 and 1");
  }
  if (!Number.isFinite(options.bgBrightness) || options.bgBrightness < 0 || options.bgBrightness > 1) {
    throw new Error("--bg-brightness must be a number between 0 and 1");
  }
  if (!["auto", "off", "video", "none"].includes(options.motion)) {
    throw new Error("--motion must be auto, off, video, or none");
  }
  if (!Number.isFinite(options.idlePauseMs) || options.idlePauseMs < 1000) {
    throw new Error("--idle-pause must be at least 1000 ms");
  }
  return options;
}

async function readAssetDataUrl(filePath, mime, maxBytes = null) {
  const stat = await fs.stat(filePath);
  const key = `${filePath}:${stat.mtimeMs}:${stat.size}`;
  const cached = ASSET_CACHE.get(key);
  if (cached) return cached;

  const bytes = await fs.readFile(filePath);
  if (maxBytes !== null && bytes.length > maxBytes) {
    throw new Error(`motion video is larger than ${maxBytes / 1024 / 1024} MiB`);
  }
  const result = {
    path: filePath,
    bytes: bytes.length,
    dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
  };
  ASSET_CACHE.set(key, result);
  if (ASSET_CACHE.size > ASSET_CACHE_LIMIT) {
    ASSET_CACHE.delete(ASSET_CACHE.keys().next().value);
  }
  return result;
}

async function loadTheme(themeDir) {
  let project = null;
  try {
    project = JSON.parse(await fs.readFile(path.join(themeDir, "project.json"), "utf8"));
  } catch {}
  const entries = await fs.readdir(themeDir, { withFileTypes: true });
  const order = [".webp", ".png", ".jpg", ".jpeg"];
  const byExt = (left, right) =>
    order.indexOf(path.extname(left.name).toLowerCase())
    - order.indexOf(path.extname(right.name).toLowerCase());
  const has = (name) => entries.some((entry) => entry.isFile() && entry.name === name);
  const candidates = entries
    .filter((entry) => entry.isFile() && /^background\.(webp|png|jpe?g)$/i.test(entry.name))
    .sort(byExt);
  if (project?.preview && has(project.preview) && MIME_BY_EXT[path.extname(project.preview).toLowerCase()]) {
    candidates.unshift({ name: project.preview });
  }
  const candidate = candidates[0];
  if (!candidate) {
    throw new Error(`No preview/background image found in ${themeDir}`);
  }
  const imagePath = path.join(themeDir, candidate.name);
  const ext = path.extname(candidate.name).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  const asset = await readAssetDataUrl(imagePath, mime);
  return {
    imagePath,
    bytes: asset.bytes,
    project,
    dataUrl: asset.dataUrl,
  };
}

async function loadVideo(videoPath) {
  const mime = path.extname(videoPath).toLowerCase() === ".webm"
    ? "video/webm"
    : "video/mp4";
  return readAssetDataUrl(videoPath, mime, 20 * 1024 * 1024);
}

async function resolveVideoPath(themeDir, explicit, project) {
  if (explicit) return explicit;
  if (project?.type === "video" && project.file) {
    const candidate = path.join(themeDir, project.file);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {}
  }
  for (const name of ["motion.mp4", "motion.webm"]) {
    const candidate = path.join(themeDir, name);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

async function loadSemantics() {
  const file = path.join(HERE, "semantics.json");
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  if (raw.schema !== "codex-starry-semantics/1") {
    throw new Error(`${file} has an unsupported schema`);
  }
  for (const key of ["main", "sidebar"]) {
    if (!Array.isArray(raw[key]) || raw[key].length === 0) {
      throw new Error(`${file} is missing "${key}"`);
    }
  }
  return raw;
}

function buildCss(panelAlpha, bgBrightness) {
  const rules = [`html,
body {
  background-color: transparent !important;
  background-image: none !important;
}`];
  rules.push(`[data-codex-starry-surface],
[data-codex-starry-surface]::before,
[data-codex-starry-surface]::after {
  background-color: transparent !important;
  background-image: none !important;
  box-shadow: none !important;
}`);
  if (panelAlpha > 0 && panelAlpha < 1) {
    const headerScrim = Math.min(0.88, Math.max(0.68, panelAlpha + 0.38));
    const footerScrim = Math.min(0.82, Math.max(0.55, panelAlpha + 0.3));
    const fadeColor = (alpha) => `rgba(8, 13, 24, ${Number(alpha.toFixed(4))})`;
    rules.push(`[data-codex-starry-main] {
  background-color: rgba(8, 13, 24, ${panelAlpha}) !important;
  background-image: none !important;
}
[data-codex-starry-main]::before,
[data-codex-starry-main]::after {
  background: transparent !important;
  background-image: none !important;
}
[data-codex-starry-sidebar],
[data-codex-starry-sidebar]::before,
[data-codex-starry-sidebar]::after,
[data-codex-starry-panel],
[data-codex-starry-panel]::before,
[data-codex-starry-panel]::after {
  background-color: rgba(17, 24, 39, ${panelAlpha}) !important;
  background-image: none !important;
}
[data-codex-starry-sidebar],
[data-codex-starry-panel] {
  --app-shell-panel-background: rgba(17, 24, 39, ${panelAlpha}) !important;
}`);
    rules.push(`.codex-starry-fade {
  position: absolute;
  left: 0;
  right: 0;
  z-index: 10;
  pointer-events: none;
}
.codex-starry-fade-top {
  top: 0;
  height: clamp(64px, 10vh, 88px);
  background: linear-gradient(to bottom, ${fadeColor(headerScrim)}, ${fadeColor(headerScrim * 0.95)} 38%, ${fadeColor(headerScrim * 0.75)} 52%, ${fadeColor(headerScrim * 0.22)} 75%, ${fadeColor(headerScrim * 0.04)} 90%, transparent) !important;
}
.codex-starry-fade-bottom {
  bottom: 0;
  height: clamp(88px, 16vh, 132px);
  background: linear-gradient(to bottom, transparent, ${fadeColor(footerScrim * 0.3)} 30%, ${fadeColor(footerScrim * 0.65)} 70%, ${fadeColor(footerScrim)} 100%) !important;
}`);
  }
  rules.push(`${"#codex-starry-bg"} .starry-poster {
  position: absolute;
  inset: 0;
  background-size: cover;
  background-position: center center;
  background-repeat: no-repeat;
  transform-origin: center center;
  will-change: transform;
  opacity: 1;
}`);
  rules.push(`#codex-starry-bg .starry-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
  transition: opacity 600ms linear;
  pointer-events: none;
}`);
  const dim = Math.max(0, Math.min(1, 1 - (Number.isFinite(bgBrightness) ? bgBrightness : 1)));
  rules.push(`#codex-starry-bg .starry-dim {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, ${dim});
  pointer-events: none;
}`);
  return rules.join("\n");
}

function buildNodeCss() {
  return [
    "position: fixed !important",
    "inset: 0 !important",
    "z-index: -1 !important",
    "pointer-events: none !important",
    "overflow: hidden !important",
    "background-color: #080d18 !important",
  ].join(";") + ";";
}

function buildRuntime({ css, nodeCss, semantics, panelAlpha, motion, videoUrl, posterUrl, idlePauseMs }) {
  const payload = JSON.stringify({
    css,
    nodeCss,
    semantics,
    panelAlpha,
    motion,
    videoUrl,
    posterUrl,
    idlePauseMs,
  });
  return `(() => {
  const CONFIG = ${payload};
  const BG_ID = ${JSON.stringify(BG_ID)};
  const STYLE_ID = ${JSON.stringify(STYLE_ID)};
  const applyPanels = () => {
    try {
      const SURFACE = "data-codex-starry-surface";
      const MAIN = "data-codex-starry-main";
      const SIDEBAR = "data-codex-starry-sidebar";
      const PANEL = "data-codex-starry-panel";
      const POSITION = "data-codex-starry-position";
      const MARKERS = [SURFACE, MAIN, SIDEBAR, PANEL];
      const desiredSurface = new Set();
      const desiredMain = new Set();
      const desiredSidebar = new Set();
      const desiredPanel = new Set();
      const clearMarkers = () => {
        for (const marker of MARKERS) {
          for (const element of document.querySelectorAll("[" + marker + "]")) {
            element.removeAttribute(marker);
          }
        }
      };
      const clearOwnedFades = () => {
        for (const element of document.querySelectorAll(".codex-starry-fade")) {
          element.remove();
        }
      };
      const clearPositions = () => {
        for (const element of document.querySelectorAll("[" + POSITION + "]")) {
          const previous = element.getAttribute(POSITION);
          if (previous) element.style.setProperty("position", previous);
          else element.style.removeProperty("position");
          element.removeAttribute(POSITION);
        }
      };
      const isVisible = (rect) => rect.width > 0 && rect.height > 0;
      const querySemantic = (key) => {
        const result = new Set();
        for (const selector of CONFIG.semantics[key] || []) {
          try {
            for (const element of document.querySelectorAll(selector)) result.add(element);
          } catch (error) {}
        }
        return [...result];
      };
      const isSettings = () => {
        for (const selector of CONFIG.semantics.settingsHints || []) {
          try {
            for (const element of document.querySelectorAll(selector)) {
              if (isVisible(element.getBoundingClientRect())) return true;
            }
          } catch (error) {}
        }
        return false;
      };
      if (!(CONFIG.panelAlpha > 0 && CONFIG.panelAlpha < 1) || isSettings()) {
        clearMarkers();
        clearOwnedFades();
        clearPositions();
        return;
      }
      const backgroundPainted = (style) => {
        if (!style) return false;
        const color = style.backgroundColor;
        const image = style.backgroundImage;
        return Boolean(
          (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)")
          || (image && image !== "none" && image.indexOf("url(") === -1)
        );
      };
      const pseudoPainted = (element, pseudo) => {
        const style = getComputedStyle(element, pseudo);
        return style.content !== "none" && backgroundPainted(style);
      };
      const isOwned = (element) => {
        if (!element || !element.closest) return false;
        return Boolean(element.closest("#" + BG_ID)) || element.classList.contains("codex-starry-fade");
      };
      const markPaintedSurface = (element) => {
        if (!element || element === document.body || element === document.documentElement || isOwned(element)) return;
        if (
          element.hasAttribute(SURFACE)
          || backgroundPainted(getComputedStyle(element))
          || pseudoPainted(element, "::before")
          || pseudoPainted(element, "::after")
        ) {
          desiredSurface.add(element);
        }
      };
      const markAncestors = (element) => {
        let ancestor = element.parentElement;
        while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
          if (!isOwned(ancestor)) desiredSurface.add(ancestor);
          ancestor = ancestor.parentElement;
        }
      };
      const overlapRatio = (left, right) => {
        const width = Math.max(0, Math.min(left.right, right.right) - Math.max(left.left, right.left));
        const height = Math.max(0, Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top));
        const intersection = width * height;
        const smaller = Math.min(left.width * left.height, right.width * right.height);
        return smaller > 0 ? intersection / smaller : 0;
      };
      const minimumWidth = Math.max(280, innerWidth * 0.2);
      const minimumHeight = Math.max(220, innerHeight * 0.35);
      const overlayWidth = Math.max(280, innerWidth * 0.25);
      const mainSurfaces = querySemantic("main").filter((element) => {
        if (isOwned(element)) return false;
        const rect = element.getBoundingClientRect();
        return rect.width >= minimumWidth && rect.height >= minimumHeight;
      });
      const sidebarSurfaces = querySemantic("sidebar").filter((element) => {
        if (isOwned(element)) return false;
        const rect = element.getBoundingClientRect();
        return rect.width >= 140 && rect.height >= Math.max(180, innerHeight * 0.4);
      });
      const semanticSet = new Set([...mainSurfaces, ...sidebarSurfaces]);
      for (const surface of semanticSet) markAncestors(surface);
      for (const child of document.body.children) {
        if (isOwned(child)) continue;
        const rect = child.getBoundingClientRect();
        if (rect.width >= innerWidth * 0.5 && rect.height >= innerHeight * 0.5) {
          markPaintedSurface(child);
        }
      }
      for (const surface of semanticSet) {
        const surfaceRect = surface.getBoundingClientRect();
        let branch = surface.parentElement;
        let depth = 0;
        while (branch && branch !== document.body && depth < 5) {
          const container = branch.parentElement;
          if (!container) break;
          for (const sibling of container.children) {
            if (sibling === branch || semanticSet.has(sibling) || isOwned(sibling)) continue;
            const rect = sibling.getBoundingClientRect();
            if (rect.width < overlayWidth || rect.height < 56) continue;
            if (overlapRatio(rect, surfaceRect) < 0.45) continue;
            const style = getComputedStyle(sibling);
            if (
              style.pointerEvents === "none"
              || sibling.getAttribute("aria-hidden") === "true"
              || style.position === "absolute"
              || style.position === "fixed"
            ) {
              markPaintedSurface(sibling);
            }
          }
          branch = container;
          depth += 1;
        }
      }
      for (const mainSurface of mainSurfaces) {
        for (const element of mainSurface.querySelectorAll("div, footer, header, section")) {
          if (semanticSet.has(element) || isOwned(element)) continue;
          const rect = element.getBoundingClientRect();
          if (rect.width < overlayWidth || rect.height < 56) continue;
          const style = getComputedStyle(element);
          if (
            style.position === "absolute"
            || style.position === "fixed"
            || style.pointerEvents === "none"
            || element.getAttribute("aria-hidden") === "true"
          ) {
            markPaintedSurface(element);
          }
        }
      }
      for (const mainSurface of mainSurfaces) {
        desiredMain.add(mainSurface);
        const mainRect = mainSurface.getBoundingClientRect();
        const panelMinimumHeight = Math.max(280, mainRect.height * 0.5);
        for (const element of mainSurface.querySelectorAll("div, aside, section")) {
          if (semanticSet.has(element) || isOwned(element)) continue;
          const rect = element.getBoundingClientRect();
          if (rect.width < Math.max(220, innerWidth * 0.14) || rect.height < panelMinimumHeight) continue;
          const style = getComputedStyle(element);
          if (style.position === "static") continue;
          if (backgroundPainted(style)) desiredPanel.add(element);
        }
      }
      for (const sidebar of sidebarSurfaces) desiredSidebar.add(sidebar);
      for (const element of document.querySelectorAll("[" + POSITION + "]")) {
        if (desiredMain.has(element)) continue;
        const previous = element.getAttribute(POSITION);
        if (previous) element.style.setProperty("position", previous);
        else element.style.removeProperty("position");
        element.removeAttribute(POSITION);
      }
      const existingFades = new Set(document.querySelectorAll(".codex-starry-fade"));
      for (const mainSurface of mainSurfaces) {
        if (!mainSurface.hasAttribute(POSITION) && getComputedStyle(mainSurface).position === "static") {
          mainSurface.setAttribute(POSITION, mainSurface.style.getPropertyValue("position"));
          mainSurface.style.setProperty("position", "relative");
        }
        for (const kind of ["top", "bottom"]) {
          const className = "codex-starry-fade-" + kind;
          let fade = null;
          for (const child of mainSurface.children) {
            if (child.classList && child.classList.contains(className)) {
              fade = child;
              break;
            }
          }
          if (!fade) {
            fade = document.createElement("div");
            fade.className = "codex-starry-fade " + className;
            mainSurface.appendChild(fade);
          }
          existingFades.delete(fade);
        }
      }
      for (const staleFade of existingFades) staleFade.remove();
      const syncMarker = (attribute, desired) => {
        for (const element of document.querySelectorAll("[" + attribute + "]")) {
          if (!desired.has(element)) element.removeAttribute(attribute);
        }
        for (const element of desired) {
          if (!element.hasAttribute(attribute)) element.setAttribute(attribute, "");
        }
      };
      syncMarker(SURFACE, desiredSurface);
      syncMarker(MAIN, desiredMain);
      syncMarker(SIDEBAR, desiredSidebar);
      syncMarker(PANEL, desiredPanel);
    } catch (error) {
      /* panel styling is best effort */
    }
  };
  let posterNode = null;
  let videoNode = null;
  const motionState = {
    battery: null,
    videoFailed: false,
    unfocusedAt: document.hasFocus() ? 0 : Date.now(),
    idleTimer: null,
  };
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const isHidden = () => document.visibilityState === "hidden";
  const currentBattery = () => motionState.battery || window.__codexStarryBattery || null;
  const isBattery = () => {
    const battery = currentBattery();
    return Boolean(battery && !battery.charging);
  };
  const isIdle = () => !document.hasFocus() && motionState.unfocusedAt > 0
    && Date.now() - motionState.unfocusedAt >= CONFIG.idlePauseMs;
  const decideMode = () => {
    if (CONFIG.motion === "off" || reducedMotion.matches) return "static";
    if (isHidden() || (CONFIG.motion === "auto" && isIdle())) return "paused";
    if (CONFIG.motion === "video") return motionState.videoFailed ? "static" : "video";
    if (isBattery()) return "static";
    if (motionState.videoFailed) return "static";
    return "video";
  };
  const applyMode = () => {
    if (!posterNode) return;
    const root = document.getElementById(BG_ID);
    if (!root) return;
    const mode = decideMode();
    root.classList.toggle("starry-paused", mode === "paused");
    if (mode === "paused") {
      if (videoNode) videoNode.pause();
      posterNode.style.opacity = "1";
      return;
    }
    if (mode === "video" && videoNode) {
      posterNode.style.opacity = "1";
      videoNode.style.opacity = "1";
      if (videoNode.paused) {
        const played = videoNode.play();
        if (played && typeof played.catch === "function") {
          played.catch(() => {
            motionState.videoFailed = true;
            applyMode();
          });
        }
      }
      return;
    }
    if (videoNode) {
      videoNode.pause();
      videoNode.style.opacity = "0";
    }
    posterNode.style.opacity = "1";
  };
  window.__codexStarryApplyMode = applyMode;
  const setAppearance = (css, panelAlpha) => {
    if (typeof css === "string") CONFIG.css = css;
    if (Number.isFinite(panelAlpha)) CONFIG.panelAlpha = panelAlpha;
    const style = document.getElementById(STYLE_ID);
    if (style && style.textContent !== CONFIG.css) style.textContent = CONFIG.css;
    if (document.body) {
      applyPanels();
      window.__codexStarryApplyMode?.();
    }
    return true;
  };
  window.__codexStarrySetAppearance = setAppearance;
  const readBattery = async (bind) => {
    try {
      if (!navigator.getBattery) return;
      const battery = await navigator.getBattery();
      motionState.battery = { charging: battery.charging, level: battery.level };
      window.__codexStarryBattery = motionState.battery;
      if (bind) {
        battery.addEventListener("chargingchange", () => {
          motionState.battery = { charging: battery.charging, level: battery.level };
          window.__codexStarryApplyMode?.();
        });
        battery.addEventListener("levelchange", () => {
          motionState.battery = { charging: battery.charging, level: battery.level };
          window.__codexStarryApplyMode?.();
        });
      }
      applyMode();
    } catch (error) {
      motionState.battery = null;
    }
  };
  const bindMotion = () => {
    if (window.__codexStarryMotionBound) {
      readBattery(false);
      applyMode();
      return;
    }
    window.__codexStarryMotionBound = true;
    window.addEventListener("focus", () => {
      motionState.unfocusedAt = 0;
      if (motionState.idleTimer) clearTimeout(motionState.idleTimer);
      motionState.idleTimer = null;
      window.__codexStarryApplyMode?.();
    });
    window.addEventListener("blur", () => {
      motionState.unfocusedAt = Date.now();
      if (motionState.idleTimer) clearTimeout(motionState.idleTimer);
      motionState.idleTimer = setTimeout(() => window.__codexStarryApplyMode?.(), CONFIG.idlePauseMs + 100);
      window.__codexStarryApplyMode?.();
    });
    document.addEventListener("visibilitychange", () => window.__codexStarryApplyMode?.());
    if (reducedMotion.addEventListener) reducedMotion.addEventListener("change", () => window.__codexStarryApplyMode?.());
    if (videoNode) {
      videoNode.addEventListener("error", () => {
        motionState.videoFailed = true;
        window.__codexStarryApplyMode?.();
      });
    }
    readBattery(true);
    setInterval(() => readBattery(false), 60000);
  };
  const install = () => {
    try {
      if (!document.body) return false;
      const container = document.head || document.documentElement;
      let style = document.getElementById(STYLE_ID);
      if (!style) {
        style = document.createElement("style");
        style.id = STYLE_ID;
      }
      if (style.textContent !== CONFIG.css) style.textContent = CONFIG.css;
      if (!style.isConnected) container.appendChild(style);
      let node = document.getElementById(BG_ID);
      if (!node) {
        node = document.createElement("div");
        node.id = BG_ID;
        node.setAttribute("aria-hidden", "true");
      }
      node.style.cssText = CONFIG.nodeCss;
      if (!node.isConnected) {
        document.body.appendChild(node);
      }
      let poster = node.querySelector(".starry-poster");
      if (!poster) {
        poster = document.createElement("div");
        poster.className = "starry-poster";
        node.prepend(poster);
      }
      if (CONFIG.posterUrl) {
        poster.style.backgroundImage = 'url("' + CONFIG.posterUrl + '")';
      }
      poster.style.opacity = "1";
      if (CONFIG.videoUrl) {
        let video = node.querySelector("video.starry-video");
        if (!video) {
          video = document.createElement("video");
          video.className = "starry-video";
          video.muted = true;
          video.loop = true;
          video.autoplay = true;
          video.playsInline = true;
          video.preload = "auto";
          video.disablePictureInPicture = true;
          video.setAttribute("muted", "");
          video.setAttribute("playsinline", "");
          video.src = CONFIG.videoUrl;
          node.appendChild(video);
        } else if (video.src !== CONFIG.videoUrl) {
          video.src = CONFIG.videoUrl;
        }
      } else {
        for (const video of node.querySelectorAll("video.starry-video")) {
          video.pause();
          video.removeAttribute("src");
          video.load();
          video.remove();
        }
      }
      let dimLayer = node.querySelector(".starry-dim");
      if (!dimLayer) {
        dimLayer = document.createElement("div");
        dimLayer.className = "starry-dim";
      }
      if (node.lastElementChild !== dimLayer) node.appendChild(dimLayer);
      posterNode = poster;
      videoNode = node.querySelector("video.starry-video");
      applyPanels();
      applyMode();
      bindMotion();
      window.__codexStarryConfig = CONFIG;
      return true;
    } catch (error) {
      return false;
    }
  };
  window.__codexStarryInstall = install;
  install();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install, { once: true });
  }
  window.addEventListener("pageshow", install);
  if (window.__codexStarryReconcile) {
    clearInterval(window.__codexStarryReconcile);
  }
  window.__codexStarryReconcile = setInterval(() => {
    applyPanels();
    window.__codexStarryApplyMode?.();
  }, 5000);
  if (window.__codexStarryObserver) {
    window.__codexStarryObserver.disconnect();
  }
  const isOwnedNode = (node) => Boolean(
    node
    && node.closest
    && (node.closest("#" + BG_ID) || node.classList.contains("codex-starry-fade"))
  );
  const matchesSemanticNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const selectors = [
      ...(CONFIG.semantics.main || []),
      ...(CONFIG.semantics.sidebar || []),
      ...(CONFIG.semantics.settingsHints || []),
    ];
    for (const selector of selectors) {
      try {
        if (node.matches(selector) || node.querySelector(selector)) return true;
      } catch (error) {}
    }
    return false;
  };
  const shouldRefreshPanels = (mutations) => {
    for (const mutation of mutations) {
      if (mutation.target === document.body || mutation.target === document.documentElement) return true;
      for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
        if (node.nodeType !== 1) continue;
        if (isOwnedNode(node)) continue;
        if (matchesSemanticNode(node)) return true;
        const parent = node.parentElement;
        if (parent && parent.matches("main, [role='main'], aside, [role='complementary']")) return true;
      }
    }
    return false;
  };
  const observer = new MutationObserver((mutations) => {
    if (!document.getElementById(BG_ID) || !document.getElementById(STYLE_ID)) {
      window.__codexStarryInstall?.();
    } else if (shouldRefreshPanels(mutations)) {
      applyPanels();
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.__codexStarryObserver = observer;
  return true;
})();`;
}

function buildProbeExpression(semantics) {
  const payload = JSON.stringify(semantics);
  return `(async () => {
  const SEMANTICS = ${payload};
  const node = document.getElementById(${JSON.stringify(BG_ID)});
  const style = node ? getComputedStyle(node) : null;
  const poster = node ? node.querySelector(".starry-poster") : null;
  const video = node ? node.querySelector("video.starry-video") : null;
  const rect = node ? node.getBoundingClientRect() : null;
  const inspectSelector = (selector) => {
    try {
      const nodes = [...document.querySelectorAll(selector)];
      if (nodes.length === 0) return { selector, found: false, count: 0, visible: 0 };
      const visible = nodes
        .map((element) => {
          const bounds = element.getBoundingClientRect();
          return { element, area: bounds.width * bounds.height, bounds };
        })
        .filter((item) => item.bounds.width > 0 && item.bounds.height > 0)
        .sort((left, right) => right.area - left.area);
      if (visible.length === 0) {
        return { selector, found: true, count: nodes.length, visible: 0 };
      }
      const largest = visible[0];
      const computed = getComputedStyle(largest.element);
      return {
        selector,
        found: true,
        count: nodes.length,
        visible: visible.length,
        rect: [Math.round(largest.bounds.width), Math.round(largest.bounds.height)],
        background: computed.backgroundColor,
        backgroundImage: computed.backgroundImage.slice(0, 64),
        position: computed.position,
        pointerEvents: computed.pointerEvents,
      };
    } catch (error) {
      return { selector, found: false, error: String(error) };
    }
  };
  const semantic = {};
  for (const [key, list] of Object.entries(SEMANTICS)) {
    if (!Array.isArray(list)) continue;
    semantic[key] = list.map(inspectSelector);
  }
  const markerSummary = (attribute) => {
    const nodes = [...document.querySelectorAll("[" + attribute + "]")];
    return {
      count: nodes.length,
      visible: nodes.filter((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      }).length,
    };
  };
  const fades = [...document.querySelectorAll(".codex-starry-fade")].map((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      className: element.className,
      rect: [Math.round(bounds.width), Math.round(bounds.height)],
      background: getComputedStyle(element).backgroundImage.slice(0, 64),
    };
  });
  const settingsPage = (SEMANTICS.settingsHints || []).some((selector) => {
    try {
      return [...document.querySelectorAll(selector)].some((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      });
    } catch (error) {
      return false;
    }
  });
  let battery = null;
  try {
    if (navigator.getBattery) {
      const value = await navigator.getBattery();
      battery = { charging: value.charging, level: value.level };
    }
  } catch (error) {
    battery = null;
  }
  return {
    href: location.href,
    viewport: [innerWidth, innerHeight],
    hasNode: Boolean(node),
    hasStyle: Boolean(document.getElementById(${JSON.stringify(STYLE_ID)})),
    motion: window.__codexStarryConfig?.motion ?? null,
    backgroundImage: poster ? getComputedStyle(poster).backgroundImage.slice(0, 64) : null,
    zIndex: style ? style.zIndex : null,
    pointerEvents: style ? style.pointerEvents : null,
    backgroundSize: style ? style.backgroundSize : null,
    video: video ? {
      paused: video.paused,
      readyState: video.readyState,
      currentTime: Number(video.currentTime.toFixed(2)),
      frames: video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : null,
      dropped: video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().droppedVideoFrames : null,
      width: video.videoWidth,
      height: video.videoHeight,
      error: video.error ? video.error.message : null,
    } : null,
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    battery,
    covers: rect ? rect.width >= innerWidth - 1 && rect.height >= innerHeight - 1 : false,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    htmlBackground: getComputedStyle(document.documentElement).backgroundColor,
    settingsPage,
    semantic,
    markers: {
      surface: markerSummary("data-codex-starry-surface"),
      main: markerSummary("data-codex-starry-main"),
      sidebar: markerSummary("data-codex-starry-sidebar"),
      panel: markerSummary("data-codex-starry-panel"),
      fades,
    },
  };
})()`;
}

class CdpSession {
  constructor(webSocketUrl) {
    this.ws = new WebSocket(webSocketUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  static async connect(webSocketUrl) {
    const session = new CdpSession(webSocketUrl);
    await session.open();
    return session;
  }

  async open() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { this.ws.close(); } catch {}
        reject(new Error("CDP WebSocket open timed out"));
      }, 5000);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket open failed"));
      }, { once: true });
    });
    this.ws.addEventListener("message", (event) => this.onMessage(event));
    this.ws.addEventListener("close", () => this.onClose());
  }

  onMessage(event) {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      this.close();
      return;
    }
    if (message.id) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(message.id);
      if (message.error) {
        waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    for (const listener of this.listeners.get(message.method) ?? []) {
      try {
        listener(message.params ?? {});
      } catch (error) {
        log(`listener for ${message.method} failed: ${error.message}`);
      }
    }
  }

  on(method, listener) {
    const listeners = this.listeners.get(method) ?? [];
    listeners.push(listener);
    this.listeners.set(method, listeners);
  }

  send(method, params = {}, timeoutMs = 10000) {
    if (this.closed) return Promise.reject(new Error("CDP session is closed"));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
        this.close();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate(expression, timeoutMs = 15000) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    }, timeoutMs);
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`Renderer evaluation failed: ${detail}`);
    }
    return result.result?.value;
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("CDP session closed"));
    }
    this.pending.clear();
    this.resolveClosed();
  }

  close() {
    try { this.ws.close(); } catch {}
    this.onClose();
  }
}

async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error(`CDP list returned HTTP ${response.status}`);
  const list = await response.json();
  if (!Array.isArray(list)) throw new Error("CDP target list was not an array");
  return list;
}

function pickTarget(list) {
  const pages = list.filter((item) => {
    if (item?.type !== "page" || typeof item.url !== "string" || !item.url.startsWith("app://")) return false;
    return typeof item.webSocketDebuggerUrl === "string";
  });
  const isMain = (item) => {
    try {
      const pathname = new URL(item.url).pathname;
      return pathname === "/index.html" && !pathname.includes("avatar-overlay");
    } catch {
      return false;
    }
  };
  return pages.find(isMain) ?? pages.find((item) => !item.url.includes("avatar-overlay")) ?? pages[0] ?? null;
}

async function findTarget(port) {
  return pickTarget(await listTargets(port));
}

async function connectToTarget(target) {
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  await session.send("Runtime.enable");
  await session.send("Page.enable");
  return session;
}

async function installPayload(session, runtime) {
  const registered = await session.send("Page.addScriptToEvaluateOnNewDocument", { source: runtime });
  await session.evaluate(runtime);
  return registered?.identifier ?? null;
}

async function probe(session, probeExpression) {
  return session.evaluate(probeExpression);
}

function isVisible(result) {
  return Boolean(
    result
    && result.hasNode
    && result.hasStyle
    && result.covers
    && typeof result.backgroundImage === "string"
    && result.backgroundImage.startsWith("url(")
    && result.zIndex === "-1"
    && result.pointerEvents === "none",
  );
}

async function capture(session, outputPath) {
  const { data } = await session.send("Page.captureScreenshot", { format: "png" }, 20000);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, Buffer.from(data, "base64"));
  log(`screenshot saved to ${outputPath}`);
}

function parseCpuTime(value) {
  const parts = String(value).trim().split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(value) || 0;
}

async function findCodexPids() {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,command="], {
    maxBuffer: 32 * 1024 * 1024,
  });
  const renderers = [];
  const gpus = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (!command.includes("ChatGPT.app/Contents/Frameworks")) continue;
    if (command.includes("--type=renderer")) renderers.push(pid);
    if (command.includes("--type=gpu-process")) gpus.push(pid);
  }
  let windowServer = null;
  try {
    const { stdout: output } = await execFileAsync("pgrep", ["-x", "WindowServer"]);
    windowServer = Number(output.trim().split("\n")[0]) || null;
  } catch {}
  return { renderers, gpus, windowServer, injector: process.pid };
}

async function readCpuTimes(pids) {
  const unique = [...new Set(pids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const { stdout } = await execFileAsync("ps", ["-o", "pid=,time=", "-p", unique.join(",")]);
  const map = new Map();
  for (const line of stdout.trim().split("\n")) {
    const match = /^\s*(\d+)\s+([\d:.]+)$/.exec(line);
    if (!match) continue;
    map.set(Number(match[1]), parseCpuTime(match[2]));
  }
  return map;
}

function sumCpu(map, pids) {
  return pids.reduce((total, pid) => total + (map.get(pid) ?? 0), 0);
}

async function readPowerSnapshot(pids) {
  try {
    const { stdout } = await execFileAsync(
      "top",
      ["-l", "2", "-n", "80", "-o", "cpu", "-stats", "pid,command,cpu,power"],
      { maxBuffer: 8 * 1024 * 1024 },
    );
    const wanted = new Set(pids.filter(Boolean));
    const map = new Map();
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.+?)\s+([\d.]+)\s+([\d.]+)\s*$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!wanted.has(pid)) continue;
      map.set(pid, { cpu: Number(match[3]), power: Number(match[4]) });
    }
    return map;
  } catch {
    return null;
  }
}

function sumPower(powerMap, pids) {
  if (!powerMap) return null;
  return pids.reduce((total, pid) => total + (powerMap.get(pid)?.power ?? 0), 0);
}

function signed64(value) {
  return value > 2n ** 63n ? value - 2n ** 64n : value;
}

async function readBatteryWatts() {
  try {
    const { stdout } = await execFileAsync("ioreg", ["-rn", "AppleSmartBattery"], {
      maxBuffer: 2 * 1024 * 1024,
    });
    const voltage = /"Voltage"\s*=\s*(\d+)/.exec(stdout);
    const amperage = /"InstantAmperage"\s*=\s*(\d+)/.exec(stdout);
    const external = /"ExternalConnected"\s*=\s*(Yes|No)/.exec(stdout);
    if (!voltage || !amperage) return null;
    if (external && external[1] === "Yes") return { watts: null, external: true };
    const amps = Number(signed64(BigInt(amperage[1]))) / 1000;
    const volts = Number(voltage[1]) / 1000;
    return { watts: Number((volts * amps).toFixed(2)), external: false };
  } catch {
    return null;
  }
}

async function sampleBatteryWatts(ms, intervalMs = 2000) {
  const samples = [];
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const sample = await readBatteryWatts();
    if (sample?.watts !== null && sample?.watts !== undefined) samples.push(sample.watts);
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
  if (samples.length === 0) return null;
  const average = samples.reduce((total, value) => total + value, 0) / samples.length;
  return {
    average: Number(average.toFixed(2)),
    min: Math.min(...samples),
    max: Math.max(...samples),
    samples: samples.length,
  };
}

async function runBench(options, runtime, probeExpression) {
  const target = await findTarget(options.port);
  if (!target) throw new Error(`No Codex app:// page found on port ${options.port}`);
  const session = await connectToTarget(target);
  try {
    let injected = null;
    if (options.motion !== "none") {
      await installPayload(session, runtime);
      injected = await probe(session, probeExpression);
    }
    if (options.motion === "video") {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        injected = await probe(session, probeExpression);
        if (injected?.video?.error) break;
        if (injected?.video?.readyState >= 2 && !injected.video.paused && injected.video.currentTime > 0.5) break;
        await sleep(500);
      }
    }
    log(`bench ${options.motion}: warmup 3s`);
    await sleep(3000);
    const pids = await findCodexPids();
    const all = [...pids.renderers, ...pids.gpus, pids.windowServer, pids.injector].filter(Boolean);
    const before = await probe(session, probeExpression);
    const startedAt = Date.now();
    const start = await readCpuTimes(all);
    const batteryWatts = sampleBatteryWatts(options.benchSeconds * 1000);
    await sleep(options.benchSeconds * 1000);
    const systemWatts = await batteryWatts;
    const after = await probe(session, probeExpression);
    const end = await readCpuTimes(all);
    const elapsed = (Date.now() - startedAt) / 1000;
    const measure = (list) => {
      const seconds = Math.max(0, sumCpu(end, list) - sumCpu(start, list));
      return {
        seconds: Number(seconds.toFixed(2)),
        percent: Number((seconds / elapsed * 100).toFixed(1)),
      };
    };
    const renderer = measure(pids.renderers);
    const gpu = measure(pids.gpus);
    const windowServer = measure([pids.windowServer]);
    const injector = measure([pids.injector]);
    const power = await readPowerSnapshot(all);
    const framesBefore = before?.video?.frames;
    const framesAfter = after?.video?.frames;
    const presentedFps = Number.isFinite(framesBefore) && Number.isFinite(framesAfter)
      ? Number(((framesAfter - framesBefore) / elapsed).toFixed(1))
      : null;
    const report = {
      mode: options.motion,
      seconds: Number(elapsed.toFixed(1)),
      video: injected?.video ?? null,
      videoAfter: after?.video ?? null,
      presentedFps,
      cpuSeconds: {
        renderer: renderer.seconds,
        gpu: gpu.seconds,
        windowServer: windowServer.seconds,
        injector: injector.seconds,
      },
      cpuPercent: {
        renderer: renderer.percent,
        gpu: gpu.percent,
        windowServer: windowServer.percent,
        injector: injector.percent,
      },
      totalCpuPercent: Number((renderer.percent + gpu.percent + windowServer.percent + injector.percent).toFixed(1)),
      powerSnapshot: power ? {
        renderer: sumPower(power, pids.renderers),
        gpu: sumPower(power, pids.gpus),
        windowServer: sumPower(power, [pids.windowServer]),
        injector: sumPower(power, [pids.injector]),
      } : null,
      systemWatts,
      battery: injected?.battery ?? null,
    };
    console.log(`BENCH ${JSON.stringify(report)}`);
    await session.evaluate(`(() => {
      const node = document.getElementById(${JSON.stringify(BG_ID)});
      if (node) {
        const video = node.querySelector("video");
        if (video) video.pause();
        node.remove();
      }
      return true;
    })()`);
  } finally {
    session.close();
  }
}

async function runOnce(options, runtime, probeExpression, holdMs = 0) {
  const target = await findTarget(options.port);
  if (!target) throw new Error(`No Codex app:// page found on port ${options.port}`);
  const session = await connectToTarget(target);
  try {
    await installPayload(session, runtime);
    if (holdMs > 0) await sleep(holdMs);
    const result = await probe(session, probeExpression);
    if (options.shot) await capture(session, options.shot);
    return result;
  } finally {
    session.close();
  }
}

async function runRestore(options) {
  const target = await findTarget(options.port);
  if (!target) {
    log("no Codex page found; nothing to restore");
    return;
  }
  const session = await connectToTarget(target);
  try {
    await session.evaluate(buildRestoreExpression());
    log("skin removed from current renderer");
  } finally {
    session.close();
  }
}

function buildRestoreExpression() {
  return `(() => {
      const node = document.getElementById(${JSON.stringify(BG_ID)});
      if (node) {
        const video = node.querySelector("video");
        if (video) video.pause();
        node.remove();
      }
      document.getElementById(${JSON.stringify(STYLE_ID)})?.remove();
      for (const element of document.querySelectorAll("[data-codex-starry-position]")) {
        const previous = element.getAttribute("data-codex-starry-position");
        if (previous) element.style.setProperty("position", previous);
        else element.style.removeProperty("position");
        element.removeAttribute("data-codex-starry-position");
      }
      for (const attribute of [
        "data-codex-starry-surface",
        "data-codex-starry-main",
        "data-codex-starry-sidebar",
        "data-codex-starry-panel",
      ]) {
        for (const element of document.querySelectorAll("[" + attribute + "]")) {
          element.removeAttribute(attribute);
        }
      }
      for (const element of document.querySelectorAll(".codex-starry-fade")) {
        element.remove();
      }
      if (window.__codexStarryObserver) {
        window.__codexStarryObserver.disconnect();
        delete window.__codexStarryObserver;
      }
      if (window.__codexStarryReconcile) {
        clearInterval(window.__codexStarryReconcile);
        delete window.__codexStarryReconcile;
      }
      delete window.__codexStarryInstall;
      delete window.__codexStarryMotionBound;
      delete window.__codexStarryApplyMode;
      delete window.__codexStarrySetAppearance;
      delete window.__codexStarryConfig;
      return true;
    })()`;
}

async function buildPayload({ themeDir, motion, panelAlpha, bgBrightness, idlePauseMs, videoPath = null }, semantics) {
  const theme = await loadTheme(themeDir);
  const css = buildCss(panelAlpha, bgBrightness);
  const nodeCss = buildNodeCss();
  let videoUrl = null;
  let video = null;
  if (motion === "auto" || motion === "video") {
    try {
      const resolvedVideoPath = await resolveVideoPath(themeDir, videoPath, theme.project);
      if (!resolvedVideoPath) {
        log(`motion=${motion}, no loop video in ${path.basename(themeDir)}; static preview only`);
      } else {
        video = await loadVideo(resolvedVideoPath);
        videoUrl = video.dataUrl;
        log(`motion=${motion}, video ${path.basename(resolvedVideoPath)} ${(video.bytes / 1024).toFixed(0)} KiB inline`);
      }
    } catch (error) {
      log(`video unavailable, falling back to poster: ${error.message}`);
    }
  }
  const runtime = buildRuntime({
    css,
    nodeCss,
    semantics,
    panelAlpha,
    motion,
    videoUrl,
    posterUrl: theme.dataUrl,
    idlePauseMs,
  });
  return { theme, runtime, videoUrl, video, panelAlpha, bgBrightness };
}

function buildAppearanceExpression(panelAlpha, bgBrightness) {
  const css = buildCss(panelAlpha, bgBrightness);
  return `(() => {
    const apply = window.__codexStarrySetAppearance;
    if (typeof apply !== "function") return false;
    return apply(${JSON.stringify(css)}, ${Number(panelAlpha)});
  })()`;
}

async function saveConfig(selection) {
  await fs.writeFile(CONFIG_FILE, `${JSON.stringify(selection, null, 2)}\n`);
}

async function themeExists(themeId) {
  if (!/^[a-z0-9._-]+$/i.test(String(themeId)) || String(themeId).startsWith(".")) return false;
  try {
    return (await fs.stat(path.join(HERE, "themes", themeId))).isDirectory();
  } catch {
    return false;
  }
}

async function runWatch(options, initialPayload, semantics) {
  let delay = 1000;
  let stopping = false;
  let activeSession = null;
  let scriptId = null;
  let appearanceScriptId = null;
  let enabled = true;
  let queue = Promise.resolve();
  let currentPayload = initialPayload;
  let selection = {
    theme: path.basename(options.themeDir),
    motion: options.motion,
    panelAlpha: options.panelAlpha,
    bgBrightness: options.bgBrightness,
  };
  let control = null;

  const getState = async () => ({
    connected: Boolean(activeSession && !activeSession.closed),
    enabled,
    active: selection,
    title: currentPayload.theme.project?.title ?? selection.theme,
    video: Boolean(currentPayload.videoUrl),
    projectDir: HERE,
    cdpPort: options.port,
    controlPort: control?.port ?? options.controlPort,
  });

  const replaceDocumentScript = async (session, currentId, source) => {
    if (currentId) {
      await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: currentId }, 4000)
        .catch(() => {});
    }
    const registered = await session.send("Page.addScriptToEvaluateOnNewDocument", { source });
    return registered?.identifier ?? null;
  };

  const clearAppearanceScript = async (session) => {
    if (!appearanceScriptId) return;
    await session.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: appearanceScriptId,
    }, 4000).catch(() => {});
    appearanceScriptId = null;
  };

  const applyFullRuntime = async (payload) => {
    currentPayload = payload;
    if (!(activeSession && !activeSession.closed)) return;
    await activeSession.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 1500);
    scriptId = await replaceDocumentScript(activeSession, scriptId, payload.runtime);
    await clearAppearanceScript(activeSession);
    await activeSession.evaluate(payload.runtime);
  };

  const appearanceIsCurrent = () => (
    currentPayload.panelAlpha === selection.panelAlpha
    && currentPayload.bgBrightness === selection.bgBrightness
  );

  const applyAppearanceOnly = async () => {
    if (!(activeSession && !activeSession.closed)) return true;
    const expression = buildAppearanceExpression(selection.panelAlpha, selection.bgBrightness);
    await activeSession.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 1500);
    const applied = await activeSession.evaluate(expression);
    if (!applied) return false;
    appearanceScriptId = await replaceDocumentScript(activeSession, appearanceScriptId, expression);
    return true;
  };

  const applySelection = (next = {}) => {
    queue = queue.catch(() => {}).then(async () => {
      const themeId = next.theme ?? selection.theme;
      if (!(await themeExists(themeId))) throw new Error(`unknown theme: ${themeId}`);
      const motion = next.motion ?? selection.motion;
      if (!["auto", "off", "video", "none"].includes(motion)) {
        throw new Error(`unsupported motion mode: ${motion}`);
      }
      let panelAlpha = next.panelAlpha ?? selection.panelAlpha;
      if (!Number.isFinite(panelAlpha)) panelAlpha = selection.panelAlpha;
      panelAlpha = Math.min(0.95, Math.max(0.05, Number(panelAlpha)));
      let bgBrightness = next.bgBrightness ?? selection.bgBrightness;
      if (!Number.isFinite(bgBrightness)) bgBrightness = selection.bgBrightness;
      bgBrightness = Math.min(1, Math.max(0.2, Number(bgBrightness)));
      const requiresRuntime = themeId !== selection.theme || motion !== selection.motion;
      const themeDir = path.join(HERE, "themes", themeId);
      selection = { theme: themeId, motion, panelAlpha, bgBrightness };
      enabled = true;
      await saveConfig(selection);
      if (requiresRuntime) {
        const payload = await buildPayload({
          themeDir,
          motion,
          panelAlpha,
          bgBrightness,
          idlePauseMs: options.idlePauseMs,
        }, semantics);
        try {
          await applyFullRuntime(payload);
        } catch (error) {
          log(`apply deferred to reconnect: ${error.message}`);
          activeSession?.close();
        }
        log(`theme applied: ${themeId} (${motion}, panel ${Math.round(panelAlpha * 100)}%, bg ${Math.round(bgBrightness * 100)}%)`);
        return selection;
      }
      let applied = true;
      try {
        applied = await applyAppearanceOnly();
      } catch (error) {
        log(`appearance deferred to reconnect: ${error.message}`);
        activeSession?.close();
        return selection;
      }
      if (!applied && activeSession && !activeSession.closed) {
        try {
          const payload = await buildPayload({
            themeDir,
            motion,
            panelAlpha,
            bgBrightness,
            idlePauseMs: options.idlePauseMs,
          }, semantics);
          await applyFullRuntime(payload);
        } catch (error) {
          log(`appearance fallback deferred to reconnect: ${error.message}`);
          activeSession?.close();
          return selection;
        }
      }
      log(`appearance applied: panel ${Math.round(panelAlpha * 100)}%, bg ${Math.round(bgBrightness * 100)}%`);
      return selection;
    });
    return queue;
  };

  const restoreSkin = () => {
    queue = queue.catch(() => {}).then(async () => {
      enabled = false;
      if (activeSession && !activeSession.closed) {
        try {
          await activeSession.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 1500);
          if (scriptId) {
            await activeSession.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }, 4000)
              .catch(() => {});
            scriptId = null;
          }
          await clearAppearanceScript(activeSession);
          await activeSession.evaluate(buildRestoreExpression());
        } catch (error) {
          log(`restore deferred to reconnect: ${error.message}`);
          activeSession?.close();
        }
      }
      log("skin disabled from control panel");
    });
    return queue;
  };

  const stop = () => {
    stopping = true;
    activeSession?.close();
    control?.close().catch(() => {});
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  if (options.control) {
    try {
      control = await startControlServer({
        port: options.controlPort,
        themesDir: path.join(HERE, "themes"),
        getState,
        apply: applySelection,
        restore: restoreSkin,
        log,
      });
      log(`control panel: http://127.0.0.1:${control.port}`);
    } catch (error) {
      log(`control panel unavailable: ${error.message}`);
    }
  }

  while (!stopping) {
    const target = await findTarget(options.port).catch(() => null);
    if (!target) {
      log(`waiting for Codex on port ${options.port} (retry in ${delay}ms)`);
      await sleep(delay);
      delay = Math.min(Math.round(delay * 1.5), 15000);
      continue;
    }
    let session = null;
    let heartbeat = null;
    try {
      session = await connectToTarget(target);
      activeSession = session;
      delay = 1000;
      if (enabled) {
        scriptId = await installPayload(session, currentPayload.runtime);
        appearanceScriptId = null;
        if (!appearanceIsCurrent()) {
          const expression = buildAppearanceExpression(selection.panelAlpha, selection.bgBrightness);
          const applied = await session.evaluate(expression);
          if (applied) {
            const registered = await session.send("Page.addScriptToEvaluateOnNewDocument", {
              source: expression,
            });
            appearanceScriptId = registered?.identifier ?? null;
          } else {
            const payload = await buildPayload({
              themeDir: path.join(HERE, "themes", selection.theme),
              motion: selection.motion,
              panelAlpha: selection.panelAlpha,
              bgBrightness: selection.bgBrightness,
              idlePauseMs: options.idlePauseMs,
            }, semantics);
            currentPayload = payload;
            scriptId = await replaceDocumentScript(session, scriptId, payload.runtime);
            await session.evaluate(payload.runtime);
          }
        }
      }
      log(`injected into ${target.id}`);
      heartbeat = setInterval(() => {
        if (session.closed) return;
        session.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 5000).catch((error) => {
          log(`CDP heartbeat failed: ${error.message}`);
          session.close();
        });
      }, 20000);
      session.on("Page.loadEventFired", () => {
        if (!enabled || session.closed) return;
        session.evaluate(`(() => {
          if (typeof window.__codexStarrySetAppearance !== "function") return false;
          if (!document.getElementById(${JSON.stringify(BG_ID)})) window.__codexStarryInstall?.();
          return Boolean(document.getElementById(${JSON.stringify(BG_ID)}));
        })()`).then(async (ready) => {
          if (!ready) await session.evaluate(currentPayload.runtime);
          if (!appearanceIsCurrent()) {
            await session.evaluate(buildAppearanceExpression(selection.panelAlpha, selection.bgBrightness));
          }
        }).catch((error) => {
          if (!session.closed) log(`re-inject failed: ${error.message}`);
        });
      });
      await session.closedPromise;
      log("CDP socket closed; reconnecting");
    } catch (error) {
      log(`session error: ${error.message}`);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      session?.close();
      activeSession = null;
      scriptId = null;
      appearanceScriptId = null;
    }
    if (stopping) break;
    await sleep(1000);
  }
  activeSession?.close();
  await control?.close().catch(() => {});
  const pidFile = path.join(HERE, ".injector.pid");
  try {
    const owner = (await fs.readFile(pidFile, "utf8")).trim();
    if (owner === String(process.pid)) await fs.unlink(pidFile);
  } catch {}
  log("stopped");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const semantics = await loadSemantics();

  if (options.mode === "probe") {
    const target = await findTarget(options.port);
    if (!target) throw new Error(`No Codex app:// page found on port ${options.port}`);
    const session = await connectToTarget(target);
    try {
      console.log(JSON.stringify(await probe(session, buildProbeExpression(semantics)), null, 2));
    } finally {
      session.close();
    }
    return;
  }

  if (options.mode === "restore") {
    await runRestore(options);
    return;
  }

  const payload = await buildPayload({
    themeDir: options.themeDir,
    motion: options.motion,
    panelAlpha: options.panelAlpha,
    bgBrightness: options.bgBrightness,
    idlePauseMs: options.mode === "bench" ? 3600000 : options.idlePauseMs,
    videoPath: options.videoPath,
  }, semantics);
  const theme = payload.theme;
  const runtime = payload.runtime;
  const videoUrl = payload.videoUrl;
  const themeName = theme.project?.title ?? path.basename(options.themeDir);
  const themeType = theme.project?.type ?? "static";
  log(`theme: ${themeName} (${themeType})`);
  log(`background: ${theme.imagePath} (${(theme.bytes / 1024).toFixed(0)} KiB)`);
  const probeExpression = buildProbeExpression(semantics);

  if (options.mode === "watch") {
    await runWatch(options, payload, semantics);
    return;
  }

  if (options.mode === "bench") {
    await runBench(options, runtime, probeExpression);
    return;
  }

  const holdMs = (options.hold ?? (videoUrl ? 3 : 0)) * 1000;
  const result = await runOnce(options, runtime, probeExpression, holdMs);
  console.log(JSON.stringify(result, null, 2));
  if (options.mode === "verify" && !isVisible(result)) {
    throw new Error("Verification failed: background layer is not visible");
  }
  log(options.mode === "verify" ? "verified" : "injected");
}

main().catch((error) => {
  console.error(`[codex-starry] ${error.message}`);
  process.exit(1);
});
