# 源码与构建材料

插件的 ES 模块直接位于仓库根目录。原生助手对应的本地 Go 和 Swift 源码位于 `source/helper/`。补丁位于 `source/patches/`，构建脚本位于 `source/scripts/`。上游许可随快照提供，插件及依赖许可见根目录 `LICENSE` 和 `THIRD_PARTY_NOTICES.md`。

这些构建材料来自 0.3.0 发布候选开发工作区。发行包中的助手与工作区助手逐文件 SHA-256 相同。历史构建环境及全部输入的逐项重现尚未独立验证。

## 0.3.0 双仓库分发与发布候选 / Dual-repository distribution and release candidate

0.3.0 继续使用 YesPlayMusic 3.2.0 的双仓库分发约束。主仓库内置 `amdl-darwin-arm64` 与 `amdl-windows-amd64.exe`，副仓库内置 `amdl-linux-amd64` 与 `amdl-darwin-amd64`。四个平台使用补丁版 `amdl v2.7.0`，统一纯 Go 助手源码位于 `source/helper/amhelper/`。主包和副包相对 0.2.5 仅新增 `generativelanguage.googleapis.com` 网络权限，没有新增进程、IPC 或播放器权限。

对应包的完整输入摘要见 [主仓构建摘要](jdxb.apple-music-0.3.0.zip.build.json) 与发布 Release 中的副仓构建摘要。完整插件文档、更新说明和使用指南位于仓库根目录。

Starting with 0.3.0, the same dual-repository layout continues for YesPlayMusic 3.2.0. The primary repository carries the Apple Silicon and Windows AMDL binaries, while the companion repository carries Linux x64 and Intel Mac. Relative to 0.2.5, 0.3.0 adds only the intentional `generativelanguage.googleapis.com` network permission and adds no process, IPC, or player permission.

## 0.2.5 双仓库分发与 Linux x64 / macOS Intel 在线无损 / Dual-repository distribution & Linux x64 / Intel Mac lossless

因 YesPlayMusic 3.2.0 单 ZIP 下载上限 `50 MiB` 且自动更新固定拉取最新 Release 的首个 `.zip`，0.2.5 起通过两个独立仓库同步分发：主仓库（`ypm-plugin-apple-music-jdxb`）内置 `amdl-darwin-arm64` + `amdl-windows-amd64.exe`，副仓库（`ypm-plugin-apple-music-jdxb-linux-macintel`）内置 `amdl-linux-amd64` + `amdl-darwin-amd64`。四平台引擎均由 `source/scripts/build-amdl.sh` 在上游 `amdl v2.7.0`（commit `40515b6`）上离线叠加 `source/patches/amdl-media-user-token.{patch,go}` 与 `source/patches/amdl-auth-errors.patch` 交叉编译；统一纯 Go 助手（`source/helper/amhelper/`）新增 `sidecar_proc_linux.go`（`Pdeathsig: SIGTERM` 防强杀孤儿）与 `sidecar_proc_darwin.go` 并扩展 Linux 路径脱敏；插件侧新增单源变体开关 `lossless-bundle.mjs` 与错包拦截。两份发行包的完整文件与输入摘要见 [主仓构建摘要](jdxb.apple-music-0.2.5.zip.build.json) 与 [副仓构建摘要](jdxb.apple-music-0.2.5-linux-macintel.zip.build.json)。

Starting with 0.2.5, distribution is split into two repositories (primary for Apple Silicon & Windows; `ypm-plugin-apple-music-jdxb-linux-macintel` for Linux x64 & Intel Mac) to stay under YesPlayMusic's 50 MiB ZIP cap while preserving per-platform auto-updates. All four patched `amdl v2.7.0` binaries are built via `source/scripts/build-amdl.sh`; `source/helper/amhelper/` adds Linux `Pdeathsig: SIGTERM` orphan protection (`sidecar_proc_linux.go`) and expanded Unix path scrubbing. See [primary build manifest](jdxb.apple-music-0.2.5.zip.build.json) and [Linux / Intel Mac build manifest](jdxb.apple-music-0.2.5-linux-macintel.zip.build.json).

## 0.2.4 跨区自检与重试、扩展授权错误直传及统一去隐私日志 / Cross-region probe, expanded auth diagnostics & privacy-safe feedback log

本版在 `source/patches/` 新增 `amdl-auth-errors.patch`、`amdl-auth-errors_test.go` 与 `amdl-cooldown_test.go`，由 `source/scripts/build-amdl.sh` 在上游 amdl v2.7.0（commit `40515b6`）上叠加补丁离线编译双平台引擎（直传 `3058`/`3006`/`3062`/`3046`/`3076`/`3077`/`5113`/`-1002`/`-29004`、`amd_clock_rejected` 及单账号本地冷却分类）；同步更新统一纯 Go 助手源码（`source/helper/amhelper/`，新增跨区等价自检、`/apple-music/diag` 白名单脱敏聚合与登录页 17 语言诊断）及插件模块（含新增 `diag.mjs`）。各平台产物和全部输入文件的 SHA-256 见 [0.2.4 构建摘要](jdxb.apple-music-0.2.4.zip.build.json)。

In 0.2.4, `source/patches/amdl-auth-errors.patch` (plus tests) is applied alongside `amdl-media-user-token.patch` via `source/scripts/build-amdl.sh` to classify Store refusal codes and local device cooldown; `source/helper/amhelper/` adds storefront-aware quality probing and the allowlisted `/apple-music/diag` endpoint paired with `diag.mjs` (`files/feedback-log.txt`). See [0.2.4 Build manifest](jdxb.apple-music-0.2.4.zip.build.json).

## 0.2.3 登录和在线无损诊断

本版更新了插件的登录及播放模块，以及统一助手的登录页和状态检查。对应源码在 `source/helper/amhelper/`，构建方式沿用 0.2.1。各平台产物和输入文件的 SHA-256 见 [0.2.3 构建摘要](jdxb.apple-music-0.2.3.zip.build.json)。

## 0.2.1 统一纯 Go 助手、Windows 在线无损与双端 amdl / Packaging and corresponding source

0.2.1 将原 `bin/amlocal*` 与原 Node.js sidecar（`bin/amserver` + `helper/server/*.js`）合并为单一纯 Go 多模式二进制 `bin/amhelper*`（对应完整 Go 源码见 `source/helper/amhelper/`，AGPL-3.0-only），运行期彻底移除 Node.js 依赖，同时新增补丁版 `helper/amdl/amdl-windows-amd64.exe` 以在 Windows x64 / ARM64 开箱支持在线无损与一次登录；进程权限相对 0.2.0 由 12 项收敛至 7 项（`PermissionsGrow === false`）。

- 构建摘要见 [构建摘要 / Build manifest](jdxb.apple-music-0.2.1.zip.build.json)。
- 四平台统一 `bin/amhelper*` 由 `source/scripts/build-local.sh --helper-only`（Go 1.27.5，`CGO_ENABLED=0`，`-trimpath -ldflags="-s -w -buildid="`）自 `source/helper/amhelper/` 编译，并通过 `bin/local-build.json` 校验 33 份构建输入、6 份本地助手与 2 份 `amdl` 二进制摘要。
- 双平台 `helper/amdl/amdl-darwin-arm64` 与 `helper/amdl/amdl-windows-amd64.exe` 均由 `source/scripts/build-amdl.sh` 从上游 amdl v2.7.0（commit `40515b6`）应用同一组 `source/patches/amdl-media-user-token.{patch,go}` 交叉编译：

```sh
# macOS Apple Silicon
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath \
  -ldflags "-s -w -buildid= -X amdl/internal/buildinfo.Version=v2.7.0 -X amdl/internal/buildinfo.Commit=40515b6 -X amdl/internal/buildinfo.BuildDate=2026-12-21T18:57:48Z" \
  -o amdl-darwin-arm64 ./apps/amdl

# Windows x64 (also used on Windows 11 ARM64 via Prism)
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath \
  -ldflags "-s -w -buildid= -X amdl/internal/buildinfo.Version=v2.7.0 -X amdl/internal/buildinfo.Commit=40515b6 -X amdl/internal/buildinfo.BuildDate=2026-12-21T18:57:48Z" \
  -o amdl-windows-amd64.exe ./apps/amdl
```

In 0.2.1, `bin/amhelper*` unifies AAC/upload, local ALAC, and the online lossless sidecar into a single pure-Go binary (full corresponding source under `source/helper/amhelper/`), removing the Node.js runtime dependency and adding Windows x64 / ARM64 online lossless via the patched `helper/amdl/amdl-windows-amd64.exe`. See [Build manifest](jdxb.apple-music-0.2.1.zip.build.json).

## 0.2.0 打包 / Packaging

0.2.0 沿用 `package-release.mjs --baseline-014` 打包(与 0.1.19 同一批助手与 amdl 补丁构建);
构建摘要见 [构建摘要 / Build manifest](jdxb.apple-music-0.2.0.zip.build.json)。

2026-12-24 重新打包 0.2.0(版本号不变):新增 `stats.mjs`(匿名设备心跳,每天最多一次)与
`xfverse.fun` 网络权限,`plugin.json` / `catalog.mjs` / `playback.mjs` 同步更新;构建摘要与发行资产已替换。

## 0.1.19 打包与 amdl 补丁 / Packaging and amdl patch

0.1.17–0.1.19 沿用 `package-release.mjs --baseline-014` 打包;本版构建摘要见
[构建摘要 / Build manifest](jdxb.apple-music-0.1.19.zip.build.json)。

0.1.19 随包分发的 `helper/amdl/amdl-darwin-arm64` 是基于 amdl v2.7.0
(https://github.com/AMDL-Web/apple-music-downloader ,commit `40515b6`)的带补丁构建:应用
`patches/amdl-media-user-token.patch`(在 `internal/api/server.go` 增加一条路由)并加入
`internal/api/amdl-media-user-token.go`(新增只读端点 `GET /api/v1/amdl/media-user-token`)。构建(Go 1.27.5, `CGO_ENABLED=0`):

```sh
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath \
  -ldflags "-s -w -X amdl/internal/buildinfo.Version=v2.7.0 -X amdl/internal/buildinfo.Commit=40515b6 -X amdl/internal/buildinfo.BuildDate=2026-12-21T18:57:48Z" \
  -o amdl-darwin-arm64 ./apps/amdl
```

The bundled `helper/amdl/amdl-darwin-arm64` in 0.1.19 is a patched build of amdl v2.7.0 (commit
`40515b6`): apply `patches/amdl-media-user-token.patch`, add `internal/api/amdl-media-user-token.go`,
and build with the command above.

## 0.1.16 打包 / Packaging

本版复用 0.1.14 的原生助手及播放模块。以下命令在仓库根目录运行，使用 Node.js 24、curl、zip 和 unzip，创建临时布局并校验基线。仅重打包，未重新编译原生助手。

This release reuses the native helpers and playback module from 0.1.14. Run the following from the repository root with Node.js 24, curl, zip and unzip. The script checks the baseline and packages existing binaries. It does not compile the native helpers.

```sh
work="$(mktemp -d)"
mkdir -p "$work/plugin/dist"
cp -R bin locales source/scripts *.mjs plugin.json icon.png LICENSE THIRD_PARTY_NOTICES.md "$work/plugin/"
curl -fL "https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.1.14/jdxb.apple-music-0.1.14.zip" -o "$work/plugin/dist/jdxb.apple-music-0.1.14.zip"
node "$work/plugin/scripts/package-release.mjs" --baseline-014
shasum -a 256 "$work/plugin/dist/jdxb.apple-music-0.1.16.zip"
```

[构建摘要 / Build manifest](jdxb.apple-music-0.1.16.zip.build.json)
