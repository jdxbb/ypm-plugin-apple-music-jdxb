<div align="center">

<img src="icon.png" width="76" height="76" alt="Apple Music (jdxb) 插件图标">

# Apple Music for YesPlayMusic

**在 YesPlayMusic 里听 Apple Music 无损与 Hi-Res，看双语逐字歌词。**

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.2.5"><img src="https://img.shields.io/badge/v0.2.5-22C55E?style=flat-square" alt="v0.2.5"></a>
  <img src="https://img.shields.io/badge/YesPlayMusic-3.2%2B-1E1B4B?style=flat-square" alt="YesPlayMusic 3.2+">
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-4338CA?style=flat-square" alt="macOS, Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/AGPL--3.0-64748B?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.5/jdxb.apple-music-0.2.5.zip"><strong>下载主仓版 v0.2.5（M 芯片 Mac / Win）</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.2.5/jdxb.apple-music-0.2.5-linux-macintel.zip"><strong>下载 Linux / Intel Mac 版 v0.2.5</strong></a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#界面预览">界面预览</a> · <a href="#三步开始听歌">三步上手</a> · <a href="#音质平台支持与验证状态">平台支持</a> · <a href="#歌词与-ai-翻译">歌词与 AI</a> · <a href="#常见问题">常见问题</a>
</p>

<img src="screenshots/zh-lyrics.webp" width="100%" alt="YesPlayMusic 播放页：周杰伦《等你下课》，显示 Apple Music 歌词与 DeepSeek Flash 双语译文">

</div>

---

## 这个插件能带来什么

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>直接听无损和 Hi-Res</strong><br>
      支持高质量（AAC）、无损（最高 24bit/48kHz）和高解析度无损（最高 24bit/192kHz，默认）。按你的系统选对安装链接后，在 <strong>Mac（Apple Silicon / Intel）、Windows（x64 / ARM64）和 Linux（x64）</strong> 上均可内置开箱即用，不用折腾外部环境。
    </td>
    <td width="50%" valign="top">
      <strong>外语歌自动配双语歌词</strong><br>
      Apple Music 很多外语歌本身没有中文翻译。插件会先从网易云、QQ 音乐等平台找现成的人工译文；找不到时再自动翻译。<strong>不填任何 API Key 就能免费看双语歌词</strong>，也可以按需开启 AI 模型获得更自然的译文。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>把英文/罗马音日语歌名变回日文</strong><br>
      在国区或美区 Apple Music，很多日语歌和专辑会被显示成英文或罗马音（比如《你的名字》变成 <code>Your Name.</code>、《あにゅー》变成 <code>Anew</code>）。打开「日语歌名原名还原」后，搜索、艺人页、专辑页和你的个人资料库都能自动恢复原本的日文标题，且不误改欧美专辑。
    </td>
    <td width="50%" valign="top">
      <strong>像原生客户端一样的完整体验</strong><br>
      首页推荐、个人电台、全曲库搜索、个人资料库、歌单管理、年度回顾（Replay）和个人主页一应俱全；界面文字自动跟随 YesPlayMusic 的 17 种语言，还能给其他音乐源的歌曲找歌词。
    </td>
  </tr>
</table>

---

## 界面预览

以下均为 YesPlayMusic 3.2.0 实机截图（上方主图是播放页的 AI 双语翻译效果）：

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-home.webp" width="100%" alt="首页：个人电台、艺人电台、最近播放与最近添加">
      <br><sub><strong>个性化首页</strong> — 个人电台、艺人电台、最近播放和最近添加</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-search.webp" width="100%" alt="搜索 RADWIMPS：歌曲和专辑自动恢复为日文原名">
      <br><sub><strong>搜索与日语原名还原</strong> — 搜 RADWIMPS，歌名和《君の名は。》等专辑直接显示原本的日文</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-netease-lyrics.webp" width="100%" alt="免费多源双语歌词：RADWIMPS《筆舌》自动匹配网易云音乐中文译文">
      <br><sub><strong>免 Key 免费看双语</strong> — 自动匹配网易云音乐的现成中文译文（RADWIMPS《筆舌》）</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-mixed.webp" width="100%" alt="AI 与机翻配合完成整首翻译：GLM-4 9B 加微软翻译">
      <br><sub><strong>AI 翻译与机翻互补</strong> — AI 漏翻的行自动用微软翻译补齐，保证整首都有译文</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/zh-replay.webp" width="100%" alt="发现页年度回顾：2026 最常听歌曲与最常听艺人">
      <br><sub><strong>年度回顾（Replay）</strong> — 查看最常听的歌曲和艺人</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/zh-profile.webp" width="100%" alt="个人主页：账号地区、最常听艺人、年度榜单与自建歌单">
      <br><sub><strong>个人主页</strong> — 账号地区、最常听艺人、年度榜单和自建歌单</sub>
    </td>
  </tr>
</table>

---

## 三步开始听歌

需要 [YesPlayMusic 桌面版](https://github.com/qier222/YesPlayMusic/blob/main/README.zh-CN.md) 3.2.0 或更高版本，以及有订阅权限的 Apple Music 账号。

### 1. 按你的系统选择对应链接安装

因 YesPlayMusic 单个插件压缩包有 **50 MiB 上限**，本插件拆分为两个独立的 GitHub 分发仓库，以完整内置各平台的无损引擎。请在 YesPlayMusic 中进入 **设置 → 插件 → 安装插件 → 从链接安装**，**按你的电脑系统复制对应的仓库链接**：

- **macOS（Apple Silicon / M1–M4 芯片）& Windows（x64 / ARM64）** — 主仓库：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
  ```
- **Linux（x64）& macOS（Intel 芯片）** — Linux / Intel Mac 专用仓库：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel
  ```

<details>
<summary>如果仓库链接无法识别，改用安装包直链（或手动下载 .zip 导入）</summary>

- **macOS（Apple Silicon）& Windows（x64 / ARM64）**：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.5/jdxb.apple-music-0.2.5.zip
  ```
- **Linux（x64）& macOS（Intel）**：
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.2.5/jdxb.apple-music-0.2.5-linux-macintel.zip
  ```

> **提示**：通过「粘贴仓库链接」或「下载 `.zip` 从本地导入」安装时，宿主都会识别对应仓库地址以支持后续自动更新；**不建议粘贴 `.zip` 网页直链**（YesPlayMusic 不会对 `.zip` 网页直链检查更新）。

</details>

#### 开启自动更新

安装完成后，在 **设置 → 插件 → Apple Music（jdxb）** 打开 **自动更新** 开关即可：
- 宿主会记住你安装时使用的仓库（主仓或 Linux / Intel Mac 专用仓），后续发新版本且未新增权限时，会**自动跟踪你当前平台对应的仓库静默更新**，不会跨平台装错包。
- 如果你是 **Linux x64 / Intel Mac 老用户**，此前安装过主仓库旧版，改贴专用仓库链接覆盖安装时，宿主会提示「不同来源替换」并清空该插件旧配置与登录态，重新开启「运行本机程序」并登录一次即可。

### 2. 先打开权限、保存，再登录

> [!IMPORTANT]
> **请务必先开权限再点登录**：进入 **设置 → 插件 → Apple Music（jdxb）→ 插件设置**，打开 **运行本机程序** 并点击 **保存**（默认关闭）。如果没开权限就直接点「登录」，插件会自动回退到 Apple Music 网页版登录（仅支持 AAC），开启权限后需要**退出登录再重新登录**才会弹出内置无损登录页。

接着点击左侧栏头像切到 **Apple Music（jdxb）**，点 **登录** 输入 Apple ID（按提示输入两步验证码）即可。
- 登录成功后，弹窗里会自动显示账号连通和当前音质检测结果（比如 `ALAC 96kHz/24bit ✓`，自动按你的账号商店区匹配测试曲），随后自动关闭。
- 如果精简版 Windows 缺 WebView2 或 Linux 缺 WebKitGTK 导致打不开内嵌登录窗，插件会自动用系统默认浏览器打开登录页；登录完成后若界面还没刷新，再点一次「登录」即可。
- **Linux 宿主系统依赖提示**：YesPlayMusic 桌面版在 Linux 下播放音频需要 `libmpv2`（旧发行版 `libmpv1`），内嵌登录弹窗需要 WebKitGTK（如 Ubuntu 24.04+ 的 `libwebkitgtk-6.0-4` 或旧版 `libwebkit2gtk-4.1-0`）；缺少 WebKitGTK 不影响使用，插件会自动改走系统浏览器完成无损登录。
- 如果账号使用通行密钥无法走密码登录，可以在插件设置填入 `music.apple.com` 的 `media-user-token` Cookie 后点「测试连接」作为备用登录（该方式仅支持 AAC，不走在线无损）。

### 3. 开启双语歌词

**音乐源负责播歌，歌词来源负责找词。** 想用本插件的双语歌词，还要在 YesPlayMusic 的 **设置 → 通用** 改两项：

| 设置项 | 改成什么 | 说明 |
| --- | --- | --- |
| **歌词来源** | **Apple Music（jdxb）** | 切过来后，本插件的歌词和翻译才会生效 |
| **显示内容** | **原文＋译文** | 同屏显示双语，选「仅原文」会隐藏译文 |

打开播放页切一首外语歌，就能看到双语歌词了。如果你想让日语歌名和专辑名显示原本的日文，可以在插件设置里把 **日语歌名原名还原** 改成 **日区官方原名**。

---

## 音质、平台支持与验证状态

| 你的设备 | 推荐安装源 | 在线无损 / Hi-Res | 本地无损（ALAC） | 歌词翻译 | 当前验证状态 |
| --- | --- | :---: | :---: | --- | --- |
| **Mac（Apple Silicon / M 芯片）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + macOS 本地/联网 + 可选 AI | **已实机验证**（YesPlayMusic 3.2.0 / Sonara 实机全链路通过） |
| **Windows（ARM64）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **已实机验证**（Win11 ARM64 实机验证原生 ARM64 与 x64 版宿主） |
| **Windows（x64）** | 主仓库 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **部分验证 / 待独立物理机复测**（已在 Win11 ARM64 下通过 x64 模拟层实测，尚未在独立 x86_64 物理机复测） |
| **Mac（Intel / x64）** | Linux / Intel Mac 专用仓 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + macOS 本地/联网 + 可选 AI | **未在物理 Intel Mac 实机实验**（已完成 Rosetta 2 随包二进制启动冒烟与离线全套测试，欢迎实机反馈） |
| **Linux（x64 / amd64）** | Linux / Intel Mac 专用仓 | 支持（最高 24bit/192kHz） | 支持 | 平台译文 + 联网 + 可选 AI | **未在真实 Linux 桌面宿主机实机实验**（已完成 Linux x86_64 容器随包二进制启动冒烟与离线全套测试，欢迎实机反馈） |
| **Linux（ARM64）** | — | 暂不支持播放 | 暂不支持播放 | 仅浏览/歌词 | **未支持**（暂无 ARM64 助手二进制，点歌会提示不支持） |
| **iOS / Android 移动端** | — | 暂不支持 | 暂不支持 | 暂不支持 | **未支持**（本插件仅面向桌面端） |

- **三档音质**：默认为 **高解析度无损（最高 192kHz）**，没有 Hi-Res 音源的歌会自动降到无损或 AAC；想省流量可切 **高质量（AAC）**。
- **想知道自己账号能不能播无损**：在插件设置点 **测试连接**，会自动按你的账号商店区匹配测试曲实测当前档位并给出结果（约 1 秒，不播声音）。
- **如果在 Linux x64 / Intel Mac 误装了主仓库版**：依然可以正常浏览、找词、走网页登录并听 **AAC 256kbps** 和本地 ALAC，但没有在线无损；换成上面的「Linux / Intel Mac 专用仓库」即可获得在线无损与 Hi-Res。

---

## 歌词与 AI 翻译

### 歌词是怎么匹配和翻译的？

1. **先找官方原词**：优先用 Apple Music 自带的逐字/逐行歌词，时间轴最准。
2. **再借现成译文**：外语歌没有自带译文时，自动去网易云、QQ 音乐、酷狗、汽水、咪咕等平台借一份现成的中文翻译贴上来（繁体用户自动转繁体）。
3. **实在没有再自动翻译**：遇到冷门新歌或非中文目标语言，才会触发自动翻译——默认免费走微软 / Google / MyMemory（Mac 还可优先用系统自带离线翻译），完全不需要 API Key。

### 可选：接入 AI 模型获得更自然的译文

如果你希望冷门外语歌的翻译更通顺，可以在插件设置里开启 **AI 翻译模型**（三选一，填对应平台的 API Key 即可）：

| 模型 | 填写哪个 Key | 费用特点 |
| --- | --- | --- |
| **DeepSeek Flash** | DeepSeek API Key | 极低，100 首约 ¥0.12–0.24 |
| **GPT-5.4 mini** | OpenAI API Key | 按量付费 |
| **GLM-4 9B** | 硅基流动 API Key | 提供免费额度 |

> [!TIP]
> **☑ 关闭 AI 翻译预取** 默认开启——只有在你真正播放这首歌、且各大平台都找不到现成译文时才会调用 AI，不会偷偷给队列里没听的歌花钱。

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

1. 把本地 `.m4a` 无损文件按 Apple Music 歌曲编号命名（如 `123456.m4a`；配置好目录后，歌曲右键菜单会多出「复制 ALAC 文件名」）。
2. 把文件夹路径填进插件设置的 **本地 ALAC 文件夹**（在 Windows 直接右键「复制文件地址」粘进去就行，首尾引号会自动去掉）。
3. 音质保持「无损」或「高解析度无损」，匹配不到本地文件时自动回退在线流。

</details>

<details>
<summary>查看支持的 17 种界面语言与 19 种译文语言</summary>

- **界面语言（随 YesPlayMusic 切换）**：简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Español、Русский、Português、Bahasa Indonesia、Italiano、Türkçe、Tiếng Việt、ไทย、Polski、Nederlands。
- **译文语言**：自动、简体中文、繁體中文、English、日本語、한국어、Español、Français、Deutsch、Português、Italiano、Русский、العربية、Tiếng Việt、ไทย、Bahasa Indonesia、Nederlands、Polski、Türkçe（中文以外的目标语言主要靠机器翻译或 AI 提供）。

</details>

---

## 常见问题

| 遇到什么情况 | 怎么解决 |
| --- | --- |
| 能搜索，但点歌播不了 | 检查是否已打开 **运行本机程序** 并点过 **保存**；Windows 用户顺便看一下 Windows Defender 或杀软有没有拦截插件目录里的 `.exe` 文件；Linux 用户确认已安装 `libmpv2` 且为 x86_64 架构 |
| 无损档播不出或变成了 AAC | ① 确认安装的是对应系统的仓库版本（Linux x64 / Intel Mac 须使用专用仓库）；② 确认是在打开 **运行本机程序** 并点 **保存** 后登录的（若之前走过网页登录，请退出后重新登录）；③ 在插件设置点 **测试连接** 查看原因；如提示设备授权上限（`3058`），请在 Apple 音乐桌面端核对电脑授权数量（最多 5 台电脑）及账户关联设备，必要时取消旧授权后重新授权当前电脑 |
| 歌词只有原文，看不到译文 | 去 YesPlayMusic 的 **设置 → 通用**，确认 **歌词来源** 选了 **Apple Music（jdxb）**、**显示内容** 选了 **原文＋译文**；Windows/Linux 端在插件设置里不要选「仅本地翻译（macOS 15+）」 |
| 填了 AI Key，但歌词没走 AI | 说明这首歌在网易云/QQ 等平台已经有现成译文，插件会优先用现成的，帮你省钱；换一首冷门外语歌就能看到 AI 标注 |
| Windows 更新或卸载时提示文件被占用 | 切到其他音乐源或重启一下 YesPlayMusic 再操作 |

---

## 隐私说明

- 开启多源找词和联网翻译时，插件会向对应的歌词或翻译服务发送歌名或待译文本；如果不想访问第三方，把歌词模式改为「仅官方歌词」并关闭自动翻译即可。
- 收听记录同步默认开启，可在插件设置中关闭；AI API Key 仅保存在本机配置文件中。
- 实际使用插件（浏览、搜索、找词或听歌）时，每天最多发送一次匿名活跃统计（仅含随机安装编号、插件版本和系统类型），不包含账号、令牌、歌单、歌曲或歌词，也不记录 IP。
- 插件会在本地数据目录自动维护一份去隐私诊断日志 `files/feedback-log.txt`（仅含版本、系统、非敏感设置与脱敏错误码，不含账号、令牌、密钥或本机路径），仅保存在本机不自动上传，反馈问题时可按需直接附带。

---

<div align="center">

<p>如果这个插件对你有帮助，欢迎在仓库右上角点一个 <strong>Star</strong> 支持一下，也方便后续查看更新。</p>

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.5/jdxb.apple-music-0.2.5.zip"><strong>下载主仓版 v0.2.5</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.2.5/jdxb.apple-music-0.2.5-linux-macintel.zip"><strong>下载 Linux / Intel Mac 版 v0.2.5</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases">全部版本</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues">问题反馈</a> ·
  <a href="LICENSE">AGPL-3.0</a> ·
  <a href="THIRD_PARTY_NOTICES.md">第三方声明</a> ·
  <a href="source/README.md">源码说明</a>
</p>

<sub>独立第三方插件，与 Apple 及 YesPlayMusic 官方无关。感谢 <a href="https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e">Seeridia</a>、<a href="https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac">MyGo Apple Music</a>、<a href="https://github.com/Yudaotor/lyrimuse">Lyrimuse</a>、<a href="https://github.com/BYVoid/OpenCC">OpenCC</a> 与 <a href="https://github.com/AMDL-Web/apple-music-downloader">amdl</a> 的开源工作。</sub>

</div>
