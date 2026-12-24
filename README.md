# Codex Skin

给 Codex 桌面端换透明背景的运行时注入器。不修改 `.app`、不改 `app.asar`、不碰 API Key 和模型配置，模型请求仍由官方客户端发出。

https://github.com/user-attachments/assets/e254f855-b78e-4da3-b450-a0cf96d8e49d

<p align="center"><sub>10 秒效果演示：Codex 主页 + Black Hole 5 动态背景</sub></p>

## 快速开始

`Codex Skin.app` 是本地构建产物，仓库源码里不一定包含；它里面的 `project-path.txt` 还记录着构建机器的绝对路径，不建议直接提交。

第一次从源码运行：

```sh
chmod +x launch.command stop.command panel/build-app.sh panel/*.command bench/*.command
./panel/build-app.sh
open "Codex Skin.app"
```

需要 macOS、Node.js 22+，以及 Xcode Command Line Tools 提供的 `swiftc`。

## 图形面板

双击 **`Codex Skin.app`** 后，它不会进入 Dock，而是在菜单栏右上角常驻 ✦ 图标：

- 左键点图标：打开/收起控制面板；关闭窗口后图标仍在，点击可重新打开。
- 右键点图标：打开控制面板、以调试模式打开 Codex、退出 Codex Skin。
- 在面板里选择主题、切换动态模式、调整透明度、移除/启用皮肤。

- 主题卡片点一下即切换，约 160ms 热更新，不需要重启 Codex，也不需要重启注入器。
- 动态模式三档：`智能`（插电播放 / 电池静止）、`动态`、`静态`。
- 面板不透明度滑杆，直接改 Codex 左侧栏和右侧面板的透明度。
- `移除皮肤` / `启用皮肤` 一键开关。
- 所有选择写进 `config.json`，下次 `launch.command` 自动沿用。

面板是注入器内置的本地网页（`http://127.0.0.1:9342`），用 WKWebView 包成原生小窗口。鼠标悬停主题卡片会在卡片内播放动态预览。

双击 `Codex Skin.app` 只启动注入器和控制面板，不会主动重启 Codex。Codex 已经是调试模式时，面板会自动连上并注入；否则面板显示“等待 Codex”，点提示里的“以调试模式打开 Codex”，或从菜单栏右键选择同名项，才会启动/重启 Codex。重启普通模式的 Codex 前会先弹确认；启动失败会显示重试提示，日志见 `logs/injector.log`。

## 启动方式

日常直接打开 **`Codex Skin.app`**（或从快速搜索里打开），它不会进入 Dock，只在菜单栏右上角显示 ✦ 图标：

- 左键点图标：打开/收起控制面板。
- 右键点图标：打开控制面板、以调试模式打开 Codex、退出 Codex Skin。
- 面板里可以选主题、切换动态模式、调透明度、移除/启用皮肤。
- 打开面板本身不会重启 Codex；需要注入时使用“以调试模式打开 Codex”。

关闭控制面板窗口只隐藏面板，不会退出 Codex，也不会移除皮肤；菜单栏图标可以随时重新打开。退出 Codex Skin（菜单栏右键或 Cmd+Q）会先停止注入器并移除皮肤，再退出面板；Codex 本身仍在运行。注入器会持续等待调试模式下的 Codex，不会自行超时退出。`Codex Skin.app` 读取 `Contents/Resources/project-path.txt` 指向本目录。

也可以手动使用命令行：

```sh
./launch.command    # 需要时带调试端口重启 Codex，然后启动注入器守护进程
./stop.command      # 停止注入并移除皮肤（Codex 本身不退出）
open "Codex Skin.app"   # 打开图形面板
```

首次运行如提示没有执行权限：

```sh
chmod +x launch.command stop.command panel/build-app.sh panel/*.command bench/*.command
```

## 素材与主题

所有主题都在 `themes/` 下，静态和动态使用同一套目录结构。动态主题的视频以 data URL（约 4–6 MB base64）随注入脚本一起送进页面，因为 Codex 的 CSP `media-src` 不允许 `http://127.0.0.1`；代价是注入和切换主题时多几百毫秒。同一视频会按文件 `mtime` / `size` 缓存，拖动透明度滑杆不会重复读取或编码视频。

## 主题包

主题目录直接沿用 Wallpaper Engine 的约定：

```
themes/blossom/
  project.json    # {"type": "video", "file": "video.mp4", "preview": "preview.webp"}
  preview.webp    # 静态底图，兼作视频海报
  video.mp4       # 循环视频，也支持 .webm
```

静态主题把 `type` 写成 `static` 即可，只放 `preview`/`background` 图片：

```
themes/blackhole-static/
  project.json    # {"type": "static", "preview": "preview.webp"}
  preview.webp    # 实际注入的静态底图
```

也可以不写 `project.json`，用简化的 `background.*` + `motion.*`。引擎查找顺序：`project.json` 的 `preview`/`file` → `background.*`/`motion.*`。

`type` 为 `video` 时按视频壁纸播放；为 `scene`/`web` 等非视频类型时只用 `preview` 静态图（Scene 的 `.pkg` 需要 Wallpaper Engine 自己的渲染器，无法通用）。

```sh
./stop.command && ./launch.command                        # 用 config.json 里的主题，默认 themes/minecraft + auto
CODEX_STARRY_THEME="$PWD/themes/blackhole-static" ./launch.command  # 临时切到静态黑洞
CODEX_STARRY_MOTION=off ./launch.command                  # 强制静态
```

内置主题：

| 目录 | 主题 | 成片时长 | 大小 |
| --- | --- | --- | --- |
| `themes/minecraft` | Minecraft Overgrown Cabin Interior | 9.73s | 4.6 MB |
| `themes/blackhole5` | Black Hole 5 - Glowing Accretion Disk | 9.7s | 4.6 MB |
| `themes/blossom` | 穿过屋顶的花树 | 9.5s | 3.8 MB |
| `themes/forest` | Misty Autumn Forest with Morning Sun Rays | 10.1s | 5.3 MB |
| `themes/hornet` | 火前的Hornet - Hollow Knight: Silksong | 9.47s | 3.6 MB |
| `themes/blackhole-static` | Black Hole - Static | 静态 | 270 KB WebP |

五个动态主题均为 1920×1080 / 30fps / H.264，首尾 0.7 秒交叉淡化。除 `hornet` 外，其余动态主题原作都是 **Scene 类型**（实时渲染，没有固定时长），这里用的是官网 1080p30 预览片；`hornet` 原作本身就是视频壁纸。`project.json` 统一标成 `video` 让引擎直接播放，原始类型记在 `originalType` 里。

从 Wallpaper Engine 下载的预览片首尾通常接不上，需要先做交叉淡化再放进主题目录。配方（`D` 为原时长，`L = D - 0.7`）：

```sh
ffmpeg -i in.mp4 -filter_complex \
"[0:v]split=3[v1][v2][v3];\
[v1]trim=start=L:end=D,setpts=PTS-STARTPTS[tail];\
[v2]trim=start=0:end=0.7,setpts=PTS-STARTPTS[head];\
[v3]trim=start=0.7:end=L,setpts=PTS-STARTPTS[rest];\
[tail][head]blend=all_expr='A*(1-T/0.7)+B*(T/0.7)'[mix];\
[mix][rest]concat=n=2:v=1:a=0[v]" -map "[v]" -an \
-c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -movflags +faststart out.mp4
```

从 Wallpaper Engine 抓素材、批量生成主题和写 `project.json` 的完整流程在 `skills/codex-skin-theme/SKILL.md`。对应的本地脚本是 `skills/codex-skin-theme/scripts/make-loop.sh` 和 `add-theme.mjs`。

`--motion` 取值：

- `auto`（默认）：**插电时**窗口可见且有焦点就播视频；**电池供电时只显示静态图**；切到后台立即暂停；失焦超过 `--idle-pause` 暂停；系统开启“减弱动态效果”时保持静态。
- `video`：强制播放，解码失败自动退回静态图。
- `off`：只保留静态背景，最省电。

## 实测功耗

MacBook Air M3（Mac15,12），插电，Codex 前台，25 秒 × 2 轮交叉测量。`macmon` 读取整机输入功率和 SoC 功耗，同时按进程统计 CPU 时间：

| 模式 | 整机输入 | SoC 功耗 | Codex CPU | 相对无皮肤 |
| --- | --- | --- | --- | --- |
| 无皮肤 | 5.35 W | 3.76 W | 34% | — |
| 静态背景 | 5.71 W | 4.06 W | 33% | +0.37 W |
| 动态 1080p30 | 6.29 W | 4.56 W | 38% | +0.95 W |

结论：

- 动态背景稳态约多 **1 W**，这台机器当前整机约 5.3 W，折合续航约少 15%；静态约 **+0.3 W**，基本在测量噪声边缘。
- 电池时 `auto` 自动切静态，续航影响约 6%；插电才播动态，符合预期。
- 滚动聊天记录本身约多 **2.9 W**（Codex CPU 32% → 54%，WindowServer 21% → 33%）；透明皮肤在滚动时再多约 **0.5 W**，其中约 0.3 W 是静态背景的常驻成本，真正由透明合成带来的增量约 **0.2 W**。
- 测量基线里约有 25% 的 `VTDecoder`（HEVC，来自系统动态壁纸或浏览器标签），所以绝对功耗偏高；看三组之间的差值即可。
- CPU 绝对值也包含本对话运行时的界面动画；真正要比较的是同一时刻的模式差值。

## 其他检查

```sh
node injector.mjs --probe              # 打印 DOM 锚点命中情况和视频状态
node injector.mjs --verify --shot /tmp/codex-starry.png
./bench/energy-bench.command           # 无皮肤/静态/动态三组功耗，约 3 分钟
./bench/bench.command 40               # 旧的电池放电测试，约 4 分钟
```

`--probe` 不修改界面，Codex 升级后先用它确认语义锚点、透明标记和渐隐层是否正常。

## 文件

- `injector.mjs`：CDP 客户端、注入逻辑、动态背景运行时、功耗测量
- `bench/lib.mjs`：基准脚本共用的进程发现、CPU/功耗采样、面板开关和 CDP 连接
- `bench/energy-bench.mjs`：三组功耗对比（`macmon` + 进程 CPU + CDP 视频帧验证）
- `bench/scroll-bench.mjs`：滚动/透明背景功耗对比（CDP 固定幅度滚动）
- `bench/panel-bench.mjs`：面板 App 自身开销对比
- `bench/`：基准测试脚本和启动命令（`bench.command` / `energy-bench.command`）
- `panel-server.mjs`：本地控制服务、主题扫描、预览图/视频流
- `panel/`：图形面板前端与 WKWebView 原生壳（`panel/native/main.swift`）
- `Codex Skin.app`：图形面板 App，`panel/build-app.sh` 可重新构建
- `skills/codex-skin-theme/`：从 Wallpaper Engine 素材制作无缝循环主题的工作流
- `semantics.json`：极薄的语义契约，只保留主区域、侧栏和设置页入口，不写组件类名
- `themes/`：全部主题包（`minecraft` / `blackhole5` / `blossom` / `forest` / `hornet` / `blackhole-static`）
- `assets/`：旧版演示素材，不参与主题加载
- `config.json`：面板保存的当前主题、动态模式、面板不透明度
- `launch.command` / `stop.command`：启动和恢复
- `logs/injector.log`：守护进程日志
- `logs/bench.log`：历次功耗数据

## 原理

整体路线是 **通用透明引擎 + 极薄注入层**，而不是维护一长串会随 Codex 改版失效的组件选择器。

带 `--remote-debugging-port=9341` 启动官方 Codex，通过 loopback CDP：

1. `Page.addScriptToEvaluateOnNewDocument` 注册极薄的启动脚本，只负责背景层、样式和透明引擎
2. 在 `body` 末尾插入一个 `z-index:-1`、`pointer-events:none` 的固定背景层
3. 透明引擎只读取 `semantics.json` 中少量语义入口：用 `main` / `[role="main"]` 找主区域，用 `aside` / `[role="complementary"]` 找侧栏，用设置页提示临时退回原生外观
4. 其余透明化不依赖 Codex 内部类名：引擎按实际绘制类型和几何关系，自动识别大面积背景、渐变、伪元素底衬、绝对定位遮罩及侧栏面板，再通过内部标记统一处理其背景与 `background-image`
5. 上下渐隐由皮肤自己的覆盖层负责，不依赖 Codex 的原生渐隐节点；移除皮肤或检测到设置页时，会恢复被修改的标记、位置样式和渐隐层
6. 面板默认保持 0.3 不透明度，可用 `--panel-alpha` 调整；背景亮度由 `--bg-brightness` 或面板滑杆调整
7. 设置页不套皮肤：检测到设置页时暂时撤掉透明标记；回到主页/聊天页自动恢复

调整透明度或亮度只走小型 CSS 外观快路径，不会重新发送视频 Data URL 或重建播放状态。透明引擎本身是幂等的：只对布局结构变化即时重算，忽略聊天正文内部的普通 DOM 更新；状态未变时不会反复写入透明标记，避免切换会话或流式输出时触发整页重新合成。

注入器在 `--watch` 时还会在 `127.0.0.1:9342` 起一个很小的控制服务，面板切换主题时重新构建注入脚本并通过现有 CDP 会话 `Runtime.evaluate` 热更新，同时替换 `Page.addScriptToEvaluateOnNewDocument` 的注册项，所以刷新页面也不会回到旧主题。

这不能永久免疫所有 Codex 更新，但把适配面压缩到了语义契约：组件类名、底衬节点和渐隐节点改名不会影响运行；只有主区域/侧栏不再使用通用语义结构时，才需要优先检查并调整 `semantics.json`。

CDP 只绑定 `127.0.0.1`，但该端口没有鉴权；Codex 运行期间本机其他进程理论上可以连接，这是本方案的取舍。
