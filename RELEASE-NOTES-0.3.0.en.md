# Apple Music (jdxb) 0.3.0 Release Notes

Version 0.3.0 is a major release following 0.2.5. To add the user-selected Google Gemini provider, it intentionally adds only the `generativelanguage.googleapis.com` network permission relative to 0.2.5. It adds no process, IPC, or player permission. YesPlayMusic may ask existing users to approve this network permission once during the upgrade. Later releases without permission changes can still update silently. The release keeps dual-repository lossless distribution across all four desktop platforms and focuses on everyday smoothness: a cleaner favorites-first Library default, sharper and better-balanced Similar Songs recommendations, a live regional Discover feed and multi-year Replay, lyrics refresh that rotates to another platform without wasting your retry, context-aware AI translation, and fixes for permission pitfalls, long-track CDN stalls, and duplicate localized albums.

---

## Highlights

### Library, Favorites, and Artist Following

- **New “My favorites” Library default**: Apple Music’s library carries over iTunes’s separation between “in library” and “favorited,” which often feels awkward if you are used to Spotify, NetEase, or QQ Music. Library now defaults to **My favorites**, opening straight to your favorite songs, favorite albums, and followed artists to match the favorites-first layout of other streaming apps. If you prefer Apple’s traditional library workflow, switch **Library content** back to **Full library** in Plugin Settings anytime; switching only changes the view and never modifies your Apple Music account.
- **Profile counts match the selected view, with success feedback restored**: The Songs and Albums cards now follow **My favorites** or **Full library**. Successful song favorite changes and artist follow changes show an auto-dismissing confirmation, while albums and playlists keep the host’s built-in confirmation.
- **Consistent heart behavior without full-page reloads**: In both Library views, song and album hearts only favorite or unfavorite (unfavoriting will not silently delete a track from your library). Optional favorite-playlist sync failures no longer overwrite a successful favorite status, and heart actions no longer force the whole page to flash and reload.
- **Two-way Follow / Unfollow for artists**: Artist following now reads and writes using the same personal-rating flow as the Apple Music web player, syncing cleanly back to your account without bouncing back to “unfollowed” or reloading the artist page.
- **Library album fallbacks and consistent artist names**: When a library album has missing or unplayable track links, the plugin falls back to its linked catalog album so tracks still load and play; catalog artist names are preferred so an album card does not show an English name while the artist page shows a localized one.

### Home, Discover, Radio, Charts, and Similar Songs

- **Better-matched, more diverse Similar Songs**: Now Playing → **Similar** now draws first from Apple’s song recommendations (via the song-station endpoint) and fills gaps from public seed-artist top tracks, similar artists, and neighboring album tracks when signed out or when few candidates return. Seed tracks, duplicate recordings, and unplayable items are filtered out, and artists/albums are balanced so one release does not dominate. Similar-song caches stay separate from audio caches so refreshing recommendations never evicts cached audio.
- **Live regional Discover feed & 28 curated channels**: Discover’s Featured tab now pulls Apple’s live editorial feed for your storefront, language, and season while filtering duplicate charts, video-only shelves, and Spatial Audio. **More Categories** groups 28 official curated channels under Moods, Decades, Regions, and Genres.
- **Multi-year Replay**: Switch between earlier years and **All-Time** right at the top of Replay to revisit past top songs, top artists, and official Replay playlists without having saved those playlists manually beforehand.
- **Expanded Radio categories & cleaner Charts**: Radio keeps Apple’s native categories and fills out regional editorial stations under **More Categories** (expanding the China storefront directory to 17 categories and 88 distinct on-demand stations). Annual top-song charts moved above **More Global Top 100** in Charts so they do not appear twice, and Charts now keeps regional Top 100 playlists beyond the top four cards.
- **Refreshed Home layout & safe cross-language album deduplication**: Home now opens with **Your Station**, a three-cover Recommended Mix, and a single row of three station cards, hiding duplicate Top Playlists when personalized shelves are present. Because Apple’s Recently Added feed can return both an English and a localized card for the same album without catalog links, the plugin checks catalog ID, UPC, release date, and track count in one background batch and merges only proven duplicates, keeping standard, deluxe, and remastered releases separate.
- **Faster parallel loading on Home and Artist pages**: Home sections load in parallel and warm up hero previews earlier, while Artist album and single lists paginate concurrently to cut serial waiting.

### Sign-In, Permissions, and Lossless Playback

- **Pre-sign-in permission reminder**: Both AAC and lossless playback rely on the local helper. Signing in before saving **Run local programs** used to drop users quietly into web sign-in, requiring a sign-out later; the plugin now reminds you to enable and save the permission before signing in.
- **Native ReplayGain tags inside decrypted streams**: YesPlayMusic 3.2.0 relies on standard ReplayGain tags inside audio streams when **Volume Normalization** is on. The playback helper now writes Apple’s track and album loudness values into standard iTunes ReplayGain tags inside decrypted ALAC and AAC containers so volume stays even across tracks.
- **Fast CDN retries for long live tracks**: Long concert tracks split into many segments used to time out and drop to AAC whenever a single Apple CDN connection stalled. Stalled header requests now time out faster and retry on a fresh connection with higher segment-scan concurrency, and **Refresh audio source** cleanly clears the track’s cached stream plan.
- **Quiet background prefetch fallbacks**: YesPlayMusic prefetches upcoming tracks in the background. When a prefetched track falls back to AAC, the toast waits until that track actually begins playing instead of interrupting your current song, and deduplicates repeat notices per track.
- **Cross-storefront equivalents & clearer error messages**: Playlist or linked tracks unavailable or quality-rejected in their original storefront now try an equivalent track in your account storefront first. Account, storefront, subscription, clock, and device-limit (`3058`, `3006`, `3062`, `5113`) messages use consistent categories, and clear local-program denials point straight to setup instructions instead of blindly retrying AAC.
- **Filter video-only concert albums**: Apple places video-only concert collections inside artist live albums with zero playable audio tracks; the plugin now filters them out by audio traits so you do not open blank albums.

### Lyrics, AI Translation, and Japanese Title Restoration

- **Refresh lyrics rotates to another platform cleanly**: Choosing **Refresh lyrics** records the last external lyrics/translation platform and demotes it the next time you play that song. Pausing and resuming, playing other tracks first, or background prefetch will not consume that preference early. Refreshed results live in a protected cache so older normal requests cannot overwrite them, and the first lyrics load after a track switch checks the live playback snapshot to avoid host callback races.
- **Lyrics failures no longer leave a blank area**: when every source finishes without a usable lyric resource, the player shows “No lyrics available”. Network interruptions, timeouts, and lyric-metadata failures show a throttled “Lyrics temporarily unavailable” notice for the current track. Background prefetch stays quiet, and the failed result is rejected instead of being stored as a long-lived lyric result.
- **Context-aware AI lyrics translation**: Rewrote the AI translation prompt with pop-lyric style examples for all 18 target languages and added song title, artist, album, and source language as context so translations match tone and references without inventing details. AI caches automatically bump version to retire old-prompt entries, and the per-track AI window is widened slightly to 3 seconds. **Disable AI translation during lyrics prefetch** stays on by default so queued tracks never spend tokens unexpectedly.
- **Updated AI providers and long-lyric fanout**: The shipped choices are now DeepSeek Flash, GPT-5.4 mini, and Gemini 3.6 Flash. GLM-4 / SiliconFlow is removed. Pending lines use 1, 2, 3, 4, or 5 parallel branches at 1–18, 19–44, 45–63, 64–96, and 97+ lines. The five-branch tier has no total line-count cap, and failed branches still fall back to the existing machine translation.
- **Full-app Japanese title restoration & single/EP fixes**: Original Japanese titles now cover Home, Discover, Charts, Search, Replay, playlists, artist pages, albums, Library, and Song Details via ISRC, UPC, and catalog-track verification. Duplicate lookups across Home shelves merge automatically, long playlists and artist pages time out far less often, UPC leading-zero differences are handled cleanly, and legacy title caches clear automatically so singles and EPs no longer reuse stale album names.

### Distribution, Compatibility, and Privacy

- **Per-install platform compatibility prompt**: Installing the wrong platform repository shows one compatibility dialog with the matching repository URL; matching packages stay silent. Dismissing the dialog persists across pages, accounts, restarts, and updates from the same repository, resetting only on uninstall or repository switch.
- **Transparent privacy update**: Alongside the random installation ID, plugin version, and OS, anonymous daily activity pings now include the installation repository (`primary` or `linux-macintel`) to distinguish dual-repo usage (upgrading or switching repositories may trigger one extra ping that day). No account details, tokens, playlists, tracks, or lyrics are sent, and the server does not log IP addresses. Local diagnostic logs (`files/feedback-log.txt`) remain strictly on-device and scrubbed.

---

## Upgrade Notes from 0.2.5

1. **The first upgrade may ask for one network permission**: 0.3.0 adds `generativelanguage.googleapis.com` for Gemini. YesPlayMusic may ask for approval when upgrading from 0.2.5. After approval, both repositories keep their own update tracks, and later releases without permission changes can update silently.
2. **Library now defaults to “My favorites”**: If albums or songs you added without favoriting are not listed right away, switch **Library content** to **Full library** in Plugin Settings. Your Apple Music library is untouched.
3. **Switching repositories resets settings**: If you previously ran the primary package on Linux x64 or Intel Mac and switch to the dedicated repository, plugin settings and sign-in state reset; re-enable **Run local programs**, click **Save**, and sign in again.
4. **Known host UI boundary**: In some entry paths, YesPlayMusic 3.2.0’s Library songs page does not call `Likes.Check`, so a track from Favorite Songs may show an unlit heart icon. Track data and favorite actions still follow Apple Music state, and this plugin does not patch YesPlayMusic.
5. **Unchanged exclusions**: Linux ARM64 playback, mobile clients, live radio streams, music videos, Spatial Audio (Dolby Atmos), and social features remain outside the supported scope.

---

## Verification Scope

This release passed automated Node regression suites, export and playback checks, isolated YesPlayMusic 3.2.0 host loading, dual-ZIP integrity, an audit allowing only the intentional Gemini network permission, and build-provenance verification, along with live end-to-end testing on **macOS Apple Silicon** and **Windows ARM64** (including the x64 host under emulation). Independent **Windows x64 PCs**, **real Linux x64 desktops** (container binary and anti-orphan smoke tests passed), **physical Intel Macs** (Rosetta 2 startup smoke tests passed), and cross-storefront real accounts still welcome hardware reports in [GitHub Issues](https://github.com/jdxbb/ypm-plugin-apple-music-jdxb/issues).

See the [User Guide](USER-GUIDE.en.md) for setup and troubleshooting, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for open-source attributions and licenses.
