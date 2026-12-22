# <img src="icon.png" width="38" alt=""> Apple Music (jdxb) for YesPlayMusic

[简体中文](README.md) · **English**　|　[Download 0.2.0](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.0/jdxb.apple-music-0.2.0.zip)

Listen to Apple Music in YesPlayMusic, browse your library, and follow the original lyrics and a translation as the song plays. The plugin looks for existing translations first. When none are available, you can use machine translation or let one AI model try first.

- **Playback** — Search songs, albums and artists, browse recommendations and playlists, or listen to radio. Three tiers: High Quality (AAC), Lossless (ALAC up to 24-bit/48kHz), Hi-Res Lossless (ALAC up to 24-bit/192kHz, default).
- **Interface language** — Follows the app’s interface language and supports all 17 host languages.
- **Lyrics** — Get line or word timing when available, see where the lyrics came from, switch Chinese scripts, and restore Japanese titles.
- **Cost control** — Existing translations and standard machine translation work without an AI key. AI is off by default. Even after you select a model, AI translation defaults to the current song only.

[First install](#first-install) · [Bilingual lyrics](#bilingual-lyrics) · [Interface language](#interface-language) · [Optional AI translation](#optional-ai-translation) · [DeepSeek costs](#estimating-deepseek-costs) · [Local ALAC](#local-alac) · [Online lossless and Hi-Res](#online-lossless-and-hi-res) · [Troubleshooting](#troubleshooting)

![YesPlayMusic in English showing original lyrics, translated lines and a DeepSeek Flash credit](screenshots/en-lyrics.png)

## First install

Use [YesPlayMusic for desktop](https://github.com/qier222/YesPlayMusic/blob/main/README.md) 3.2.0 or later. These instructions use the 3.2.0 interface. Isolated host tests ran on macOS. To play subscription tracks, you need an Apple Music account with access to them. The plugin does not include a subscription.

### 1. Install from a link

In YesPlayMusic, open **Settings → Plugins → Install Plugin → Install from Link**. Copy the line below, paste it into the installation dialog and confirm.

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
```

If the repository link fails, paste this direct package URL into the same dialog.

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.0/jdxb.apple-music-0.2.0.zip
```

Look for **Apple Music (jdxb)** version **0.2.0** in your plugin list. The **Updates** section of the plugin’s settings dialog lets you turn on **automatic updates** (off by default; once on, the app checks about 10 seconds after launch and then every 6 hours, and downloads and installs a new version in the background). On GitHub, choose the versioned plugin ZIP. The automatic **Source code (zip)** download contains the repository. For offline installation, extract the plugin ZIP, choose **Install from local folder…** and select the folder that directly contains `plugin.json`.

### 2. Enable playback helpers

> [!IMPORTANT]
> Open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**. Turn on **Run local programs** and click **Save**. This permission is off by default. You can sign in successfully and still be unable to play songs if you skip it.

The plugin uses bundled programs for playback, audio processing and local translation. Check the repository and plugin name before granting this permission. **Playback quality** defaults to **Hi-Res Lossless (up to 192kHz)**; songs without Hi-Res audio fall back to Lossless or AAC. Choose **High Quality (AAC)** if you only want AAC, which needs no decryption backend.

### 3. Select the music source and sign in

1. Click your sidebar avatar and select **Apple Music (jdxb)** from the music sources.
2. Click **Sign In**: the plugin's minimal sign-in page opens in a small window. Enter your Apple ID and password (and a two-step verification code if asked). **One sign-in sets up both the account session and online lossless decryption**; when it succeeds the window shows the account connection and quality-tier self-check results (for example `ALAC 96kHz/24bit ✓`), stays briefly, then closes and the app shows “Signed in as …”. Leave **Media User Token** blank for the normal sign-in flow. If you only have a `media-user-token` cookie from music.apple.com: paste it into **Media User Token** in Plugin Settings, then click **Test Connection** (or **Save**) to sign in the account — **this signs in the account only and cannot use online lossless (lossless tiers fall back to AAC)**. For lossless, sign out, clear **Media User Token**, save, and click **Sign In** to use the sign-in window above (one sign-in covers both the account and online lossless decryption).
3. Search for an artist such as `RADWIMPS` and play a familiar song you have access to. Once you hear audio and see the playback position advance, set up lyrics.

![Search results for RADWIMPS in the English interface, including songs, albums and artists](screenshots/en-search.png)

## Bilingual lyrics

The music source plays the song. The lyrics source looks up the words. After selecting your music source, return to **Settings → General** in YesPlayMusic and set both options below.

| Setting | Choose | What it does |
| --- | --- | --- |
| **Lyrics source** | **Apple Music (jdxb)** | Lets the plugin find lyrics, including for songs from other sources |
| **Display content** | **Original + translation** | Shows both lines. Original-only mode hides translations even when available |

Now open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**. Try these settings first and click **Save**.

| Plugin setting | Suggested starting point |
| --- | --- |
| Lyrics matching mode | Smart (Auto) |
| Lyrics translation language | The language you want to read, such as English |
| Auto-translate fallback | Local + Web or Web only |
| Lyrics source label | Show, to see where the lyrics and translation came from |
| AI translation model | Off, until you have checked standard translation |

Local translation uses Apple’s on-device translation and is available only on macOS with Run local programs enabled. On Windows and Linux, choose Web only. Check macOS translation language settings if the language pack is unavailable.

**Translation languages** — Choose Auto (follows the app language), Simplified Chinese, Traditional Chinese, English, 日本語, 한국어, Español, Français, Deutsch, Português, Italiano, Русский, العربية, Tiếng Việt, ไทย, Bahasa Indonesia, Nederlands, Polski, Türkçe, or Off.

**What the platforms provide** — Community lyrics platforms (NetEase Cloud Music, QQ Music, Kugou Music, Soda Music, Migu Music) provide Chinese translations for Chinese targets (Traditional Chinese is converted when needed); Kuwo Music and LRCLIB provide none. Whether Apple’s official lyrics or Deezer include a translation, and which language it is in, depends on the song and region. **For any language other than Chinese, translations usually come from machine translation (on-device, Microsoft, Google, MyMemory) or AI translation.**

Play a different song in another language and open Now Playing. You may see only one line if the lyrics are already in your target language. For original Japanese titles, set **Japanese track title restoration** to **Japan title**. Titles stay unchanged when there is too little evidence for a match.

## Interface language

The plugin’s interface text (settings, messages and the sign-in window) follows the app’s interface language and supports all 17 host languages:

简体中文 · 繁體中文 · English · 日本語 · 한국어 · Français · Deutsch · Español · Русский · Português · Bahasa Indonesia · Italiano · Türkçe · Tiếng Việt · ไทย · Polski · Nederlands

Change it in **Settings → General → Language**; no reinstall is needed.

## Optional AI translation

1. Keep **Auto-translate fallback** on **Local + Web** or **Web only**. Official only, Local only and Off skip AI.
2. Pick **one** AI translation model. Enter only that provider's key and click **Save**. Get the key from the model provider. Your Apple sign-in credentials serve a separate purpose.
3. Try a song without an existing translation. Check the first line for the translation source. An existing translation can explain why no AI credit appears.

| Model | Key field |
| --- | --- |
| DeepSeek Flash | DeepSeek API Key |
| GPT-5.4 mini | OpenAI API Key |
| GLM-4 9B (GLM-4-9B-0414) | SiliconFlow API Key |

> [!TIP]
> **☑ Disable AI translation during lyrics prefetch** is checked by default to save tokens. AI translates only the current song. **Original lyrics, existing translations and standard machine translation still prefetch according to your settings.** Unchecking this option allows AI requests for upcoming songs, including songs you may skip.

**Translation order** — A complete existing translation wins. If a provider has translated only some lines, the plugin keeps them and uses standard machine translation for the gaps. AI skips that song entirely. When no usable translation exists, the selected AI model gets the first attempt. Missing lines or timeouts fall back to standard machine translation according to your settings. The plugin never switches to a second AI provider automatically.

<details>
<summary>Why does one song list two translation sources?</summary>

When AI finishes only some lines, standard machine translation can handle the rest. This example shows DeepSeek Flash and Microsoft Translator on the same song.

![English interface with a combined DeepSeek Flash and Microsoft Translator credit](screenshots/en-mixed.png)

</details>

## Estimating DeepSeek costs

**At two requests per song, 100 songs cost about CNY 0.12 off-peak or CNY 0.24 at peak rates.** For 1,000 songs, that is about CNY 1.19 or CNY 2.38. Count only songs that actually use DeepSeek.

As of **2026-12-22**, [DeepSeek’s official pricing](https://api-docs.deepseek.com/quick_start/pricing/) lists off-peak Flash rates at 50% of peak rates. Peak hours are Monday–Friday 09:00–12:00 and 14:00–18:00 Beijing time, excluding Chinese public holidays. All other hours are off-peak.

A lyrics translation test bill recorded 386 requests, 174,442 tokens and CNY 0.23. Treating this as an off-peak sample, peak costs are approximately double. Each cell below shows **off-peak / peak** in CNY. Requests per song are assumptions because the bill did not count songs.

| Songs using DeepSeek | 1 request each | 2 requests each | 3 requests each |
| ---: | ---: | ---: | ---: |
| 100 | 0.06 / 0.12 | 0.12 / 0.24 | 0.18 / 0.36 |
| 500 | 0.30 / 0.60 | 0.60 / 1.19 | 0.89 / 1.79 |
| 1,000 | 0.60 / 1.19 | 1.19 / 2.38 | 1.79 / 3.58 |

Each batch contains up to 26 distinct lines. Lyrics length, caching, prefetch and price changes affect actual charges. Check your provider dashboard for your bill.

## Local ALAC

If you own ALAC files, name each file with the Apple Music song ID, for example `123456.m4a`. For a song link containing `?i=123456`, use the number after `i=`. Set **Local ALAC folder** to the containing folder and choose **Playback quality → Lossless** or **Hi-Res Lossless**. When no file matches, playback falls back to online lossless or AAC. Renaming an AAC file does not convert it to lossless audio.

## Online lossless and Hi-Res

Subscription catalog songs can stream lossless audio: the plugin fetches FairPlay-encrypted ALAC streams over enhanced HLS and the **bundled amdl engine** decrypts them in-process, handing a progressive MP4 to the player — **no external program or VM is required**.

- **Three playback tiers** (Settings → Plugins → Apple Music (jdxb) → Playback quality):
  - High Quality (AAC): catalog songs use AAC 256kbps; no decryption engine needed.
  - Lossless (ALAC up to 24-bit/48kHz): plays the master at its native rate up to 48kHz.
  - Hi-Res Lossless (ALAC up to 24-bit/192kHz, default): Hi-Res masters play at the highest available rate (96kHz/24-bit verified); songs without Hi-Res audio fall back to Lossless or AAC.
- **Cache policy**: switching to a lower tier keeps a complete higher-tier cache and plays it; switching to a higher tier invalidates the cache once and re-fetches.
- **Sign in once**: click **Sign In** and complete the plugin’s minimal sign-in page in the small popup — one sign-in covers both the account session and online lossless decryption (the session is kept in the plugin data directory; no further sign-in is needed). After sign-in the popup shows the account connection and current-tier quality self-check; signing out also signs out the decryption engine.
- **Connection test**: the connection test in Plugin Settings checks the account connection and measures the selected quality tier with a fixed test song (resolve only, no playback, about a second, no popup).
- **Platform status**: the bundled amdl engine is **macOS arm64** for now; the lossless tiers are unavailable on other platforms (playback falls back to AAC).

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Search works but playback fails | Check your account, enable **Run local programs**, click **Save**, and try **High Quality (AAC)** to rule out the amdl engine |
| Only the original lyrics appear | Check Lyrics source and Display content in General, then the target language and fallback in Plugin Settings |
| You entered a key but still see machine translation | Check for a partial existing translation and verify the key matches the model. Try a new song to rule out cached results after rapid skipping |
| You see Instrumental or No lyrics available | The first indicates an instrumental recording. The second means the search found no lyrics. A cross-source miss can fall back to the original music source |
| Lossless tiers are silent or fall back to AAC | Use the connection test in Plugin Settings to check the account connection and quality-tier self-check; if signed out, click **Sign In** and sign in once |
| You want to update | Use the **Updates** section of the plugin’s settings dialog to check for updates and turn on **automatic updates** (new versions download and install in the background; you still confirm when a new version asks for new permissions). Or install again from the link above. Reinstall if you tried an earlier build with the same version number |

### Privacy and known limitations

Smart matching may send song metadata to other services. Online translation sends lyrics for translation. To reduce external requests, choose **Official only** and turn off automatic translation. Listening history sync is on by default and can be turned off in Plugin Settings. The plugin reads current track information to decide whether AI can run. The host saves API keys in a local settings file. Password fields only mask the display. Keep settings files, sign-in tokens, caches and screenshots containing credentials private.

During real use (search or playback), the plugin sends at most one anonymous heartbeat per day: a random install ID, the plugin version and the platform (darwin / windows / linux), used only to count active devices and version distribution. The heartbeat contains no account, token, song, lyrics, settings or API key, and the server does not store IP addresses.

The lossless and Hi-Res tiers (bundled amdl engine) are macOS arm64 only for now; other platforms fall back to AAC. Playback helpers may cache playback authorization data; the amdl sign-in session lives in its own database under the plugin data directory, and the plugin code never sees the password. Back up playlists before editing duplicate entries. If an edit times out, refresh and check the result before retrying. To [report a problem](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues), include the operating system, app and plugin versions, steps to reproduce and a redacted error message.

---

Independent third-party plugin, unaffiliated with Apple or YesPlayMusic. Based on [Seeridia's plugin](https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e) and [MyGo Apple Music](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac), with lyrics work from [Lyrimuse](https://github.com/Yudaotor/lyrimuse) and [OpenCC](https://github.com/BYVoid/OpenCC), and online lossless decryption using [amdl](https://github.com/AMDL-Web/apple-music-downloader). The Apple Music name and icon belong to Apple. [AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Source and build materials](source/README.md)
