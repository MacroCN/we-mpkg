# we-mpkg

> **本项目已停止开发。** 最后版本为 2.5.32，后续功能迭代与维护已转移至 Rust 重构版仓库 **[we-mpkg-rs](https://github.com/MacroCN/we-mpkg-rs)**。本仓库仅保留历史源码与历史版本下载，不再接受新的功能或修复提交，请前往新仓库获取最新版本。

把 **Wallpaper Engine（AppID 431960）创意工坊**里的壁纸，打包成 **手机版 `.mpkg`**，可直接在 Wallpaper Engine 安卓客户端里导入使用。

三种交付形态：Windows 命令行、网页界面（默认 `http://localhost:3090`）、安卓 App。内置纯 JS 下载/打包引擎，不依赖 SteamCMD，也不需要单独安装 Node。

- 开源协议：**MIT**（见 [LICENSE](LICENSE)）
- 已验证平台：Windows x64；安卓 arm64-v8a（compileSdk/targetSdk 36 = **Android 16**，minSdk 24 = Android 7.0）

---

## 功能

| 模块 | 说明 |
|---|---|
| 创意工坊检索 | 浏览 / 搜索 / 标签筛选（Type、Age Rating、Genre、Resolution、Category、Asset Type…），筛选语义与官方客户端一致：**同一组内多选为「或」，不同组之间为「与」，某组不选即该组不过滤**；一次连续取 1/3/5 页，热门支持 7/30/90/365 天时间窗 |
| 内容范围 | 有 Steam 登录凭据时自动带上你的账号登录态，可见范围等同你桌面客户端里**这个账号本身能看到的东西**（含成人分级内容，前提是该账号已在 Steam 设置里开启成人内容偏好）；未登录则退回匿名范围，界面会标注。工具不绕过任何 Steam 侧的可见性限制 |
| 下载 | 纯 JS 引擎 `steamjs`：内置 Steam 登录 / manifest / depot 密钥 / CDN 分块下载，全平台（Windows / Linux / 安卓）；支持分块级断点续传、暂停继续、坏 CDN 节点自动剔除 |
| 打包 | 生成手机容器 `.mpkg`：容器魔数替换、纹理按 DXT1/3/5/R8/RG88/直通图解码为 RGBA8 并 LZ4 压缩、着色器 GLSL ES 兼容改写（含结构性补丁）、`project.json`/`preview.gif` 补齐；支持画质档位、断点续转、默认剥离音频（检测到音频交互/频谱时自动保留，`--keep-audio` 强制保留、`--drop-audio` 强制剥离） |
| 网页类壁纸 | 安卓客户端没有 Web 引擎，本工具把网页渲染成视频并按 `video` 类型封装；同时注入音频响应 API，音频可视化壁纸的频谱不再为 0 |
| 下载中心 | 下载/打包在独立进程里跑，网页关掉也不中断；最多 3 条同时下载，带字节级进度条、速度与 ETA；队列落盘，重启后自动续跑 |
| 安卓端 | 下载缓存放 `Android/data/com.wempkg.app/files/downloads`，打包成功自动清理、失败保留续传；成品用 `content://` 直接拉起「导入壁纸引擎」 |

---

## 下载

| 产物 | 用途 |
|---|---|
| `we-mpkg-portable-*.zip` | 绿色版，解压双击 `start.bat` 即用，自带 Node 运行时（与 CI 一致，当前 **Node 24**，约 60 MB） |
| `we-mpkg-android-*.apk` | 安卓安装包（arm64-v8a，约 69 MB） |
| `we-mpkg-src-*.zip` | 源码包（不含依赖与二进制） |

发布页：<https://github.com/MacroCN/we-mpkg/releases>

---

## 快速开始

### 1. 绿色版（Windows，推荐）

```
解压 we-mpkg-portable-*.zip
双击 start.bat          → 浏览器打开 http://localhost:3090
双击 stop.bat           → 关闭后台服务
双击 run.bat            → 命令行入口
```

### 2. 源码运行

```bat
:: 需要 Node 18+（自带依赖见 package.json）
npm install
node bin\wempkg.js serve --port 3090
```

### 3. 安卓 App

安装 APK → 打开 → 右上角 ⚙ 登录 Steam（扫码 / 账号密码 + Steam App 确认 / 导入电脑上的凭据 Base64）→ 搜索壁纸 → 详情页「导入壁纸引擎」。

---

## 登录与凭据

打包下载**需要拥有 Wallpaper Engine 的账号**（该 App 是付费 App，匿名账号拿不到 depot 解密密钥，实测确认）。三种登录方式：

1. **扫码**（电脑上最省事）：`run.bat steamjs login`，用手机 Steam App 扫码确认。
2. **账号密码 + Steam Guard**：网页右上角 ⚙，或 `run.bat steamjs login --user 你的账号`。
3. **导入电脑上的凭据**：电脑执行 `get-token.bat` 得到一段 Base64，粘进手机 App。

凭据只保存在本机 `.cache/steam-token.json`，不会上传到任何服务器。

---

## 支持的壁纸类型

| 类型 | 手机端结果 |
|---|---|
| `video` | 直接可用（原样封装） |
| `scene` | 可用（DXT/直通图解码成 RGBA8 并按 LZ4 压缩、着色器做移动端改写） |
| `web` | 不可打包 mpkg（手机端没有 Web 引擎）；用「下载原始资源」导出网页离线包（beta） |
| `application` | 不可用，依赖桌面运行时，已从筛选列表中移除 |

### 下载原始资源（beta）

详情页勾选「下载原始资源」后不再打包 mpkg，而是把原始资源打成 `<标题>_<id>_raw.zip`：

- `video`：工程原样打包（mp4、`project.json`、预览图都在）
- `scene`：先解包 `scene.pkg`，再把解包出来的原始文件打包（不做 RGBA8 转换，着色器保持原样）
- `web`：走离线网页包——注入 `viewport`、`we-touch.js`（触摸→鼠标事件、禁滚动/缩放/长按菜单）、
  `manifest.webmanifest` 与 `sw.js`（离线缓存，可「添加到桌面」），解压后用 Kiwi / Firefox 打开 `index.html`
- 手机端完成按钮是「打开文件」（交给系统处理 zip），桌面端是保存 zip
- 音频策略：勾选后原始音频原样保留；不勾选（打包 mpkg）默认剥离音频，只有场景里检测到音频交互（频谱 / 音频响应）时才自动保留
- Web 条目的「下载并打包 MPKG」按钮会置灰，只能勾选原始资源导出

### 界面

- 顶栏「下载中心」是常驻任务条：直接显示运行数、排队数与总进度，关掉浮层也看得到，点一下展开浮层
- 卡片右上角标出 场景 / 视频 / 网页 / 应用；卡片底部有「＋ 加选」和「⬇ 直接下载」
  （按设备推荐画质入队，web 条目自动走原始资源），单个下载不必先开详情
- 详情抽屉的画质默认落在设备推荐档，并在选项上标「推荐」
- 设置弹窗拆成 账号 / 网络 / 输出 / 关于 四个 tab
- 失败任务直接给「重试」；网络类失败多给「换节点重试」（先重测节点再排队），掉登录给「重新登录」
- 桌面端成品可「打开所在文件夹」（`POST /api/reveal`，只允许输出/下载目录内的文件）

---


## 更新记录

各版本的改动与已知问题见 [GitHub Releases](https://github.com/MacroCN/we-mpkg/releases)，正文只描述当前功能。

## 命令行

```
run.bat serve                    启动网页界面（默认 3090）
run.bat dlhub                    只启动下载中心（默认 127.0.0.1:3091，独立进程）
run.bat browse --search 夜城      搜索创意工坊
run.bat browse --group "Genre:Anime,Fantasy" --group "Type:Video"
                                 按官方语义筛选：同组内「或」，组间「与」
run.bat browse --tag Scene,Video  多个标签同时命中（强制「与」）
run.bat info <id>                查看条目详情
run.bat get <id>                 下载 + 打包成 .mpkg（一步到位）
run.bat fetch <id>               只下载原始文件
run.bat pack <目录|.pkg>          把本地内容打成 .mpkg（支持 --quality / --keep-audio / --drop-audio / --resume / --video-magic）
run.bat inspect <目录|容器>       查看内部结构
run.bat cdn                      查看上次的 CDN 节点测速结果
run.bat cdn --test               立即重测节点延迟并按顺序打印
run.bat steamjs login|status|logout|token|webcookie
```

`steamjs webcookie --refresh` 用于刷新创意工坊的账号登录态（默认缓存 12 小时，过期自动续）。

---

## 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `WE_MPKG_PROXY` / `HTTPS_PROXY` | HTTP 代理；也可在网页「设置 → 代理」里填并点「测试连通性」，保存后立即生效 | 自动读 Windows 系统代理 |
| `WE_MPKG_OUTPUT_DIR` | 成品输出目录（也可在网页里改） | 程序目录 `output/` |
| `WE_MPKG_DLHUB_PORT` | 下载中心端口 | `3091` |
| `WE_MPKG_DOWNLOAD_DIR` | 下载缓存目录 | 程序目录 `downloads/` |
| `WE_MPKG_KEEP_DOWNLOAD` | `1` = 打包后保留缓存 | 打包后清理 |
| `WE_MPKG_CDN_COUNTRY` | 强制指定测速的地域优先级（`CN` / `HK` / `US` …），IP 归属接口不可用时用 | 按出口 IP 自动判断 |
| `STEAM_API_KEY` | 走 `IPublishedFileService/QueryFiles`（每页 100 条，上限更高） | 空 |
| `STEAM_PASSWORD` | CLI `get` / `fetch` 配合 `--user` 做账号密码登录 | 空 |
| `PORT` | 网页端口 | `3090` |
| `WE_MPKG_HOST` | 网页服务监听地址；设为 `0.0.0.0` 可允许局域网访问，此时必须同时设置 `WE_MPKG_TOKEN`，否则只监听本机 | `127.0.0.1`（仅本机） |
| `WE_MPKG_TOKEN` | 远程访问令牌；手机/其他电脑打开 `http://主机:3090/?token=...` 后写入 Cookie | 空 |
| `STEAM_LANG` / `STEAM_COUNTRY` | 社区页语言 / 地区 | `schinese` / 空 |

---

## 已知限制

1. **必须有 Wallpaper Engine 账号**：匿名下载该付费 App 的创意工坊条目会因缺少 depot 解密密钥失败。
2. **网页抓取与客户端仍有差集**：社区网页只列 `section=readytouseitems`（可直接使用的物品）、单页固定 30 条，作者隐藏或受限条目不上网页；登录态已解决「账号范围过滤」，其余靠翻页/时间窗/API 模式弥补。
3. **`application` 类型壁纸不可用**：依赖桌面运行时，无法在手机端还原。
4. **`scene` 纹理适配只覆盖常见 DXT 格式**；个别自定义着色器可能仍需手工调整。
5. **单机扫码登录有边界**：手机打不开自己的屏幕来扫码，只有一部手机时请用账号密码 + Steam App 推送确认。
6. **筛选是「组内或」的多次请求合并**：Steam 的 `requiredtags[]` 只支持「与」，所以同组多选会拆成多个组合分别请求再取并集——组合超过 8 个时退化为每组只取第一个标签，结果会是交集；这种模式下每次只取 1 页。
7. **超预算纹理不转换**：单张纹理解码超过 96MB 内存（默认）就原样保留、只告警；要放宽用 `--max-texture-mb`。
8. **视频容器魔数默认 `PKGM0020`**：这是我们真机验证过的组合；`PKGM0014` 是可选 A/B，未做逐机型验证。
9. **安卓端下载中心是进程内模式**：手机上不能多进程，App 在后台被杀掉时下载仍会中断；桌面端是真正的独立进程。

---

## 开源协议

本项目**自身代码**以 MIT License 授权（完整条款见 [LICENSE](LICENSE)）。早期内部草稿曾使用 GPL-3.0，未对外分发。

注意：随附的第三方程序**不适用 MIT**。Windows 绿色版内置的 FFmpeg 构建含 libx264，按 **GPL v3** 分发；APK 内的 FFmpeg 为 **LGPL v2.1+**。二者许可全文见 `licenses/GPL-3.0.txt` 与 `licenses/LGPL-2.1.txt`，再分发时必须一并保留，并遵守各自的源码提供义务（源码获取方式见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）。

本项目基于 **MIT License** 开源，完整条款见 [LICENSE](LICENSE)。

Copyright (c) 2026 MacroCN

- 可自由使用、修改、合并、发布、分发、再许可和/或出售，包括商用与闭源集成；
- 唯一义务：在所有副本或实质性部分中保留上述版权声明与本许可声明；
- 本项目按“现状”提供，不附带任何明示或默示担保。

> 注意：以上是**软件代码**的授权。创意工坊内容是创作者的作品——请只下载你已订阅或有权使用的内容，不要二次分发或商用；也请勿用本工具批量镜像，这既违反 Steam 订阅协议，也不尊重创作者。

---

## 合规与免责

本工具只是「把你自己的 Steam 账号能看到的内容，按手机端容器格式重新封装」的本地工具，不提供内容源，也不破解任何 DRM。使用前请确认：

1. **仅限个人、单账号使用。** 只下载你自己已订阅（或创作者公开提供的）条目；不要用别人的凭据、不要做账号共享或代下服务。
2. **不要批量镜像、抓取或建立内容库。** 工具没有、也不会提供批量爬全站模式；用脚本反复拉取未订阅内容属于违反 Steam 订阅协议，与本项目无关。
3. **不要二次分发、转售或商用创意工坊内容。** 创作者保留其作品的全部权利；打包得到的 `.mpkg` 只应留在你自用的设备上。
4. **成人分级内容需你自行合规。** 你所在地区的年龄要求与法律由你负责；请在 Steam 端自行开启/关闭成人内容偏好，工具不做任何绕过或默认开启。
5. **与 Valve / Wallpaper Engine 官方无关。** 本项目非官方、未获背书；Steam 是 Valve 的商标。因使用本工具导致的账号限制、内容纠纷或法律风险由使用者自行承担。
6. **按现状提供。** 见 [LICENSE](LICENSE)，不附带任何担保，作者不承担任何直接或间接损失。

如果你是创作者且不希望自己的作品被本工具转换，请在仓库提 Issue，我们会说明并调整行为。

本项目部分实现移植或对齐了 MIT 项目，其版权与许可声明集中列在 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，许可原文存于 `licenses/`，再分发时需一并保留。

---

## 致谢

本项目的容器格式、纹理处理与检索链路，来自以下开源项目与官方文档的经验，特此致谢：

| 项目 | 在本项目中的作用 |
|---|---|
| [Yuqi-Github/wallpaper-engine-download-web](https://github.com/Yuqi-Github/wallpaper-engine-download-web) | 创意工坊页面抓取与 `GetPublishedFileDetails` 补全信息的方案 |
| [nxdyy/pkg2mpkg](https://github.com/nxdyy/pkg2mpkg) | `.pkg` 与 `.mpkg` 容器结构差异（魔数、纹理载荷、`project.json`/`preview.gif`） |
| [ReZe20/repkg-Re](https://github.com/ReZe20/repkg-Re) | PC 包转手机包的口径：直通编码纹理必须物化为 RGBA8、DXT 块格式可直通、着色器 GLSL ES 改写 |
| [jiangdengke/repkg-gui-wallpaper-extractor](https://github.com/jiangdengke/repkg-gui-wallpaper-extractor) | RePKG 的解包/纹理转换思路与其目录约定 |
| [DoctorMcKay/node-steam-user](https://github.com/DoctorMcKay/node-steam-user) · [node-steam-session](https://github.com/DoctorMcKay/node-steam-session) | 纯 JS 登录、CM 连接与 web 会话 cookie 换取 |
| [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | 安卓端内嵌 Node 运行时 |
| Chromium（Edge headless）· FFmpeg | 网页类壁纸渲染与视频/音频封装 |





