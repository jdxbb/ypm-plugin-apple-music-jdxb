// Multi-source lyrics scoring, consensus, and LCS cross-source translation borrowing.
// Ported from Yudaotor/lyrimuse (GPL-3.0):
// - match.go (usableValueAdd, bilingualTitleEqual, scoreLyricCandidate, contentConsensusPeers,
//   lyricTitleAccepted, lyricSourceArtistMatches, versionTagsRejected)
// - borrowtranslation.go (borrowedTranslation, borrowLineGroups, borrowGapGroups, applyBorrowedTranslations)
// - lyricstimeline.go (normTimelineText, timelineLCSAlignFunc)

import { toSimplified } from "./lyrics-han.mjs";
import {
  attachTranslationLRC,
  baseLang,
  cjkRatio,
  containsHan,
  extractLRCOffsetMs,
  formatLRCTime,
  inferLyricsSourceLang,
  isCreditLineWithSpeakers,
  isCreditOnlyLRC,
  isLeadingTitleHeaderLine,
  isNonTranslatableLyricLine,
  isRelaxedCreditLine,
  isTimedLRC,
  kanaRatio,
  lastLRCTimestampSecs,
  lineNeedsTranslation,
  lineTranslated,
  linesToLRC,
  lrcStampToMs,
  lrcTimestampRe,
  lyricSpeakerLabels,
  lyricSplitLabel,
  parseLRC,
  splitLyricLines,
  timedNonEmptyLRCLines,
} from "./lyrics-format.mjs";
import { sourceIsDemoted } from "./lyrics-preference.mjs";

const DURATION_FIT_TOLERANCE = 0.25;
const LYRIC_OVERSHOOT_TOLERANCE_SECS = 5;
const SOURCE_DURATION_MISMATCH_TOLERANCE = 0.12;
const WORD_TIMING_POINTS = 400;
const TRANSLATION_POINTS = 50;
const PARTIAL_TRANSLATION_POINTS = 15;
const NATIVE_APPLE_POINTS = 250;
const DURATION_MISMATCH_PENALTY = 500;
const SOURCE_DURATION_MISMATCH_PENALTY = 450;

const BORROW_MIN_SHARE = 0.6;
const BORROW_MIN_LINES = 4;
const BORROW_PARTIAL_MIN_SHARE = 0.15;
const BORROW_PARTIAL_MIN_LINES = 2;
const BORROW_STAMP_SLACK_MS = 20;
const BORROW_MAX_GROUP = 3;

const lrcTimestampCaptureRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const lrcOffsetTagRe = /^\s*\[offset:\s*[+-]?\d+\s*\]/im;

export function normLoose(value) {
  return toSimplified(String(value ?? ""))
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function stripParens(value) {
  return String(value ?? "")
    .replace(/\s*[\(\[（【][^)\]）】]*[\)\]）】]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const dashVersionTailRe = /\s+[-–—]\s+(?:feat\.?|ft\.?|live|acoustic|remix|remaster(?:ed)?|single|album|radio|edit|deluxe|bonus|instrumental|karaoke|ver\.?|version|demo|mix|explicit|clean|sped\s*up|slowed|现场|現場|演唱会|演唱會|伴奏|纯音乐|純音樂|翻唱|混音|不插电|不插電|重制|重製|录音室|錄音室).*$/iu;

export function stripDashVersionTail(value) {
  const s = String(value ?? "").trim();
  const stripped = s.replace(dashVersionTailRe, "").trim();
  return stripped || s;
}

const structuralTitlePrefixRe = /^(?:medley|interlude|intro|outro|overture|reprise|prologue|epilogue)\s*[:：\-]\s*/i;

export function stripStructuralTitlePrefix(value) {
  return String(value ?? "").replace(structuralTitlePrefixRe, "").trim();
}

function latinAliasPart(tail) {
  if (!tail) return false;
  let letters = 0;
  for (const ch of tail) {
    if (/\p{Script=Latin}/u.test(ch)) letters++;
    else return false;
  }
  return letters >= 2;
}

// Port of Lyrimuse match.go bilingualTitleEqual.
export function bilingualTitleEqual(a, b) {
  let short = String(a ?? "");
  let long = String(b ?? "");
  if (short.length > long.length) [short, long] = [long, short];
  if (!short || short.length === long.length || !containsHan(short)) return false;
  if (long.startsWith(short)) return latinAliasPart(long.slice(short.length));
  if (long.endsWith(short)) return latinAliasPart(long.slice(0, long.length - short.length));
  return false;
}

const APPLE_ANCHOR_MIN_SIM = 0.30;

// Version qualifier tags matching Lyrimuse match.go recordingVersionTags + clip/edit guard.
const versionTagPatterns = [
  ["live", /\b(?:live|concert|unplugged|in\s+concert|mtv\s+unplugged)\b|现场|現場|演唱会|演唱會|實況|实况/iu],
  ["instrumental", /\b(?:instrumental|karaoke|off\s*vocal|minus\s*one|backing\s*track)\b|\binst\b\.?|伴奏|纯音乐|純音樂|消音|卡拉ok|カラオケ|インスト|オルゴール/iu],
  ["cover", /\b(?:cover|tribute)\b|翻唱/iu],
  ["acoustic", /\bacoustic\b|不插电|不插電|木吉他版/iu],
  ["remix", /\b(?:remix|club\s*mix|dj\s*mix|mashup|megamix|extended\s*mix)\b|混音/iu],
  ["tempo", /\b(?:sped\s*up|slowed|nightcore|8d|reverb)\b|加速版|降调版/iu],
  ["demo", /\bdemo\b|小样|小樣/iu],
  ["dj", /\bdj\b|连播|連播|串烧|串燒|\bmixed\b/iu],
  ["clip", /\b(?:tv\s*size|anime\s*edit|short\s*ver(?:sion)?|game\s*size|anime\s*size|clip|preview|cut\s*ver)\b|片段|高潮版|剪辑版|铃声版/iu],
];

export function recordingVersionTags(title, album = "") {
  const joined = `${title ?? ""} ${album ?? ""}`;
  const tags = new Set();
  for (const [name, re] of versionTagPatterns) {
    if (re.test(joined)) tags.add(name);
  }
  return tags;
}

export function localIsInstrumentalVersion(title, album = "") {
  return recordingVersionTags(title, album).has("instrumental");
}

// Three-layer instrumental track detection aligned with Lyrimuse:
// 1. Apple catalog audioLocale === "zxx" (ISO 639-2 No linguistic content) unless Apple reports hasLyrics === true.
// 2. Explicit instrumental/karaoke/off-vocal title/album qualifiers (allowing Apple official check if hasLyrics === true).
export function isInstrumentalTrack(meta, { allowAppleOfficialLyrics = false } = {}) {
  if (!meta) return { instrumental: false, titleInstrumental: false, reason: "" };
  const locale = String(meta.audioLocale ?? "").trim().toLowerCase();
  const hasLyrics = meta.hasLyrics;
  if (locale === "zxx" && hasLyrics !== true) {
    return { instrumental: true, titleInstrumental: false, reason: "apple-zxx" };
  }
  const titleInst = localIsInstrumentalVersion(meta.title ?? "", meta.album ?? "");
  if (titleInst) {
    if (allowAppleOfficialLyrics && hasLyrics === true) {
      return { instrumental: false, titleInstrumental: true, reason: "title-instrumental-has-lyrics" };
    }
    return { instrumental: true, titleInstrumental: true, reason: "title-instrumental" };
  }
  return { instrumental: false, titleInstrumental: false, reason: "" };
}

export function versionTagsMismatch(localTitle, localAlbum, candTitle, candAlbum) {
  const localTags = recordingVersionTags(localTitle, localAlbum);
  const candTags = recordingVersionTags(candTitle, candAlbum);
  for (const tag of localTags) {
    if (!candTags.has(tag)) return true;
  }
  for (const tag of candTags) {
    if (!localTags.has(tag)) return true;
  }
  return false;
}

export function albumMatchScore(candAlbum, localAlbum) {
  const nc = normLoose(candAlbum);
  const nl = normLoose(localAlbum);
  if (!nc || !nl) return 0;
  if (nc === nl) return 30;
  const sc = normLoose(stripParens(candAlbum));
  const sl = normLoose(stripParens(localAlbum));
  if (sc && sl && sc === sl) return 24;
  if (bilingualTitleEqual(nc, nl) || (sc && sl && bilingualTitleEqual(sc, sl))) return 20;
  if (sc && sl && (sc.includes(sl) || sl.includes(sc))) return 12;
  return 0;
}

export function versionTagsRejected(localTitle, localAlbum, localDurationSecs, candTitle, candAlbum, candDurationSecs) {
  if (!versionTagsMismatch(localTitle, localAlbum, candTitle, candAlbum)) return false;
  // Port of Lyrimuse sameRecordingDespiteVersionTags: allow if exact same album + duration within 1%
  // (except instrumental / live / cover / tempo mismatches which stay strict).
  const localTags = recordingVersionTags(localTitle, localAlbum);
  const candTags = recordingVersionTags(candTitle, candAlbum);
  for (const strictTag of ["instrumental", "live", "cover", "tempo", "dj", "clip"]) {
    if (localTags.has(strictTag) !== candTags.has(strictTag)) return true;
  }
  if (localDurationSecs > 0 && candDurationSecs > 0) {
    const larger = Math.max(localDurationSecs, candDurationSecs);
    if (Math.abs(localDurationSecs - candDurationSecs) / larger <= 0.01 && albumMatchScore(candAlbum, localAlbum) >= 20) {
      return false;
    }
  }
  return true;
}

export function lyricTitleAccepted(candidateTitle, localTitle) {
  const nc = normLoose(candidateTitle);
  const nl = normLoose(localTitle);
  if (!nc || !nl) return false;
  if (nc === nl || bilingualTitleEqual(nc, nl)) return true;

  const sc = normLoose(stripParens(candidateTitle));
  const sl = normLoose(stripParens(localTitle));
  if (sc && sl && (sc === sl || bilingualTitleEqual(sc, sl))) return true;

  const dc = normLoose(stripParens(stripDashVersionTail(candidateTitle)));
  const dl = normLoose(stripParens(stripDashVersionTail(localTitle)));
  if (dc && dl && (dc === dl || bilingualTitleEqual(dc, dl))) return true;

  const fc = normLoose(stripStructuralTitlePrefix(stripParens(candidateTitle)));
  const fl = normLoose(stripStructuralTitlePrefix(stripParens(localTitle)));
  if (fc && fl && (fc === fl || bilingualTitleEqual(fc, fl))) return true;

  return false;
}

function splitArtistParts(value) {
  const list = Array.isArray(value) ? value : [value];
  const parts = [];
  for (const raw of list) {
    for (const piece of String(raw ?? "").split(/\s*(?:,|&|\/|、|;|feat\.?|ft\.?|×|✕|\+|with\s+)\s*/iu)) {
      const cleaned = piece.trim();
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts;
}

function artistWithoutThe(name) {
  return String(name ?? "").replace(/^\s*the\s+/i, "").trim();
}

export function lyricSourceArtistMatches(candidate, query) {
  const candParts = splitArtistParts(candidate);
  const queryParts = splitArtistParts(query);
  if (!queryParts.length) return true;
  if (!candParts.length) return false;

  const candNorms = candParts.flatMap((p) => {
    const a = normLoose(p);
    const b = normLoose(artistWithoutThe(p));
    const c = normLoose(stripParens(p));
    return [a, b, c].filter(Boolean);
  });
  const queryNorms = queryParts.flatMap((p) => {
    const a = normLoose(p);
    const b = normLoose(artistWithoutThe(p));
    const c = normLoose(stripParens(p));
    return [a, b, c].filter(Boolean);
  });

  const candFull = normLoose(candParts.join(""));
  const queryFull = normLoose(queryParts.join(""));
  if (candFull && queryFull && (candFull === queryFull || bilingualTitleEqual(candFull, queryFull))) {
    return true;
  }

  for (const cn of candNorms) {
    for (const qn of queryNorms) {
      if (cn === qn || bilingualTitleEqual(cn, qn)) return true;
      if (cn.length >= 2 && qn.length >= 2 && (cn.includes(qn) || qn.includes(cn))) {
        const ratio = Math.min(cn.length, qn.length) / Math.max(cn.length, qn.length);
        if (ratio >= 0.45) return true;
      }
    }
  }
  return false;
}

export function sourceDurationFits(localDurationSecs, sourceDurationSecs) {
  if (!localDurationSecs || localDurationSecs <= 0 || !sourceDurationSecs || sourceDurationSecs <= 0) {
    return true;
  }
  const larger = Math.max(localDurationSecs, sourceDurationSecs);
  return Math.abs(localDurationSecs - sourceDurationSecs) / larger <= SOURCE_DURATION_MISMATCH_TOLERANCE;
}

export function sourceReportsAnotherRecording(sourceSecs, durationSecs) {
  if (!durationSecs || durationSecs <= 0 || !sourceSecs || sourceSecs <= 0) return false;
  return !sourceDurationFits(durationSecs, sourceSecs);
}

export function durationFits(lastSecs, durationSecs) {
  if (!durationSecs || durationSecs <= 0) return true;
  if (lastSecs > durationSecs + LYRIC_OVERSHOOT_TOLERANCE_SECS) return false;
  return Math.abs(lastSecs - durationSecs) / durationSecs <= DURATION_FIT_TOLERANCE;
}

function coverageTierForCounts(translated, total, midMissing) {
  if (total <= 0) return "none";
  const coverage = translated / total;
  const missing = total - translated;
  if (total <= 6) {
    if (translated >= 1 && missing <= 1) return "full";
    if (translated >= 1 && coverage >= 0.20) return "partial";
    return "none";
  }
  if (coverage >= 0.85 || (coverage >= 0.78 && missing <= 3 && midMissing === 0)) {
    return "full";
  }
  if (translated >= 2 && coverage >= 0.15) {
    return "partial";
  }
  return "none";
}

function isTimestampCovered(startMs, coveredStamps, slackMs = 150) {
  if (!Array.isArray(coveredStamps) || !coveredStamps.length) return false;
  for (const ms of coveredStamps) {
    if (Math.abs(ms - startMs) <= slackMs) return true;
  }
  return false;
}

// Three-tier translation coverage classification over translatable sung lines only
// (excludes credits, leading "Title - Artist" headers, section tags, pure vocalizations,
// and lines already written in targetLang):
// - `tier`: strict 1:1 per-line coverage (direct translated lines only)
// - `semanticTier`: counts N:1 borrow-group continuation sub-lines (`coveredStamps`) as already
//   semantically covered by their group's leading translation, preventing duplicate machine translation.
export function classifyLinesTranslationCoverage(
  lines,
  trLang,
  targetLang,
  { coveredStamps = null, sourceLang = "" } = {},
) {
  const empty = {
    tier: "none",
    semanticTier: "none",
    translated: 0,
    directTranslated: 0,
    groupCovered: 0,
    translatable: 0,
    coverage: 0,
    directCoverage: 0,
    semanticCoverage: 0,
    midMissing: 0,
    semanticMidMissing: 0,
  };
  if (!Array.isArray(lines) || !lines.length || !targetLang) return empty;
  const targetBase = baseLang(targetLang);
  const trBase = baseLang(trLang);
  if (!targetBase || !trBase || trBase !== targetBase) return empty;

  const lrc = linesToLRC(lines);
  if (!lrc) return empty;
  const looksChineseOriginal = cjkRatio(lrc) > 0.5 && kanaRatio(lrc) <= 0.05;
  if (targetBase === "zh" && looksChineseOriginal) return empty;

  const effectiveSource = inferLyricsSourceLang(lrc, sourceLang);
  const speakers = lyricSpeakerLabels(lrc);
  const translatable = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const text = String(line?.text ?? "").trim();
    if (!text) continue;
    if (isNonTranslatableLyricLine(text, { index: i, startMs: line.start, lines, speakers })) continue;
    const split = lyricSplitLabel(text);
    const sung = split && speakers.has(split.label) ? split.rest : text;
    if (!sung || !lineNeedsTranslation(sung, targetLang, { sourceLang: effectiveSource })) continue;
    translatable.push({
      sung,
      tr: String(line.translation ?? "").trim(),
      start: Number(line.start) || 0,
    });
  }

  const total = translatable.length;
  if (total <= 0) return empty;

  let directTranslated = 0;
  let groupCovered = 0;
  let directMidMissing = 0;
  let semanticMidMissing = 0;
  for (let pos = 0; pos < total; pos++) {
    const { sung, tr, start } = translatable[pos];
    const inMid = pos >= 2 && pos < total - 2;
    if (tr && lineTranslated(sung, tr, targetLang)) {
      directTranslated++;
    } else if (isTimestampCovered(start, coveredStamps)) {
      groupCovered++;
      if (inMid) directMidMissing++;
    } else {
      if (inMid) {
        directMidMissing++;
        semanticMidMissing++;
      }
    }
  }

  const semanticTranslated = directTranslated + groupCovered;
  const directCoverage = directTranslated / total;
  const semanticCoverage = semanticTranslated / total;
  const tier = coverageTierForCounts(directTranslated, total, directMidMissing);
  const semanticTier = coverageTierForCounts(semanticTranslated, total, semanticMidMissing);
  return {
    tier,
    semanticTier,
    translated: directTranslated,
    directTranslated,
    groupCovered,
    translatable: total,
    coverage: directCoverage,
    directCoverage,
    semanticCoverage,
    midMissing: directMidMissing,
    semanticMidMissing,
  };
}

export function classifyTranslationCoverage(
  lyrics,
  tr,
  trLang,
  targetLang,
  { slackMs = 250, coveredStamps = null, sourceLang = "" } = {},
) {
  const empty = {
    tier: "none",
    semanticTier: "none",
    translated: 0,
    directTranslated: 0,
    groupCovered: 0,
    translatable: 0,
    coverage: 0,
    directCoverage: 0,
    semanticCoverage: 0,
    midMissing: 0,
    semanticMidMissing: 0,
  };
  if (!lyrics || !tr || !targetLang) return empty;
  const targetBase = baseLang(targetLang);
  const trBase = baseLang(trLang);
  if (!targetBase || !trBase || trBase !== targetBase) return empty;
  if (!isTimedLRC(tr)) return empty;
  const looksChineseOriginal = cjkRatio(lyrics) > 0.5 && kanaRatio(lyrics) <= 0.05;
  if (targetBase === "zh" && looksChineseOriginal) return empty;

  const parsed = parseLRC(lyrics);
  if (!parsed.length) return empty;
  const attached = attachTranslationLRC(parsed, tr, slackMs);
  return classifyLinesTranslationCoverage(attached, trLang, targetLang, { coveredStamps, sourceLang });
}

// Strict full-translation check: returns true only when coverage classifies as "full".
export function usableValueAdd(lyrics, tr, trLang, targetLang, opts = {}) {
  return classifyTranslationCoverage(lyrics, tr, trLang, targetLang, opts).tier === "full";
}

// Returns true when timed lyrics contain enough translatable sung lines NOT in targetLang.
export function lyricsNeedTranslation(lrc, targetLang, { sourceLang = "" } = {}) {
  const targetBase = baseLang(targetLang);
  if (!targetBase || !lrc) return false;
  if (targetBase === "zh" && cjkRatio(lrc) > 0.5 && kanaRatio(lrc) <= 0.05) {
    return false;
  }
  const effectiveSource = inferLyricsSourceLang(lrc, sourceLang);
  const parsed = parseLRC(lrc);
  const speakers = lyricSpeakerLabels(lrc);
  let sungLines = 0;
  let needLines = 0;
  for (let i = 0; i < parsed.length; i++) {
    const line = parsed[i];
    const text = String(line.text ?? "").trim();
    if (!text || isNonTranslatableLyricLine(text, { index: i, startMs: line.start, lines: parsed, speakers })) continue;
    const split = lyricSplitLabel(text);
    const sung = split && speakers.has(split.label) ? split.rest : text;
    if (!sung) continue;
    sungLines++;
    if (lineNeedsTranslation(sung, targetLang, { sourceLang: effectiveSource })) needLines++;
  }
  if (sungLines < 3) return false;
  return needLines >= 3 && needLines * 5 >= sungLines;
}

function isProbablyWrongLanguageLyrics(localArtist, localTitle, candArtist, lrc) {
  if (containsHan(localArtist) || containsHan(localTitle) || containsHan(candArtist)) {
    return false;
  }
  return cjkRatio(lrc) > 0.5 && kanaRatio(lrc) <= 0.05;
}

// 3-gram content consensus across independent sources (ported from Lyrimuse match.go contentConsensusPeers).
function lyricBodyTrigrams(lrc) {
  const speakers = lyricSpeakerLabels(lrc);
  const pieces = [];
  for (const raw of splitLyricLines(lrc)) {
    const text = raw.replace(lrcTimestampRe, "").trim();
    if (!text || isRelaxedCreditLine(text, speakers)) continue;
    const split = lyricSplitLabel(text);
    const sung = split && speakers.has(split.label) ? split.rest : text;
    const n = normTimelineText(sung);
    if (n) pieces.push(n);
  }
  const joined = pieces.join("");
  const chars = Array.from(joined);
  const grams = new Set();
  for (let i = 0; i + 3 <= chars.length; i++) {
    grams.add(chars.slice(i, i + 3).join(""));
  }
  return grams;
}

function trigramSimilarity(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const g of small) {
    if (large.has(g)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

export function lyricsBodySimilarity(lrcA, lrcB) {
  if (!lrcA || !lrcB) return 0;
  return trigramSimilarity(lyricBodyTrigrams(lrcA), lyricBodyTrigrams(lrcB));
}

const TITLE_STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "on", "at", "for", "with", "by", "from", "and", "or",
  "but", "no", "not", "so", "as", "into", "over", "feat", "ft", "featuring", "vs", "my",
  "me", "you", "your", "it", "is", "be", "we", "de", "la", "el", "le", "les", "los", "las",
  "di", "da", "du", "des", "un", "une",
]);

function hasOnlyLatinScript(text) {
  let latin = 0;
  for (const ch of String(text ?? "")) {
    if (/\p{Script=Latin}/u.test(ch)) {
      latin++;
    } else if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}]/u.test(ch)) {
      return false;
    }
  }
  return latin >= 2;
}

function titleWords(text, dropStopwords) {
  const raw = String(text ?? "")
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!dropStopwords) return raw;
  return raw.filter((w) => w.length >= 2 && !TITLE_STOPWORDS.has(w));
}

// Port of Lyrimuse titlereverse.go titleSearchContradicts:
// Reject duration-only guesses when both stripped titles are Latin-script and share no meaningful word.
export function titleSearchContradicts(localTitle, localAlbum, foundTitle) {
  const local = stripParens(localTitle);
  const cand = stripParens(foundTitle);
  if (!hasOnlyLatinScript(local) || !hasOnlyLatinScript(cand)) return false;
  const nl = normLoose(local);
  const nc = normLoose(cand);
  if (!nl || !nc || nl.includes(nc) || nc.includes(nl)) return false;
  const na = normLoose(localAlbum);
  if (na && na.includes(nc)) return false;
  let wl = titleWords(local, true);
  let wc = titleWords(cand, true);
  if (!wl.length || !wc.length) {
    wl = titleWords(local, false);
    wc = titleWords(cand, false);
  }
  if (!wl.length || !wc.length) return false;
  for (const a of wl) {
    for (const b of wc) {
      if (a === b) return false;
      if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return false;
    }
  }
  return true;
}

export function computeConsensus(candidates, durationSecs) {
  const peerCounts = new Map();
  const corroborated = new Map();
  if (candidates.length < 2) return { peerCounts, corroborated };

  const entries = candidates.map((c, idx) => ({
    idx,
    source: c.source,
    grams: lyricBodyTrigrams(c.lyrics),
    last: lastLRCTimestampSecs(c.lyrics),
  }));

  const anyFits = durationSecs > 0 && entries.some((e) => e.last >= 0 && durationFits(e.last, durationSecs));

  for (let i = 0; i < entries.length; i++) {
    const a = entries[i];
    const peers = new Set();
    let endCorroborated = false;
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      const b = entries[j];
      if (a.source === b.source) continue;
      if (trigramSimilarity(a.grams, b.grams) >= 0.45) {
        peers.add(b.source);
        if (!anyFits && a.last >= 0 && b.last >= 0 && Math.abs(a.last - b.last) <= 6) {
          endCorroborated = true;
        }
      }
    }
    peerCounts.set(i, peers.size);
    corroborated.set(i, endCorroborated);
  }
  return { peerCounts, corroborated };
}

// Port of Lyrimuse match.go scoreLyricCandidateDetailed.
export function scoreLyricCandidate(query, candidate, { corroborated = false, consensusPeers = 0, targetLang = "" } = {}) {
  if (!candidate?.lyrics || candidate.plainTextOnly) return -1;
  if (!isTimedLRC(candidate.lyrics)) return -1;
  const localArtist = Array.isArray(query.artists) ? query.artists.join(" ") : String(query.artist ?? "");
  const localTitle = String(query.title ?? "");
  const localAlbum = String(query.album ?? "");
  const durationSecs = Number(query.durationSecs) || (Number(query.duration) > 0 ? Number(query.duration) / 1000 : 0);

  if (consensusPeers < 1 && isProbablyWrongLanguageLyrics(localArtist, localTitle, candidate.artist ?? "", candidate.lyrics)) {
    return -1;
  }
  if (candidate.instrumental === true) return -1;
  if (isCreditOnlyLRC(candidate.lyrics)) return -1;
  if (localIsInstrumentalVersion(localTitle, localAlbum) && !(candidate.source === "apple" && candidate.identityFromLocalClient)) {
    return -1;
  }

  if (
    candidate.source !== "apple" &&
    candidate.source !== "amll" &&
    candidate.title &&
    versionTagsRejected(localTitle, localAlbum, durationSecs, candidate.title, candidate.album ?? "", candidate.durationSecs ?? 0)
  ) {
    return -1;
  }

  let score = 0;
  if (durationSecs > 0) {
    const last = lastLRCTimestampSecs(candidate.lyrics);
    if (last < 0) return -1;
    const ratio = Math.abs(last - durationSecs) / durationSecs;
    if (durationFits(last, durationSecs)) {
      score += 100 + Math.floor(200 * (1 - ratio / DURATION_FIT_TOLERANCE));
    } else if (last > durationSecs + LYRIC_OVERSHOOT_TOLERANCE_SECS) {
      score -= 700;
    } else if (corroborated) {
      score += 100;
    } else {
      score -= DURATION_MISMATCH_PENALTY;
    }
  }

  if (sourceReportsAnotherRecording(candidate.durationSecs ?? 0, durationSecs)) {
    score -= SOURCE_DURATION_MISMATCH_PENALTY;
  }
  if (candidate.hasWordTiming) score += WORD_TIMING_POINTS;
  if (candidate.source === "apple" && candidate.identityFromLocalClient) {
    score += NATIVE_APPLE_POINTS;
  }
  const trCov = classifyTranslationCoverage(candidate.lyrics, candidate.tr, candidate.trLang, targetLang, {
    coveredStamps: candidate.trCoveredStamps,
    sourceLang: query.audioLocale ?? "",
  });
  if (trCov.tier === "full") {
    score += TRANSLATION_POINTS;
  } else if (trCov.tier === "partial" || trCov.semanticTier === "full" || trCov.semanticTier === "partial") {
    score += PARTIAL_TRANSLATION_POINTS;
  }
  if (consensusPeers >= 2) score += 250;
  else if (consensusPeers === 1) score += 150;

  if (candidate.title && localTitle) {
    const titleTargets = [localTitle, ...(Array.isArray(query.altTitles) ? query.altTitles : [])].filter(Boolean);
    if (titleTargets.some((t) => normLoose(candidate.title) === normLoose(t))) score += 40;
    else if (titleTargets.some((t) => lyricTitleAccepted(candidate.title, t))) score += 25;
  }
  if (candidate.album && localAlbum) {
    score += albumMatchScore(candidate.album, localAlbum);
  }
  score += Math.min(timedNonEmptyLRCLines(candidate.lyrics), 120);
  // Port of Lyrimuse match.go: clamp penalized valid candidates to 1 so only hard rejects are -1.
  if (score < 1) score = 1;
  return score;
}

function hasNativeJKScript(lrc) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(String(lrc ?? ""));
}

function candidateTranslationSource(candidate) {
  return candidate?.trFrom || (candidate?.tr ? candidate.source : "");
}

function annotateSourcePreference(candidate, preference, targetLang) {
  candidate.originalDemoted = sourceIsDemoted(candidate.source, preference, "original");
  candidate.translationDemoted = Boolean(
    targetLang && sourceIsDemoted(candidateTranslationSource(candidate), preference, "translation"),
  );
  return candidate;
}

function compareRankedCandidates(a, b, { targetLang = "", mode = "smart", priorityOrder = [] } = {}) {
  const aValid = a.score >= 0;
  const bValid = b.score >= 0;
  if (aValid !== bValid) return aValid ? -1 : 1;
  if (Boolean(a.originalDemoted) !== Boolean(b.originalDemoted)) {
    return a.originalDemoted ? 1 : -1;
  }
  if (targetLang && Boolean(a.translationDemoted) !== Boolean(b.translationDemoted)) {
    return a.translationDemoted ? 1 : -1;
  }
  if (mode === "priority" && priorityOrder.length) {
    const orderRank = (src) => {
      const i = priorityOrder.indexOf(src);
      return i >= 0 ? i : priorityOrder.length;
    };
    const diff = orderRank(a.source) - orderRank(b.source);
    if (diff !== 0) return diff;
  }
  return b.score - a.score;
}

export function rankLyricCandidates(query, candidates, {
  targetLang = "",
  mode = "smart",
  priorityOrder = [],
  preference = null,
} = {}) {
  const durationSecs = Number(query.durationSecs) || (Number(query.duration) > 0 ? Number(query.duration) / 1000 : 0);
  const { peerCounts, corroborated } = computeConsensus(candidates, durationSecs);
  const ranked = candidates.map((candidate, idx) => ({
    ...candidate,
    score: scoreLyricCandidate(query, candidate, {
      corroborated: corroborated.get(idx) ?? false,
      consensusPeers: peerCounts.get(idx) ?? 0,
      targetLang,
    }),
  }));
  ranked.forEach((candidate) => annotateSourcePreference(candidate, preference, targetLang));

  // Authoritative Apple Music ground-truth guard: when we already have verified Apple official
  // lyrics for this exact song (e.g. lyrics({ id })), a third-party candidate whose lyrics do NOT
  // overlap with Apple's body is provably a different song (such as another track by the same
  // artist with the same duration) and must never override or donate mismatched lines.
  if (mode !== "priority") {
    const appleAnchor = ranked.find(
      (c) => c.source === "apple" && c.identityFromLocalClient && c.score >= 0 && timedNonEmptyLRCLines(c.lyrics) >= 3,
    );
    if (appleAnchor) {
      const anchorGrams = lyricBodyTrigrams(appleAnchor.lyrics);
      if (anchorGrams.size >= 12) {
        for (const c of ranked) {
          if (c.source === "apple" || c.score < 0) continue;
          const sim = trigramSimilarity(anchorGrams, lyricBodyTrigrams(c.lyrics));
          if (sim < APPLE_ANCHOR_MIN_SIM) {
            c.score = -1;
          }
        }
      }
    }
  }

  // Port of Lyrimuse lyricromanized.go / lyricscriptpriority.go: when the batch contains a valid
  // native Japanese/Korean original (kana/hangul), demote Latin-only romanized transcriptions below it.
  const hasNativeJK = ranked.some((c) => c.score >= 100 && hasNativeJKScript(c.lyrics));
  if (hasNativeJK) {
    for (const c of ranked) {
      if (c.score >= 100 && !hasNativeJKScript(c.lyrics) && !containsHan(c.lyrics)) {
        c.score = Math.max(1, c.score - 80);
      }
    }
  }

  ranked.sort((a, b) => compareRankedCandidates(a, b, { targetLang, mode, priorityOrder }));

  applyBorrowedTranslations(ranked, targetLang, {
    sourceLang: query.audioLocale ?? "",
    preference,
  });
  ranked.forEach((candidate) => annotateSourcePreference(candidate, preference, targetLang));
  ranked.sort((a, b) => compareRankedCandidates(a, b, { targetLang, mode, priorityOrder }));
  return ranked;
}

// Timeline normalization & LCS translation borrowing ported from Lyrimuse lyricstimeline.go & borrowtranslation.go.
export function normTimelineText(text) {
  return toSimplified(String(text ?? ""))
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function timelineSungText(text, speakers) {
  const split = lyricSplitLabel(text);
  if (split && speakers.has(split.label)) return split.rest;
  return text;
}

export function borrowLRCLines(lrc) {
  const speakers = lyricSpeakerLabels(lrc);
  const offset = extractLRCOffsetMs(lrc);
  const out = [];
  for (const line of splitLyricLines(lrc)) {
    const stamps = [...line.matchAll(lrcTimestampCaptureRe)];
    if (!stamps.length) continue;
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!text || isCreditLineWithSpeakers(text, speakers)) continue;
    const norm = normTimelineText(timelineSungText(text, speakers));
    if (!norm) continue;
    for (const s of stamps) {
      out.push({
        stamp: s[0],
        ms: Math.max(0, lrcStampToMs(s[1], s[2], s[3]) - offset),
        norm,
        text,
      });
    }
  }
  out.sort((a, b) => a.ms - b.ms);
  return out;
}

// Port of Lyrimuse lyricstimeline.go timelineLCSAlignFunc.
export function timelineLCSAlign(n, m, match) {
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);
  for (let i = 1; i <= n; i++) {
    const row = i * cols;
    const prevRow = (i - 1) * cols;
    for (let j = 1; j <= m; j++) {
      if (match(i - 1, j - 1)) {
        dp[row + j] = dp[prevRow + j - 1] + 1;
      } else {
        const up = dp[prevRow + j];
        const left = dp[row + j - 1];
        dp[row + j] = up >= left ? up : left;
      }
    }
  }
  const align = new Array(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (match(i - 1, j - 1) && dp[i * cols + j] === dp[(i - 1) * cols + j - 1] + 1) {
      align[i - 1] = j - 1;
      i--;
      j--;
    } else if (dp[(i - 1) * cols + j] >= dp[i * cols + j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  return align;
}

// Port of Lyrimuse borrowtranslation.go borrowGapGroups & borrowLineGroups.
function borrowGapGroups(own, donor, oi, oEnd, di, dEnd) {
  const out = [];
  while (oi < oEnd && di < dEnd) {
    let a = own[oi].norm;
    let b = donor[di].norm;
    let oj = oi + 1;
    let dj = di + 1;
    let failed = false;
    while (a !== b) {
      if (a.length < b.length && oj < oEnd && oj - oi < BORROW_MAX_GROUP) {
        a += own[oj].norm;
        oj++;
      } else if (b.length < a.length && dj < dEnd && dj - di < BORROW_MAX_GROUP) {
        b += donor[dj].norm;
        dj++;
      } else {
        failed = true;
        break;
      }
    }
    if (failed) return out;
    out.push({ ownFrom: oi, ownTo: oj, donorFrom: di, donorTo: dj });
    oi = oj;
    di = dj;
  }
  return out;
}

export function borrowLineGroups(own, donor) {
  const align = timelineLCSAlign(own.length, donor.length, (i, j) => own[i].norm === donor[j].norm);
  const out = [];
  let oi = 0;
  let di = 0;
  for (let i = 0; i < align.length; i++) {
    const j = align[i];
    if (j < 0) continue;
    out.push(...borrowGapGroups(own, donor, oi, i, di, j));
    out.push({ ownFrom: i, ownTo: i + 1, donorFrom: j, donorTo: j + 1 });
    oi = i + 1;
    di = j + 1;
  }
  out.push(...borrowGapGroups(own, donor, oi, own.length, di, donor.length));
  return out;
}

function pairDonorTranslations(donor, donorTr) {
  const offset = extractLRCOffsetMs(donorTr);
  const trLines = [];
  for (const line of splitLyricLines(donorTr)) {
    const stamps = [...line.matchAll(lrcTimestampCaptureRe)];
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!stamps.length || !text || text === "//") continue;
    for (const s of stamps) {
      trLines.push({ ms: Math.max(0, lrcStampToMs(s[1], s[2], s[3]) - offset), text });
    }
  }
  trLines.sort((a, b) => a.ms - b.ms);
  const donorTrText = new Array(donor.length).fill("");
  if (!trLines.length || !donor.length) return donorTrText;

  // Global nearest-first strict 1:1 pairing (never reuses an already-assigned translation line).
  const pairs = [];
  let startK = 0;
  for (let j = 0; j < donor.length; j++) {
    const d = donor[j];
    const minMs = d.ms - BORROW_STAMP_SLACK_MS;
    const maxMs = d.ms + BORROW_STAMP_SLACK_MS;
    while (startK < trLines.length && trLines[startK].ms < minMs) startK++;
    for (let k = startK; k < trLines.length && trLines[k].ms <= maxMs; k++) {
      pairs.push({ j, k, dist: Math.abs(trLines[k].ms - d.ms) });
    }
  }
  pairs.sort((a, b) => (a.dist - b.dist) || (a.j - b.j) || (a.k - b.k));
  const used = new Array(trLines.length).fill(false);
  for (const p of pairs) {
    if (donorTrText[p.j] || used[p.k]) continue;
    donorTrText[p.j] = trLines[p.k].text;
    used[p.k] = true;
  }
  return donorTrText;
}

// Port of Lyrimuse borrowtranslation.go borrowedTranslation (with N:1 group-coverage tracking & optional partial borrow).
export function borrowedTranslation(lyrics, donorLyrics, donorTr, { allowPartial = false } = {}) {
  const empty = { tr: "", ok: false, coveredStamps: [], exactLineCount: 0, groupCoveredCount: 0 };
  const own = borrowLRCLines(lyrics);
  const donor = borrowLRCLines(donorLyrics);
  if (!own.length || !donor.length) return empty;
  const donorTrText = pairDonorTranslations(donor, donorTr);

  const out = [];
  const coveredStamps = [];
  const offsetTag = lrcOffsetTagRe.exec(String(lyrics ?? ""))?.[0];
  if (offsetTag) out.push(offsetTag.trim());

  let matchedCount = 0;
  let exactLineCount = 0;
  let groupCoveredCount = 0;
  for (const g of borrowLineGroups(own, donor)) {
    const parts = [];
    for (let j = g.donorFrom; j < g.donorTo; j++) {
      if (donorTrText[j]) parts.push(donorTrText[j]);
    }
    if (!parts.length) continue;
    out.push(`${own[g.ownFrom].stamp}${parts.join(" ")}`);
    const span = g.ownTo - g.ownFrom;
    matchedCount += span;
    if (span === 1) {
      exactLineCount += 1;
    } else {
      exactLineCount += 1;
      for (let k = g.ownFrom + 1; k < g.ownTo; k++) {
        coveredStamps.push(own[k].ms);
        groupCoveredCount++;
      }
    }
  }

  const minLines = allowPartial ? BORROW_PARTIAL_MIN_LINES : BORROW_MIN_LINES;
  const minShare = allowPartial ? BORROW_PARTIAL_MIN_SHARE : BORROW_MIN_SHARE;
  if (matchedCount < minLines || matchedCount < minShare * own.length) {
    return empty;
  }
  return { tr: out.join("\n"), ok: true, coveredStamps, exactLineCount, groupCoveredCount };
}

// Port of Lyrimuse borrowtranslation.go applyBorrowedTranslations (two-pass: strict 1:1 full first, then best semantic/partial fallback).
export function applyBorrowedTranslations(ranked, targetLang, { sourceLang = "", preference = null } = {}) {
  if (!targetLang) return;
  const translationDonors = () => ranked.slice()
    .filter((candidate) => candidate?.score >= 0 && candidate?.lyrics && candidate?.tr && !candidate?.trFrom)
    .sort((a, b) => {
      const aDemoted = sourceIsDemoted(a.source, preference, "translation");
      const bDemoted = sourceIsDemoted(b.source, preference, "translation");
      if (aDemoted !== bDemoted) return aDemoted ? 1 : -1;
      return b.score - a.score;
    });
  // Pass 1: borrow strict 1:1 full translations onto top candidates lacking a full translation.
  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    if (r.score < 0 || !r.lyrics) continue;
    if (classifyTranslationCoverage(r.lyrics, r.tr, r.trLang, targetLang, { coveredStamps: r.trCoveredStamps, sourceLang }).tier === "full") {
      continue;
    }
    let bestFull = null;
    for (const d of translationDonors()) {
      if (d === r) continue;
      if (baseLang(d.trLang) !== baseLang(targetLang)) continue;
      const borrowed = borrowedTranslation(r.lyrics, d.lyrics, d.tr);
      if (!borrowed.ok) continue;
      const cov = classifyTranslationCoverage(r.lyrics, borrowed.tr, d.trLang, targetLang, {
        coveredStamps: borrowed.coveredStamps,
        sourceLang,
      });
      if (cov.tier !== "full") continue;
      if (!bestFull || cov.directCoverage > bestFull.cov.directCoverage) {
        bestFull = { tr: borrowed.tr, trLang: d.trLang, trFrom: d.source, coveredStamps: borrowed.coveredStamps, cov };
        if (cov.directCoverage >= 0.98) break;
      }
    }
    if (bestFull) {
      r.tr = bestFull.tr;
      r.trLang = bestFull.trLang;
      r.trFrom = bestFull.trFrom;
      r.trCoveredStamps = bestFull.coveredStamps;
    }
  }
  // Pass 2: if a candidate still has no usable translation, borrow the donor with best direct 1:1
  // (then semantic) coverage, preserving `trCoveredStamps` so N:1 split sub-lines are NEVER re-translated by MT.
  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    if (r.score < 0 || !r.lyrics) continue;
    const curCov = classifyTranslationCoverage(r.lyrics, r.tr, r.trLang, targetLang, {
      coveredStamps: r.trCoveredStamps,
      sourceLang,
    });
    if (curCov.tier !== "none" || curCov.semanticTier !== "none") continue;
    let bestPartial = null;
    for (const d of translationDonors()) {
      if (d === r) continue;
      if (baseLang(d.trLang) !== baseLang(targetLang)) continue;
      const borrowed = borrowedTranslation(r.lyrics, d.lyrics, d.tr, { allowPartial: true });
      if (!borrowed.ok) continue;
      const cov = classifyTranslationCoverage(r.lyrics, borrowed.tr, d.trLang, targetLang, {
        coveredStamps: borrowed.coveredStamps,
        sourceLang,
      });
      if (cov.tier === "none" && cov.semanticTier === "none") continue;
      const better =
        !bestPartial ||
        cov.directCoverage > bestPartial.cov.directCoverage + 0.02 ||
        (Math.abs(cov.directCoverage - bestPartial.cov.directCoverage) <= 0.02 &&
          cov.semanticCoverage > bestPartial.cov.semanticCoverage);
      if (better) {
        bestPartial = { tr: borrowed.tr, trLang: d.trLang, trFrom: d.source, coveredStamps: borrowed.coveredStamps, cov };
      }
    }
    if (bestPartial) {
      r.tr = bestPartial.tr;
      r.trLang = bestPartial.trLang;
      r.trFrom = bestPartial.trFrom;
      r.trCoveredStamps = bestPartial.coveredStamps;
    }
  }
}

// Borrow translation directly onto structured lines (e.g. preserving Apple word-timed TTML lines intact!).
export function borrowTranslationOntoLines(ownLines, donors, targetLang, { allowPartial = false, sourceLang = "" } = {}) {
  if (!Array.isArray(ownLines) || !ownLines.length || !targetLang) {
    return { lines: ownLines, borrowed: false, tr: "", trFrom: "", tier: "none", semanticTier: "none", coveredStamps: [] };
  }
  const ownLRC = linesToLRC(ownLines);
  for (const donor of donors ?? []) {
    if (!donor || donor.score < 0 || !donor.lyrics || !donor.tr) continue;
    if (baseLang(donor.trLang) !== baseLang(targetLang)) continue;
    const borrowed = borrowedTranslation(ownLRC, donor.lyrics, donor.tr, { allowPartial });
    if (!borrowed.ok) continue;
    const cov = classifyTranslationCoverage(ownLRC, borrowed.tr, donor.trLang, targetLang, {
      coveredStamps: borrowed.coveredStamps,
      sourceLang,
    });
    const okTier = cov.tier === "full" || (allowPartial && (cov.tier === "partial" || cov.semanticTier !== "none"));
    if (!okTier) continue;
    return {
      lines: attachTranslationLRC(ownLines, borrowed.tr, 150),
      borrowed: true,
      tr: borrowed.tr,
      trFrom: donor.source ?? "",
      tier: cov.tier,
      semanticTier: cov.semanticTier,
      coveredStamps: borrowed.coveredStamps,
    };
  }
  return { lines: ownLines, borrowed: false, tr: "", trFrom: "", tier: "none", semanticTier: "none", coveredStamps: [] };
}
