# Apple Music (jdxb) User Guide

This guide follows the order you actually use the plugin. Jump straight to the section you need for setup, audio quality, bilingual lyrics, Library views, or troubleshooting.

## Quick Navigation

| Section | What It Covers |
|---|---|
| [Install and first sign-in](#install-and-first-sign-in) | Picking the right repository, saving local-program permission, signing in, and manual token fallback |
| [Playback quality, Volume Normalization, and local ALAC](#playback-quality-volume-normalization-and-local-alac) | Choosing a quality tier, single-track fallback, ReplayGain tags, and playing local ALAC files |
| [Lyrics, bilingual translation, and Japanese titles](#lyrics-bilingual-translation-and-japanese-titles) | Matching order, on-demand AI translation, refreshing to another source, and restoring original Japanese titles |
| [Organizing your Library and favorites](#organizing-your-library-and-favorites) | Why Library defaults to My favorites, switching to Full library, and heart button behavior |
| [Home, Discover, Similar Songs, and handy shortcuts](#home-discover-similar-songs-and-handy-shortcuts) | Regional Discover feed, multi-year Replay, Similar Songs, `lib:` search, and track menu actions |
| [Auto-update and switching repositories](#auto-update-and-switching-repositories) | How dual-repo updates stay isolated, wrong-package alerts, and what resets when you switch |
| [Troubleshoot by symptom](#troubleshoot-by-symptom) | Separating permission, platform, Apple account, and host UI issues |
| [Support boundaries and privacy](#support-boundaries-and-privacy) | Supported platforms, out-of-scope features, and what leaves your device |

---

## Before You Start

- [YesPlayMusic for desktop](https://github.com/qier222/YesPlayMusic/blob/main/README.md) 3.2.0 or later
- An Apple Music account with an active subscription
- The installation repository matching your computer’s OS and CPU architecture

---

## Install and First Sign-In

### Pick the right repository

YesPlayMusic limits plugin ZIP packages to 50 MiB, and its auto-updater always pulls the first `.zip` from a repository’s latest Release without checking OS. Splitting releases across two GitHub repositories lets all four desktop platforms ship a bundled lossless engine while keeping automatic updates locked to the right build:

| Platform & Architecture | Repository |
|---|---|
| macOS (Apple Silicon / M1–M4) | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb` ([Primary repo](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb)) |
| Windows (x64 / ARM64) | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb` ([Primary repo](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb)) |
| Linux (x64 / amd64) | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel` ([Linux / Intel Mac repo](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel)) |
| macOS (Intel / x64) | `https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel` ([Linux / Intel Mac repo](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel)) |

In YesPlayMusic, go to **Settings → Plugins → Install Plugin → Install from Link** and paste the matching repository URL. You can also download the `.zip` from that repository’s Releases and import it locally. Avoid pasting a direct `.zip` webpage URL into the installer, which stops YesPlayMusic from checking for updates. After installing, open **Plugin Settings → Updates**, enable **Update Automatically**, and click **Save** (you can save this together with local-program permission below).

### Save permission before your first sign-in

1. Open **Settings → Plugins → Apple Music (jdxb) → Plugin Settings**.
2. Enable **Run local programs**.
3. Click **Save**.
4. Close and reopen Plugin Settings (or switch to Apple Music from the sidebar avatar).
5. Click **Sign In** and finish Apple ID sign-in plus two-step verification.

**Why save before signing in?** Both AAC and lossless playback run through the bundled local helper, and YesPlayMusic only grants the permission after you click **Save**. Without it saved, you can browse your catalog and library but cannot play audio; once you save the permission, sign out and sign in again to enable playback.

After sign-in succeeds, the app-managed window checks account connectivity and tests your selected audio tier with a storefront-matched probe track (such as `ALAC 96kHz/24bit ✓`), then closes automatically.

**Browser fallback**: On trimmed Windows builds without WebView2 or Linux systems without WebKitGTK, sign-in opens in your default system browser instead. If YesPlayMusic still shows signed out afterward, click **Sign In** once more to sync the session.

### Fallback: Manual Media User Token

If your Apple ID uses passkeys and cannot finish password sign-in, sign in at `music.apple.com` in your browser, paste the `media-user-token` cookie value into **Media User Token** in Plugin Settings, and click **Test Connection** (or **Save**).

Manual tokens connect your account and play AAC only; they do not unlock online lossless. To switch back to lossless sign-in later, sign out, clear this field, click **Save**, and click **Sign In** again.

---

## Playback Quality, Volume Normalization, and Local ALAC

### Three quality tiers and per-track fallback

Switch **Playback quality** anytime in Plugin Settings:

| Setting | Best for | Stream |
|---|---|---|
| **Hi-Res Lossless (up to 192kHz)** (default) | Getting the highest available master automatically | Up to 24-bit / 192kHz ALAC |
| **Lossless (up to 48kHz)** | CD-grade lossless with moderate bandwidth | Up to 24-bit / 48kHz ALAC |
| **High Quality (AAC)** | Metered connections or minimal bandwidth | 256kbps AAC |

Not every recording has a Hi-Res master, and some playlist items belong to a different storefront than your account:
- When a track is unavailable or rejected in its original storefront, the plugin looks up an equivalent track in your account storefront first so playback stays lossless whenever possible;
- If no lossless master exists for a track, only that track falls back to an allowed tier, while later tracks in the queue still try lossless;
- YesPlayMusic prefetches upcoming tracks in the background; if a prefetched track falls back to AAC, the toast waits until that track actually starts playing instead of interrupting what you are listening to now.

Long live tracks split into many segments used to time out and drop to AAC whenever a single Apple CDN connection stalled. The helper now times out stalled connections faster and retries on a fresh connection to avoid unnecessary AAC fallbacks.

Click **Test Connection** in Plugin Settings anytime for a one-second silent check matched to your storefront.

### Volume Normalization (ReplayGain)

When you turn on YesPlayMusic’s **Volume Normalization**, the underlying player reads standard ReplayGain tags embedded inside the audio stream. While decrypting online ALAC and AAC streams, the helper writes Apple’s track and album loudness values directly into standard iTunes ReplayGain tags inside the container, keeping volume steady across albums and eras.

### Playing local ALAC files first

If you keep local lossless `.m4a` files on disk, the plugin can play them before fetching online streams:

1. Enter the absolute folder path in **Local ALAC folder** (on Windows, pasting from “Copy as path” works directly, with surrounding quotes stripped automatically).
2. Name each `.m4a` file with its Apple Music song ID, such as `123456.m4a`. Once a folder is configured, the track right-click menu adds **Copy ALAC filename** so you do not have to look up IDs by hand.
3. Keep **Playback quality** on **Lossless** or **Hi-Res Lossless**.
4. Whenever no local file matches, playback falls back to streaming automatically.

---

## Lyrics, Bilingual Translation, and Japanese Titles

### Enable Apple Music (jdxb) lyrics

**The music source plays audio; the lyrics source supplies lyrics.** Set two options under YesPlayMusic **Settings → General**:

| Setting | Choose | Why |
|---|---|---|
| **Lyrics source** | **Apple Music (jdxb)** | Activates this plugin’s lyrics and translations (works for other music sources too) |
| **Display content** | **Original + translation** | Shows original and translated lines together; Original-only hides translations |

Many foreign-language tracks on Apple Music have no built-in translation. The plugin resolves lyrics and translations in this order:

1. **Apple Music official word-timed or line lyrics**: kept first for the most accurate sync.
2. **Existing community translations**: when no official translation exists, searches NetEase, QQ Music, Kugou, Soda, Kuwo, Migu, and other sources and aligns ready-made translations to the timeline; **Chinese script conversion** (OpenCC) can normalize Simplified/Traditional characters if needed.
3. **Free automatic translation**: only when no ready-made translation exists (for rarer tracks or non-Chinese targets) does automatic translation run. On macOS 15+, Apple on-device translation runs first; Windows, Linux, and missing language packs fall back to free Microsoft, Google, or MyMemory translation.
4. **Optional AI translation**: steps in ahead of free machine translation when you configure a model.

All three free layers work without any API key. The first lyric line shows the active source by default (such as `Lyrics: Apple Music · Translation: NetEase Cloud Music`), which you can hide via **Lyrics source label**.

### Optional: Set up AI translation

Under **AI translation model**, choose **DeepSeek Flash (paid)**, **GPT-5.4 mini (paid)**, or **Gemini 3.6 Flash (paid)** and enter only the API key from that provider’s official API keys page ([DeepSeek](https://platform.deepseek.com/api_keys), [OpenAI](https://platform.openai.com/api-keys), or [Google AI Studio](https://aistudio.google.com/api-keys)). Make sure **Auto-translate fallback** is set to **Local + Web** or **Web only**.

How the plugin keeps AI translations helpful and inexpensive:
- **Song context included**: each AI request sends the lyric lines along with the song title, artist, album, and source language so the model understands references and tone while translating only the lyrics themselves.
- **Machine translation fills gaps**: if a batch times out or a provider declines lines, free machine translation fills in the missing lines so the song stays complete.
- **Long lyrics use staircase fanout**: up to 18 pending lines use one request, 19–44 use two, 45–63 use three, 64–96 use four, and 97 or more use five. The five-branch tier has no total line-count cap, and all branches share one deadline.
- **Disable AI translation during lyrics prefetch is on by default**: AI waits until you actually play a track that has no ready-made translation, so queued tracks never spend tokens unexpectedly. Original lyrics, community translations, and free machine translation still prefetch normally. Unchecking this option allows AI during prefetch and can incur extra usage.

### Refresh lyrics to try another source

If a track’s third-party lyrics timing or translation feels off, choose **Refresh lyrics** from the track right-click menu (or Now Playing track menu).

The plugin remembers the external platform used on that track and moves it to the back the next time you play that song:
- If the track is **currently playing**, switch to another song and come back to replay it (YesPlayMusic does not hot-swap lyrics mid-track);
- If the track is **not playing**, play it directly to trigger the new source;
- Pausing and resuming, playing other songs first, or background prefetch will not spend your refresh preference early, and the refreshed result is stored in a protected cache so older normal requests cannot overwrite it.

### Restore original Japanese titles

Outside Apple Music Japan, many Japanese songs, singles, and albums appear in English or romaji (for example, `Your Name.` instead of *君の名は。*, or `Meidai - Single` instead of *命題 - Single*).

Set **Japanese track title restoration** to **Japan title** in Plugin Settings to restore original Japanese names across Home, Discover, Charts, Search, Replay, playlists, artist pages, albums, Library, and Song Details. The plugin verifies ISRC, UPC, and catalog track evidence before replacing any title, leaving Western releases untouched when evidence does not match. Duplicate lookups for the same song across Home shelves are merged automatically.

---

## Organizing Your Library and Favorites

Go to **Settings → Plugins → Apple Music (jdxb) → Plugin Settings → Library content** to choose between two views:

### My favorites (default)

Apple Music’s library inherits iTunes’s older separation between “added to library” and “favorited,” which often feels unfamiliar if you are coming from Spotify, NetEase, or QQ Music. The default view matches the favorites-first layout most streaming apps use:
- **Songs**: tracks from your Apple Music Favorite Songs playlist;
- **Albums**: albums in your library marked as favorites;
- **Artists**: artists you follow;
- **Playlists**: shown and editable as usual.

### Full library

Keeps Apple Music’s traditional full-catalog view, showing every song, album, and artist saved in your library. Use it if you prefer the iTunes-style workflow or want to find albums you added without favoriting.

**Two guarantees**:
- Switching views changes what is shown and **never** edits or removes anything in your Apple Music account;
- In either view, song and album hearts only favorite or unfavorite. Unfavoriting will not silently delete a song from your library, and favoriting or following an artist will not force the whole page to flash and reload.

The Songs and Albums counts on your profile follow the selected view. My favorites counts favorited songs and albums, while Full library counts all library items. Successful song favorite changes and artist follow changes show a short auto-dismissing confirmation. Albums and playlists keep the host’s built-in confirmation.

---

## Home, Discover, Similar Songs, and Handy Shortcuts

### Home, Discover, and Multi-Year Replay

- **Home**: opens with **Your Station** and a three-cover Recommended Mix, followed by personalized mixes, Recently Played, and Recently Added. Because Apple’s Recently Added feed sometimes returns both an English and a localized entry for the same album without catalog links, the plugin checks catalog ID, UPC, release date, and track count in the background and merges entries only when they prove the same release, keeping standard, deluxe, and remastered editions separate.
- **Discover & Radio**: the Featured tab pulls Apple’s live editorial feed for your region, language, and season while filtering duplicate charts, video-only shelves, and Spatial Audio; **More Categories** organizes 28 official curated channels into Moods, Decades, Regions, and Genres. **Radio** keeps Apple’s native categories and fills out regional editorial stations under **More Categories**. Annual top-song charts sit above **More Global Top 100** in Charts.
- **Multi-Year Replay**: open Replay from **Explore** and switch between past years and **All-Time** right at the top to revisit your top songs, artists, and official Replay playlists without having added those playlists beforehand.
- **Artist pages**: follow or unfollow artists in sync with Apple Music, browse Top Songs plus albums, singles, live albums, and compilations, with video-only concert shells filtered out automatically.

### Similar Songs

Switch to **Similar** on the Now Playing screen to get recommendations drawn first from Apple’s related tracks (via the song-station endpoint). When you are signed out or few candidates return, public top tracks from the seed artist, similar artists, and neighboring album tracks fill the gap. The seed track, duplicate recordings, and unplayable items are filtered out, and artists/albums are spread out so one record does not dominate the list.

Similar-song caches stay separate from audio caches, so refreshing similar recommendations never clears downloaded or prefetched lossless audio.

### Two useful shortcuts

1. **Search your own Library or open Apple Music links from the search bar**:
   - Prefix a search with `lib:keyword`, `library:keyword`, or `资料库:keyword` to search directly inside your personal library.
   - Paste any `https://music.apple.com/...` song, album, artist, or playlist URL to jump straight to it using the link’s own storefront.
2. **Track right-click menu**:
   - **Refresh audio source**: clears the cached stream plan for a single track (handy after adding a local ALAC file or changing quality) before you replay it;
   - **Refresh lyrics**: rotates away from the last external lyrics or translation platform on next playback;
   - **Song details**: inspects composer, classical work and movement, ISRC, content rating, record label, copyright, and catalog format metadata (for reference only);
   - **Play Your Station / Play Song Station**: launches an endless station from your account or the current track;
   - **Copy Apple Music link / Open in Apple Music**: shares or opens the track in Apple’s app.

---

## Auto-Update and Switching Repositories

Turn on **Update Automatically** under **Plugin Settings → Updates** and click **Save** so YesPlayMusic tracks releases from whichever repository you installed. Future updates that do not add new permissions install silently without crossing platforms. Version 0.3.0 adds `generativelanguage.googleapis.com` for optional Gemini translation, so an upgrade from an older version may ask you to approve that network permission once. Later versions without permission changes can update silently.

If an Apple Silicon Mac or Windows PC runs the Linux / Intel Mac package, or a Linux x64 / Intel Mac runs the primary package, a one-time compatibility dialog gives you the right repository link:
- **Open GitHub page** opens the repository in your browser;
- To switch, paste the matching repository URL into **Settings → Plugins → Install Plugin → Install from Link** and confirm replacement;
- Switching repositories clears plugin settings and signs you out. Re-enable **Run local programs** and **Update Automatically**, click **Save**, sign in again, and restore your quality, lyrics, and Library preferences.

Once dismissed, the compatibility dialog stays dismissed across pages, accounts, restarts, and updates within the same repository; only uninstalling or switching repositories clears that record.

---

## Troubleshoot by Symptom

### Search works, but songs won’t play

1. Confirm **Run local programs** is enabled and **Saved** in Plugin Settings, then sign in again.
2. **Windows**: check whether Windows Defender or antivirus quarantined `amhelper.exe` or `amdl-windows-amd64.exe` inside the plugin directory.
3. **Linux x64**: make sure `libmpv2` (or `libmpv1` on older distros) and `GTK 4.14+` are installed and that the system is x86_64 (Linux ARM64 playback is unsupported).

### Lossless won’t play or falls back to AAC

1. Confirm you installed from the repository matching your OS (Linux x64 and Intel Mac require the dedicated repository for online lossless).
2. Confirm you signed in **after** saving **Run local programs**. If you used web sign-in earlier, sign out and sign in again.
3. Click **Test Connection** in Plugin Settings to see the specific reason:
   - `3058`: Apple reported a computer authorization or linked-device limit (up to 5 authorized computers). Open the official Apple Music desktop app to review authorizations and retry;
   - `3006` / `3062` / `5113`: verify your subscription, active devices, or sign in again;
   - Storefront or quality rejection: that single track may lack a lossless master in your storefront; test another known lossless track.

### A Library song does not show a lit heart

In some entry paths, the YesPlayMusic 3.2.0 Library songs page does not call the host’s `Likes.Check`, so a track from Favorite Songs may show an unlit heart icon even though the plugin data and favorite actions follow Apple Music accurately. This is a host 3.2.0 UI limitation, and the plugin does not patch YesPlayMusic.

### Lyrics show only the original text

1. Open YesPlayMusic **Settings → General** and check **Lyrics source = Apple Music (jdxb)** and **Display content = Original + translation**.
2. In Plugin Settings, make sure **Lyrics translation language** is not **Off**, and on Windows/Linux do not choose **Local only (macOS 15+)** for **Auto-translate fallback**.

### Lyrics show “No lyrics available” or “Lyrics temporarily unavailable”

“No lyrics available” means Apple Music and the community sources all finished their searches without finding a usable lyric resource. “Lyrics temporarily unavailable” means an Apple, third-party, or lyric-metadata request was interrupted, timed out, or failed temporarily. The current track gets a throttled notice, background prefetch stays quiet, and the failed result is rejected so you can retry without storing a temporary outage in the lyric cache.

### Added an AI key, but AI isn’t used

The plugin prefers ready-made community translations when available to save your tokens, invoking AI only when none exist for the track you are actively playing. Also confirm **Auto-translate fallback** is set to **Local + Web** or **Web only** rather than **Off** or **Local only (macOS 15+)**.

### Newly added library albums or songs are missing

Library defaults to **My favorites**, showing only favorited songs and albums plus followed artists. Switch **Library content** to **Full library** in Plugin Settings and click **Save** to view everything in your library.

### Windows says a file is in use during update or uninstall

The background playback helper may still be open. Switch to another music source or quit and restart YesPlayMusic before retrying.

### Report an issue

Open an issue in the [primary repository](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues) and include:
- YesPlayMusic version
- Plugin version and installation repository (primary or Linux / Intel Mac)
- Operating system and CPU architecture
- Selected playback quality and **Run local programs** status
- Error message, or the local scrubbed log `files/feedback-log.txt` from the plugin data directory

> [!CAUTION]
> Never post Apple IDs, passwords, cookies, `media-user-token`, AI API keys, signed stream URLs, or unredacted playback logs.

---

## Support Boundaries and Privacy

- **Supported desktop targets**: macOS Apple Silicon, macOS Intel, Windows x64 / ARM64, and Linux x64. Apple Silicon Mac and Windows ARM64 are hardware-verified end-to-end; Windows x64 was tested under ARM64 x64 emulation and awaits a standalone x86_64 PC test; Linux x64 and Intel Mac passed container / Rosetta 2 smoke tests and offline suites but await real desktop / physical hardware playback verification.
- **Not supported**: Linux ARM64 playback, iOS / Android mobile clients, live radio streams, music videos, Spatial Audio (Dolby Atmos), and social features.
- **Privacy**:
  - Multi-source lyrics and online translation send track names or lyric text to the selected services; AI translation also sends the song title, artist, album, and source language as context. Set **Lyrics matching mode** to **Official only** and disable auto-translation to prevent all third-party requests.
  - Listening history sync is on by default for qualified plays from this source and can be disabled in Plugin Settings. AI API keys stay in your local plugin settings file.
  - During active use, the plugin sends at most one anonymous activity ping per Beijing calendar day per version (upgrading or switching repositories may send one extra ping that day) containing only a random installation ID, plugin version, OS, and installation repository (`primary` or `linux-macintel`). No account info, tokens, playlists, songs, or lyrics are sent, and the server does not log IP addresses.
  - The diagnostic log `files/feedback-log.txt` stays strictly on your device and is never uploaded automatically.
