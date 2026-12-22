# 源码与构建材料

插件的 ES 模块直接位于仓库根目录。原生助手对应的本地 Go 和 Swift 源码位于 helper/。MyGo 上游固定快照位于 upstream/，补丁位于 patches/。上游许可随快照提供，插件及依赖许可见根目录 LICENSE 和 THIRD_PARTY_NOTICES.md。

上游提交为 b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac。构建脚本记录了本项目使用的构建步骤。Go、Swift 和 Node 的版本及目标平台要求见脚本。脚本保留开发工作区相对路径，重建时需按脚本路径布局放置文件，并准备上游依赖。

这些构建材料来自开发工作区。发行包中的助手与工作区助手逐文件 SHA-256 相同。历史构建环境及全部输入的逐项重现尚未独立验证。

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
