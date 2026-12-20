import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL_DIR = path.join(HERE, "panel");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".json": "application/json; charset=utf-8",
};

const PANEL_FILES = new Set(["index.html", "app.js", "style.css", "favicon.svg"]);
const IMAGE_EXT = /\.(webp|png|jpe?g)$/i;
const VIDEO_EXT = /\.(mp4|webm)$/i;

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function safeName(value) {
  return typeof value === "string" && /^[a-z0-9._-]+$/i.test(value) && !value.startsWith(".");
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export async function scanThemes(themesDir) {
  let entries;
  try {
    entries = await fs.readdir(themesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const themes = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !safeName(entry.name)) continue;
    const dir = path.join(themesDir, entry.name);
    const project = (await readJson(path.join(dir, "project.json"))) ?? {};
    let files;
    try {
      files = await fs.readdir(dir);
    } catch {
      continue;
    }
    const pick = (...candidates) => candidates.find((name) => name && files.includes(name)) ?? null;
    const preview = pick(
      project.preview,
      files.find((name) => /^preview\.(webp|png|jpe?g)$/i.test(name)),
      files.find((name) => /^background\.(webp|png|jpe?g)$/i.test(name)),
    );
    if (!preview || !IMAGE_EXT.test(preview)) continue;
    const video = pick(
      project.type === "video" ? project.file : null,
      files.find((name) => /^(motion|video)\.(mp4|webm)$/i.test(name)),
    );
    themes.push({
      id: entry.name,
      title: project.title || entry.name,
      type: video && VIDEO_EXT.test(video) ? "video" : "static",
      source: project.source ?? null,
      note: project.note ?? null,
      previewUrl: `/themes/${encodeURIComponent(entry.name)}/preview`,
      videoUrl: video && VIDEO_EXT.test(video) ? `/themes/${encodeURIComponent(entry.name)}/video` : null,
    });
  }
  themes.sort((left, right) => left.title.localeCompare(right.title, "zh-Hans-CN"));
  return themes;
}

async function findThemeFile(themesDir, id, kind) {
  if (!safeName(id)) return null;
  const entry = await fs.readdir(path.join(themesDir, id), { withFileTypes: true }).catch(() => null);
  if (!entry) return null;
  const project = (await readJson(path.join(themesDir, id, "project.json"))) ?? {};
  const files = entry.filter((item) => item.isFile()).map((item) => item.name);
  if (kind === "preview") {
    const name = [
      project.preview,
      files.find((item) => /^preview\.(webp|png|jpe?g)$/i.test(item)),
      files.find((item) => /^background\.(webp|png|jpe?g)$/i.test(item)),
    ].find((item) => item && files.includes(item));
    return name ? path.join(themesDir, id, name) : null;
  }
  const name = [
    project.type === "video" ? project.file : null,
    files.find((item) => /^(motion|video)\.(mp4|webm)$/i.test(item)),
  ].find((item) => item && files.includes(item));
  return name ? path.join(themesDir, id, name) : null;
}

async function serveFile(request, response, filePath, { immutable = false } = {}) {
  const stat = await fs.stat(filePath);
  const type = MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
  const headers = {
    "content-type": type,
    "cache-control": immutable ? "public, max-age=3600" : "no-store",
    "accept-ranges": "bytes",
  };
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      response.writeHead(416, { "content-range": `bytes */${stat.size}` });
      response.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      response.writeHead(416, { "content-range": `bytes */${stat.size}` });
      response.end();
      return;
    }
    response.writeHead(206, {
      ...headers,
      "content-range": `bytes ${start}-${end}/${stat.size}`,
      "content-length": end - start + 1,
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(filePath, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { ...headers, "content-length": stat.size });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(filePath).pipe(response);
}

async function readBody(request, limit = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (total === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startControlServer({ port, themesDir, getState, apply, restore, log = () => {} }) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    try {
      if (request.method === "GET" && url.pathname === "/api/state") {
        json(response, 200, { ...(await getState()), themes: await scanThemes(themesDir) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/apply") {
        const body = await readBody(request);
        const next = {
          theme: body.theme,
          motion: body.motion,
          panelAlpha: body.panelAlpha,
          bgBrightness: body.bgBrightness,
        };
        await apply(next);
        json(response, 200, { ...(await getState()), themes: await scanThemes(themesDir) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/restore") {
        await restore();
        json(response, 200, { ...(await getState()), themes: await scanThemes(themesDir) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/on") {
        await apply({});
        json(response, 200, { ...(await getState()), themes: await scanThemes(themesDir) });
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        json(response, 405, { error: "method not allowed" });
        return;
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        await serveFile(request, response, path.join(PANEL_DIR, "index.html"));
        return;
      }
      const panelName = url.pathname.replace(/^\//, "");
      if (PANEL_FILES.has(panelName)) {
        await serveFile(request, response, path.join(PANEL_DIR, panelName));
        return;
      }
      const themeMatch = /^\/themes\/([^/]+)\/(preview|video)$/.exec(url.pathname);
      if (themeMatch) {
        const filePath = await findThemeFile(themesDir, decodeURIComponent(themeMatch[1]), themeMatch[2]);
        if (!filePath) {
          json(response, 404, { error: "not found" });
          return;
        }
        await serveFile(request, response, filePath, { immutable: true });
        return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      log(`control request failed: ${error.message}`);
      if (!response.headersSent) json(response, 500, { error: error.message });
      else response.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
