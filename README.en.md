# <img src="icon.png" width="38" alt=""> Apple Music (jdxb) for YesPlayMusic

[简体中文](README.md) · **English**　|　[Download 0.1.17](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.1.17/jdxb.apple-music-0.1.17.zip)

Listen to Apple Music in YesPlayMusic, browse your library, and follow the original lyrics and a translation as the song plays. The plugin looks for existing translations first. When none are available, you can use machine translation or let one AI model try first.

- **Playback** — Search songs, albums and artists, browse recommendations and playlists, or listen to radio. Three tiers: High Quality (AAC), Lossless (ALAC up to 24-bit/48kHz, default), Hi-Res Lossless (ALAC up to 24-bit/192kHz).
- **Lyrics** — Get line or word timing when available, see where the lyrics came from, switch Chinese scripts, and restore Japanese titles.
- **Cost control** — Existing translations and standard machine translation work without an AI key. AI is off by default. Even after you select a model, AI translation defaults to the current song only.

[First install](#first-install) · [Bilingual lyrics](#bilingual-lyrics) · [Optional AI translation](#optional-ai-translation) · [DeepSeek costs](#estimating-deepseek-costs) · [Local ALAC](#local-alac) · [Online lossless and Hi-Res](#online-lossless-and-hi-res) · [Troubleshooting](#troubleshooting)

![YesPlayMusic in English showing original lyrics, translated lines and a DeepSeek Flash credit](screenshots/en-lyrics.png)

## First install

Use [YesPlayMusic for desktop](https://github.com/qier222/YesPlayMusic/releases) 3.2.0 or later. These instructions use the 3.2.0 interface. Isolated host tests ran on macOS. To play subscription tracks, you need an Apple Music account with access to them. The plugin does not include a subscription.

### 1. Install from a link

In YesPlayMusic, open **Settings → Plugins → Install Plugin → Install from Link**. Copy the line below, paste it into the installation dialog and confirm.

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
```

If the repository link fails, paste this direct package URL into the same dialog.

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.1.17/jdxb.apple-music-0.1.17.zip
```

Look for **Apple Music (jdxb)** version **0.1.17** in your plugin list. On GitHub, choose the versioned plugin ZIP. The automatic **Source code (zip)** download contains the repository. For offline installation, extract the plugin ZIP, choose **Install from local folder…** and select the folder that directly contains `plugin.json`.

### 2. Enable playback helpers

> [!IMPORTANT]
> Open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**. Turn on **Run local programs** and click **Save**. This permission is off by default. You can sign in successfully and still be unable to play songs if you skip it.

The plugin uses bundled programs for playback, audio processing and local translation. Check the repository and plugin name before granting this permission. **Playback quality** defaults to **Lossless (up to 48kHz)**; choose **High Quality (AAC)** if you only want AAC, which needs no decryption backend.

### 3. Select the music source and sign in

1. Click your sidebar avatar and select **Apple Music (jdxb)** from the music sources.
2. Click **Sign In** and complete verification in Apple's sign-in window. Leave **Media User Token** blank for the normal sign-in flow.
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

Play a different song in another language and open Now Playing. You may see only one line if the lyrics are already in your target language. For original Japanese titles, set **Japanese track title restoration** to **Japan title**. Titles stay unchanged when there is too little evidence for a match.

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

Subscription catalog songs can stream lossless audio: the plugin fetches FairPlay-encrypted ALAC streams over enhanced HLS, exchanges keys with a local decryption backend, decrypts while streaming, and hands a progressive MP4 to the player.

- **Three playback tiers** (Settings → Plugins → Apple Music (jdxb) → Playback quality):
  - High Quality (AAC): catalog songs use AAC 256kbps; no decryption backend needed.
  - Lossless (ALAC up to 24-bit/48kHz, default): plays the master at its native rate up to 48kHz.
  - Hi-Res Lossless (ALAC up to 24-bit/192kHz): Hi-Res masters play at the highest available rate (96kHz/24-bit verified).
- **Cache policy**: switching to a lower tier keeps a complete higher-tier cache and plays it; switching to a higher tier invalidates the cache once and re-fetches.
- **Decryption backend (wrapper-lite)**: the lossless tiers need a local decryption backend serving keys at `http://127.0.0.1:12340`; the AAC tier does not. The backend is not part of the plugin package; deploy it once:
  1. Get `wrapper-lite-qemu` (distributed with the reference project's `wrapper-runtime/`).
  2. First run `./wrapper-lite-qemu --login yourAppleID:password` to sign in once (two-step verification included); the session persists in the backend's local data directory.
  3. Afterwards run `./wrapper-lite-qemu` to keep it resident; the plugin settings' connection test shows the backend state anytime.
  A future release plans a built-in decryption engine that removes this requirement.
- **Platform status**: the decryption core (Node + WebAssembly) is cross-platform; the decryption backend's prebuilt runtime is only **tested on macOS arm64**. Other platforms (Linux x86_64/aarch64, Windows x86_64) have upstream builds that this plugin has not verified.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Search works but playback fails | Check your account, enable **Run local programs**, click **Save**, and try **High Quality (AAC)** to rule out the decryption backend |
| Only the original lyrics appear | Check Lyrics source and Display content in General, then the target language and fallback in Plugin Settings |
| You entered a key but still see machine translation | Check for a partial existing translation and verify the key matches the model. Try a new song to rule out cached results after rapid skipping |
| You see Instrumental or No lyrics available | The first indicates an instrumental recording. The second means the search found no lyrics. A cross-source miss can fall back to the original music source |
| Lossless tiers are silent or fall back to AAC | Use the connection test in Plugin Settings to check the decryption backend; deploy and sign in as described in Online lossless and Hi-Res |
| You want to update | Install again from the link above and check the version and permissions. Reinstall if you tried an earlier build with the same version number |

### Privacy and known limitations

Smart matching may send song metadata to other services. Online translation sends lyrics for translation. To reduce external requests, choose **Official only** and turn off automatic translation. Listening history sync is off by default. The plugin reads current track information to decide whether AI can run. The host saves API keys in a local settings file. Password fields only mask the display. Keep settings files, sign-in tokens, caches and screenshots containing credentials private.

The lossless and Hi-Res tiers are tested on macOS arm64 only; other platforms are unverified. Playback helpers may cache playback authorization data; the decryption backend keeps its sign-in session in its own local data directory, never inside the plugin. Back up playlists before editing duplicate entries. If an edit times out, refresh and check the result before retrying. To [report a problem](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues), include the operating system, app and plugin versions, steps to reproduce and a redacted error message.

---

Independent third-party plugin, unaffiliated with Apple or YesPlayMusic. Based on [Seeridia's plugin](https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e) and [MyGo Apple Music](https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac), with lyrics work from [Lyrimuse](https://github.com/Yudaotor/lyrimuse) and [OpenCC](https://github.com/BYVoid/OpenCC), and online lossless decryption using [Temari](https://github.com/SyngUp/Temari) (FairPlay WebAssembly) and the wrapper-lite decryption backend. The Apple Music name and icon belong to Apple. [AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Source and build materials](source/README.md)
