<div align="center">

<img src="icon.png" width="76" height="76" alt="Apple Music (jdxb) plugin icon">

# Apple Music for YesPlayMusic

**Listen to Lossless & Hi-Res Apple Music inside YesPlayMusic, with synced bilingual lyrics.**

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.2.4"><img src="https://img.shields.io/badge/v0.2.4-22C55E?style=flat-square" alt="v0.2.4"></a>
  <img src="https://img.shields.io/badge/YesPlayMusic-3.2%2B-1E1B4B?style=flat-square" alt="YesPlayMusic 3.2+">
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-4338CA?style=flat-square" alt="macOS, Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/AGPL--3.0-64748B?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.4/jdxb.apple-music-0.2.4.zip"><strong>Download v0.2.4</strong></a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#screenshots">Screenshots</a> · <a href="#get-started-in-3-steps">Get Started</a> · <a href="#lyrics-and-ai-translation">Lyrics &amp; AI</a> · <a href="#troubleshooting">Troubleshooting</a>
</p>

<img src="screenshots/en-lyrics.webp" width="100%" alt="YesPlayMusic Now Playing screen with Apple Music lyrics and a DeepSeek Flash English translation">

</div>

---

## Why Use This Plugin

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Lossless &amp; Hi-Res Out of the Box</strong><br>
      Stream High Quality (AAC), Lossless (up to 24-bit/48kHz), or Hi-Res Lossless (up to 24-bit/192kHz, default). Just install and sign in on <strong>Mac (Apple Silicon) and Windows (x64 / ARM64)</strong> — no extra tools or setup required.
    </td>
    <td width="50%" valign="top">
      <strong>Bilingual Lyrics for Foreign Songs</strong><br>
      Many Apple Music tracks do not ship with translated lyrics. The plugin looks up existing community translations first, and automatically translates when none exist — <strong>free to use without any API key</strong>, with optional AI models (DeepSeek, GPT, free GLM) for higher quality.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Fix Romanized Japanese Titles</strong><br>
      Outside Apple Music Japan, Japanese songs and albums are often forced into English or romaji (like <code>Suzume</code> instead of <em>すずめの戸締まり</em>, or <code>Anew</code> instead of <em>あにゅー</em>). Turn on Japanese title restoration to bring back original Japanese names across search, artist pages, albums and your Library — without touching Western albums.
    </td>
    <td width="50%" valign="top">
      <strong>Full Native-Style Experience</strong><br>
      Personalized Home, Personal Station, full catalog search, Library, playlists, Replay and Profile — automatically matching all 17 YesPlayMusic languages, and also able to find lyrics for songs from other music sources.
    </td>
  </tr>
</table>

---

## Screenshots

Captured live on YesPlayMusic 3.2.0 (the hero image above shows AI-translated bilingual lyrics on Now Playing):

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/en-home.webp" width="100%" alt="English Home screen with Personal Station, artist stations, Recently Played and Recently Added">
      <br><sub><strong>Personalized Home</strong> — Personal Station, artist radios, Recently Played and Recently Added</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/en-search.webp" width="100%" alt="Search results for RADWIMPS showing original Japanese song and album titles">
      <br><sub><strong>Search &amp; Japanese Titles</strong> — Original Japanese song and album names restored automatically</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/en-replay.webp" width="100%" alt="Explore Replay screen showing 2026 Most Played Songs and Most Played Artists">
      <br><sub><strong>Explore → Replay</strong> — Browse your most played songs and artists</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/en-profile.webp" width="100%" alt="Profile page displaying storefront, Top Artists, Replay rankings and personal playlists">
      <br><sub><strong>Profile &amp; Playlists</strong> — Account region, Top Artists, Replay chart and personal playlists</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/en-mixed.webp" width="88%" alt="Now Playing screen where DeepSeek Flash and Microsoft Translator work together to translate every line">
      <br><sub><strong>AI + Machine Translation Backup</strong> — Any lines missed by AI are automatically completed by Microsoft Translator</sub>
    </td>
  </tr>
</table>

---

## Get Started in 3 Steps

Requires [YesPlayMusic for desktop](https://github.com/qier222/YesPlayMusic/blob/main/README.md) 3.2.0 or later and an active Apple Music subscription.

### 1. Install the plugin

In YesPlayMusic, go to **Settings → Plugins → Install Plugin → Install from Link** and paste:

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
```

If that link is not recognized, paste the direct ZIP link instead:

```text
https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.4/jdxb.apple-music-0.2.4.zip
```

### 2. Enable native programs and Save first, then sign in

> [!IMPORTANT]
> **Enable the permission before signing in**: go to **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**, turn on **Run native programs**, and click **Save** (off by default). If you click **Sign In** before enabling it, the plugin falls back to Apple Music web sign-in (AAC only); after turning the permission on, **sign out and sign in again** to open the built-in lossless sign-in page.

Then click your sidebar avatar, switch to **Apple Music (jdxb)**, and click **Sign In** with your Apple ID (and two-step code if prompted).
- Once signed in, the window checks your connection and audio tier (e.g. `ALAC 96kHz/24bit ✓`, matching a probe track for your account storefront automatically) and closes automatically.
- If a trimmed Windows install lacks WebView2, sign-in opens in your default browser instead (click **Sign In** once more afterward if the app still shows signed out).
- If your account uses passkeys and cannot sign in with a password, paste the `media-user-token` cookie from `music.apple.com` into Plugin Settings and click **Test Connection** as a fallback (AAC only).

### 3. Turn on bilingual lyrics

**The music source plays audio; the lyrics source finds lyrics.** To use this plugin’s lyrics and translations, set two options under YesPlayMusic’s **Settings → General**:

| Setting | Choose | Why |
| --- | --- | --- |
| **Lyrics source** | **Apple Music (jdxb)** | Activates this plugin’s lyrics and translations |
| **Display content** | **Original + translation** | Shows both lines together (Original-only hides translations) |

Play a song in another language and open Now Playing to see bilingual lyrics. To restore original Japanese titles instead of romanized/English names, set **Japanese track title restoration** to **Japan title** in Plugin Settings.

---

## Audio Quality by Platform

| Platform | Online Lossless / Hi-Res | Local ALAC | Lyrics Translation |
| --- | :---: | :---: | --- |
| **Mac (Apple Silicon)** | Up to 24-bit/192kHz | Supported | Existing + macOS on-device/web + optional AI |
| **Windows (x64 / ARM64)** | Up to 24-bit/192kHz | Supported | Existing + web + optional AI |
| **Mac (Intel)** | AAC 256kbps | Supported | Existing + macOS on-device/web + optional AI |
| **Linux (x64)** | AAC 256kbps | Supported | Existing + web + optional AI |

- **Three tiers**: defaults to **Hi-Res Lossless (up to 192kHz)** and falls back to Lossless or AAC when a track has no Hi-Res master. Switch to **High Quality (AAC)** anytime to save bandwidth.
- **Check your quality**: click **Test Connection** in Plugin Settings to verify your account and test your selected audio tier with a storefront-matched probe track in about a second without playing audio.

---

## Lyrics and AI Translation

### How lyrics and translations work

1. **Official lyrics first**: prefers Apple Music’s official word-by-word or line-synced lyrics for accurate timing.
2. **Existing translations next**: when Apple has no translation, looks up existing community translations (primarily Chinese, converted between Simplified and Traditional automatically).
3. **Automatic translation as fallback**: for rarer tracks or non-Chinese target languages, falls back to free machine translation (Microsoft, Google, MyMemory, plus macOS on-device translation on Mac) — no API key needed.

### Optional: Use AI for more natural translations

If you want smoother translations for tracks without existing translations, pick one model under **AI translation model** and enter its API key:

| Model | Key field | Cost |
| --- | --- | --- |
| **DeepSeek Flash** | DeepSeek API Key | Very low (~CNY 0.12–0.24 per 100 songs) |
| **GPT-5.4 mini** | OpenAI API Key | Pay-as-you-go |
| **GLM-4 9B** | SiliconFlow API Key | Free tier available |

> [!TIP]
> **☑ Disable AI translation during lyrics prefetch** is on by default — AI only runs for the song you are actually listening to when no existing translation is found, so upcoming tracks never spend tokens unexpectedly.

<details>
<summary>DeepSeek cost estimate from a real billing sample</summary>

At two requests per song, **100 songs that actually invoke AI cost ~CNY 0.12 off-peak or ~CNY 0.24 peak (~CNY 1.19 / 2.38 per 1,000 songs)**. Songs with existing translations never call AI.

Based on [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/) as of 2026-12-22 (off-peak is 50% off; real test sample: 386 requests, 174,442 tokens, CNY 0.23; values in CNY as **off-peak / peak**):

| Songs using DeepSeek | 1 request each | 2 requests each | 3 requests each |
| ---: | ---: | ---: | ---: |
| 100 | 0.06 / 0.12 | 0.12 / 0.24 | 0.18 / 0.36 |
| 500 | 0.30 / 0.60 | 0.60 / 1.19 | 0.89 / 1.79 |
| 1,000 | 0.60 / 1.19 | 1.19 / 2.38 | 1.79 / 3.58 |

</details>

<details>
<summary>Playing your own local ALAC files</summary>

1. Name each `.m4a` file after its Apple Music song ID (e.g. `123456.m4a`; once configured, the track right-click menu adds **Copy ALAC filename**).
2. Paste the folder path into **Local ALAC folder** in Plugin Settings (surrounding quotes from Windows “Copy as path” are stripped automatically).
3. Keep **Playback quality** on Lossless or Hi-Res; unmatched songs fall back to streaming automatically.

</details>

<details>
<summary>Supported 17 interface languages &amp; 19 translation targets</summary>

- **Interface languages (follows YesPlayMusic)**: 简体中文, 繁體中文, English, 日本語, 한국어, Français, Deutsch, Español, Русский, Português, Bahasa Indonesia, Italiano, Türkçe, Tiếng Việt, ไทย, Polski, Nederlands.
- **Translation target languages**: Auto, Simplified Chinese, Traditional Chinese, English, 日本語, 한국어, Español, Français, Deutsch, Português, Italiano, Русский, العربية, Tiếng Việt, ไทย, Bahasa Indonesia, Nederlands, Polski, Türkçe (non-Chinese targets primarily use machine translation or AI).

</details>

---

## Troubleshooting

| Issue | What to check |
| --- | --- |
| Search works, but songs won’t play | Make sure **Run local programs** is enabled and **Saved**; on Windows, check if Defender or antivirus blocked `.exe` files in the plugin folder |
| Only original lyrics show up | Open YesPlayMusic **Settings → General** and check **Lyrics source = Apple Music (jdxb)** and **Display content = Original + translation**; on Windows/Linux, do not choose **Local only (macOS 15+)** |
| Added an AI key, but AI isn’t used | That song already has an existing community translation, so the plugin saved your tokens; try a song without an existing translation |
| Lossless is silent or falls back to AAC | Make sure you signed in **after** enabling **Run native programs** and clicking **Save** (if you used web sign-in earlier, sign out and sign in again), then click **Test Connection** to see why; if Apple reports a device limit (`3058`), check computer authorizations (up to 5 computers) and associated devices in Apple Music, then re-authorize this computer if needed |
| Windows says a file is in use while updating/uninstalling | Switch to another music source or restart YesPlayMusic and try again |

---

## Privacy

- Lyrics matching and online translation send track names or lyric text to the selected lyrics/translation services; switch lyrics mode to **Official only** and turn off auto-translation if you want to avoid external requests.
- Listening history sync is on by default and can be turned off in Plugin Settings; AI API keys stay in YesPlayMusic’s local settings file.
- During active use (search or playback), the plugin sends at most one anonymous daily heartbeat (random install ID, plugin version and OS) for active-device counts — no account, token, playlists, songs, lyrics or IP addresses are collected.
- The plugin maintains a local privacy-safe diagnostic log at `files/feedback-log.txt` inside its plugin data folder (plugin version, OS, non-sensitive settings, and scrubbed error codes only — no account info, tokens, API keys, or local paths). It stays strictly on your device and is never uploaded automatically.

---

<div align="center">

<p>If you find this plugin helpful, consider giving it a <strong>Star</strong> to support the project and keep track of updates.</p>

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.2.4/jdxb.apple-music-0.2.4.zip"><strong>Download v0.2.4</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases">Releases</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues">Issues</a> ·
  <a href="LICENSE">AGPL-3.0</a> ·
  <a href="THIRD_PARTY_NOTICES.md">Third-Party Notices</a> ·
  <a href="source/README.md">Source Info</a>
</p>

<sub>Independent third-party plugin, unaffiliated with Apple or YesPlayMusic. Built on open-source work from <a href="https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e">Seeridia</a>, <a href="https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac">MyGo Apple Music</a>, <a href="https://github.com/Yudaotor/lyrimuse">Lyrimuse</a>, <a href="https://github.com/BYVoid/OpenCC">OpenCC</a> and <a href="https://github.com/AMDL-Web/apple-music-downloader">amdl</a>.</sub>

</div>
