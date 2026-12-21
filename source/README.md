# 源码与构建材料

插件的 ES 模块直接位于仓库根目录。原生助手对应的本地 Go 和 Swift 源码位于 helper/。MyGo 上游固定快照位于 upstream/，补丁位于 patches/。上游许可随快照提供，插件及依赖许可见根目录 LICENSE 和 THIRD_PARTY_NOTICES.md。

上游提交为 b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac。构建脚本记录了本项目使用的构建步骤。Go、Swift 和 Node 的版本及目标平台要求见脚本。脚本保留开发工作区相对路径，重建时需按脚本路径布局放置文件，并准备上游依赖。

这些构建材料来自开发工作区。发行包中的助手与工作区助手逐文件 SHA-256 相同。历史构建环境及全部输入的逐项重现尚未独立验证。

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
