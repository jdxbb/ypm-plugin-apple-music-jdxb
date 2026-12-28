# 第三方说明

## AMDL 2.7.0 本地授权诊断补丁

基于 [AMDL 2.7.0](https://github.com/AMDL-Web/apple-music-downloader/tree/v2.7.0)（AGPL-3.0，40515b66），在原有补丁上增加 `plugin/patches/amdl-auth-errors.patch`，由 `scripts/build-amdl.sh` 应用并测试。改动限于播放错误分类、账号暂缓状态识别和本机接口返回的诊断字段。构建清单记录各平台产物和补丁的 SHA-256。

## Apple Music 图标

`icon.png` 来自 [Apple Music 的 App Store 页面](https://apps.apple.com/us/app/apple-music/id1108187390)对应的 [Apple 图标资源](https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/d5/45/38/d5453893-7719-0067-ed45-1de44d0d8eb9/musicValkyrie-0-0-1x_U007epad-0-1-0-85-220.png/512x512bb.jpg)，转换为 256×256 PNG 用于标识音乐来源。图标和 Apple Music 商标归 Apple Inc. 所有，图标不在插件的 AGPL 许可范围内。

## MyGo Apple Music

播放模块 `mygo-playback.mjs`、播放助手 `bin/amhelper*` 基于 [MyGo Apple Music b5e4f25](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac)，采用 AGPL-3.0-only。对应源码为该版本的 `src/playback.ts`、其依赖及 `helper/`。本仓库的 `patches/mygo-helper-only.patch` 保留 TypeScript 的 AAC 和个人上传解析，并将播放 Go 助手的入口限定为 AAC 和上传路由。

账号登录使用 YesPlayMusic 提供的 `host.webSignIn`，播放生命周期由 `account.mjs`、`playback.mjs` 和四个平台的 `bin/amhelper*` 管理。

重建时，检出上述播放源码的完整提交并保持上游已跟踪文件无修改，在该源码目录运行 `npm ci`，再在本仓库运行 `node scripts/build-mygo-playback.mjs /path/to/mygo-music-apple-music`。可用环境变量 `GO_BINARY` 指定 Go 可执行文件路径。构建脚本在系统临时目录的播放源码副本应用补丁，校验固定提交，然后以 `CGO_ENABLED=0`、`-trimpath`、`-ldflags=-s -w -buildid=` 构建 Windows x64、macOS Apple Silicon、macOS Intel 和 Linux x64 的播放 helper。全部目标均成功后才更新仓库中的产物。构建期间只修改临时源码副本。运行插件不需要安装 Go。

本插件的目录搜索、收藏、推荐、电台和歌词也参考了同一版本的 MyGo Apple Music 实现。
听歌回传的请求字段参考同一版本的 `src/activity.ts`。歌单编辑参考 [MyGo Apple Music 106aa86 的实现](https://github.com/LYJW131/mygo-music-apple-music/blob/106aa86/src/library.ts)。

## 播放助手的依赖许可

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

### mp4ff bits 包的上游声明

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

### mp4ff mp4 包的上游声明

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

### Go 1.27.3 and newer Go toolchain components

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

## 本地开发版 0.7.1

2026-12-20 基于 [Seeridia/ypm-plugin-apple-music 0.7.0](https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e) 修改，沿用 AGPL-3.0-only。调整清单、翻译、收听来源过滤、构建与测试脚本及说明。播放助手与上游提供的二进制一致。开发版与上游独立维护。

## 本地开发版 0.8.0–0.8.1

2026-12-20 新增音质设置、目录匹配、M4A 音轨验证、歌曲菜单及本地只读助手；0.8.1 补齐 `amlocal` 崩溃重启恢复、坏文件与权限错误分离及个人上传「刷新音源」。amlocal 由本项目 helper/local.go 使用 Go 1.27.5 标准库构建，源码沿用 AGPL-3.0-only。原有 amhelper 二进制保持不变。

## 本地开发版 0.9.0 → 独立插件 `jdxb.apple-music` 0.1.0

2026-12-20 启用独立命名空间 ID `jdxb.apple-music`（作者 `jdxb`，中文名 Apple Music（jdxb）），从 `0.1.0` 重新计版并移除 3.2.0 不解析的 `navigation` 字段。本版基于前述 0.7.1–0.9.0 开发演进，新增关注艺人只读列表（`followedArtists`）、电台负反馈（`dislike`）、独立歌词源严格匹配（`lookupLyrics`）、资料库显式前缀检索、最近添加/常听/Replay/歌单文件夹浏览、个人主页自建歌单与统计卡片、多尺寸封面与内容分级字段、个人上传菜单过滤及扩展歌曲信息/分享菜单。未引入新的第三方运行库或外部二进制，未合入任何 Vutron 组件，沿用 AGPL-3.0-only。

## Lyrimuse 与 OpenCC 词表（`0.1.7`–`0.1.10` 多来源歌词、解密解析、缓存、本地/国内翻译与繁简转换）

2026-12-20–2026-12-21 `lyrics.mjs`、`lyrics-han.mjs`、`lyrics-crypto.mjs`、`lyrics-cache.mjs`、`lyrics-format.mjs`、`lyrics-match.mjs`、`lyrics-providers.mjs` 的多来源歌词检索（含 AMLL、网易云、QQ 音乐、酷狗、汽水音乐 `soda.go`/`sodasuggest.go`、酷我、咪咕音乐 `migu.go`/`migumrc.go`、Deezer `deezer.go` 与 LRCLIB）、首译文即时收敛（`earlylyrics.go`）、候选评分与防误配、ISRC 原产地/歌词反查（`origintitle.go` / `titlereverse.go` / `lyricscriptpriority.go`）、YRC 与 LRC/译文时间轴重挂（`lyricstimeline.go`）、跨源 LCS 借译文对齐、QQ QRC 3DES、酷狗 KRC 与咪咕 MRC 64 位有符号 XXTEA 解密解析（`des3_qmusic.go` / `qq.go` / `qqfallback.go` / `kugou.go` / `migumrc.go`）、烘入译文剥离、联网机器翻译兜底（含 Microsoft Edge Translator 国内直连、Google Translate、MyMemory）及繁简/异体字转换，以及 `helper/translate.swift` 与构建产物 `bin/amtranslate`、`bin/amtranslate-macos-x64`（macOS 15+ Apple `Translation.framework` 本机离线翻译助手，源自 `Sources/lyrics-translate/main.swift`）移植自 [Yudaotor/lyrimuse](https://github.com/Yudaotor/lyrimuse)（GPL-3.0 许可，依据 GPLv3 第 13 条合入 AGPL-3.0-only 作品）。

`lyrics-han.mjs` 内嵌的繁简转换词表（`TSCharacters.txt`、`TSPhrases.txt`、`STCharacters.txt`）来自 [BYVoid/OpenCC](https://github.com/BYVoid/OpenCC)（Apache-2.0 许可），异体字表（`HanVariants.txt`）来自 Lyrimuse（基于 Unicode Unihan 与 OpenCC 推导，GPL-3.0 许可）。

````text
Apache License, Version 2.0 (OpenCC dictionary data)
Copyright (c) Carbo Kuo (BYVoid) and OpenCC contributors.
Licensed under the Apache License, Version 2.0 (the "License");
you may not use these files except in compliance with the License.
You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
````

## 0.2.4–0.2.5 开发包 · 2026-12-28（四平台补丁版 `amdl v2.7.0` 与双仓库分发）

- **补丁清单（基于上游 `AMDL-Web/apple-music-downloader` `v2.7.0`，commit `40515b6`，AGPL-3.0）**：
  1. `patches/amdl-media-user-token.patch` + `patches/amdl-media-user-token.go`：新增只读回环端点 `GET /api/v1/amdl/media-user-token`，供插件复用 `amdl` 登录态；
  2. `patches/amdl-auth-errors.patch`（含单测 `amdl-auth-errors_test.go`、`amdl-cooldown_test.go`）：在播放解析拒绝错误中透传结构化脱敏 `details.cause`（区分 `apple_3058` / `device_cooldown` / `no_playback_account` / `session_expired` / `reauth_required` / `subscription_inactive` / `3006` / `3062` / `3046` / `3076` / `3077` / `5113` / `-1002` / `-29004` / `amd_clock_rejected`），不透传自由文本或账号信息。
- **四平台补丁版 `amdl v2.7.0` 构建产物**（Go 1.27.5、`CGO_ENABLED=0`、`-trimpath`、`-ldflags="-s -w -buildid="`、离线 `GOPROXY=off`，见 `scripts/build-amdl.sh`，完整溯源见各 Release 附带的 `.build.json` 与主仓库 `source/`）：
  - **主仓库包（`ypm-plugin-apple-music-jdxb`）随附**：
    - `helper/amdl/amdl-darwin-arm64`（macOS Apple Silicon，SHA-256 `4c982c4131bff51d234ab422dbc23c579b1da1f1ece2c82820c8b3dc88fb8016`）；
    - `helper/amdl/amdl-windows-amd64.exe`（Windows x64 / ARM64 Prism 模拟层，SHA-256 `6a05a52549dd733baf193ba69053095a9b4d39e4d13b38bdfd7f6c081e43152b`）。
  - **Linux / Intel Mac 专用仓库包（`ypm-plugin-apple-music-jdxb-linux-macintel`）随附**：
    - `helper/amdl/amdl-linux-amd64`（Linux x86-64 静态链接 ELF，SHA-256 `a4112ba41e88f55102ecaef19a633bab7cabbb70d853511012b513cf282499bf`）；
    - `helper/amdl/amdl-darwin-amd64`（macOS Intel x86-64 Mach-O，SHA-256 `37dac0690ee5ef0fef010318931bba8cd13b13d4a8b563a6a115a83b6e3ba9ba`）。
- **统一纯 Go 多模式助手（`bin/amhelper*`）**：在 `0.2.1` 基础上补充跨区音质探测、去隐私聚合端点 `/apple-music/diag`、Unix `+x` 自修复以及 Linux `Pdeathsig` 防孤儿进程，源码与构建清单均随主仓库 AGPL-3.0 `source/` 提供。

## 0.2.1 开发包 · 2026-12-26

- **统一纯 Go 多模式播放助手（`bin/amhelper*`）**：基于 MyGo Apple Music `b5e4f25` `helper/`（AGPL-3.0-only，依赖 `github.com/Eyevinn/mp4ff v0.64.0`，MIT 许可），在 `helper/amhelper/` 内合并了原只读本地 ALAC 目录服务（原 `helper/local.go`）、个人上传启动孤儿 `.part` 清理，以及原 Node sidecar 全部逻辑（CBCS AES-128-CBC 解密、fMP4 解析与渐进式 MP4 封装、内嵌自研 `login-page.html` 与 `amdl` 子进程托管，Windows 隐藏子进程窗口）。不再分发独立的 `bin/amlocal*`、`bin/amserver` 或 `helper/server/*.js`，运行零 Node.js 依赖；构建工具链 Go 1.27.5、`CGO_ENABLED=0`、`-trimpath`、`-ldflags="-s -w -buildid="`。
- **补丁版 `amdl-windows-amd64.exe`**：与 `helper/amdl/amdl-darwin-arm64` 使用同一份 `amdl v2.7.0`（commit `40515b6`，AGPL-3.0）上游源码与 `plugin/patches/amdl-media-user-token.{patch,go}` 补丁交叉编译（Go 1.27.5，`CGO_ENABLED=0 GOOS=windows GOARCH=amd64`，见 `scripts/build-amdl.sh`），SHA-256 `61010023a0d39acb5d7ce5ceebcf22d93ff190d52ce2de125835ac0d394d8be5`。

## 0.1.19 开发包 · 2026-12-22

- **amdl 改为带补丁的构建**:基于 amdl v2.7.0(commit `40515b6`)源码,新增一个只读本地端点
  `GET /api/v1/amdl/media-user-token`(供插件复用 amdl 设备登录取会话);补丁见
  `source/patches/amdl-media-user-token.patch` 与 `source/patches/amdl-media-user-token.go`,
  上游源码见 https://github.com/AMDL-Web/apple-music-downloader (v2.7.0, commit `40515b6`)。
  AGPL-3.0(与本插件同许可);构建:Go 1.27.5、`CGO_ENABLED=0`、`-trimpath`、`-ldflags "-s -w …"`,
  产物 `helper/amdl/amdl-darwin-arm64`(SHA-256 `9a2ccd50942264bb5cea03ebad556fe410923e1b70e74a6e8e5bd18e6c4ded49`;
  官方未改原包 SHA-256 `7d30a401…`)。
- **极简登录页** `helper/server/login-page.html` 为本插件自研(内联资源,无第三方代码)。

## 0.1.18 开发包 · 2026-12-22

在线 ALAC 解密后端改为 **amdl v2.7.0**(纯 Go 进程内引擎,零 QEMU/零 wrapper):

- 随包分发:`helper/amdl/amdl-darwin-arm64`(官方 release 资产 `amdl_v2.7.0_darwin_arm64.tar.gz`,SHA-256 `4bbc7d28282b33154be00c6990d4a0274d82c4ced6f8af76ff7f7058c6a84633`,构建 commit `40515b66`);
- 上游:[AMDL-Web/apple-music-downloader](https://github.com/AMDL-Web/apple-music-downloader)(v2.7.0),**AGPL-3.0**(与本插件同许可,兼容随包分发);源码快照见 `资料/参考实现/amdl-web-v2.7.0`;
- 引擎库 [SyngUp/amcore-hiro-go](https://github.com/SyngUp/amcore-hiro-go) 为 amdl 的 Go 依赖,许可随上游构建树;
- 登录凭据仅存于 amdl 私有数据目录(插件数据目录下 amdl.db,权限 700/600),插件与 sidecar 不接触密码/两步验证码。

## 0.1.15 开发包 · 2026-12-22

jdxb 增加可选的 DeepSeek、OpenAI、硅基流动歌词翻译客户端、设置及缓存隔离。使用 HTTPS 接口，未嵌入模型、密钥或第三方 SDK。保留原有助手、许可及归属。

## 0.1.17 开发包 · 2026-12-22

在线 ALAC:新增 `bin/amserver`(shebang 包装器,经宿主权限授权启动)与 `helper/server/`(Node sidecar:enhancedHls 播放列表、fMP4 样本表、FairPlay 解密、渐进式 MP4 流、wrapper-lite 生命周期与网页登录页)。sidecar 移植自本项目 Vutron 侧的参考实现 `参考项目/apple-music-plugin/server/`(同一作者),并按宿主契约适配:随机端口 + secret 前缀握手、stdin 配置行与 EOF 退出、默认 `alac` 无损直放;未迁移 `flac.js`(Electron 专用转码,本目标由宿主 libmpv 直解 ALAC)。

### Temari(FairPlay 解密 wasm)

`helper/server/wasm/temari.wasm` 由 [SyngUp/Temari](https://github.com/SyngUp/Temari)(master)构建为 wasm32 产物(MIT 许可);`prefetch-template.json` 是 Apple 增强 HLS 的 FairPlay 首片段密钥模板数据(数据文件,非代码),随包分发;`rng-cooked.json` 为解密回归测试材料,仅在发布仓库源码内,不进入插件包。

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

wrapper-lite 解密运行时(QEMU 内的 Android 访客)不随插件分发,由用户按 README「在线无损与高解析度」一节单独部署;上游为 [SyngUp/wrapper](https://github.com/SyngUp/wrapper) 的 lite 分支(MIT 许可):

````text
MIT License

Copyright (c) 2026 WorldObservationLog
````

许可条款与上文 Temari 的 MIT 文本相同,仅版权行如上。

`helper/server/amdl.js` 是外部 amdl 下载器的桥接代码(移植自同一作者的 Vutron 参考实现);其调用的 amdl 二进制不随插件分发,本版未接线该回退路径。
