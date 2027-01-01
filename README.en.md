<div align="center">

<img src="icon.png" width="76" height="76" alt="Apple Music (jdxb) plugin icon">

# Apple Music for YesPlayMusic

**Listen to Lossless & Hi-Res Apple Music inside YesPlayMusic, with synced bilingual lyrics.**

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/tag/v0.3.0"><img src="https://img.shields.io/badge/v0.3.0-22C55E?style=flat-square" alt="v0.3.0"></a>
  <img src="https://img.shields.io/badge/YesPlayMusic-3.2%2B-1E1B4B?style=flat-square" alt="YesPlayMusic 3.2+">
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-4338CA?style=flat-square" alt="macOS, Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/AGPL--3.0-64748B?style=flat-square" alt="AGPL-3.0"></a>
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip"><strong>Download .zip (Apple Silicon / Win)</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip"><strong>Download .zip (Linux x64 / Intel Mac)</strong></a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#screenshots">Screenshots</a> · <a href="#get-started-in-3-steps">Get Started</a> · <a href="#platform-support-and-verification-status">Platforms</a> · <a href="USER-GUIDE.en.md">User Guide</a> · <a href="RELEASE-NOTES-0.3.0.en.md">v0.3.0 Release Notes</a>
</p>

<img src="screenshots/en-lyrics.webp" width="100%" alt="YesPlayMusic Now Playing screen showing RADWIMPS Hitsu Zetsu with synced bilingual lyrics translated by DeepSeek Flash and macOS On-Device Translation">

</div>

---

## Why Use This Plugin

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Lossless &amp; Hi-Res Out of the Box</strong><br>
      Streams Hi-Res Lossless (up to 24-bit/192kHz) by default, or lets you switch to Lossless (up to 24-bit/48kHz) and AAC anytime. Apple’s track and album loudness data is written straight into the audio stream as standard ReplayGain tags, so turning on player <strong>Volume Normalization</strong> keeps loudness steady from track to track. Cross-region playlist tracks automatically check for an equivalent track in your account storefront first. Pick the link for your OS to run on <strong>Mac (Apple Silicon / Intel), Windows (x64 / ARM64), or Linux (x64)</strong> with no extra runtime to install.
    </td>
    <td width="50%" valign="top">
      <strong>Bilingual Lyrics for Foreign Songs</strong><br>
      Many Apple Music tracks do not ship with translated lyrics. The plugin keeps Apple’s word-timed lyrics for accurate sync, looks up existing community translations first, and falls back to automatic translation when none exist. <strong>It works free with no API key</strong>, with optional AI models when you want more natural phrasing. If a track’s translation feels off, right-click <strong>Refresh lyrics</strong> and replay it to try a different platform next time.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Restore Original Japanese Titles</strong><br>
      Outside Apple Music Japan, Japanese songs, singles, and albums are often forced into English or romaji (such as <code>Your Name.</code> instead of <em>君の名は。</em>, or <code>Meidai - Single</code> instead of <em>命題 - Single</em>). Turn on Japanese title restoration and the plugin cross-checks ISRC, UPC, and catalog track data to bring back original Japanese titles across Search, Charts, artist pages, your Library, and more, leaving Western releases untouched when evidence does not match.
    </td>
    <td width="50%" valign="top">
      <strong>Feels Like a Native App</strong><br>
      Start from Your Station and a personalized Mix on Home, browse Apple’s live regional Discover feed and expanded radio categories, flip back through earlier years of Replay, or explore Similar Songs right from Now Playing. <strong>Playlists, favorite songs, favorite albums, and followed artists stay synced with Apple Music</strong>, and the UI follows all 17 YesPlayMusic languages.
    </td>
  </tr>
</table>

---

## Screenshots

Captured live on YesPlayMusic 3.2.0 (the hero image above shows bilingual lyrics on Now Playing):

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/en-home.webp" width="100%" alt="Personalized Home screen with Your Station, three-cover Recommended Mix, artist stations, Recently Played and Recently Added">
      <br><sub><strong>Personalized Home</strong> — Your Station, Recommended Mix, Recently Played and deduplicated Recently Added</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/en-discover.webp" width="100%" alt="Explore Discover screen showing Apple’s regional editorial feed and the grouped More Categories panel">
      <br><sub><strong>Discover &amp; More Categories</strong> — Regional editorial picks plus 28 curated channels grouped by mood, decade, region and genre</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/en-artist-jp.webp" width="100%" alt="RADWIMPS artist page showing Following state, Top Tracks, and albums and singles restored to original Japanese titles">
      <br><sub><strong>Artist Page &amp; Japanese Titles</strong> — Follow artists in-app, restore original Japanese titles on tracks, albums and singles, and filter video-only concert shells</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/en-replay.webp" width="100%" alt="Explore Replay screen with 2026, 2025 and All-Time tabs, most played songs, artists and Replay playlists">
      <br><sub><strong>Multi-Year Replay</strong> — Switch between past years and All-Time to revisit your top songs, artists and official Replay playlists</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="screenshots/en-similar.webp" width="100%" alt="Now Playing Similar tab showing related tracks for RADWIMPS Hitsu Zetsu across multiple artists">
      <br><sub><strong>Similar Songs</strong> — Find similar tracks right from Now Playing, with duplicates removed and artists/albums balanced</sub>
    </td>
    <td width="50%" valign="top">
      <img src="screenshots/en-lyrics-ai.webp" width="100%" alt="Now Playing screen showing Apple Music official lyrics translated by DeepSeek Flash with macOS On-Device Translation backup">
      <br><sub><strong>On-demand AI Translation &amp; Fallback</strong> — Translates with context-aware AI when no community translation exists, and fills any missed lines automatically</sub>
    </td>
  </tr>
</table>

---

## Get Started in 3 Steps

Requires [YesPlayMusic for desktop](https://github.com/qier222/YesPlayMusic/blob/main/README.md) 3.2.0 or later and an active Apple Music subscription.

### 1. Install from the repository for your OS

YesPlayMusic caps plugin ZIP packages at **50 MiB**, and its auto-updater always pulls the first `.zip` in a repository’s latest Release without filtering by OS. Splitting distribution across two GitHub repositories lets all four desktop platforms ship a bundled lossless engine while keeping automatic updates pointed at the right build.

Open **Settings → Plugins → Install Plugin → Install from Link** and paste the repository URL for your system:

- **macOS (Apple Silicon / M1–M4) & Windows (x64 / ARM64)** — Primary repository:
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb
  ```
- **Linux (x64) & macOS (Intel)** — Linux & Intel Mac repository (awaiting real desktop/physical hardware reports; see [verification status](#platform-support-and-verification-status) below):
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel
  ```

<details>
<summary>If the repository link is not recognized, download a .zip and import it locally</summary>

- **macOS (Apple Silicon) & Windows (x64 / ARM64)**:
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip
  ```
- **Linux (x64) & macOS (Intel)**:
  ```text
  https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip
  ```

> **Note**: Pasting the **repository link** or importing a downloaded `.zip` locally lets YesPlayMusic track that repository for automatic updates. Avoid pasting a direct `.zip` webpage URL into the installer, which disables update checks.

</details>

Once installed, open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings → Updates**, turn on **Update Automatically**, and click **Save** (you can save this alongside local-program permission below). Releases that do not request new permissions update silently from the installed repository. Version 0.3.0 adds `generativelanguage.googleapis.com` for optional Gemini translation, so an upgrade from an older version may ask you to approve that network permission once. Later releases without permission changes can update silently. If you accidentally install the other platform’s package, a first-use dialog gives you the right repository link; replacing across repositories resets plugin settings and signs you out, so re-enable local programs and sign in once after switching.

### 2. Enable local programs, save, then sign in

> [!IMPORTANT]
> **Both AAC and lossless playback rely on the bundled local helper.** Before your first sign-in, open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**, turn on **Run local programs**, and click **Save** (without this permission saved, you can browse but cannot play audio).

After saving permission, either reopen Plugin Settings and click **Sign In**, or click your sidebar avatar, switch to **Apple Music (jdxb)**, and click **Sign In** with your Apple ID (plus two-step verification if prompted):
- After sign-in, the app-managed login window checks account connectivity and your active audio tier (for example `ALAC 96kHz/24bit ✓`, using a probe track matched to your storefront) and closes automatically.
- If a trimmed Windows install lacks WebView2 or a Linux system lacks WebKitGTK, sign-in falls back to your default system browser for lossless auth. If YesPlayMusic still looks signed out afterward, click **Sign In** once more to sync the session.
- **Linux dependencies**: YesPlayMusic for Linux needs `libmpv2` (or `libmpv1` on older distros) and `GTK 4.14+` for playback, plus WebKitGTK (`libwebkitgtk-6.0-4` on Ubuntu 24.04+ or `libwebkit2gtk-4.1-0` on older distros) for the in-app sign-in window; without WebKitGTK, sign-in uses the system browser fallback.
- If your account uses passkeys and cannot sign in with a password, paste the `media-user-token` cookie from `music.apple.com` into Plugin Settings and click **Test Connection** as a fallback (AAC only, no online lossless).

### 3. Turn on bilingual lyrics and pick your Library view

**The music source plays audio; the lyrics source supplies lyrics.** To enable bilingual lyrics, set two options in YesPlayMusic under **Settings → General**:

| Setting | Choose | Why |
| --- | --- | --- |
| **Lyrics source** | **Apple Music (jdxb)** | Activates this plugin’s lyrics and translations (works for other music sources too) |
| **Display content** | **Original + translation** | Displays both lines together; Original-only hides translations |

Two helpful defaults worth knowing in Plugin Settings:
- **Japanese track title restoration**: switch to **Japan title** if you use a non-Japan storefront and want original Japanese song and album titles.
- **Library content**: Apple Music’s library inherits iTunes’s older model of separating “in library” from “favorited,” which often feels unfamiliar if you are used to Spotify, NetEase, or QQ Music. Library therefore defaults to **My favorites**, opening straight to your favorite songs, favorite albums, and followed artists. If you prefer Apple’s full library workflow, switch to **Full library** in Plugin Settings anytime. Switching only changes the view and never modifies your Apple Music account; song and album hearts always favorite or unfavorite in either view.
- The Songs and Albums cards on your profile follow the same view. Song favorite changes and artist follow changes show a short auto-dismissing confirmation. Album and playlist confirmations continue to come from the host.

> For local ALAC folders, searching your own library with `lib:keyword`, track right-click actions, and step-by-step troubleshooting, see the [User Guide](USER-GUIDE.en.md).

---

## Platform Support and Verification Status

| Platform | Repository | Online Lossless / Hi-Res | Local ALAC | Lyrics Translation | Verification Status |
| --- | --- | :---: | :---: | --- | --- |
| **Mac (Apple Silicon)** | Primary | Up to 24-bit/192kHz | Supported | Community + macOS on-device/web + optional AI | **Hardware-verified** (end-to-end on YesPlayMusic 3.2.0) |
| **Windows (ARM64)** | Primary | Up to 24-bit/192kHz | Supported | Community + web + optional AI | **Hardware-verified** (tested on Win11 ARM64 with native ARM64 & x64 hosts) |
| **Windows (x64)** | Primary | Up to 24-bit/192kHz | Supported | Community + web + optional AI | **Partially verified** (x64 host tested on Win11 ARM64; standalone x86_64 PC not yet tested) |
| **Mac (Intel / x64)** | Linux & Intel Mac repo | Up to 24-bit/192kHz | Supported | Community + macOS on-device/web + optional AI | **Not yet tested on physical Intel Mac** (x86_64 binaries smoke-tested via Rosetta 2 + offline suites; feedback welcome) |
| **Linux (x64 / amd64)** | Linux & Intel Mac repo | Up to 24-bit/192kHz | Supported | Community + web + optional AI | **Not yet tested on a real Linux desktop host** (x86_64 binaries smoke-tested in a Linux container incl. anti-orphan cleanup + offline suites; feedback welcome) |
| **Linux (ARM64)** | — | Playback unsupported | Unsupported | Browse / lyrics only | **Unsupported** (no ARM64 helper binary yet) |
| **iOS / Android** | — | Unsupported | Unsupported | Unsupported | **Unsupported** (desktop only) |

- **Three tiers & quiet fallback**: defaults to **Hi-Res Lossless (up to 192kHz)** and drops to Lossless or AAC only for tracks without a Hi-Res master, leaving later songs in the queue unaffected. Switch to **High Quality (AAC)** anytime to save bandwidth. If a prefetched track further down the queue falls back to AAC, the toast waits until that track actually starts playing instead of interrupting your current song.
- **Check your quality anytime**: click **Test Connection** in Plugin Settings for a one-second silent check matched to your storefront.
- **Out of scope**: besides Linux ARM64 playback and mobile clients, live radio streams, music videos, Spatial Audio (Dolby Atmos), and Apple Music social features are not supported within the desktop host contract.

---

## Lyrics and AI Translation

### How lyrics and translations work

1. **Official timing first**: prefers Apple Music’s official word-by-word or line-synced lyrics for accurate timing.
2. **Existing human translations next**: when Apple has no translation, looks up ready-made community translations (primarily Chinese, converted between Simplified and Traditional automatically) and aligns them to the timeline.
3. **Free automatic translation as fallback**: for rarer tracks or non-Chinese target languages, falls back to Microsoft, Google, or MyMemory translation (plus macOS 15+ on-device translation on Mac), with no API key needed.
4. **One-click source rotation**: if a track’s community lyrics or translation looks wrong, right-click **Refresh lyrics** and replay it after switching tracks; the plugin moves the previous platform down and tries another one, without letting pause/resume or background prefetch spend that preference early.

### Optional: Use AI for more natural translations

When no existing community translation is available and standard machine translation feels stiff, pick an **AI translation model** in Plugin Settings (enter only the key for the provider you pick). The plugin passes the song title, artist, album, and source language along as context so the model catches tone and references; if any lines time out or come back empty, free machine translation fills in the gaps so the song stays complete.

| Model | Key field | Cost |
| --- | --- | --- |
| **DeepSeek Flash** | DeepSeek API Key ([Get API key](https://platform.deepseek.com/api_keys)) | Very low (~CNY 0.12–0.24 per 100 songs that invoke AI) |
| **GPT-5.4 mini** | OpenAI API Key ([Get API key](https://platform.openai.com/api-keys)) | Pay-as-you-go |
| **Gemini 3.6 Flash** | Google Gemini API Key ([Get API key](https://aistudio.google.com/api-keys)) | Pay-as-you-go, with a free tier subject to Google account limits |

> [!TIP]
> **☑ Disable AI translation during lyrics prefetch** is on by default. AI only runs for the song you are actively listening to when no community translation exists, so queued tracks never spend tokens behind your back.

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

1. Name each `.m4a` file after its Apple Music song ID (e.g. `123456.m4a`; once a folder is configured, the track right-click menu adds **Copy ALAC filename**).
2. Paste the folder path into **Local ALAC folder** in Plugin Settings (quotes from Windows “Copy as path” are stripped automatically).
3. Keep **Playback quality** on Lossless or Hi-Res; unmatched songs fall back to streaming automatically.

</details>

<details>
<summary>Supported 17 interface languages &amp; 18 translation targets</summary>

- **Interface languages (follows YesPlayMusic)**: 简体中文, 繁體中文, English, 日本語, 한국어, Français, Deutsch, Español, Русский, Português, Bahasa Indonesia, Italiano, Türkçe, Tiếng Việt, ไทย, Polski, Nederlands.
- **Translation target languages**: Auto (default), plus 18 specific languages: Simplified Chinese, Traditional Chinese, English, 日本語, 한국어, Español, Français, Deutsch, Português, Italiano, Русский, العربية, Tiếng Việt, ไทย, Bahasa Indonesia, Nederlands, Polski, Türkçe (non-Chinese targets primarily use machine translation or AI).

</details>

---

## Troubleshooting

| Issue | What to check first |
| --- | --- |
| Search works, but songs won’t play | Confirm **Run local programs** is enabled and **Saved**, then sign in again; on Windows, check if Defender or antivirus blocked `.exe` files in the plugin folder; on Linux, verify `libmpv2` and `GTK 4.14+` are installed on x86_64 |
| Lossless won’t play or falls back to AAC | ① Confirm you installed from the repository matching your OS (Linux x64 / Intel Mac require the dedicated repo); ② Sign in **after** saving **Run local programs**; ③ Click **Test Connection** to see the reason; if Apple reports `3058`, check computer authorizations (up to 5 computers) and associated devices in Apple Music |
| Only original lyrics show up | Open YesPlayMusic **Settings → General** and check **Lyrics source = Apple Music (jdxb)** and **Display content = Original + translation**; on Windows/Linux, do not pick **Local only (macOS 15+)** |
| Lyrics show “No lyrics available” or “Lyrics temporarily unavailable” | “No lyrics available” means every source finished without a usable lyric resource. “Lyrics temporarily unavailable” means a request timed out or the network failed. The current track gets a throttled notice, background prefetch stays quiet, and the failed result is rejected so a temporary outage is not stored as a long-lived lyric result. |
| Added an AI key, but AI isn’t used | That song already has a ready-made community translation, so the plugin saved your tokens; try a track without an existing translation |
| Newly added albums don’t appear in Library | Library defaults to **My favorites**; switch **Library content** to **Full library** in Plugin Settings to see every library item |
| Windows says a file is in use while updating/uninstalling | Switch to another music source or restart YesPlayMusic and try again |

For deeper troubleshooting and known host boundaries (such as unlit hearts on the Library songs page in YesPlayMusic 3.2.0), see the [User Guide](USER-GUIDE.en.md#troubleshoot-by-symptom).

---

## Privacy

- **Lyrics & translation**: Multi-source lookup and online translation send track names or lyric text to the selected services; when AI translation is enabled, the song title, artist, album, and source language are sent along as context. To avoid third-party requests, set **Lyrics matching mode** to **Official only** and turn off auto-translation.
- **Listening history & keys**: Listening history sync is on by default for qualified tracks played from this source and can be turned off in Plugin Settings. AI API keys remain in your local plugin settings and are sent only to the provider you select.
- **Anonymous usage count**: During active use (browsing, search, lyrics, or playback), the plugin sends an anonymous ping at most once per day per version (upgrading or switching repositories may send one extra ping that day). Each ping contains only a random installation ID, plugin version, operating system, and installation repository (`primary` or `linux-macintel`), with no account info, tokens, playlists, tracks, or lyrics, and the server does not log IP addresses.
- **Local diagnostic log**: The plugin keeps a scrubbed log at `files/feedback-log.txt` inside its plugin data directory (version, OS, non-sensitive settings, and sanitized error codes only; no accounts, tokens, API keys, or local paths). It stays on your device and is never uploaded automatically.

---

<div align="center">

<p>If this plugin helps your listening setup, consider giving it a <strong>Star</strong> to support the project and follow updates.</p>

<p>
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases/download/v0.3.0/jdxb.apple-music-0.3.0.zip"><strong>Download v0.3.0 (Primary)</strong></a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel/releases/download/v0.3.0/jdxb.apple-music-0.3.0-linux-macintel.zip"><strong>Download v0.3.0 (Linux / Intel Mac)</strong></a> ·
  <a href="USER-GUIDE.en.md">User Guide</a> ·
  <a href="RELEASE-NOTES-0.3.0.en.md">v0.3.0 Release Notes</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/releases">Releases</a> ·
  <a href="https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues">Issues</a> ·
  <a href="LICENSE">AGPL-3.0</a> ·
  <a href="THIRD_PARTY_NOTICES.md">Third-Party Notices</a>
</p>

<sub>Independent third-party plugin, unaffiliated with Apple or YesPlayMusic. Built on open-source work from <a href="https://github.com/Seeridia/ypm-plugin-apple-music/tree/52f53bfb2994ea98f9c3d0c0fa1d6429a91ff94e">Seeridia</a>, <a href="https://github.com/LYJW131/mygo-music-apple-music/tree/b5e4f25f21fba4ff1c93ec9c5df0e2f8d5d3f7ac">MyGo Apple Music</a>, <a href="https://github.com/Yudaotor/lyrimuse">Lyrimuse</a>, <a href="https://github.com/BYVoid/OpenCC">OpenCC</a> and <a href="https://github.com/AMDL-Web/apple-music-downloader">amdl</a>.</sub>

</div>
