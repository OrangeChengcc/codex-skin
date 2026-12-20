const $ = (id) => document.getElementById(id);

const isNative = new URLSearchParams(location.search).get("native") === "1";

if (isNative) {
  document.body.classList.add("native");
}

const ui = {
  data: null,
  busyTheme: null,
  alphaTimer: null,
  brightnessTimer: null,
  toastTimer: null,
  cardVideos: new Map(),
  gridSignature: null,
};

const MOTION_LABELS = {
  auto: "智能：插电播放，电池静止",
  video: "动态：持续播放视频，耗电最高",
  off: "纯静态背景，几乎不耗电",
};

function showToast(message, error = false) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.classList.add("show");
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => toast.classList.remove("show"), 2400);
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function activeTheme() {
  return ui.data?.themes?.find((theme) => theme.id === ui.data.active?.theme) ?? null;
}

function setStatus(connected) {
  $("status").classList.toggle("online", connected);
  $("statusText").textContent = connected ? "已连接 Codex" : "等待 Codex";
  $("notice").classList.toggle("hidden", connected);
  if (!connected) {
    $("notice").innerHTML = isNative
      ? '注入器已就绪，但 Codex 还没有以调试模式运行。<a href="codexskin://launch-codex">以调试模式打开 Codex</a>'
      : "注入器已就绪，但 Codex 还没有以调试模式运行。请从菜单栏的 Codex Skin 图标选择“以调试模式打开 Codex”。";
  }
}

function renderStage() {
  const theme = activeTheme();
  const enabled = Boolean(ui.data?.enabled);
  const stage = $("stage");
  stage.classList.toggle("disabled", !enabled);
  stage.classList.toggle("has-video", Boolean(theme?.videoUrl));
  $("stageBadge").textContent = enabled ? (theme?.videoUrl ? "动态" : "静态") : "已关闭";
  $("stageTitle").textContent = theme?.title ?? "未选择主题";
  if (theme) {
    const image = $("stageImage");
    if (image.dataset.theme !== theme.id) {
      image.dataset.theme = theme.id;
      image.src = theme.previewUrl;
    }
    const video = $("stageVideo");
    if (theme.videoUrl) {
      if (video.dataset.theme !== theme.id) {
        video.dataset.theme = theme.id;
        video.src = theme.videoUrl;
      }
    } else {
      delete video.dataset.theme;
      video.removeAttribute("src");
      video.load();
      stage.classList.remove("playing");
    }
  }
  if (!enabled) stage.classList.remove("playing");
}

function createCard(theme) {
  const card = document.createElement("article");
  card.className = "theme-card";
  card.dataset.id = theme.id;
  card.innerHTML = `
    <div class="thumb">
      <img loading="lazy" alt="">
      <video muted loop playsinline preload="none"></video>
      <div class="thumb-shade"></div>
      <span class="chip">${theme.type === "video" ? "动态" : "静态"}</span>
      <span class="check">✓</span>
      <span class="card-title"></span>
    </div>`;
  card.querySelector("img").src = theme.previewUrl;
  card.querySelector(".card-title").textContent = theme.title;
  if (theme.videoUrl) {
    card.addEventListener("pointerenter", () => {
      let video = ui.cardVideos.get(theme.id);
      if (!video) {
        video = card.querySelector("video");
        video.src = theme.videoUrl;
        ui.cardVideos.set(theme.id, video);
      }
      card.classList.add("previewing");
      video.play().catch(() => {});
    });
    card.addEventListener("pointerleave", () => {
      card.classList.remove("previewing");
      ui.cardVideos.get(theme.id)?.pause();
    });
  }
  card.addEventListener("click", () => applyTheme(theme.id));
  return card;
}

function renderGrid() {
  const grid = $("grid");
  const themes = ui.data?.themes ?? [];
  const active = ui.data?.active?.theme;
  const signature = themes
    .map((theme) => [theme.id, theme.title, theme.type, theme.previewUrl, theme.videoUrl ?? ""].join("|"))
    .join("~");
  if (ui.gridSignature !== signature) {
    grid.replaceChildren(...themes.map(createCard));
    ui.cardVideos.clear();
    ui.gridSignature = signature;
  }
  for (const theme of themes) {
    const card = grid.querySelector(`[data-id="${theme.id}"]`);
    if (!card) continue;
    card.classList.toggle("active", theme.id === active);
    card.classList.toggle("busy", theme.id === ui.busyTheme);
  }
  $("themeCount").textContent = `${themes.length} 个主题`;
}

function renderControls() {
  const active = ui.data?.active;
  for (const button of $("motionSegmented").querySelectorAll("button")) {
    button.classList.toggle("active", button.dataset.motion === active?.motion);
  }
  $("motionHint").textContent = MOTION_LABELS[active?.motion] ?? "";
  if (document.activeElement !== $("alpha")) {
    $("alpha").value = String(Math.round((active?.panelAlpha ?? 0.3) * 100));
  }
  $("alphaValue").textContent = `${$("alpha").value}%`;
  if (document.activeElement !== $("bgBrightness")) {
    $("bgBrightness").value = String(Math.round((active?.bgBrightness ?? 1) * 100));
  }
  $("bgBrightnessValue").textContent = `${$("bgBrightness").value}%`;
  const enabled = Boolean(ui.data?.enabled);
  const restore = $("restoreBtn");
  restore.textContent = enabled ? "移除皮肤" : "启用皮肤";
  restore.classList.toggle("danger", enabled);
}

function render(data) {
  ui.data = data;
  setStatus(Boolean(data.connected));
  renderStage();
  renderControls();
  renderGrid();
}

async function refresh() {
  const data = await api("/api/state");
  render(data);
}

async function applyTheme(id) {
  if (!ui.data || ui.busyTheme) return;
  ui.busyTheme = id;
  renderGrid();
  try {
    const data = await api("/api/apply", { theme: id });
    render(data);
    showToast("已切换主题");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    ui.busyTheme = null;
    if (ui.data) renderGrid();
  }
}

async function applyMotion(motion) {
  try {
    const data = await api("/api/apply", { motion });
    render(data);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function applyAlpha(value) {
  try {
    const data = await api("/api/apply", { panelAlpha: value });
    render(data);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function applyBrightness(value) {
  try {
    const data = await api("/api/apply", { bgBrightness: value });
    render(data);
  } catch (error) {
    showToast(error.message, true);
  }
}

function bind() {
  $("motionSegmented").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-motion]");
    if (button) applyMotion(button.dataset.motion);
  });
  $("alpha").addEventListener("input", (event) => {
    $("alphaValue").textContent = `${event.target.value}%`;
    clearTimeout(ui.alphaTimer);
    ui.alphaTimer = setTimeout(() => applyAlpha(Number(event.target.value) / 100), 260);
  });
  $("bgBrightness").addEventListener("input", (event) => {
    $("bgBrightnessValue").textContent = `${event.target.value}%`;
    clearTimeout(ui.brightnessTimer);
    ui.brightnessTimer = setTimeout(() => applyBrightness(Number(event.target.value) / 100), 260);
  });
  $("restoreBtn").addEventListener("click", async () => {
    try {
      const data = ui.data?.enabled ? await api("/api/restore", {}) : await api("/api/on", {});
      render(data);
      showToast(ui.data?.enabled ? "皮肤已启用" : "皮肤已移除");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  const stage = $("stage");
  stage.addEventListener("pointerenter", () => {
    if (!ui.data?.enabled) return;
    const video = $("stageVideo");
    if (!video.dataset.theme) return;
    video.play().then(() => stage.classList.add("playing")).catch(() => {});
  });
  stage.addEventListener("pointerleave", () => {
    $("stageVideo").pause();
    stage.classList.remove("playing");
  });
  window.addEventListener("focus", () => {
    refresh().catch(() => {});
  });
}

bind();
refresh().catch((error) => {
  setStatus(false);
  showToast(error.message, true);
});
setInterval(() => refresh().catch(() => setStatus(false)), 5000);
