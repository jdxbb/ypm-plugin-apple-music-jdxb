<div align="center">

<img src="icon.png" width="76" height="76" alt="Apple Music (jdxb) 插件图标">

# Apple Music for YesPlayMusic

**在 YesPlayMusic 里听 Apple Music 无损与 Hi-Res，看双语逐字歌词。**

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.3.0"><img src="https://img.shields.io/badge/v0.3.0-22C55E?style=flat-square" alt="v0.3.0"></a>
  <img src="https://img.shields.io/badge/YesPlayMusic-3.2%2B-1E1B4B?style=flat-square" alt="YesPlayMusic 3.2+">
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-4338CA?style=flat-square" alt="macOS, Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/AGPL--3.0-64748B?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip"><strong>下载 .zip（M 芯片 Mac / Win）</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip"><strong>下载 .zip（Linux x64 / Intel Mac）</strong></a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#界面预览">界面预览</a> · <a href="#三步开始听歌">三步上手</a> · <a href="#音质平台支持与验证状态">平台支持</a> · <a href="USER-GUIDE.md">使用指南</a> · <a href="RELEASE-NOTES-0.3.0.md">v0.3.0 更新说明</a>
</p>

<img src="screenshots/zh-lyrics.webp" width="100%" alt="YesPlayMusic 播放页：RADWIMPS《筆舌》，免 API Key 自动匹配网易云音乐中日双语歌词">

</div>

---

## 这个插件能带来什么

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>直接听无损和 Hi-Res</strong><br>
      默认播放最高 24bit/192kHz 高解析度无损，也可随时切到无损（最高 24bit/48kHz）或高质量（AAC）。插件会把苹果曲目自带的响度信息直接写进音频流，打开播放器音量均衡后，切歌不会忽大忽小；遇到歌单里的外区曲目，也会先尝试找你账号地区的等价版本继续播放。按系统选对仓库链接，在 <strong>Mac（Apple Silicon / Intel）、Windows（x64 / ARM64）和 Linux（x64）</strong> 上开箱即用，不用额外配运行环境。
    </td>
    <td width="50%" valign="top">
      <strong>外语歌自动配双语歌词</strong><br>
      Apple Music 很多外语歌本身没有中文翻译。插件会先保留苹果官方时间轴最准的逐字歌词，再从网易云、QQ 音乐等平台找现成的人工译文贴上来；找不到时再自动翻译。<strong>不填任何 API Key 就能免费看双语歌词</strong>，也可以按需接入 AI 模型获得更贴合语境的译文。觉得某首歌的译文不对味，右键点一下「刷新歌词」，下次重播就会自动换另一个平台试试。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>把英文/罗马音日语歌名变回日文</strong><br>
      在国区或美区 Apple Music，很多日语歌、单曲和专辑会被显示成英文或罗马音（比如《君の名は。》变成 <code>Your Name.</code>、《命題 - Single》变成 <code>Meidai - Single</code>）。打开「日语歌名原名还原」后，插件会按 ISRC、UPC 和曲目信息逐一核对，在搜索、榜单、艺人页和资料库等页面自动恢复原本的日文标题；证据对不上就保持原样，不误改欧美专辑。
    </td>
    <td width="50%" valign="top">
      <strong>顺手像原生客户端一样的日常体验</strong><br>
      从首页个人电台和专属推荐 Mix 听起，去发现页逛按地区刷新的新歌、专题和电台分类，随时翻看历年年度回顾（Replay），或在播放页点开「相似歌曲」顺着风格继续听。<strong>歌单、喜爱歌曲、喜爱专辑和关注歌手都和你的 Apple Music 账号同步</strong>，界面自动跟随 17 种语言。
    </td>
  </tr>
</table>

---

## 界面预览

以下均为 YesPlayMusic 3.2.0 实机截图（上方主图为播放页免 Key 自动匹配双语歌词效果）：

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-home.webp" width="100%" alt="新版个性化首页：个人电台、三封面专属推荐 Mix、艺人电台、最近播放与最近添加">
      <br><sub><strong>个性化首页</strong> — 个人电台、三封面专属推荐 Mix、最近播放和自动去重的最近添加</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-discover.webp" width="100%" alt="发现页：按地区更新的官方动态编辑流与更多分类分组面板">
      <br><sub><strong>发现页与更多分类</strong> — 按地区更新的官方新歌专题，以及按心情、年代、语种和流派分组的 28 个策划频道</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-artist-jp.webp" width="100%" alt="RADWIMPS 歌手详情页：已关注状态，热门歌曲、专辑与单曲 EP 自动恢复日文原名">
      <br><sub><strong>歌手页与日语原名还原</strong> — 双向关注歌手，歌曲、专辑、单曲与 EP 自动恢复原本的日文标题，并自动过滤纯视频空壳专辑</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-replay.webp" width="100%" alt="发现页年度回顾：支持顶部切换 2026、2025 与全部时间，查看最常听歌曲、艺人与历年回顾歌单">
      <br><sub><strong>多年度回顾（Replay）</strong> — 顶部直接切换历年与「全部时间」，回看最常听的歌曲、艺人和官方回顾歌单</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-similar.webp" width="100%" alt="播放页相似歌曲：RADWIMPS《筆舌》的相似推荐列表，覆盖多位日系歌手与乐队">
      <br><sub><strong>相似歌曲</strong> — 播放页直接找风格相近的歌，优先参考 Apple 官方关联推荐并过滤重复录音，同歌手和同专辑不扎堆</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-lyrics-ai.webp" width="100%" alt="播放页 AI 翻译效果：Apple Music 官方歌词搭配 DeepSeek Flash 与微软翻译补齐的中文双语字幕">
      <br><sub><strong>按需 AI 翻译与机翻互补</strong> — 平台找不到现成译文时调用 AI 结合语境翻译，缺行由免费机翻自动补齐</sub>
    </td>
  </tr>
</table>

---

## 三步开始听歌

需要 [YesPlayMusic 桌面版](https://github.com/qier222/YesPlayMusic/blob/main/README.zh-CN.md) 3.2.0 或更高版本，以及有订阅权限的 Apple Music 账号。

### 1. 按你的系统选择仓库链接安装

YesPlayMusic 对单个插件压缩包有 **50 MiB 上限**，且自动更新只会拉取仓库最新 Release 中的第一个 `.zip`，不会按系统挑文件。为了让四个桌面平台都能内置完整的无损引擎，并且各自安静跟踪自动更新不串包，本插件拆成两个独立的 GitHub 仓库分发。

在 YesPlayMusic 中打开 **设置 → 插件 → 安装插件 → 从链接安装**，复制你电脑对应的仓库链接：

- **macOS（Apple Silicon / M1–M4 芯片）& Windows（x64 / ARM64）** — 主仓库：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
  ```
- **Linux（x64）& macOS（Intel 芯片）** — Linux / Intel Mac 专用仓库（待真实宿主机/物理机实测反馈，详见下方[验证状态表](#音质平台支持与验证状态)）：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel
  ```

<details>
<summary>仓库链接无法识别时，可手动下载 .zip 导入（或查看安装包直链）</summary>

- **macOS（Apple Silicon）& Windows（x64 / ARM64）**：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip
  ```
- **Linux（x64）& macOS（Intel）**：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip
  ```

> **提示**：粘贴**仓库链接**或**下载 `.zip` 从本地导入**，宿主都会记住对应仓库地址以便后续自动更新；不要直接把 `.zip` 网页直链粘进安装框，否则 YesPlayMusic 不会检查更新。

</details>

安装后，可以在 **设置 → 插件 → Apple Music（jdxb）→ 插件设置 → 更新** 开启 **自动更新** 并点 **保存**（可以和下面开启本机程序权限一起保存）。后续发版如果没有新增权限，宿主会从当前仓库静默升级。0.3.0 为可选的 Gemini 翻译新增了 `generativelanguage.googleapis.com` 网络权限，从旧版本升级时可能需要确认一次；确认后，后续没有权限变化的版本仍可静默升级。万一不小心装错平台，首次使用时插件会弹窗给出正确仓库链接；切去另一仓库替换安装会清空旧设置和登录态，重新授权并登录一次即可。

### 2. 先开权限、保存，再登录

> [!IMPORTANT]
> **无论是听 AAC 还是无损，都需要靠本地播放助手工作。** 首次登录前，请先打开 **设置 → 插件 → Apple Music（jdxb）→ 插件设置**，开启 **运行本机程序** 并点击 **保存**（未保存权限前仅能浏览，无法播歌）。

保存权限后，重新打开设置页点 **登录**，或者点击左侧栏头像切到 **Apple Music（jdxb）** 后点 **登录**，输入 Apple ID（按提示输入两步验证码）：
- 登录成功后，独立登录窗口会自动验证账号连通和当前档位音质（例如 `ALAC 96kHz/24bit ✓`，自动按你的账号地区挑测试曲），检测完成自动关闭。
- 如果精简版 Windows 缺少 WebView2，或 Linux 缺少 WebKitGTK 导致打不开应用内登录窗口，插件会自动借用系统默认浏览器完成无损登录；浏览器里完成后若界面还没刷新，再点一次「登录」即可。
- **Linux 依赖提示**：YesPlayMusic Linux 版播放音频需要 `libmpv2`（旧发行版为 `libmpv1`）与 `GTK 4.14+`，应用内登录窗口需要 WebKitGTK（如 Ubuntu 24.04+ 的 `libwebkitgtk-6.0-4` 或旧版 `libwebkit2gtk-4.1-0`）；缺少 WebKitGTK 不影响使用，登录会自动改走系统浏览器。
- 如果账号启用了通行密钥无法密码登录，可在插件设置粘贴 `music.apple.com` 的 `media-user-token` Cookie 后点 **测试连接** 作为备用方案（仅支持 AAC，不含在线无损）。

### 3. 开启双语歌词，按习惯选资料库视图

**音乐源负责播歌，歌词来源负责找词。** 想看到双语歌词，请在 YesPlayMusic 的 **设置 → 通用** 确认两项设置：

| 设置项 | 改成什么 | 说明 |
| --- | --- | --- |
| **歌词来源** | **Apple Music（jdxb）** | 切过来后，本插件的歌词与翻译才会生效（也能给其他音乐源找词） |
| **显示内容** | **原文＋译文** | 同屏显示双语；选「仅原文」会隐藏译文 |

顺手可以在插件设置里调整两项常用偏好：
- **日语歌名原名还原**：改为 **日区官方原名**，非日区账号也能看到原版日文歌名与专辑名。
- **资料库内容**：Apple Music 的资料库沿袭自早年的 iTunes，把「入库」和「喜爱」拆成了两套逻辑，很多习惯网易云、QQ 音乐或 Spotify 的用户会觉得不顺手。因此这里默认采用 **我喜爱的内容**，打开资料库直接呈现你点过喜爱的歌曲、专辑和关注的艺人；如果你更习惯苹果原有的曲库管理方式，随时可以在设置切回 **完整资料库**。切换只改显示范围，不会改动 Apple Music 账号里的任何数据，两种模式下点爱心都只负责喜爱与取消喜爱。
- 个人主页的歌曲和专辑统计会跟随这里的模式。歌曲喜爱/取消喜爱和歌手关注/取消关注成功后会显示自动消失的短提示，专辑和歌单沿用宿主自己的成功提示。

> 想了解本地 ALAC 文件夹、在搜索框用 `lib:关键词` 直搜个人资料库、歌曲右键菜单或详细排障，请看 [完整使用指南](USER-GUIDE.md)。

---

## 音质、平台支持与验证状态

| 你的设备 | 推荐安装源 | 在线无损 / Hi-Res | 本地无损（ALAC） | 歌词翻译 | 当前验证状态 |
| --- | --- | :---: | :---: | --- | --- |
| **Mac（Apple Silicon / M 芯片）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + macOS 本地/联网 + 可选 AI | **已实机验证**（YesPlayMusic 3.2.0 全链路通过） |
| **Windows（ARM64）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **已实机验证**（Win11 ARM64 实测原生 ARM64 与 x64 版宿主） |
| **Windows（x64）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **部分验证**（已在 Win11 ARM64 下通过 x64 模拟层实测，待独立 x86_64 物理机复测） |
| **Mac（Intel / x64）** | Linux / Intel Mac 专用仓 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + macOS 本地/联网 + 可选 AI | **尚未在物理 Intel Mac 实机测试**（已完成 Rosetta 2 二进制启动冒烟与离线测试，欢迎反馈） |
| **Linux（x64 / amd64）** | Linux / Intel Mac 专用仓 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **尚未在真实 Linux 桌面宿主机实机测试**（已完成 Linux x86_64 容器冒烟含防孤儿回收与离线测试，欢迎反馈） |
| **Linux（ARM64）** | — | 暂不支持播放 | 暂不支持播放 | 仅浏览 / 找词 | **未支持**（暂无 ARM64 播放助手） |
| **iOS / Android 移动端** | — | 暂不支持 | 暂不支持 | 暂不支持 | **未支持**（仅面向桌面端） |

- **三档音质与无感回退**：默认 **高解析度无损（最高 192kHz）**，曲目没有 Hi-Res 母带时自动按单曲降到无损或 AAC，不影响队列里的下一首；想省流量可随时切 **高质量（AAC）**。后台预取队列里的歌发生降级时不会提前弹窗打扰，等到真正播到那首歌才会提醒一次。
- **不确定账号能不能播无损**：在插件设置点 **测试连接**，约 1 秒就能按你的账号地区做一次静音实测，直接告诉你当前档位是否畅通。
- **明确不在支持范围内**：除 Linux ARM64 播放与移动端外，Apple Music 直播电台、MV 视频、空间音频（Dolby Atmos）和社交功能因宿主桌面契约或官方接口边界，目前均不在支持范围内。

---

## 歌词与 AI 翻译

### 歌词是怎么匹配和翻译的？

1. **先保留官方原词**：优先使用 Apple Music 自带的逐字或逐行歌词，保证时间轴最准。
2. **再借现成人工译文**：外语歌缺少译文时，自动去网易云、QQ 音乐、酷狗、汽水、酷我、咪咕等平台寻找现成中文翻译并按时间轴对齐（繁体界面自动转繁体）。
3. **实在没有再自动翻译**：遇到冷门新歌或非中文目标语言，才触发免费自动翻译。默认走微软 / Google / MyMemory（macOS 15+ 还可优先调用系统自带离线翻译），全程不需要 API Key。
4. **译文不对味可以一键换源**：右键歌曲点 **刷新歌词**，切歌再回来重播时，插件会把刚才用过的平台排到后面、换别的平台试试；暂停继续或后台预取都不会提前消耗这次换源偏好。

### 可选：接入 AI 模型获得更自然的译文

如果常听冷门外语歌，觉得普通机翻太生硬，可以在插件设置里开启 **AI 翻译模型**（三选一，只填所选平台的 API Key 即可）。调用 AI 时，插件会把歌名、歌手、专辑和原语言一并提供给模型理解语境，让译文更贴合歌词语气和节奏；万一有几行漏翻或超时，免费机翻还会顺手补齐，整首歌不会残缺。

| 模型 | 填写哪个 Key | 费用特点 |
| --- | --- | --- |
| **DeepSeek Flash** | DeepSeek API Key（[获取 API Key](https://platform.deepseek.com/api_keys)） | 极低，100 首实际调用约 ¥0.12–0.24 |
| **GPT-5.4 mini** | OpenAI API Key（[获取 API Key](https://platform.openai.com/api-keys)） | 按量付费 |
| **Gemini 3.6 Flash** | Google Gemini API Key（[获取 API Key](https://aistudio.google.com/api-keys)） | 按量付费，支持免费层（以 Google 账户为准） |

> [!TIP]
> **☑ 关闭 AI 翻译预取** 默认开启。只有在你真正播放这首歌、且各大平台都找不到现成译文时才会调用 AI，不会偷偷给队列里没听到的歌花钱。

<details>
<summary>查看 DeepSeek 实测费用估算</summary>

按每首触发 2 次请求估算，**100 首实际用到 AI 的歌约 ¥0.12（闲时）或 ¥0.24（高峰），1,000 首约 ¥1.19 或 ¥2.38**。已有现成平台译文的歌不会调用 AI。

参考 2026-12-22 [DeepSeek 官方定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)（闲时半价；测试账单样本 386 次请求 / 174,442 Token / ¥0.23，下表单位为人民币，每格为 **闲时 / 高峰**）：

| 实际调用 AI 的歌曲数 | 每首 1 次 | 每首 2 次 | 每首 3 次 |
| ---: | ---: | ---: | ---: |
| 100 | 0.06 / 0.12 | 0.12 / 0.24 | 0.18 / 0.36 |
| 500 | 0.30 / 0.60 | 0.60 / 1.19 | 0.89 / 1.79 |
| 1,000 | 0.60 / 1.19 | 1.19 / 2.38 | 1.79 / 3.58 |

</details>

<details>
<summary>使用自己电脑里的本地无损（ALAC）文件</summary>

1. 把本地 `.m4a` 无损文件按 Apple Music 歌曲编号命名（如 `123456.m4a`；配置好目录后，歌曲右键菜单会自动多出「复制 ALAC 文件名」）。
2. 把文件夹路径填进插件设置的 **本地 ALAC 文件夹**（Windows 右键「复制文件地址」直接粘进去即可，首尾引号会自动去掉）。
3. 音质保持「无损」或「高解析度无损」；找不到对应本地文件时会自动回退在线流。

</details>

<details>
<summary>查看支持的 17 种界面语言与 18 种译文语言</summary>

- **界面语言（随 YesPlayMusic 切换）**：简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Español、Русский、Português、Bahasa Indonesia、Italiano、Türkçe、Tiếng Việt、ไทย、Polski、Nederlands。
- **译文语言**：跟随界面（默认），另支持 18 种具体目标语言：简体中文、繁體中文、English、日本語、한국어、Español、Français、Deutsch、Português、Italiano、Русский、العربية、Tiếng Việt、ไทย、Bahasa Indonesia、Nederlands、Polski、Türkçe（中文以外的目标语言主要靠机器翻译或 AI 提供）。

</details>

---

## 常见问题

| 遇到什么情况 | 先查这里 |
| --- | --- |
| 能搜索，但点歌播不了 | 确认已开启 **运行本机程序** 并点过 **保存**，随后重新登录；Windows 用户检查杀毒软件或 Defender 是否拦截了插件目录下的 `.exe`；Linux 用户确认系统已装 `libmpv2`、`GTK 4.14+` 且为 x86_64 架构 |
| 无损档播不出或回退成了 AAC | ① 确认安装的是对应系统的仓库（Linux x64 / Intel Mac 须用专用仓）；② 确认是在保存 **运行本机程序** 之后登录的；③ 在设置点 **测试连接** 查看具体原因；若报设备授权上限（`3058`），请在 Apple 音乐桌面端核对电脑授权数（上限 5 台）与关联设备 |
| 歌词只有原文，看不到译文 | 去 YesPlayMusic **设置 → 通用** 确认 **歌词来源** 是 **Apple Music（jdxb）**、**显示内容** 是 **原文＋译文**；Windows/Linux 不要在插件设置里选「仅本地翻译（macOS 15+）」 |
| 歌词区域显示「暂无歌词」或「歌词暂时无法加载」 | 「暂无歌词」表示 Apple 和第三方来源都完成了查询但没有可用歌词；「歌词暂时无法加载」表示请求超时或网络暂时失败。当前正在播放的曲目会收到节流提示，后台预取保持安静，本次结果会拒绝并可稍后重试，避免把临时故障长期写入缓存。 |
| 填了 AI Key，但歌词没走 AI | 这首歌在网易云或 QQ 音乐已有现成人工译文，插件优先用现成的帮你省 Token；找一首冷门外语歌即可看到 AI 译文 |
| 资料库里没看到刚加进来的普通专辑 | 资料库默认采用「我喜爱的内容」视图，只展开标过喜爱的歌曲和专辑；去插件设置把 **资料库内容** 切到 **完整资料库** 即可看到全部入库内容 |
| Windows 更新或卸载提示文件被占用 | 切到其他音乐源，或重启一次 YesPlayMusic 再操作 |

更多按症状排障与已知宿主边界（例如资料库歌曲页爱心偶发未点亮的说明），见 [使用指南](USER-GUIDE.md#按症状排查)。

---

## 隐私说明

- **歌词与翻译**：开启多源找词和联网翻译时，插件会向所选平台发送歌名或待译歌词；启用 AI 翻译时，还会附带歌名、歌手、专辑和原语言帮助理解语境。如果不想访问第三方服务，把 **歌词匹配模式** 改为「仅官方歌词」并关闭自动翻译即可。
- **收听同步与密钥**：收听记录同步默认开启，播放本源歌曲达到门槛后会向 Apple Music 同步，可在插件设置中关闭。AI API Key 只保存在你本机的插件配置中，且仅发送给对应服务商。
- **匿名活跃统计**：实际使用插件（浏览、搜索、找词或听歌）时，每个版本每天最多发送一次匿名活跃统计；当天升级版本或切换仓库时可能补报一次。请求只包含随机安装编号、插件版本、操作系统类型和安装仓库（主仓/副仓），不含账号、令牌、歌单、歌曲或歌词，服务端不记录 IP。
- **本地诊断日志**：插件会在本地数据目录维护去隐私诊断日志 `files/feedback-log.txt`（仅含版本、系统、非敏感设置和脱敏错误码，不含账号、令牌、密钥或本机路径），只存本机、不自动上传，提交 Issue 时可按需附带。

---

<div align="center">

<p>如果这个插件对你有帮助，欢迎在仓库右上角点一个 <strong>Star</strong> 支持一下，也方便后续查看更新。</p>

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip"><strong>下载主仓版 v0.3.0</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip"><strong>下载 Linux / Intel Mac 版 v0.3.0</strong></a> ·
  <a href="USER-GUIDE.md">使用指南</a> ·
  <a href="RELEASE-NOTES-0.3.0.md">v0.3.0 更新说明</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases">全部版本</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues">问题反馈</a> ·
  <a href="LICENSE">AGPL-3.0</a> ·
  <a href="THIRD_PARTY_NOTICES.md">第三方声明</a>
</p>

<sub>独立第三方插件，与 Apple 及 YesPlayMusic 官方无关。感谢 <a href="https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e">Seeridia</a>、<a href="https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac">MyGo Apple Music</a>、<a href="https://github.com/Yudaotor/lyrimuse">Lyrimuse</a>、<a href="https://github.com/BYVoid/OpenCC">OpenCC</a> 与 <a href="https://github.com/AMDL-Web/apple-music-downloader">amdl</a> 的开源工作。</sub>

</div>
