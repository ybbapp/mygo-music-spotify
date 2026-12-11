# Spotify for MyGo Music

[English](README.md) | 简体中文

在 [MyGo Music](https://github.com/egoist/mygo-music) 里浏览、播放和下载 Spotify。本插件与 Spotify 无关，也未经其认可。

插件使用 MyGo Music 自己的播放器。随插件分发的小型 Go 助手负责连接 Spotify、解密音频，并在 `127.0.0.1` 上提供 MP3 或 FLAC 流。Ogg 只作为内部源，最终不会作为播放或下载结果输出。不需要 Spotify 官方 App，也不需要用户另外安装 librespot。

**播放需要 Spotify Premium。**

## 设置

1. 从 [ybbapp/mygo-music-spotify](https://github.com/ybbapp/mygo-music-spotify) 安装对应平台的 release。MyGo Music 询问时，允许插件启动程序。
2. 将 **Client ID** 留空即可使用默认的 **Spotify Web Player** 模式。公开曲库可以直接浏览。点 **登录**，在内嵌窗口登录 Spotify 后即可使用个人曲库或播放音乐。
3. Linux 用户或想跳过内嵌窗口的用户，可以把 `open.spotify.com` 的 `sp_dc` 填入 **Spotify Web Player cookie**，然后点 **登录**。可以粘贴纯值，也可以粘贴包含 `sp_dc` 的 Cookie 请求头。
4. 播放一首歌。如果 Spotify 要求单独授权音频，按提示打开配对页面并批准。Go 助手会保存这个音频登录，供下次使用。

### 可选的官方 Web API 模式

1. 用 Premium 账号在 [Spotify 开发者后台](https://developer.spotify.com/dashboard) 创建应用，开启 **Web API**，并添加 Redirect URI `http://127.0.0.1:43110/callback`。
2. 把应用的 **Client ID** 填入插件设置，点 **登录**，在浏览器里批准授权。Spotify 的 Personal 等级限制可通过开发者应用登录的账号。在应用页面的 **User Management** 中管理这些账号。

修改 **Client ID** 或 **Spotify Web Player cookie** 会退出当前会话。清空 **Client ID** 即可切回 Web Player 模式。

## 与原版 v0.2.0 的区别

| | 原版 v0.2.0 | 当前版本 |
|---|---|---|
| 播放模式 | `remote`：MyGo 遥控 Spotify Connect 设备 | `stream`：MyGo 自己播放 |
| 音频来源 | Spotify 官方 App 或外部 librespot | 插件自带的 Go helper |
| 安装 | 需要安装 librespot；下载还要特殊 Rust 构建 | 平台 zip 自带 helper |
| 下载 | 从特殊 librespot 接口保存原始 Ogg | 只保存 MP3 或 FLAC；Ogg 仅内部使用 |
| 设备菜单 | 可以选择 Spotify Connect 设备 | 没有设备菜单 |
| 手机 Spotify App | 可以看到并遥控 Connect 设备 | 看不到，也不能遥控 MyGo |
| 队列 | 使用私密歌单 “MyGo Music Queue” | 由 MyGo 自己管理队列 |
| 登录 | Web API 登录 + librespot 登录 | Web 登录 + helper 音频登录，尽量复用 token |

## 工作方式

- `index.js` 是 MyGo Music 插件入口，管理 Web Player 和 Web API 两种会话、曲库浏览和歌词查询。
- `helper/` 是 Go 二进制，复用 `go-librespot` 的 Spotify 登录、音频密钥、CDN 下载和 AES 解密。
- 助手只在回环地址上提供 `GET /stream?uri=spotify:track:...&quality=high`。
- `high` 从 Spotify 320k Ogg 源转成 MP3 320。
- `lossless` 在 FLAC 密钥可用时直接返回原始 FLAC，否则回退 MP3 320。
- `standard` 返回 MP3 160。Ogg 永远不会发给 MyGo Music。
- 插件通过 `host.spawn` 启动助手；MyGo Music 退出时助手结束。

本地流支持普通 HTTP 读取和 byte range。MyGo Music 的播放器和下载管理器使用同一个 URL，所以下载不需要另一套音频路径。

## 下载

歌曲菜单的 **Download…**、列表的 **Download Selected**、歌单的 **Download Playlist** 都读取同一条本地流。下载结果只会是 MP3 或 FLAC。`lossless` 优先原始 FLAC；如果 Spotify 拒绝 FLAC 密钥，自动回退 MP3 320；`high` 和 `standard` 使用 MP3。

## 从源码构建

需要 Go 1.27 或更新版本。助手是纯 Go，不需要 libogg、libvorbis 或 Rust 工具链。

```
./scripts/build-helper.sh
./scripts/package-release.sh
```

`build-helper.sh` 生成 `bin/helper-<os>-<arch>`；`package-release.sh` 在 `dist/` 下生成平台 zip。GitHub release 会为 macOS、Linux 和 Windows 构建这些资产，包括 Windows ARM64。

## 支持的功能

- **Web Player** 支持公开专辑、艺人和歌单，包括 Spotify 官方编辑歌单。登录后可查看账号可用的 Daily Mix、Discover Weekly 等个性化推荐，也可喜欢歌曲、收藏专辑和歌单、关注艺人。
- **官方 Web API** 支持播客和歌单编辑。首页包含最近播放、常听歌曲、常听艺人和收藏的专辑。Spotify 会限制部分歌单的歌曲读取，遇到此类限制时，插件会显示可用的歌单信息和原因。 [Spotify 歌单规则](https://developer.spotify.com/personal/documentation/web-api/concepts/playlists)
- 两种模式均使用插件自带的 Go 助手播放和下载 MP3 或 FLAC。

## 同步歌词与翻译

Web Player 已登录时优先尝试 Spotify 的同步歌词。两种模式都可回退到 [LRCLIB](https://lrclib.net) 查找原文。如果应用语言是中文，且原文主要使用其他语言，插件会依次检查译文缓存、搜索 LRCLIB 的中文同步歌词，再按歌名、艺人和时长匹配网易云音乐的人工翻译。

打开 **Translate lyrics with AI** 后，AI 会作为最后的回退来源。填写兼容 OpenAI 的 **Responses API** 地址（默认 `https://api.openai.com/v1`）、API Key 和模型 ID。可手动填模型 ID，也可以从服务返回的列表里选。每次最多翻译 100 行，译文会缓存。歌词来源失败或超时，播放和下载仍可继续。


## 常见问题

**Spotify audio sign-in is required**：打开插件提示里的配对网址，批准授权，然后重新播放。

**Spotify audio helper could not start**：现在会列出尝试过的每个 helper 路径以及各自失败的原因。Windows 上请确认插件目录里有 `bin\helper-windows-amd64.exe`，并且 MyGo 已允许插件启动程序。

**Spotify refused this account's audio key**：较新的 Spotify 账号可能被 Spotify 拒绝提供音频密钥（[librespot#1649](https://github.com/librespot-org/librespot/issues/1649)），目前没有已知绕过方法。

**lossless 下仍回退 MP3**：Spotify 可能列出了 FLAC 文件，却拒绝提供它的密钥。助手会自动从 Ogg 320 转成 MP3 320。

**Playing through Spotify needs Premium**：登录的账号是 Spotify Free。

**Spotify is limiting requests: try again in a moment**：Spotify 的 Personal 等级有请求频率限制。等一会儿再试。

**需要代理才能访问 Spotify 时，什么都加载不出来**：MyGo Music 和助手直接连接 Spotify，不走系统代理设置。打开代理软件的 TUN 模式（有的叫增强模式）。

**没有显示译文**：如果想使用 AI 回退，请确认已打开 **Translate lyrics with AI**，并填好地址、API Key 和模型。有同步原文时，插件仍会显示原文。

## 隐私

Web Player 会话 cookie 和 Web API token 保存在本机插件数据中，只发给 Spotify。手动填入的 cookie 也会保留在插件设置中，直到你清空它。助手自己的音频登录保存在插件数据目录的 `spotify-audio/` 下。要在 Spotify 撤销开发者应用的访问权限，到 Spotify 账号的 **Manage apps** 页面移除该应用。

查歌词时会把歌曲信息发给 LRCLIB。查询中文译文时会把歌名和艺人发给网易云音乐。开启 AI 翻译后，只有回退到 AI 时才会把歌词原文发给你配置的服务。
