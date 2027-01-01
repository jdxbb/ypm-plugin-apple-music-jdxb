# 开发包构建与双仓库发布策略

## 长期双仓库 + 双 ZIP 更新发布策略（0.2.5 起必须遵循）

### 为什么要双仓库 + 双 ZIP

1. **宿主 50 MiB 硬上限**：YesPlayMusic v3.2.0 `installer.go` 限制单个插件 ZIP ≤ `50 MiB`（`maxDownload = 50 << 20`）、展开 ≤ `200 MiB`。主包内置 `amdl-darwin-arm64` + `amdl-windows-amd64.exe` 已占 ~`40.7 MiB`，无法再塞入第三个 `amdl`（约 `13 MiB`）。
2. **宿主自动更新机制限制**：YesPlayMusic v3.2.0 `update.go` 与 `installer.go` 仅对仓库根链接（`ParseGitHub(origin) != nil && Ref == ""`）启用检查更新与自动更新，且拉取 `releases/latest` 时**盲取第一个 `.zip` 资产，不做平台文件名筛选**；`.zip` 网页直链、分支链接均不可自动更新，Tag 链接更新时会丢弃 Tag 导致跨平台覆盖。
3. **结论**：必须通过**两个独立 GitHub 仓库**各自发布**唯一一个平台 `.zip`**，并在每个包内 `plugin.json` 的 `repository` 字段写入各自仓库地址，确保无论通过链接安装还是本地 `.zip` 导入，开启自动更新后都能准确跟踪对应平台版本。

### 两个发布仓库对照

| 分发变体 | GitHub 仓库 | 覆盖平台（在线无损 / Hi-Res） | 产物文件名 | `permissions.process` |
|---|---|---|---|---|
| **主仓库（`primary`）** | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb` | macOS Apple Silicon (`arm64`)、Windows (`x64` / `ARM64`) | `jdxb.apple-music-<ver>.zip` + `.build.json` | 完整 7 项。0.3.0 起另外声明 `generativelanguage.googleapis.com`，用于用户主动选择的 Gemini |
| **副仓库（`linux-macintel`）** | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel` | Linux (`x64`)、macOS Intel (`x64`) | `jdxb.apple-music-<ver>-linux-macintel.zip` + `.build.json` | 最小 4 项子集，并与主包保留同一 Gemini 网络权限 |

0.3.0 的 Gemini 接入是一次有意的网络权限新增。相对 0.2.5 只增加 `generativelanguage.googleapis.com`，没有增加进程、IPC 或播放器权限。YesPlayMusic 会把它视为权限增长，因此旧版本升级到 0.3.0 可能需要用户确认一次。确认后，后续没有权限变化的版本仍可静默更新。

### 每次发版必须执行的标准步骤（两仓库同步、两 ZIP 同版）

1. **版本号四处同步**：更新 `plugin/plugin.json`（`version`）、`plugin/stats.mjs`（`STATS_VERSION`）、`plugin/diag.mjs`（`DIAG_VERSION`）、`plugin/account.mjs`（`pluginCacheVersion`），同步测试断言与中英文 README 中的版本链接。
2. **按需重建 4 平台引擎与助手**（未改 `amdl` 补丁时可跳过第 1 步，改了 `helper/amhelper/` 或构建脚本时必跑第 2 步）：
   ```sh
   # 仅在修改 amdl 补丁或升级引擎时执行（产出 4 平台 amdl）
   bash "scripts/build-amdl.sh" all
   # 4 平台 Go vet + 本机竞态单测
   (cd helper/amhelper && for p in darwin/arm64 darwin/amd64 linux/amd64 windows/amd64; do GOOS=${p%/*} GOARCH=${p#*/} CGO_ENABLED=0 GOPROXY=off go vet ./...; done && GOPROXY=off go test -race -count=1 ./...)
   # 重编 4 平台统一纯 Go amhelper* 并刷新 plugin/bin/local-build.json（记录全部 4 个 amdl 哈希）
   bash "scripts/build-local.sh" --helper-only
   ```
3. **一次打包两份 ZIP（必须使用 `--all`）**：
   ```sh
   node "plugin/scripts/package-release.mjs" --baseline-014 --all
   ```
   核对两条输出：`plugin/dist/jdxb.apple-music-<ver>.zip`（< 50 MiB）与 `plugin/dist/jdxb.apple-music-<ver>-linux-macintel.zip`（< 50 MiB）及各自 `.build.json` 均已生成。
4. **发版前全量验证**：
   ```sh
   node --test --test-timeout=30000 --test-force-exit tests/*.test.mjs
   node --test --test-timeout=30000 "plugin/scripts/verify-plugin.mjs"
   node --test --test-timeout=30000 "plugin/scripts/verify-playback.mjs"
   bash "scripts/check_host.sh"
   ```
   确认：主包与副包均通过真实 YesPlayMusic v3.2.0 宿主加载（39 导出），权限审计只允许上述 Gemini 网络权限增长，不允许进程、IPC、播放器或其他网络权限增长。各自 `repository` 有效且互异（`!SameOrigin`），随包二进制冒烟通过。
5. **同时发布两个 GitHub 仓库（同版本号、同 Tag `v<ver>`，经用户授权后执行）**：
   - **主仓库 `jdxbb/ypm-plugin-apple-music-jdxb`**：同步主包负载、中英文 README（`plugin/README.md` / `plugin/README.en.md`）、使用指南（`plugin/USER-GUIDE.md` / `plugin/USER-GUIDE.en.md`）、版本更新说明（`plugin/RELEASE-NOTES-<ver>.md` / `plugin/RELEASE-NOTES-<ver>.en.md`）、实机截图（`plugin/screenshots/`）、`.github/ISSUE_TEMPLATE/` 与完整 AGPL-3.0 `source/`（含 `helper/amhelper/`、`patches/`、`scripts/` 与两份 `.build.json`）→ 提交 → 打 tag `v<ver>` → 推送 → `gh release create v<ver>` 上传 **`jdxb.apple-music-<ver>.zip`** 与 **`jdxb.apple-music-<ver>.zip.build.json`**（**严禁在主仓 Release 上传副仓 ZIP，避免宿主盲取第一个 `.zip` 串包**）。
   - **副仓库 `jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel`**：保留精简中英文 `README.md` / `README.en.md`（模板见 `docs/linux-macintel-repo-README.md` 与 `docs/linux-macintel-repo-README.en.md`，指向主仓文档、Issue 与 AGPL `source/`）、`.github/ISSUE_TEMPLATE/config.yml`（模板见 `docs/github-templates/linux-macintel-config.yml`，引导新 Issue 统一提交至主仓）、`LICENSE`、`THIRD_PARTY_NOTICES.md` 与当前版 `.build.json` → 提交 → 打同号 tag `v<ver>` → 推送 → `gh release create v<ver>` **仅上传唯一 `.zip`：`jdxb.apple-music-<ver>-linux-macintel.zip`** 及对应 `.build.json`。
   - **发布后核验**：对照两仓库远端 Release 资产的 `size` / `digest` 与本地完全一致，确认两仓库 Release 中各自只有**一个** `.zip` 资产，并核对 `stats-server` 面板已同步汇总副仓下载量（`AMSTATS_EXTRA_REPOS`）。

---

## 0.3.0 正式双包（2027-01-01 已双仓同步发布 · 主仓 `7ff236e` / 副仓 `37108af` / tag `v0.3.0`）

- 版本字段已同步到 `0.3.0`，包括 `plugin.json`、`stats.mjs`、`diag.mjs` 和 `account.mjs`。
- 当前主包 `dist/jdxb.apple-music-0.3.0.zip` 为 `42,741,012 B` / `40.77 MiB`，SHA-256 为 `a00f46ba84b690e79263995e0bd0ff7681369eb8c0bd610e7ac604d19340b60b`。
- 当前副包 `dist/jdxb.apple-music-0.3.0-linux-macintel.zip` 为 `36,003,266 B` / `34.33 MiB`，SHA-256 为 `52c0b6126cb0d259970cddb3d883d1b62fa0b5433c9b758d4a00d8f0a25801a5`。
- 两份当前构建清单 SHA-256 分别为 `3bf6c59754a5bce327f22996ed57fc4b64e7cbd734b3b120e63cdc5fb0c5a284` 和 `28cd1ce62cdb43667721b9c57a93a324405a5db904b4da5e1a36d70d79d75367`。两个 ZIP 均通过 `unzip -tqq`，包内版本均为 `0.3.0`，并确认包含 `duplicateJsonKeys` 修复。
- 全套 9 份 0.3.0 对外发布文档（主/副仓中英文 README、中英文使用指南、中英文 0.3.0 更新说明、第三方开源组件与许可声明）已完成润色、独立冷读者审校与源码对齐。14 张 0.3.0 实机截图（中英文各 7 张，均已转为 1920 宽 WebP 存入 `plugin/screenshots/`）已全部就位并通过图片审计。
- 主仓 [Release v0.3.0](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.3.0) 与副仓 [Release v0.3.0](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/tag/v0.3.0) 均已创建。每个 Release 只有对应的唯一 ZIP 与 `.build.json`，远端资产 `size` / `digest` 已与本地核对一致。
- 尚未安装到用户目录。页面加载优化仍在用户桌面补采真实日志，公开文档不写固定毫秒或百分比承诺。

## 0.2.5 正式双包（2026-12-29 已双仓同步发布 · 主仓 `4edb398` / 副仓 `71b039d` / tag `v0.2.5`）

```sh
bash "scripts/build-amdl.sh" linux-macintel
(cd helper/amhelper && for p in darwin/arm64 darwin/amd64 linux/amd64 windows/amd64; do GOOS=${p%/*} GOARCH=${p#*/} CGO_ENABLED=0 GOPROXY=off go vet ./...; done && GOPROXY=off go test -race -count=1 ./...)
bash "scripts/build-local.sh" --helper-only
node "plugin/scripts/package-release.mjs" --baseline-014 --all
```

- **主仓正式包**（[Release v0.2.5](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.2.5)，commit `4edb398`）：`dist/jdxb.apple-music-0.2.5.zip`（`42,635,168 B` / `40.66 MiB` < 50 MiB，展开 `104.16 MiB`，56 文件，SHA-256 `e2202393e521bdf318c8ce97cee3c16fc79cb346536d04213b5b546ce5e1c4aa`）与 `jdxb.apple-music-0.2.5.zip.build.json`（`10,926 B`，SHA-256 `4d72014392d0063e22c0ee1a5d5a4e355a2c139b0d104b8ed37bc7ea9aa1ecc4`）。
- **副仓正式包（Linux x64 + macOS Intel）**（[Release v0.2.5](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/tag/v0.2.5)，commit `71b039d`）：`dist/jdxb.apple-music-0.2.5-linux-macintel.zip`（`35,912,452 B` / `34.25 MiB` < 50 MiB，展开 `88.46 MiB`，53 文件，SHA-256 `cd7c431de439da799c9f056afbb9d3b34ce6dc7adcdcd7ea35bd58d2ee57dddc`）与 `jdxb.apple-music-0.2.5-linux-macintel.zip.build.json`（`10,646 B`，SHA-256 `b447a3af93e2df958829d8b1ba4128ff4652ba2c69735552eb2bca6e88ecea2a`）。
- **AMDL 引擎**：继续沿用稳定的补丁版 `amdl v2.7.0`（四平台齐备：`amdl-darwin-arm64`、`amdl-windows-amd64.exe`、`amdl-linux-amd64`、`amdl-darwin-amd64`，SHA-256 已写入 `THIRD_PARTY_NOTICES.md` 与 `local-build.json`），未升级上游 `v2.8.1`。
- **权限兼容与核验**：主包与副包相对 `0.2.0` / `0.2.4` 均满足 `PermissionsGrow === false`；两仓库各自唯一 `.zip` 与 `.build.json` 远端 `size`/`digest` 均与本地一致，`stats-server` 实时同步返回 `extra_downloads_status: "ypm-plugin-apple-music-jdxb-linux-macintel:ok(2)"`。

## 0.2.4 正式包（2026-12-28 已发布 · 单一提交 `bc2b6aa` / tag `v0.2.4`）

```sh
bash "scripts/build-amdl.sh" all
(cd helper/amhelper && for p in darwin/arm64 darwin/amd64 linux/amd64 windows/amd64; do GOOS=${p%/*} GOARCH=${p#*/} CGO_ENABLED=0 GOPROXY=off go vet ./...; done && GOPROXY=off go test -race -count=1 ./...)
bash "scripts/build-local.sh" --helper-only
node "plugin/scripts/package-release.mjs" --baseline-014
```

- 产物 `dist/jdxb.apple-music-0.2.4.zip`（`42,631,011 B` / `40.66 MiB` < 50 MiB，55 文件，SHA-256 `8dc0c33aea45114d498c54f4df215034e2b041b14c62a2719fc3b0ba593ca6e9`）与 `dist/jdxb.apple-music-0.2.4.zip.build.json`（SHA-256 `95f96393f0ef67555da451b64d9c3b144d69120fc1b7a541660109d6e9dcbc52`）。旧版 `0.2.3` 保留。
- 权限相对 `0.2.0` / `0.2.3` 零新增（`PermissionsGrow === false`）；16 语言包同步至 276 键；随包 `amdl` 已合入 `amdl-auth-errors.patch`（含 `3058`/`3006`/`3062`/`-1002`/时钟校验分类）；新增 `diag.mjs` 与 `/apple-music/diag` 维护 `files/feedback-log.txt`。
- 本地发布目录已重命名为 `github-release-0.2.4/`，同步 55 份负载、中英文 README、`.github/ISSUE_TEMPLATE/{bug_report.yml,config.yml}`、完整 AGPL-3.0 `source/`（含 `patches/amdl-auth-errors.{patch,_test.go}`、`patches/amdl-cooldown_test.go`、`helper/amhelper/` 与 `jdxb.apple-music-0.2.4.zip.build.json`）后以 commit `bc2b6aa` / tag `v0.2.4` 推送并发布至 [GitHub Release v0.2.4](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.2.4)。

## 0.2.3 安装包（2026-12-27）

[正式版 v0.2.3](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.2.3) 对应提交 `be68e2d`。沿用已测助手，执行 `node "plugin/scripts/package-release.mjs" --baseline-014`。ZIP 与构建清单均已校验，见[测试与发布](../docs/TESTING.md)。旧版 0.2.2 保留。

## 0.2.1 安装包（2026-12-27 已发布 · 单一提交 `db330e4` / tag `v0.2.1`）

```sh
# 1) Go 离线竞态单测 + 重建 4 平台统一纯 Go amhelper*（保留 0.1.14 钉死的 amtranslate* 与 swift 版本并刷新 plugin/bin/local-build.json）
(cd helper/amhelper && GOPROXY=off go test -race -count=1 ./...)
bash "scripts/build-local.sh" --helper-only
# 2) 重建补丁版 amdl-windows-amd64.exe（默认离线 GOPROXY=off，如需修改 amdl 补丁）
bash "scripts/build-amdl.sh" windows
# 3) 打包通用单包（钉死 0.1.14 基线 amtranslate*，mygo-playback.mjs 允许已审查的地区提示改动，校验 plugin/bin/local-build.json 33 源码 / 6 目标 / 2 amdl 并记录产物 SHA-256）
node "plugin/scripts/package-release.mjs" --baseline-014
```

产物 `dist/jdxb.apple-music-0.2.1.zip`（`42,454,104 B` / `40.49 MiB` < 50 MiB，54 文件；SHA-256 `9b4603fd87877b5c9953cef2747606dd21d36c0c99c1ef788d1fca216eda1755`）：
- 统一多模式纯 Go `bin/amhelper*`（合并原 `bin/amlocal*` + 原 Node sidecar `bin/amserver` / `helper/server/*.js`，零 Node.js 运行时依赖；Windows 子进程挂载 `sync.Once` + 锁保护的 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 防强杀孤儿 `amdl` 与句柄泄漏；全路径剥离 `*url.Error` 签名 URL 与清洗日志；`planEpoch` 作废登出在途加载；`moof`/多 `trun`/空分段/密钥预检加固）+ 双平台补丁版 `helper/amdl/{amdl-darwin-arm64,amdl-windows-amd64.exe}`；
- `permissions.process` 相对 `0.2.0` 从 12 项收敛至 7 项（`PermissionsGrow === false`），支持静默自动更新；
- 解锁 Windows x64 / Windows 11 ARM64 全链路（已在 Windows 11 ARM64 原生版与 x64 版宿主真机通过），并补齐资料库日语专辑名还原、歌词来源与跨平台自动翻译说明（17 语言均稳 ≤ 3 行，249 键）及北京时间自然日匿名统计优化；
- 发布仓库同步 payload + 13 张 WebP 实机图 + 完整 AGPL-3.0 `source/helper/amhelper/` + `source/scripts/build-amdl.sh` + `source/jdxb.apple-music-0.2.1.zip.build.json` → 合并为单一 commit `db330e4` → tag `v0.2.1` → push → `gh release upload v0.2.1 --clobber`（附 zip 与 build.json）。

## 0.2.0 安装包(2026-12-23 已发布;2026-12-24 重新打包并覆盖发布资产)

```sh
node "plugin/scripts/package-release.mjs" --baseline-014
```

产物 `dist/jdxb.apple-music-0.2.0.zip`(39,139,616 B,65 文件;SHA-256
`7188e6c9a1b38dfe41da412c6a13be78ff5d636a4c249da1042bfabb646296f8`,2026-12-24 重新打包);
与 0.1.19 同文件集,2026-12-24 增 `stats.mjs` 并改 catalog.mjs / playback.mjs / plugin.json / README 隐私说明。
初版(2026-12-23,64 文件,SHA-256 `9744f0b9…`):account.mjs(testConnection manual 登录)、plugin.json
(version 0.2.0、storefront default auto、listeningHistory default true)、locales 16 文件(媒体用户令牌 help:仅账号登录/无在线无损;
要无损:退出登录→清空本栏保存→点登录)。
发布仓库:清理 0.1.16→0.1.17 间纯文档 commit 后 force-push;0.2.0 帮助文案澄清后 amend 原 0.2.0 commit;
2026-12-24 匿名统计改动再次 amend 同一 0.2.0 commit(现 `d909199` → tag v0.2.0 → release,资产 clobber 重传,
GitHub 上下载计数因资产替换归零;README 不写统计地址)。

## 0.1.19 安装包(2026-12-23 已发布)

```sh
node "plugin/scripts/package-release.mjs" --baseline-014
```

产物 `dist/jdxb.apple-music-0.1.19.zip`(39.1MB,64 文件;SHA-256 `cc13ec2c…`):新增
helper/server/login-page.html 与 15 个 locale 文件(locales 共 16);plugin.json 含 `repository`
(宿主自动更新);随包 amdl 为补丁构建(sha 9a2ccd50…)。发布仓库同步 payload → source/(含
`source/patches/amdl-media-user-token.{patch,go}` 与 `jdxb.apple-music-0.1.19.zip.build.json`)→
commit → tag v0.1.19 → push → `gh release create v0.1.19 <zip> <build.json>`。

## 0.1.18 安装包(2026-12-22 已发布)

沿用同一批钉死的助手与播放模块,`--baseline-014` 模式:

```sh
node "plugin/scripts/package-release.mjs" --baseline-014
```

产物 `dist/jdxb.apple-music-0.1.18.zip`(39.0MB,48 文件):amdl-only sidecar(helper/server 6 文件
+ helper/amdl/amdl-darwin-arm64 + bin/amserver),已移除 wrapper-lite/temari 链。发布流程同 0.1.17。

## 0.1.17 安装包(2026-12-22 已发布)

沿用同一批钉死的助手与播放模块,使用 `--baseline-014` 模式:

```sh
node "plugin/scripts/package-release.mjs" --baseline-014
```

产物 `dist/jdxb.apple-music-0.1.17.zip` 含新增 sidecar(helper/server + bin/amserver);
权限清单与 files 清单已在 release-inputs/package-release 同步(verifyPermissions 含
bin/amserver)。发布流程:发布仓库 github-release 目录同步插件负载 + source/ 溯源 →
commit → push → gh release create(附 zip 与 build.json)。

## 0.1.16 安装包

工作区根目录执行 `node "plugin/scripts/package-release.mjs" --baseline-014`。校验 0.1.14 发行包 SHA-256，再逐字节比对十个助手和播放模块。仅适用于沿用这些产物的版本。

从工作区根目录执行以下命令。需要 Node 22.15+ 或 Node 24+（播放测试使用 registerHooks）、zip、unzip、FFmpeg、Go 1.27.5。macOS 集成测试还使用 Python 3 和原版应用的 libmpv。

```sh
node "plugin/scripts/package-release.mjs" --build-local
node --test plugin/scripts/verify-plugin.mjs plugin/scripts/verify-playback.mjs tests/*.test.mjs
M2_UPLOAD=1 scripts/check_host.sh
```

新版需要 macOS 和能构建两个目标的 Swift 工具链。也可单独执行 bash "scripts/build-local.sh"，再使用 node "plugin/scripts/package-release.mjs" --reuse-local。复用需要同一套源码和脚本生成的 bin/local-build.json 及对应六个文件。无记录的旧文件必须重建。社区播放助手和播放模块需与只读快照及原始校验清单一致，播放模块只允许声明的网络读取改动。详见[权限与来源](../docs/RELEASE-INPUTS.md)。

开发包名称由清单的 ID 和版本生成。脚本检查架构、权限、体积和完整性，用白名单、固定时间、顺序及执行位构建。M1 的文件相等检查用于冻结原始业务行为，后续在保留 M1 证据的同时为有意修改的模块增加专门测试。

联网匿名搜索可用 `M1_SEARCH=1 scripts/check_host.sh`。实播脚本只在明确授权时使用专门的测试账号文件，无默认用户路径。禁止在日志或工单中粘贴会话内容。

本地构建不代表发布。分发前核对 [第三方声明](THIRD_PARTY_NOTICES.md)、[许可证](LICENSE)、对应源码和平台实测。
