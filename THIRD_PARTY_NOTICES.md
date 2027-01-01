# 第三方开源组件与许可声明

本插件（`jdxb.apple-music`）整体遵循 **GNU Affero General Public License v3.0 only（AGPL-3.0-only）**，完整许可文本见同目录 [LICENSE](LICENSE)。本文档列出 **0.3.0** 随包分发或引用的第三方开源组件、补丁改动、构建溯源、非开源图标声明、对应许可证文本，以及早期版本已移除组件的归档说明。

---

## 0.3.0 版本依赖与组件摘要

相对 0.2.5，**0.3.0 没有新增第三方依赖**，但为可选的 Google Gemini 翻译新增了精确网络权限 `generativelanguage.googleapis.com`。没有新增进程、IPC 或播放器权限。四平台补丁版 `amdl v2.7.0`（AGPL-3.0，产物哈希不变）与 `github.com/Eyevinn/mp4ff v0.64.0`（MIT）保持既有基线；统一纯 Go 多模式播放助手（`bin/amhelper*`）在原有源码基础上新增标准 iTunes ReplayGain 原子写入、长曲目小包头 4 秒快重试与 8 并发分段预扫描，以及单曲计划驱逐路由。

主仓库（`ypm-plugin-apple-music-jdxb`）与 Linux / Intel Mac 专用仓库（`ypm-plugin-apple-music-jdxb-linux-macintel`）分别内置各自目标平台的在线无损引擎与所需二进制助手，全部对应源码、补丁与构建脚本均随主仓库对应版本 tag 的 `source/` 目录提供，完整输入摘要与 ZIP 校验值记录在每次 Release 附带的 `.build.json` 中。

### 当前随包组件与上游出处总览

| 组件 / 来源 | 上游版本或提交 | 许可证 | 在 0.3.0 中的用途 |
|---|---|---|---|
| [Seeridia/ypm-plugin-apple-music](https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e) | `0.7.0`（`52f53bf`） | AGPL-3.0-only | 初始插件基线；本插件已启用独立命名空间 `jdxb.apple-music` 并独立维护 |
| [MyGo Apple Music](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac) | `b5e4f25`（歌单编辑参考 [`106aa86`](https://github.com/LYJW131/mygo-music-apple-music/blob/106aa86/src/library.ts)） | AGPL-3.0-only | `mygo-playback.mjs` 与 `bin/amhelper*` 的上游基线；目录搜索、收藏、推荐、电台、歌词与听歌回传参考 |
| [AMDL](https://github.com/AMDL-Web/apple-music-downloader/tree/v2.7.0)（含依赖 [amcore-hiro-go](https://github.com/SyngUp/amcore-hiro-go)） | `v2.7.0`（`40515b66`） | AGPL-3.0 | 补丁版在线无损播放引擎（按主仓 / 副仓分平台内置） |
| [Lyrimuse](https://github.com/Yudaotor/lyrimuse) | — | GPL-3.0（依 GPLv3 §13 合入 AGPL-3.0-only） | 多源歌词检索、解密、匹配、时间轴对齐、在线机翻、异体字表 `HanVariants.txt` 与 macOS 15+ 离线翻译助手 `bin/amtranslate*` |
| [OpenCC](https://github.com/BYVoid/OpenCC) | — | Apache-2.0 | 内嵌于 `lyrics-han.mjs` 的繁简转换词表（`TSCharacters.txt`、`TSPhrases.txt`、`STCharacters.txt`） |
| `github.com/Eyevinn/mp4ff` | `v0.64.0` | MIT | 统一 Go 播放助手 `bin/amhelper*` 的 MP4 解析与封装依赖 |
| Go 标准库与工具链 | Go 1.27.5 | BSD-3-Clause | 静态编译 `bin/amhelper*` 与 `helper/amdl/amdl-*` |
| Apple Music 图标 | App Store 官方图标 | Apple Inc. 版权所有（**非 AGPL**） | `icon.png`，仅用于标识音乐来源 |

> 可选 AI 翻译（DeepSeek、OpenAI、Google Gemini）仅通过标准 HTTPS 调用服务商接口，插件未嵌入模型权重、API Key 或第三方 SDK。GLM / SiliconFlow 已从正式设置和权限中移除，相关实验记录只保留在开发文档中。

---

## Apple Music 图标声明

`icon.png` 取自 [Apple Music 的 App Store 页面](https://apps.apple.com/us/app/apple-music/id1108187390)对应的 [Apple 图标资源](https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/d5/45/38/d5453893-7719-0067-ed45-1de44d0d8eb9/musicValkyrie-0-0-1x_U007epad-0-1-0-85-220.png/512x512bb.jpg)，转换为 256×256 PNG，仅用于在 YesPlayMusic 界面中标识 Apple Music 音乐源。图标及 Apple Music 商标归 Apple Inc. 所有，**不在本插件的 AGPL-3.0 许可范围内**。

---

## 核心组件、补丁改动与构建溯源

### 1. 补丁版 AMDL v2.7.0（在线无损引擎）

基于上游 [AMDL-Web/apple-music-downloader v2.7.0](https://github.com/AMDL-Web/apple-music-downloader/tree/v2.7.0)（commit `40515b66`，AGPL-3.0；引擎库 [SyngUp/amcore-hiro-go](https://github.com/SyngUp/amcore-hiro-go) 许可随上游构建树）离线应用两项最小补丁后构建，便于实现“一次登录同时打通账号与无损”以及结构化脱敏排障：

1. `patches/amdl-media-user-token.patch` + `patches/amdl-media-user-token.go`：新增仅监听本地回环的只读端点 `GET /api/v1/amdl/media-user-token`，供插件复用 `amdl` 登录态，免去让用户登录两次。
2. `patches/amdl-auth-errors.patch`（附单测 `amdl-auth-errors_test.go`、`amdl-cooldown_test.go`）：在播放授权拒绝响应中透传结构化脱敏字段 `details.cause`（区分 `apple_3058`、`device_cooldown`、`no_playback_account`、`session_expired`、`reauth_required`、`subscription_inactive`、`apple_3006`、`apple_3062`、`apple_3046`、`apple_3076`、`apple_3077`、`apple_5113`、`apple_-1002`、`apple_-29004`、`amd_clock_rejected`），不透传自由文本或账号信息。

登录凭据仅保存在插件私有数据目录下的 `amdl.db`（权限 `700/600`），插件 JS 与 sidecar 不接触密码或两步验证码。

**四平台构建产物与 SHA-256**（由 `scripts/build-amdl.sh` 以 Go 1.27.5、`CGO_ENABLED=0`、`-trimpath`、`-ldflags="-s -w -buildid="` 与离线 `GOPROXY=off` 构建）：

- **主仓库包（`ypm-plugin-apple-music-jdxb`）随附**：
  - `helper/amdl/amdl-darwin-arm64`（macOS Apple Silicon）：`4c982c4131bff51d234ab422dbc23c579b1da1f1ece2c82820c8b3dc88fb8016`
  - `helper/amdl/amdl-windows-amd64.exe`（Windows x64 / ARM64 Prism 模拟层）：`6a05a52549dd733baf193ba69053095a9b4d39e4d13b38bdfd7f6c081e43152b`
- **Linux / Intel Mac 专用仓库包（`ypm-plugin-apple-music-jdxb-linux-macintel`）随附**：
  - `helper/amdl/amdl-linux-amd64`（Linux x86-64 静态 ELF）：`a4112ba41e88f55102ecaef19a633bab7cabbb70d853511012b513cf282499bf`
  - `helper/amdl/amdl-darwin-amd64`（macOS Intel x86-64 Mach-O）：`37dac0690ee5ef0fef010318931bba8cd13b13d4a8b563a6a115a83b6e3ba9ba`

### 2. MyGo Apple Music 与统一纯 Go 播放助手（`bin/amhelper*`）

播放模块 `mygo-playback.mjs` 与播放助手 `bin/amhelper*` 基于 [MyGo Apple Music b5e4f25](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac)（AGPL-3.0-only，依赖 `github.com/Eyevinn/mp4ff v0.64.0`）。本插件的目录搜索、收藏、推荐、电台、歌词及听歌回传字段也参考了该版本；歌单编辑参考 [MyGo Apple Music 106aa86](https://github.com/LYJW131/mygo-music-apple-music/blob/106aa86/src/library.ts)。

- **播放模块适配**：`patches/mygo-helper-only.patch` 保留上游 TypeScript 的 AAC 与个人上传解析，将原播放助手入口限定为 AAC 与上传路由；账号登录由 YesPlayMusic 的 `host.webSignIn` 驱动，播放生命周期由 `account.mjs`、`playback.mjs` 与对应平台的 `bin/amhelper*` 管理。
- **统一纯 Go 多模式助手**：为了让用户在四个桌面平台都不需要额外安装 Node.js，`helper/amhelper/` 将只读本地 ALAC 目录服务、AAC / 个人上传缓存（含孤儿 `.part` 清理）和在线无损 sidecar 全部合入单个纯 Go 二进制（含 CBCS AES-128-CBC 解密、fMP4 解析与渐进式 MP4 封装、内嵌自研无第三方依赖的 `login-page.html`、`amdl` 托管、Windows Job Object 隐藏窗口与防孤儿、Linux `Pdeathsig` 防孤儿回收、跨区音质探测及去隐私聚合诊断端点 `/apple-music/diag`）。
- **0.3.0 助手新增加固**：在 `helper/amhelper/{loudness.go,sidecar_mp4.go,mp4.go,aac.go,sidecar.go}` 中新增解析 MP4 `ludt` 曲目 `tlou` 与专辑 `alou` 响度，并在解密后 ALAC 与 AAC 容器 `moov/udta/meta/ilst` 直接写入标准 iTunes ReplayGain 原子，使 YesPlayMusic 3.2.0 开启音量均衡后能由底层 `libmpv` 原生生效；同时将分段小包头探测超时收紧至 `4 s`（重试关闭旧连接避免半死连接拖超时）、分段预扫描并发提至 `8`，并新增单曲计划驱逐路由 `/apple-music/amdl/refresh`。
- **可复现构建**：
  - `bin/amhelper*` 由主仓库 `source/` 内的 `helper/amhelper/` 与 `scripts/build-local.sh` 以 Go 1.27.5、`CGO_ENABLED=0`、`-trimpath`、`-ldflags="-s -w -buildid="` 构建；运行插件无需安装 Go。
  - 重建 `mygo-playback.mjs` 时，检出上游提交 `b5e4f25` 且保持已跟踪文件无修改，在上游目录运行 `npm ci`，再执行 `node scripts/build-mygo-playback.mjs /path/to/mygo-music-apple-music`（可用 `GO_BINARY` 指定 Go 路径）。构建只在系统临时副本上应用补丁，全部目标成功后才更新产物。

### 3. Lyrimuse 与 OpenCC（多源歌词、离线翻译与繁简转换）

- **Lyrimuse（GPL-3.0，依 GPLv3 §13 合入 AGPL-3.0-only）**：`lyrics.mjs`、`lyrics-han.mjs`、`lyrics-crypto.mjs`、`lyrics-cache.mjs`、`lyrics-format.mjs`、`lyrics-match.mjs`、`lyrics-providers.mjs` 中的多来源歌词检索（AMLL、网易云、QQ 音乐、酷狗、汽水音乐 `soda.go`/`sodasuggest.go`、酷我、咪咕音乐 `migu.go`/`migumrc.go`、Deezer `deezer.go` 与 LRCLIB）、首译文即时收敛（`earlylyrics.go`）、候选评分与防误配、ISRC 原产地与歌词反查（`origintitle.go`/`titlereverse.go`/`lyricscriptpriority.go`）、YRC 与 LRC/译文时间轴重挂（`lyricstimeline.go`）、跨源 LCS 借译文对齐、QQ QRC 3DES / 酷狗 KRC / 咪咕 MRC 64 位有符号 XXTEA 解密解析、烘入译文剥离、联网免费机器翻译（Microsoft Edge Translator、Google Translate、MyMemory）与异体字表 `HanVariants.txt`（源自 Unicode Unihan 与 OpenCC 推导），以及 macOS 15+ Apple `Translation.framework` 离线翻译助手 `helper/translate.swift`（`bin/amtranslate`、`bin/amtranslate-macos-x64`，源自 `Sources/lyrics-translate/main.swift`）均移植自 [Yudaotor/lyrimuse](https://github.com/Yudaotor/lyrimuse)。
- **OpenCC（Apache-2.0）**：`lyrics-han.mjs` 内嵌的繁简转换词表（`TSCharacters.txt`、`TSPhrases.txt`、`STCharacters.txt`）来自 [BYVoid/OpenCC](https://github.com/BYVoid/OpenCC)。

---

## 第三方开源许可证全文

### mp4ff v0.64.0（早期 0.1.x 基线为 v0.61.0）

````text
MIT License

Copyright (c) 2019-2022 Edgeware AB, 2023- Eyevinn Technology AB

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
````

### mp4ff `bits` 包的上游声明

````text
# Copyright

`Copyright (c) 2019-2022 Edgeware AB, 2023- Eyevinn Technology AB`.

Some code in this directory comes from or is based on https://github.com/tcnksm/go-casper/tree/master/internal/bits
`Copyright (c) 2017 Taichi Nakashima`.

All code has the same MIT License.

# License

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
````

### mp4ff `mp4` 包的上游声明

````text
# Copyright

Most code is `Copyright (c) 2019-2022 Edgeware AB, 2023- Eyevinn Technology AB`.

Some code in this directory comes from or is based on https://github.com/jfbus/mp4 which has
`Copyright (c) 2015 Jean-François Bustarret`.

All code has the same MIT License.


# License

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
````

### Go 工具链与标准库（Go 1.27.3 及更新版本）

````text
Copyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
````

### OpenCC 词表数据

````text
Apache License, Version 2.0 (OpenCC dictionary data)
Copyright (c) Carbo Kuo (BYVoid) and OpenCC contributors.
Licensed under the Apache License, Version 2.0 (the "License");
you may not use these files except in compliance with the License.
You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
````

---

## 版本演进与已移除组件归档

以下记录保留本插件从初始社区基线到 0.3.0 的关键依赖与架构变迁。**凡标注“已移除”的组件均不再随 0.3.0 分发**，其许可证仅作历史版本溯源与归属保留。

- **早期基线（`0.7.1`–`0.9.0` → 独立插件 `jdxb.apple-music 0.1.0`，2026-12-20）**：基于 Seeridia `0.7.0` 启用独立命名空间 `jdxb.apple-music`，新增音质设置、本地 ALAC 助手 `amlocal`（后于 `0.2.1` 合入 `amhelper`）、关注艺人列表、电台负反馈、`lookupLyrics`、资料库前缀检索、Replay 与多尺寸封面，沿用 AGPL-3.0-only。
- **多源歌词与 AI 翻译（`0.1.7`–`0.1.15`，2026-12-20–2026-12-22）**：引入 Lyrimuse 多源歌词、OpenCC 词表、macOS 15+ 离线翻译助手 `bin/amtranslate*`，以及可选 DeepSeek / OpenAI / 硅基流动 HTTPS 翻译客户端（不嵌入第三方 SDK）。
- **在线无损架构换代（`0.1.17` → `0.1.18` → `0.1.19`，2026-12-22）**：`0.1.17` 曾短暂使用 Node sidecar（`bin/amserver`、`helper/server/`）搭配 FairPlay wasm（`Temari`）与外部 `wrapper-lite`；`0.1.18` 起全面切换为纯 Go 进程内引擎 `amdl v2.7.0` 并**移除了 `Temari` 与 `wrapper-lite` 链路**；`0.1.19` 改用带回环令牌端点的补丁版 `amdl` 及自研无第三方依赖的极简登录页。
- **零 Node 依赖统一 Go 助手与双仓库四平台分发（`0.2.1`–`0.2.5`，2026-12-26–2026-12-29）**：`0.2.1` 将原 `amlocal*` 与原 Node sidecar（`bin/amserver`、`helper/server/*.js`）合并进纯 Go 多模式助手 `bin/amhelper*`，**彻底移除运行期 Node.js 依赖**，并交叉编译 Windows 补丁版 `amdl`；`0.2.4`–`0.2.5` 补充 `amdl-auth-errors.patch`、Linux `Pdeathsig` 防孤儿回收与四平台补丁版 `amdl v2.7.0`，建立主仓与 Linux / Intel Mac 专用仓双分发体系。
- **0.3.0（2026-12-31）**：沿用全部第三方依赖与权限基线，仅在 `bin/amhelper*` 内部增加容器原生 ReplayGain 原子写入、长曲目 CDN 快重试与单曲计划驱逐路由。

### 已移除组件历史许可归档（仅适用于 `0.1.17`，0.1.18 起已移除）

- **`Temari`（FairPlay 解密 wasm，已于 `0.1.18` 移除）**：早期 `0.1.17` 曾随包分发由 [SyngUp/Temari](https://github.com/SyngUp/Temari) 构建的 `temari.wasm`（MIT 许可）及 `prefetch-template.json` 数据文件。
- **`wrapper-lite`（外部解密运行时参考，已于 `0.1.18` 移除）**：上游为 [SyngUp/wrapper](https://github.com/SyngUp/wrapper) 的 `lite` 分支（MIT 许可，`Copyright (c) 2026 WorldObservationLog`），从未随插件包分发。

````text
MIT License

Copyright (c) 2025 Temari contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
````
