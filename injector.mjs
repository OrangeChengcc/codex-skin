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

async function loadSelectors() {
  const file = path.join(HERE, "selectors.json");
  const raw = JSON.parse(await fs.readFile(file, "utf8"));
  if (raw.schema !== "codex-starry-selectors/1") {
    throw new Error(`${file} has an unsupported schema`);
  }
  return raw;
}

function buildCss(selectors, panelAlpha, bgBrightness) {
  const join = (key) => {
    const list = selectors[key];
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`selectors.json is missing "${key}"`);
    }
    return list.join(", ");
  };
  const scopedJoin = (key, scope) => {
    const list = selectors[key];
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`selectors.json is missing "${key}"`);
    }
    return list.map((selector) => `${scope} ${selector}`).join(", ");
  };
  const rules = ["html { background-color: transparent !important; }"];
  rules.push(`${join("backdrop")} {
  background-color: transparent !important;
  background-image: none !important;
}`);
  rules.push(`[data-app-shell-fade] {
  background-image: none !important;
}`);
  rules.push(`.thread-scroll-container > [class*="footer-"],
.thread-scroll-container > [class*="footer-"]::before,
.thread-scroll-container > [class*="footer-"]::after {
  background: transparent !important;
  background-image: none !important;
}`);
  if (panelAlpha > 0 && panelAlpha < 1) {
    const settingsMarker = selectors.settingsNav?.[0];
    const settingsScope = settingsMarker ? `html:has(${settingsMarker})` : null;
    rules.push(`${join("leftPanel")} {
  background-color: rgba(17, 24, 39, ${panelAlpha}) !important;
}`);
    if (settingsScope) {
      rules.push(`${scopedJoin("leftPanel", settingsScope)} {
  background-color: var(--color-surface, #1e1e2e) !important;
}`);
    }
    rules.push(`${join("rightPanel")} {
  --app-shell-panel-background: rgba(17, 24, 39, ${panelAlpha}) !important;
}`);
    rules.push(`${join("newTabRoot")} {
  background-color: transparent !important;
}`);
    rules.push(`${join("terminalPanel")} {
  background-color: transparent !important;
}`);
    rules.push(`${join("fileTree")} {
  background-color: transparent !important;
}`);
    rules.push(`${join("sidebarFlyout")} {
  background-color: rgba(17, 24, 39, ${panelAlpha}) !important;
}`);
    rules.push(`${join("surfaceBacking")} {
  background-color: transparent !important;
}`);
    rules.push(`${join("mainSurface")} {
  background-color: rgba(8, 13, 24, ${panelAlpha}) !important;
}`);
    rules.push(`${join("surfaceLayer")} {
  background-color: transparent !important;
}`);
    rules.push(`${join("pageSurface")} {
  background-color: transparent !important;
}`);
    if (settingsScope) {
      rules.push(`${settingsScope} ${join("pageSurface")} {
  background-color: var(--color-surface, #1e1e2e) !important;
}`);
    }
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

function buildRuntime({ css, nodeCss, selectors, panelAlpha, motion, videoUrl, posterUrl, idlePauseMs }) {
  const panelGroups = [
    { color: `rgba(8, 13, 24, ${panelAlpha})`, selectors: selectors.mainSurface },
    { color: "transparent", selectors: selectors.surfaceLayer },
  ];
  if (Array.isArray(selectors.newTabRoot)) {
    panelGroups.push({ color: "transparent", selectors: selectors.newTabRoot });
  }
  if (Array.isArray(selectors.terminalPanel)) {
    panelGroups.push({ color: "transparent", selectors: selectors.terminalPanel });
  }
  const payload = JSON.stringify({
    css,
    nodeCss,
    selectors,
    panelAlpha,
    panelGroups,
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
      if (!(CONFIG.panelAlpha > 0 && CONFIG.panelAlpha < 1)) return;
      for (const surface of document.querySelectorAll(CONFIG.selectors.pageSurface.join(", "))) {
        if (surface.style.getPropertyValue("background-color")) {
          surface.style.removeProperty("background-color");
        }
      }
      const main = document.querySelector("[data-app-shell-main-surface]");
      let ancestor = main ? main.parentElement : null;
      while (ancestor && ancestor !== document.documentElement) {
        if (!ancestor.hasAttribute("data-app-shell-page-surface")) {
          const background = getComputedStyle(ancestor).backgroundColor;
          if (background && background !== "rgba(0, 0, 0, 0)" && background !== "transparent") {
            ancestor.style.setProperty("background-color", "transparent", "important");
          }
        }
        ancestor = ancestor.parentElement;
      }
      const isOpaqueColor = (value) => {
        if (!value || value === "transparent") return false;
        if (value.indexOf("rgb(") === 0) return true;
        if (value.indexOf("rgba(") === 0) {
          const parts = value.slice(5, -1).split(",");
          const alpha = Number(parts[3]);
          return Number.isFinite(alpha) ? alpha > 0.85 : true;
        }
        return false;
      };
      for (const viewport of document.querySelectorAll("[data-app-shell-pane-content-viewport=true]")) {
        let node = viewport;
        while (node && node !== document.body) {
          if (isOpaqueColor(getComputedStyle(node).backgroundColor)) {
            node.style.setProperty("background-color", "transparent", "important");
            break;
          }
          node = node.parentElement;
        }
      }
      for (const group of CONFIG.panelGroups) {
        for (const selector of group.selectors) {
          let nodes;
          try { nodes = document.querySelectorAll(selector); } catch (error) { continue; }
          for (const element of nodes) {
            const rect = element.getBoundingClientRect();
            if (rect.width < 320 || rect.height < 240) continue;
            if (element.style.getPropertyValue("background-color") !== group.color) {
              element.style.setProperty("background-color", group.color, "important");
            }
          }
        }
      }
      for (const panel of document.querySelectorAll('aside[data-app-shell-focus-area="right-panel"]')) {
        panel.style.setProperty(
          "--app-shell-panel-background",
          "rgba(17, 24, 39, " + CONFIG.panelAlpha + ")",
          "important",
        );
      }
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
  let panelTimer = null;
  const schedulePanels = () => {
    if (panelTimer) return;
    panelTimer = setTimeout(() => {
      panelTimer = null;
      applyPanels();
    }, 600);
  };
  const observer = new MutationObserver(() => {
    if (!document.getElementById(BG_ID) || !document.getElementById(STYLE_ID)) {
      window.__codexStarryInstall?.();
    } else {
      schedulePanels();
    }
  });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  window.__codexStarryObserver = observer;
  return true;
})();`;
}

function buildProbeExpression(selectors) {
  const payload = JSON.stringify(selectors);
  return `(async () => {
  const S = ${payload};
  const node = document.getElementById(${JSON.stringify(BG_ID)});
  const style = node ? getComputedStyle(node) : null;
  const poster = node ? node.querySelector(".starry-poster") : null;
  const video = node ? node.querySelector("video.starry-video") : null;
  const rect = node ? node.getBoundingClientRect() : null;
  const matched = {};
  for (const [key, list] of Object.entries(S)) {
    if (!Array.isArray(list)) continue;
    matched[key] = list.map((selector) => {
      try {
        const nodes = [...document.querySelectorAll(selector)];
        if (nodes.length === 0) return { selector, found: false, count: 0 };
        const visible = nodes
          .map((element) => {
            const rect = element.getBoundingClientRect();
            return { element, area: rect.width * rect.height, rect };
          })
          .sort((left, right) => right.area - left.area)[0];
        return {
          selector,
          found: true,
          count: nodes.length,
          maybeHidden: visible.area < 320 * 240,
          background: getComputedStyle(visible.element).backgroundColor,
          rect: [Math.round(visible.rect.width), Math.round(visible.rect.height)],
        };
      } catch (error) {
        return { selector, found: false, error: String(error) };
      }
    });
  }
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
    matched,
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
      return true;
    })()`;
}

async function buildPayload({ themeDir, motion, panelAlpha, bgBrightness, idlePauseMs, videoPath = null }, selectors) {
  const theme = await loadTheme(themeDir);
  const css = buildCss(selectors, panelAlpha, bgBrightness);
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
    selectors,
    panelAlpha,
    motion,
    videoUrl,
    posterUrl: theme.dataUrl,
    idlePauseMs,
  });
  return { theme, runtime, videoUrl, video };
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

async function runWatch(options, initialPayload, selectors) {
  let delay = 1000;
  let stopping = false;
  let activeSession = null;
  let scriptId = null;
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
      const themeDir = path.join(HERE, "themes", themeId);
      const payload = await buildPayload({
        themeDir,
        motion,
        panelAlpha,
        bgBrightness,
        idlePauseMs: options.idlePauseMs,
      }, selectors);
      selection = { theme: themeId, motion, panelAlpha, bgBrightness };
      currentPayload = payload;
      enabled = true;
      await saveConfig(selection);
      if (activeSession && !activeSession.closed) {
        try {
          await activeSession.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 1500);
          if (scriptId) {
            await activeSession.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }, 4000)
              .catch(() => {});
          }
          await activeSession.evaluate(currentPayload.runtime);
          const registered = await activeSession.send("Page.addScriptToEvaluateOnNewDocument", {
            source: currentPayload.runtime,
          });
          scriptId = registered?.identifier ?? null;
        } catch (error) {
          log(`apply deferred to reconnect: ${error.message}`);
          activeSession?.close();
        }
      }
      log(`theme applied: ${themeId} (${motion}, panel ${Math.round(panelAlpha * 100)}%, bg ${Math.round(bgBrightness * 100)}%)`);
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
        session.evaluate(currentPayload.runtime).catch((error) => {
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
  const selectors = await loadSelectors();

  if (options.mode === "probe") {
    const target = await findTarget(options.port);
    if (!target) throw new Error(`No Codex app:// page found on port ${options.port}`);
    const session = await connectToTarget(target);
    try {
      console.log(JSON.stringify(await probe(session, buildProbeExpression(selectors)), null, 2));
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
  }, selectors);
  const theme = payload.theme;
  const runtime = payload.runtime;
  const videoUrl = payload.videoUrl;
  const themeName = theme.project?.title ?? path.basename(options.themeDir);
  const themeType = theme.project?.type ?? "static";
  log(`theme: ${themeName} (${themeType})`);
  log(`background: ${theme.imagePath} (${(theme.bytes / 1024).toFixed(0)} KiB)`);
  const probeExpression = buildProbeExpression(selectors);

  if (options.mode === "watch") {
    await runWatch(options, payload, selectors);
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
