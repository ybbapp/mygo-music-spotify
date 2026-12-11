# Spotify for MyGo Music

English | [简体中文](README.zh-CN.md)

Browse, play and download Spotify from [MyGo Music](https://github.com/egoist/mygo-music). It isn't affiliated with or endorsed by Spotify.

The plugin uses MyGo Music's own player. A small Go helper bundled with the plugin talks to Spotify, decrypts the audio, and serves MP3 or FLAC on `127.0.0.1`. Ogg is an internal source only and is never offered as a playback or download result. Spotify's app and a separately installed librespot are not needed.

**Playing needs Spotify Premium.**

## Set up

1. Install the release zip for your platform from [ybbapp/mygo-music-spotify](https://github.com/ybbapp/mygo-music-spotify). Allow the plugin to start programs when MyGo Music asks.
2. Leave **Client ID** blank for the default **Spotify Web Player** mode. You can browse the public catalog right away. Click **Sign In** to open Spotify's login window and use your library or play music.
3. On Linux, or if you'd like to skip the embedded login window, copy your `sp_dc` cookie from `open.spotify.com` into **Spotify Web Player cookie**, then click **Sign In**. You can paste the cookie's value or a cookie header containing `sp_dc`.
4. Play a song. If Spotify asks for separate audio access, follow the pairing prompt and approve it once. The Go helper stores the audio login for later use.

### Optional official Web API mode

1. Create an app in the [Spotify developer dashboard](https://developer.spotify.com/dashboard) with a Premium account. Enable **Web API** and add the exact redirect URI `http://127.0.0.1:43110/callback`.
2. Paste the app's **Client ID** in the plugin settings, click **Sign In**, and approve access in your browser. Spotify's Personal tier limits who can sign in through your developer app. Manage those accounts in the app's **User Management** page.

Changing **Client ID** or **Spotify Web Player cookie** signs out the current session. Clear **Client ID** to switch back to Web Player.

## Differences from the original v0.2.0

| | Original v0.2.0 | This release |
|---|---|---|
| Playback | `remote`: MyGo controlled a Spotify Connect device | `stream`: MyGo plays the audio |
| Audio source | Spotify's app or an external librespot | A Go helper shipped with the plugin |
| Install | Required librespot; downloads required a custom Rust build | The platform zip contains the helper |
| Downloads | Original Ogg from the custom librespot endpoint | MP3 or FLAC only; Ogg is an internal source |
| Device menu | Spotify Connect devices could be chosen | No device menu |
| Phone Spotify app | Could see and control the Connect device | Cannot see or control MyGo |
| Queue | Used a private "MyGo Music Queue" playlist | MyGo manages its own queue |
| Login | Web API login plus a separate librespot login | Web login plus helper audio login, reusing the token when possible |

## How it works

- `index.js` is the MyGo Music plugin entry. It manages the Web Player and Web API sessions, browses the catalog and fetches lyrics.
- `helper/` is a Go binary. It reuses `go-librespot` for Spotify login, audio keys, CDN reads and AES decryption.
- The helper serves `GET /stream?uri=spotify:track:...&quality=high` on loopback only.
- `high` serves MP3 320, transcoded from Spotify's 320 kbps Ogg source.
- `lossless` serves Spotify's original FLAC when its key is available, otherwise MP3 320.
- `standard` serves MP3 160. Ogg is never sent to MyGo Music.
- The plugin starts the helper with `host.spawn`. The helper ends with the plugin.

The stream supports normal HTTP reads and byte ranges. MyGo Music's player and download manager use the same URL, so downloads do not need a second audio path.

## Downloading

A song's **Download…**, a list's **Download Selected** and a playlist's **Download Playlist** use the same local stream as playback. Downloads are always MP3 or FLAC. `lossless` prefers original FLAC and falls back to MP3 320 if Spotify refuses the FLAC key; `high` and `standard` use MP3.

## Build from source

Building needs Go 1.27 or newer. The helper is pure Go; it does not need libogg, libvorbis or a Rust toolchain.

```
./scripts/build-helper.sh
./scripts/package-release.sh
```

`build-helper.sh` writes `bin/helper-<os>-<arch>`. `package-release.sh` writes a platform zip under `dist/`. GitHub releases build these for macOS, Linux and Windows, including Windows ARM64.

## What works

- **Web Player** opens public albums, artists and playlists, including Spotify editorial playlists. Sign in for personalized Home sections, such as Daily Mix and Discover Weekly when available, and to manage likes, saved albums and playlists, or followed artists.
- **Official Web API** adds podcasts and playlist editing. Its Home uses listening history, top tracks, top artists and saved albums. Spotify controls which playlist items this mode can read. The plugin shows the available playlist details when Spotify withholds the items. [Spotify's playlist rules](https://developer.spotify.com/personal/documentation/web-api/concepts/playlists)
- Both modes share MyGo Music playback and MP3 or FLAC downloads through the bundled Go helper.

## Synced and translated lyrics

When signed in to Web Player, the plugin tries Spotify's synced lyrics first. Both modes can fall back to [LRCLIB](https://lrclib.net) for the original. For a Chinese app language and a song whose lyrics are primarily in another language, the plugin checks its translation cache, searches LRCLIB for synced Chinese lyrics, then looks for a human translation from NetEase Cloud Music using the song title, artist and duration.

Enable **Translate lyrics with AI** if you want AI as the final fallback. It uses an OpenAI-compatible **Responses API** base URL (`https://api.openai.com/v1` by default), an API key and a model ID. You can type a model ID or choose one from the service's model list. The plugin sends up to 100 lines per request and caches translations. If a source fails or times out, playback and downloads continue.


## When something goes wrong

**Spotify audio sign-in is required**: open the pairing URL shown in the plugin prompt, approve access, then play again.

**Spotify audio helper could not start**: the message now lists each helper path it tried and why that one failed. On Windows, check that `bin\helper-windows-amd64.exe` exists under the plugin folder and that the app is allowed to start programs.

**Spotify refused this account's audio key**: newer Spotify accounts can be blocked from librespot's audio-key flow ([librespot#1649](https://github.com/librespot-org/librespot/issues/1649)). No workaround is known.

**FLAC falls back to MP3 even on `lossless`**: Spotify can list a FLAC file but still refuse its key. The helper automatically retries from Ogg 320 as MP3 320.

**Playing through Spotify needs Premium**: the account you signed in with is on Spotify Free.

**Spotify is limiting requests: try again in a moment**: Spotify limits how often a Personal-tier app can make requests. Wait, then try again.

**Nothing loads, where Spotify needs a proxy**: MyGo Music and its helper connect to Spotify directly. Turn on your proxy's TUN mode, sometimes called enhanced mode.

**No translated lyrics appear**: for the AI fallback, check **Translate lyrics with AI**, the base URL, API key and model. The plugin can show the original whenever it finds synced lyrics.

## Privacy

The Web Player session cookie and the Web API tokens are stored locally in plugin data and sent only to Spotify. A manually entered cookie also stays in plugin settings until you clear it. The helper stores its audio login in the plugin's `spotify-audio/` data folder. To revoke a developer app's access on Spotify, remove it from **Manage apps** in your Spotify account.

LRCLIB receives track details to find lyrics. NetEase Cloud Music receives the title and artist for Chinese translation lookups. If you enable AI translation, the configured AI service receives the original lyric lines when the plugin reaches that fallback.
