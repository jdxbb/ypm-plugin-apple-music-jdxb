# Apple Music（jdxb） for YesPlayMusic

第三方 Apple Music 音乐源插件，正式版本 0.1.14。适用 YesPlayMusic 3.2.0 及以上版本，后续版本兼容性以实测为准。

## 安装

在 YesPlayMusic 的设置 → 插件 → 安装插件中粘贴本仓库地址，或选择 Releases 中的 `jdxb.apple-music-0.1.14.zip`。安装后在插件设置中允许运行本机程序并保存。点击侧栏头像切换到 Apple Music（jdxb），通过宿主登录界面登录。

## 功能与限制

支持目录搜索、资料库、歌单、推荐、电台和歌词。默认目录播放使用 AAC。可在设置中选择优先 ALAC 或仅限 ALAC，并指定本地 ALAC 文件夹。文件名使用 Apple 歌曲 ID，例如 `123456.m4a`。仅限 ALAC 模式在无法确认无损音源时不会降级播放。个人上传的可用音质取决于实际文件。

收听同步默认关闭。智能歌词匹配及在线翻译可能向第三方发送曲目信息或文本，可在设置中选择仅官方歌词并关闭在线翻译。运行本机程序权限用于随包提供的助手。

## 来源与许可

本项目基于 [Seeridia/ypm-plugin-apple-music 0.7.0](https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e)，并使用 [MyGo Apple Music](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac) 的部分实现。歌词及翻译相关来源包含 [Lyrimuse](https://github.com/Yudaotor/lyrimuse) 和 [OpenCC](https://github.com/BYVoid/OpenCC)。详细归属及依赖许可见 [第三方声明](THIRD_PARTY_NOTICES.md)。

项目沿用 AGPL-3.0-only，全文见 [LICENSE](LICENSE)。Apple Music 名称与图标归 Apple 所有。此项目与 Apple 和 YesPlayMusic 官方无隶属关系。

源码与构建材料见 [source/](source/README.md)。
