// Apply the same transport-only change to the pinned bundle and the baseline comparison.
const edits = [
  [
    "async function mediaOf(playlistURL) {\n  const response = await fetch(playlistURL, {\n    headers: { \"User-Agent\": UA },\n    signal: AbortSignal.timeout(15e3)\n  });\n  if (!response.ok) throw new Error(`${t(\"Apple Music request failed.\")} (HTTP ${response.status})`);\n  const text = await response.text();\n",
    "async function mediaOf(playlistURL, readPlaylist) {\n  const text = await readPlaylist(playlistURL, { headers: { \"User-Agent\": UA } });\n"
  ],
  [
    "resolveAAC(id, request, checkAccount, previous)",
    "resolveAAC(id, request, checkAccount, previous, readPlaylist)"
  ],
  [
    "await mediaOf(playlist);",
    "await mediaOf(playlist, readPlaylist);"
  ]
];

export function withPlaylistTransport(source) {
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw new Error("Unexpected playlist transport in upstream bundle");
    source = source.replace(before, () => after);
  }
  return source;
}
