// Lyrics format parsing, normalization, credit filtering, and baked translation extraction.
// Core algorithms ported from Yudaotor/lyrimuse (GPL-3.0):
// - lyriclineendings.go, lyricentities.go, yrcwhitespace.go, bakedtranslation.go,
//   lyricspeaker.go, amllttml.go, match.go.
// Apple TTML structure reference from LYJW131/mygo-music-apple-music (AGPL-3.0-only).

import { toSimplified } from "./lyrics-han.mjs";
import { base64ToBytes, bytesToUtf8 } from "./lyrics-crypto.mjs";

export const MAX_LYRICS_BYTES = 256 * 1024;
export const MAX_LYRICS_LINES = 2048;
export const MAX_WORDS_PER_LINE = 1024;
const MAX_MS = 7 * 24 * 3600 * 1000;

export const lrcTimestampRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const lrcTimestampCaptureRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const lrcMetaTagPrefixRe = /^\[[A-Za-z#]+:[^\]]*\]/;
const lrcOffsetTagRe = /^\s*\[offset:\s*([+-]?\d+)\s*\]/im;
const lyricPlaceholderTagRe = /^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+|^\[[A-Za-z#]+:[^\]]*\]$/;
const lyricPlaceholderLines = new Set(["暂无歌词", "暫無歌詞", "无歌词", "無歌詞", "<not found>"]);
const yrcLineTimeRe = /^\[(\d{1,9}),(\d{1,9})\]/;
const yrcWordTokenRe = /\((\d{1,9}),(\d{1,9})(?:,(\d+))?\)/g;

const namedHtmlEntities = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
};

const lyricEntityRe = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;

// Port of Lyrimuse lyricentities.go decodeLyricEntities (max 8 rounds, semicolons required).
export function decodeLyricEntities(input) {
  let s = String(input ?? "");
  if (!s.includes("&")) return s;
  for (let round = 0; round < 8; round++) {
    if (!s.includes("&")) return s;
    const next = s.replace(lyricEntityRe, (match, dec, hex, name) => {
      let decoded;
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp < 0x20 || cp === 0x7f || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return match;
        }
        decoded = cp === 0x00a0 ? " " : String.fromCodePoint(cp);
      } else if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp < 0x20 || cp === 0x7f || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return match;
        }
        decoded = cp === 0x00a0 ? " " : String.fromCodePoint(cp);
      } else {
        decoded = namedHtmlEntities[name.toLowerCase()];
        if (decoded === undefined) return match;
      }
      return decoded;
    });
    if (next === s) return s;
    s = next;
  }
  return s;
}

export function splitLyricLines(s) {
  return String(s ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function stripLyricControlChars(s) {
  return s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function flattenInlineBreaks(s) {
  if (!/[\t\u2028\u2029]/.test(s)) return s;
  const chars = Array.from(s);
  const out = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch !== "\t" && ch !== "\u2028" && ch !== "\u2029") {
      out.push(ch);
      continue;
    }
    const prev = out.length ? out[out.length - 1] : "";
    const next = i + 1 < chars.length ? chars[i + 1] : "";
    if (!prev || /\s/.test(prev) || !next || /\s/.test(next)) continue;
    out.push(" ");
  }
  return out.join("");
}

export function isPlaceholderLyrics(s) {
  if (!s || s.length > 512) return false;
  let found = false;
  for (const line of splitLyricLines(s)) {
    const text = line.trim().replace(lyricPlaceholderTagRe, "").trim();
    if (!text) continue;
    if (found || !lyricPlaceholderLines.has(text)) return false;
    found = true;
  }
  return found;
}

// Port of Lyrimuse lyriclineendings.go normalizeLyricText.
export function normalizeLyricText(input) {
  let s = String(input ?? "");
  while (s.startsWith("\ufeff")) s = s.slice(1);
  s = stripLyricControlChars(s);
  if (s.includes("\r")) s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  s = flattenInlineBreaks(s);
  if (isPlaceholderLyrics(s)) return "";
  return s;
}

export function stripNeteaseEscapedApostrophes(s) {
  const text = String(s ?? "");
  return text.includes("\\'") ? text.replaceAll("\\'", "'") : text;
}

// NetEase /api/song/lyric/v1 prepends JSON credit objects on lines like `{"t":0,"c":[{"tx":"作词: ..."}]}`.
export function neteaseV1LyricLines(text) {
  if (!text) return "";
  const out = [];
  for (const line of splitLyricLines(text)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const obj = JSON.parse(trimmed);
        if (typeof obj?.t === "number" && Array.isArray(obj?.c)) {
          const joined = obj.c.map((part) => String(part?.tx ?? "")).join("").trim();
          if (joined) {
            out.push(`${formatLRCTime(Math.max(0, Math.round(obj.t)))}${joined}`);
          }
          continue;
        }
      } catch {
        // Not a JSON credit line; keep raw line.
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

// Port of Lyrimuse yrcwhitespace.go yrcMergeWhitespaceTokens.
export function yrcMergeWhitespaceTokens(yrc) {
  if (!yrc || !yrc.includes(")")) return yrc;
  let changed = false;
  const lines = splitLyricLines(yrc);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!line.startsWith("[") || !line.includes("(")) continue;
    const matches = [...line.matchAll(yrcWordTokenRe)];
    if (!matches.length) continue;
    const head = line.slice(0, matches[0].index);
    const toks = [];
    let lineChanged = false;
    let prefix = "";
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const start = Number.parseInt(m[1], 10) || 0;
      const dur = Number.parseInt(m[2], 10) || 0;
      const flag = m[3] ?? "0";
      const textStart = m.index + m[0].length;
      const textEnd = i + 1 < matches.length ? matches[i + 1].index : line.length;
      const text = line.slice(textStart, textEnd);
      if (text && !text.trim()) {
        lineChanged = true;
        if (toks.length) {
          const prev = toks[toks.length - 1];
          prev.text += text;
          const end = start + dur;
          if (end > prev.start + prev.dur) prev.dur = end - prev.start;
        } else {
          prefix += text;
        }
        continue;
      }
      toks.push({ start, dur, flag, text: prefix + text });
      prefix = "";
    }
    if (!lineChanged || !toks.length) continue;
    lines[li] = head + toks.map((t) => `(${t.start},${t.dur},${t.flag})${t.text}`).join("");
    changed = true;
  }
  return changed ? lines.join("\n") : yrc;
}

export function lrcStampToMs(minStr, secStr, fracStr = "") {
  const mm = Number.parseInt(minStr, 10) || 0;
  const ss = Number.parseInt(secStr, 10) || 0;
  let ms = 0;
  if (fracStr) {
    const padded = (fracStr + "000").slice(0, 3);
    ms = Number.parseInt(padded, 10) || 0;
  }
  return (mm * 60 + ss) * 1000 + ms;
}

export function formatLRCTime(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(safe / 1000);
  const mm = Math.floor(totalSec / 60);
  const ss = totalSec % 60;
  const cs = Math.floor((safe % 1000) / 10);
  return `[${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(cs).padStart(2, "0")}]`;
}

export function extractLRCOffsetMs(lrc) {
  const m = lrcOffsetTagRe.exec(String(lrc ?? ""));
  if (!m) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && Math.abs(n) <= 3_600_000 ? n : 0;
}

// Language and script helpers ported from Lyrimuse match.go / amllttml.go / translate.go.
export function baseLang(tag) {
  const s = String(tag ?? "").trim().toLowerCase();
  if (!s) return "";
  const idx = s.search(/[-_]/);
  return idx >= 0 ? s.slice(0, idx) : s;
}

export function isTraditionalChineseTag(tag) {
  const parts = String(tag ?? "").toLowerCase().split(/[-_]/);
  return parts.some((p) => p === "hant" || p === "tw" || p === "hk" || p === "mo");
}

export function ttmlTranslationLangRank(tag, target) {
  const tb = baseLang(tag);
  const gb = baseLang(target);
  if (!tb || tb !== gb) return 0;
  if (tb === "zh" && isTraditionalChineseTag(tag) !== isTraditionalChineseTag(target)) return 1;
  return 2;
}

export function ttmlTrLangTag(tag) {
  const base = baseLang(tag);
  if (base === "zh" && isTraditionalChineseTag(tag)) return "zh-Hant";
  return base;
}

export function containsHan(s) {
  return /\p{Script=Han}/u.test(String(s ?? ""));
}

export function cjkRatio(s) {
  const stripped = String(s ?? "").replace(lrcTimestampRe, "");
  let total = 0;
  let han = 0;
  for (const ch of stripped) {
    if (/\s/.test(ch)) continue;
    total++;
    if (/\p{Script=Han}/u.test(ch)) han++;
  }
  return total ? han / total : 0;
}

export function kanaRatio(s) {
  const stripped = String(s ?? "").replace(lrcTimestampRe, "");
  let total = 0;
  let kana = 0;
  for (const ch of stripped) {
    if (/\s/.test(ch)) continue;
    total++;
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) kana++;
  }
  return total ? kana / total : 0;
}

export function runeScript(ch) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) return "kana";
  if (/\p{Script=Hangul}/u.test(ch)) return "hangul";
  if (/\p{Script=Han}/u.test(ch)) return "han";
  if (/\p{Script=Latin}/u.test(ch)) return "latin";
  if (/\p{Script=Cyrillic}/u.test(ch)) return "cyrillic";
  if (/\p{Script=Arabic}/u.test(ch)) return "arabic";
  if (/\p{Script=Thai}/u.test(ch)) return "thai";
  if (/\p{Script=Greek}/u.test(ch)) return "greek";
  if (/\p{Script=Devanagari}/u.test(ch)) return "devanagari";
  return "";
}

export function translationScript(text) {
  const counts = Object.create(null);
  let total = 0;
  for (const ch of String(text ?? "")) {
    const sc = runeScript(ch);
    if (!sc) continue;
    counts[sc] = (counts[sc] || 0) + 1;
    total++;
  }
  if (!total) return "";
  // Japanese lines with kana + kanji count as kana, matching Lyrimuse translate.go.
  if (counts.kana && (counts.kana + (counts.han || 0)) * 2 >= total) return "kana";
  let best = "";
  let bestCount = 0;
  for (const [sc, n] of Object.entries(counts)) {
    if (n > bestCount) {
      best = sc;
      bestCount = n;
    }
  }
  return best;
}

const LATIN_SCRIPT_LANGS = new Set(["en", "es", "fr", "de", "pt", "it", "vi", "id", "nl", "pl", "tr"]);

const LATIN_LANG_STOPWORDS = {
  en: /\b(?:the|and|you|your|that|this|with|have|from|they|will|what|when|there|would|about|don't|can't|i'm|you're|it's)\b/gi,
  fr: /\b(?:je|tu|nous|vous|dans|avec|pour|mais|comme|tout|plus|c'est|j'ai|n'est|être|suis|sans|aussi|toujours|jamais|mon|ton|son|mes|tes|ses|une|des|les)\b/gi,
  es: /\b(?:que|por|para|como|pero|con|sin|todo|esta|está|estoy|eres|somos|cuando|donde|dónde|porque|siempre|nunca|quien|quién|muy|más|también|una|los|las|del)\b/gi,
  de: /\b(?:ich|du|wir|ihr|nicht|und|oder|aber|ein|eine|einen|der|die|das|den|dem|ist|sind|war|haben|mit|auf|aus|für|über|noch|schon|immer|mein|dein)\b/gi,
  pt: /\b(?:você|voce|não|nao|com|sem|para|pelo|pela|isso|este|esta|estou|está|somos|muito|mais|também|tambem|sempre|nunca|onde|quando|porque|meu|minha|seu|sua)\b/gi,
  it: /\b(?:che|non|per|con|senza|sono|siamo|questo|questa|quello|tutto|sempre|mai|anche|ancora|come|dove|quando|perché|perche|mio|mia|tuo|tua|degli|delle|nella)\b/gi,
  vi: /\b(?:anh|em|không|khong|của|cua|người|nguoi|một|mot|những|nhung|được|duoc|trong|cho|với|voi|như|nhu|khi|đã|da|sẽ|se|yêu|yeu|này|nay)\b/gi,
  id: /\b(?:aku|kamu|kau|kita|kami|yang|dan|tidak|tak|untuk|dari|dengan|dalam|akan|sudah|telah|bisa|dapat|cinta|hati|semua|hanya|selalu|jangan)\b/gi,
  nl: /\b(?:ik|jij|wij|jullie|niet|geen|maar|voor|met|van|het|een|zijn|heb|hebt|hebben|naar|over|altijd|nooit|mijn|jouw|waar|wanneer)\b/gi,
  pl: /\b(?:nie|jest|jesteś|jestes|się|sie|tylko|jeszcze|zawsze|nigdy|mnie|ciebie|moje|twoje|wszystko|gdzie|kiedy|dlaczego|przez|bardzo)\b/gi,
  tr: /\b(?:ben|sen|biz|siz|değil|degil|için|icin|gibi|daha|çok|cok|ama|fakat|çünkü|cunku|her|hiç|hic|zaman|seni|beni|kalbim|aşk|ask)\b/gi,
};

const LATIN_LANG_DIACRITICS = {
  fr: /[éèêëàâçùûüôîïœæ]/gi,
  es: /[ñáéíóúü¿¡]/gi,
  de: /[äöüß]/gi,
  pt: /[ãõçáéíóúâêôà]/gi,
  vi: /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹỵ]/gi,
  pl: /[ąćęłńóśźż]/gi,
  tr: /[çğıİöşü]/gi,
};

// Lightweight zero-dependency Latin language detector used ONLY when metadata lacks audioLocale
// and the target language is also Latin-script (e.g. en <-> fr/es/de).
export function detectLatinLangHint(text) {
  const cleaned = String(text ?? "").replace(lrcTimestampRe, " ");
  if (!cleaned.trim()) return "";
  let bestLang = "";
  let bestScore = 0;
  let secondScore = 0;
  for (const [lang, re] of Object.entries(LATIN_LANG_STOPWORDS)) {
    const wordHits = (cleaned.match(re) ?? []).length;
    const diaRe = LATIN_LANG_DIACRITICS[lang];
    const diaHits = diaRe ? Math.min(8, (cleaned.match(diaRe) ?? []).length) : 0;
    const score = wordHits * 2 + diaHits;
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestLang = lang;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  // Require clear margin so short/ambiguous lines never misclassify the same language as foreign.
  if (bestScore >= 6 && bestScore >= secondScore * 1.4) {
    return bestLang;
  }
  return "";
}

export function inferLyricsSourceLang(lrc, metaSourceLang = "") {
  const explicit = baseLang(metaSourceLang);
  if (explicit && explicit !== "zxx" && explicit !== "und") return explicit;
  const s = String(lrc ?? "");
  if (!s) return "";
  if (kanaRatio(s) > 0.04) return "ja";
  if (/\p{Script=Hangul}/u.test(s)) return "ko";
  if (cjkRatio(s) > 0.3 && kanaRatio(s) <= 0.03) return "zh";
  return detectLatinLangHint(s);
}

export function stripLineTranslations(lines) {
  if (!Array.isArray(lines) || !lines.length) return [];
  return lines.map((line) => {
    if (!line || !Object.prototype.hasOwnProperty.call(line, "translation")) return line;
    const { translation: _drop, ...rest } = line;
    return rest;
  });
}

export function targetScripts(targetLang) {
  switch (baseLang(targetLang)) {
    case "zh": return ["han"];
    case "ja": return ["kana", "han"];
    case "ko": return ["hangul"];
    case "ru": return ["cyrillic"];
    case "ar": return ["arabic"];
    case "th": return ["thai"];
    case "el": return ["greek"];
    case "hi": return ["devanagari"];
    case "en":
    case "es":
    case "fr":
    case "de":
    case "pt":
    case "it":
    case "vi":
    case "id":
    case "nl":
    case "pl":
    case "tr":
      return ["latin"];
    default:
      return [];
  }
}

export function lineNeedsTranslation(text, targetLang, { sourceLang = "" } = {}) {
  const sc = translationScript(text);
  if (!sc) return false;
  const targets = targetScripts(targetLang);
  if (!targets.length) return false;
  const srcBase = baseLang(sourceLang);
  const tgtBase = baseLang(targetLang);
  if (srcBase && tgtBase && srcBase !== tgtBase) {
    // Same-script cross-language pairs (e.g. en -> fr/es/de, fr -> en, zh -> ja).
    if (sc === "latin" && LATIN_SCRIPT_LANGS.has(srcBase) && LATIN_SCRIPT_LANGS.has(tgtBase)) {
      return true;
    }
    if (sc === "han" && srcBase === "zh" && tgtBase === "ja") {
      return true;
    }
  }
  // For zh target: pure Han lines don't need zh translation, kana lines do.
  return !targets.includes(sc);
}

export function foreignLetters(text, targetLang) {
  const targets = new Set(targetScripts(targetLang));
  let out = "";
  for (const ch of String(text ?? "")) {
    const sc = runeScript(ch);
    if (sc && !targets.has(sc)) out += ch.toLowerCase();
  }
  return out;
}

export function lineTranslated(orig, got, targetLang) {
  const t = String(got ?? "").trim();
  const o = String(orig ?? "").trim();
  if (!t || t === o || t.toLowerCase() === o.toLowerCase()) return false;
  const origForeign = foreignLetters(o, targetLang);
  return !origForeign || origForeign !== foreignLetters(t, targetLang);
}

// Speaker label & credit line detection ported from Lyrimuse lyricspeaker.go + match.go.
const lyricKnownSpeakers = new Set([
  "男声", "女声", "男合", "女合", "男", "女", "Male", "Female", "M", "F",
  "合唱", "齐唱", "伴唱", "男女", "合", "众", "齐",
  "白", "旁白", "念", "说", "对白", "口白",
  "Both", "All", "Duet", "Chorus", "Together",
  "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8",
  "V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8",
]);

const lyricLabelBreakerRe = /[ \t\u3000，,。.！!？?；;（()）\[\]【】「」、…—\-"'“”‘’]/;
const lyricNonNameRe = /[我你他她它们的了着过吗呢吧啊呀哦嗯不没很就都也还又再和跟与及说问答讲道是有在会要能可想觉得看听之乎者然后最先但而且或如果因为所以这那些]/;
const lyricInstrumentRoots = [
  "琴", "鼓", "号", "笛", "箫", "筝", "胡", "铃", "钹", "提琴", "吉他", "贝斯",
  "弦乐", "打击", "合成", "口琴", "竖琴", "单簧", "双簧", "萨克斯", "定音", "电子",
  "乐器", "乐团", "乐队", "编曲", "录音", "混音", "制作", "母带", "工程", "监制",
  "演出", "数字", "执行", "统筹", "企划", "发行", "出品", "作词", "作曲",
  "scratch", "beatbox", "mellotron", "sample", "programming",
];
const lyricExactCreditLabels = new Set(["词", "曲", "唱", "词曲", "作词", "作曲", "编曲", "原唱", "翻唱", "演唱"]);

export function lyricSplitLabel(text) {
  const trimmed = String(text ?? "").replace(/^[ \t\u3000]+/, "");
  const chars = Array.from(trimmed);
  let sawSpace = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "：" || ch === ":") {
      if (i === 0) return null;
      const label = chars.slice(0, i).join("").replace(/[ \t\u3000]+$/, "");
      const rest = chars.slice(i + 1).join("").trim();
      return label ? { label, rest } : null;
    }
    if (ch === " " || ch === "\t" || ch === "\u3000") {
      sawSpace = true;
      continue;
    }
    if (sawSpace || lyricLabelBreakerRe.test(ch) || i >= 10) return null;
  }
  return null;
}

function isPlausibleSpeakerName(label) {
  if (!label || lyricExactCreditLabels.has(label) || lyricNonNameRe.test(label)) return false;
  const simp = toSimplified(label).toLowerCase();
  if (lyricExactCreditLabels.has(simp)) return false;
  for (const root of lyricInstrumentRoots) {
    if (simp.includes(root)) return false;
  }
  return true;
}

export function lyricSpeakerLabels(lrc) {
  const speakers = new Set();
  const unknown = new Map();
  for (const line of splitLyricLines(lrc)) {
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!text) continue;
    const split = lyricSplitLabel(text);
    if (!split) continue;
    if (lyricKnownSpeakers.has(split.label)) {
      speakers.add(split.label);
    } else if (isPlausibleSpeakerName(split.label)) {
      unknown.set(split.label, (unknown.get(split.label) ?? 0) + 1);
    }
  }
  if (unknown.size >= 2) {
    let total = 0;
    let maxHits = 0;
    for (const n of unknown.values()) {
      total += n;
      if (n > maxHits) maxHits = n;
    }
    if (total >= 4 && maxHits >= 2) {
      for (const label of unknown.keys()) speakers.add(label);
    }
  }
  return speakers;
}

const creditLineRe = /^(?:作词|作曲|编曲|制作人|演唱|混音|录音|lyrics by|composed by|written by|produced by|arranged by)\s*[:：]/i;
const genericHanCreditLineRe = /^\p{Script=Han}{1,8}[:：]/u;
const spacedHanCreditLineRe = /^\p{Script=Han}{1,8}[\s\u3000]+[:：]/u;
const copyrightLabelRe = /^(?:OP|SP|OA|SA)[\s\u3000]*[:：]/i;
const bilingualCreditLabelRe = /^\p{Script=Han}{1,8}(?:[\s\u3000]*[&/、][\s\u3000]*\p{Script=Han}{1,8})*[\s\u3000]*[A-Za-z][\s&/.'()\-]*[A-Za-z][A-Za-z\s&/.'()\-]{0,60}[:：]/u;
const joinedHanCreditLabelRe = /^\p{Script=Han}{1,10}(?:[\s\u3000]*[&/、][\s\u3000]*\p{Script=Han}{1,10})+[\s\u3000]*[:：]/u;
const barCreditLabelRe = /^\p{Script=Han}{1,10}[\s\u3000]*[A-Za-z][A-Za-z\s&/.'()\-]{0,60}[A-Za-z][\s\u3000]*[｜|]/u;
const longHanCreditLabelRe = /^\p{Script=Han}{1,10}(?:[\s\u3000]*[A-Za-z][A-Za-z\s&/.'()\-]{0,60}[A-Za-z])?[\s\u3000]*[:：]/u;
const latinCreditLabelRe = /^[A-Za-z][A-Za-z\s&/.'()\-]{0,40}[\s\u3000]*[:：][\s\u3000]*\S/;
const instrumentalPlaceholderRe = /纯音乐|純音樂|没有填词|沒有填詞|无歌词|無歌詞|instrumental(?:\s+only)?|no\s+lyrics/i;
const translationNoticeRe = /(?:^|\s)(?:翻译|翻譯|译者|譯者|校对|校對|润色|潤色|时间轴|時間軸)\s*[:：]|^(?:本歌词|此歌词|以上歌词|歌词由|翻译来自)/i;

export function isCreditLine(text) {
  const s = toSimplified(String(text ?? "").trim());
  return creditLineRe.test(s) || genericHanCreditLineRe.test(s);
}

export function isRelaxedCreditLine(text, speakers) {
  if (speakers?.size) {
    const split = lyricSplitLabel(text);
    if (split && speakers.has(split.label)) return false;
  }
  const s = toSimplified(String(text ?? "").trim());
  return (
    isCreditLine(s) ||
    spacedHanCreditLineRe.test(s) ||
    copyrightLabelRe.test(s) ||
    bilingualCreditLabelRe.test(s)
  );
}

export function isCreditLineWithSpeakers(text, speakers) {
  if (speakers?.size) {
    const split = lyricSplitLabel(text);
    if (split && speakers.has(split.label)) return false;
  }
  return isCreditLine(text);
}

const sectionTagLineRe = /^(?:[\[\(（【]\s*(?:intro|outro|verse(?:\s*\d+)?|pre-?chorus|chorus(?:\s*\d+)?|bridge|hook|interlude|instrumental|solo|refrain|coda|break|drop|rap|spoken|ad-?lib|ending|music)\s*[\]\)）】]|(?:intro|outro|verse\s*\d*|pre-?chorus|chorus\s*\d*|bridge|interlude|instrumental)\s*[:：]?)$/i;
const vocalizationPunctRe = /[♪♫♬♩~～…·•・.,!?！？、。()（）\[\]【】'"“”‘’\-—–_/\\]+/gu;
const pureVocalizationTokenRe = /^(?:o+h+|a+h+|u+h+|m+m+|h+m+|e+h+|y+e+a+h+|y+a+h+|w+o+a+h+|w+h+o+a+|w+o+o+h*o*|l+a+|n+a+|d+a+|b+a+|d+o+|h+a+|h+e+|h+o+|s+h+|y+o+|a+y+e*|e+y+|w+e+y+|u+h+u+h+|m+h+m+|ら+|ラ+|ル+|る+|な+|ナ+|あ+|ア+|お+|オ+|う+|ウ+|ん+|ン+|は+|ハ+|へ+|ヘ+|ふ+|フ+|わ+|ワ+|いぇ+|イェ+|오+|아+|우+|예+|라+|나+|음+|하+|허+)$/iu;
const leadingTitleDashRe = /^[^,，。.!！?？]{1,80}\s+[-–—]\s+[^,，。.!！?？]{1,80}$/;

export function isPureVocalizationLine(text) {
  const cleaned = String(text ?? "").replace(vocalizationPunctRe, " ").trim();
  if (!cleaned) return true;
  const tokens = cleaned.split(/\s+/);
  return tokens.length > 0 && tokens.every((tok) => pureVocalizationTokenRe.test(tok));
}

export function isLeadingTitleHeaderLine(text, index, startMs, lines, speakers) {
  const s = String(text ?? "").trim();
  if (!s || s.length > 120 || index < 0 || index > 1) return false;
  if (!Number.isFinite(startMs) || startMs > 5000) return false;
  if (!Array.isArray(lines) || lines.length < 4) return false;
  if (isRelaxedCreditLine(s, speakers)) return false;
  if (!leadingTitleDashRe.test(s)) return false;
  if (startMs <= 2000) return true;
  for (let j = index + 1; j < Math.min(lines.length, index + 4); j++) {
    const nextText = typeof lines[j] === "string" ? lines[j] : lines[j]?.text;
    if (nextText && isRelaxedCreditLine(nextText, speakers)) return true;
  }
  return false;
}

export function isNonTranslatableLyricLine(text, { index = -1, startMs = Infinity, lines = null, speakers = null } = {}) {
  const s = String(text ?? "").trim();
  if (!s) return true;
  if (isRelaxedCreditLine(s, speakers)) return true;
  if (isLeadingTitleHeaderLine(s, index, startMs, lines, speakers)) return true;
  if (sectionTagLineRe.test(s)) return true;
  const split = lyricSplitLabel(s);
  const sung = split && speakers?.has?.(split.label) ? split.rest : s;
  if (!sung) return true;
  return isPureVocalizationLine(sung);
}

function isCreditTableLine(text, speakers) {
  if (speakers?.size) {
    const split = lyricSplitLabel(text);
    if (split && speakers.has(split.label)) return false;
  }
  const s = toSimplified(String(text ?? "").trim());
  return (
    isRelaxedCreditLine(s, speakers) ||
    joinedHanCreditLabelRe.test(s) ||
    barCreditLabelRe.test(s) ||
    longHanCreditLabelRe.test(s)
  );
}

export function isInstrumentalPlaceholderLyric(lrc) {
  const speakers = lyricSpeakerLabels(lrc);
  let sawPlaceholder = false;
  let sung = 0;
  for (const line of splitLyricLines(lrc)) {
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!text || lrcMetaTagPrefixRe.test(text) || isCreditTableLine(text, speakers)) continue;
    if (instrumentalPlaceholderRe.test(text)) {
      sawPlaceholder = true;
    } else {
      sung++;
    }
  }
  return sawPlaceholder && sung === 0;
}

export function isCreditOnlyLRC(lrc) {
  if (isInstrumentalPlaceholderLyric(lrc)) return true;
  const speakers = lyricSpeakerLabels(lrc);
  let credit = 0;
  let latin = 0;
  let nonCredit = 0;
  for (const line of splitLyricLines(lrc)) {
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!text || lrcMetaTagPrefixRe.test(text)) continue;
    if (isCreditTableLine(text, speakers)) credit++;
    else if (latinCreditLabelRe.test(text)) latin++;
    else nonCredit++;
  }
  if (credit < 2) nonCredit += latin;
  return nonCredit < 3;
}

// Port of Lyrimuse match.go isTimedLRC & helpers.
export function isTimedLRC(s) {
  if (!s) return false;
  let nonEmpty = 0;
  let timedLines = 0;
  const distinct = new Set();
  for (const line of splitLyricLines(s)) {
    if (!line.trim()) continue;
    nonEmpty++;
    const m = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(line);
    if (!m) continue;
    timedLines++;
    if (distinct.size < 3) distinct.add(lrcStampToMs(m[1], m[2], m[3]));
  }
  return timedLines >= 3 && timedLines * 2 >= nonEmpty && distinct.size >= 3;
}

export function timedNonEmptyLRCLines(s) {
  if (!s) return 0;
  let count = 0;
  for (const line of splitLyricLines(s)) {
    const matches = [...line.matchAll(lrcTimestampCaptureRe)];
    if (!matches.length) continue;
    const text = line.replace(lrcTimestampRe, "").trim();
    if (text) count += matches.length;
  }
  return count;
}

export function lastLRCTimestampSecs(s) {
  const speakers = lyricSpeakerLabels(s);
  let lastSung = -1;
  let lastAny = -1;
  const offset = extractLRCOffsetMs(s);
  for (const line of splitLyricLines(s)) {
    const matches = [...line.matchAll(lrcTimestampCaptureRe)];
    if (!matches.length) continue;
    const text = line.replace(lrcTimestampRe, "").trim();
    if (!text) continue;
    const credit = isRelaxedCreditLine(text, speakers);
    for (const m of matches) {
      const ms = Math.max(0, lrcStampToMs(m[1], m[2], m[3]) - offset);
      if (ms > lastAny) lastAny = ms;
      if (!credit && ms > lastSung) lastSung = ms;
    }
  }
  const picked = lastSung >= 0 ? lastSung : lastAny;
  return picked >= 0 ? picked / 1000 : -1;
}

// Baked translation extraction ported from Lyrimuse bakedtranslation.go.
const BAKED_SKIP = 0;
const BAKED_FOREIGN = 1;
const BAKED_HAN = 2;
const BAKED_MIXED = 3;
const bakedLatinWordRe = /[A-Za-z][A-Za-z0-9'’]*/g;

function classifyBakedText(text) {
  let han = 0;
  let foreign = 0;
  let jk = 0;
  for (const ch of String(text ?? "")) {
    if (/\p{Script=Han}/u.test(ch)) han++;
    else if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch)) {
      foreign++;
      jk++;
    } else if (/\p{Script=Latin}/u.test(ch)) {
      foreign++;
    }
  }
  if (!han && !foreign) return { cls: BAKED_SKIP, jk: false };
  if (han > 0 && foreign === 0) return { cls: BAKED_HAN, jk: false };
  if (foreign > 0 && (han === 0 || jk > 0)) return { cls: BAKED_FOREIGN, jk: jk > 0 };
  return { cls: BAKED_MIXED, jk: false };
}

function classifyBakedLine(raw, speakers) {
  const matches = [...raw.matchAll(lrcTimestampCaptureRe)];
  if (!matches.length) {
    return { raw, stamps: "", startMs: -1, text: raw.trim(), cls: BAKED_SKIP, jk: false };
  }
  const stamps = matches.map((m) => m[0]).join("");
  const startMs = lrcStampToMs(matches[0][1], matches[0][2], matches[0][3]);
  const text = raw.replace(lrcTimestampRe, "").trim();
  if (!text || isRelaxedCreditLine(text, speakers)) {
    return { raw, stamps, startMs, text, cls: BAKED_SKIP, jk: false };
  }
  const { cls, jk } = classifyBakedText(text);
  return { raw, stamps, startMs, text, cls, jk };
}

function bakedMixedTranslationOf(text, foreign) {
  const words = String(text ?? "").match(bakedLatinWordRe) ?? [];
  if (!words.length || !foreign) return false;
  const have = new Set((String(foreign).match(bakedLatinWordRe) ?? []).map((w) => w.toLowerCase()));
  for (const w of words) {
    if (!have.has(w.toLowerCase())) return false;
  }
  const stripped = String(text).replace(bakedLatinWordRe, "");
  return classifyBakedText(stripped).cls === BAKED_HAN;
}

function widenKuwoForeignLine(bl) {
  if (bl.cls !== BAKED_MIXED) return;
  let letters = 0;
  for (const ch of bl.text) {
    if (/\p{Script=Han}/u.test(ch)) return;
    if (/\p{L}/u.test(ch)) letters++;
  }
  if (letters >= 2) bl.cls = BAKED_FOREIGN;
}

function sharedStampTranslationText(text, foreign) {
  const split = lyricSplitLabel(text);
  if (split && !split.rest) return false;
  let han = 0;
  let otherLetters = 0;
  for (const ch of text) {
    if (/\p{Script=Han}/u.test(ch)) han++;
    else if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch)) return false;
    else if (/\p{L}/u.test(ch)) otherLetters++;
  }
  if (!han) return false;
  if (!otherLetters) return true;
  return 2 * otherLetters <= han || bakedMixedTranslationOf(text, foreign);
}

// Port of Lyrimuse bakedtranslation.go splitBakedTranslation.
export function splitBakedTranslation(lyrics, artist = "", title = "", yrc = "") {
  if (!lyrics) return { lyrics, tr: "", yrc, count: 0 };
  const speakers = lyricSpeakerLabels(lyrics);
  const parsed = splitLyricLines(lyrics).map((line) => classifyBakedLine(line, speakers));
  const foreignSong = !containsHan(artist) && !containsHan(title);

  let foreign = 0;
  let jkForeign = 0;
  let han = 0;
  let paired = 0;
  let prevClass = BAKED_SKIP;
  for (const bl of parsed) {
    if (bl.cls === BAKED_FOREIGN) {
      foreign++;
      if (bl.jk) jkForeign++;
    } else if (bl.cls === BAKED_HAN) {
      han++;
      if (prevClass === BAKED_FOREIGN) paired++;
    }
    if (bl.cls !== BAKED_SKIP) prevClass = bl.cls;
  }
  if (foreign < 4 || han < 4) return { lyrics, tr: "", yrc, count: 0 };
  const ratio = han / foreign;
  if (ratio < 0.5 || ratio > 1.5) return { lyrics, tr: "", yrc, count: 0 };
  if (paired < 0.7 * han) return { lyrics, tr: "", yrc, count: 0 };
  if (!foreignSong && 2 * jkForeign < foreign) return { lyrics, tr: "", yrc, count: 0 };

  const clean = [];
  const trText = new Map();
  const trOrder = [];
  const removedMs = new Set();
  let lastStamps = "";
  let lastForeign = "";
  prevClass = BAKED_SKIP;
  let count = 0;

  for (const bl of parsed) {
    let cls = bl.cls;
    if (cls === BAKED_MIXED) {
      if (translationNoticeRe.test(bl.text)) continue;
      if (prevClass === BAKED_FOREIGN && bakedMixedTranslationOf(bl.text, lastForeign)) {
        cls = BAKED_HAN;
      }
    }
    if (cls !== BAKED_SKIP) prevClass = cls;
    if (cls === BAKED_HAN) {
      count++;
      if (bl.startMs >= 0) removedMs.add(bl.startMs);
      const stamps = lastStamps || bl.stamps;
      if (stamps) {
        if (trText.has(stamps)) trText.set(stamps, `${trText.get(stamps)} ${bl.text}`);
        else {
          trText.set(stamps, bl.text);
          trOrder.push(stamps);
        }
      }
      continue;
    }
    if (cls === BAKED_FOREIGN) {
      lastStamps = bl.stamps;
      lastForeign = bl.text;
    }
    clean.push(bl.raw);
  }
  const tr = trOrder.map((stamps) => `${stamps}${trText.get(stamps)}`).join("\n");
  let cleanYRC = yrc;
  if (yrc && removedMs.size) {
    cleanYRC = splitLyricLines(yrc)
      .filter((line) => {
        const m = yrcLineTimeRe.exec(line);
        if (!m) return true;
        const start = Number.parseInt(m[1], 10);
        const body = line.slice(m[0].length).replace(yrcWordTokenRe, "").trim();
        if (classifyBakedText(body).cls !== BAKED_HAN) return true;
        for (const ms of removedMs) {
          if (Math.abs(ms - start) <= 80) return false;
        }
        return true;
      })
      .join("\n");
  }
  return { lyrics: clean.join("\n"), tr, yrc: cleanYRC, count };
}

// Port of Lyrimuse bakedtranslation.go splitSharedStampTranslation (primarily for Kuwo).
export function splitSharedStampTranslation(lyrics, known = false) {
  if (!lyrics) return { lyrics, tr: "", count: 0 };
  const speakers = lyricSpeakerLabels(lyrics);
  const parsed = splitLyricLines(lyrics).map((line) => {
    const bl = classifyBakedLine(line, speakers);
    widenKuwoForeignLine(bl);
    return bl;
  });

  const owner = new Array(parsed.length).fill(-1);
  const notice = new Array(parsed.length).fill(false);
  let anchor = -1;
  let prevTaken = false;
  let count = 0;
  let strong = 0;

  for (let i = 0; i < parsed.length; i++) {
    const bl = parsed[i];
    if (!bl.stamps || !bl.text) continue;
    if (bl.cls === BAKED_FOREIGN) {
      anchor = i;
      prevTaken = false;
      continue;
    }
    if (anchor >= 0) {
      const sameStamp = parsed[anchor].startMs === bl.startMs;
      const inRun = prevTaken && bl.startMs >= parsed[anchor].startMs;
      if (sameStamp || inRun) {
        let matched = true;
        if (translationNoticeRe.test(bl.text)) notice[i] = true;
        else if (sharedStampTranslationText(bl.text, parsed[anchor].text)) owner[i] = anchor;
        else matched = false;
        if (matched) {
          count++;
          if (sameStamp) strong++;
          anchor = -1;
          prevTaken = true;
          continue;
        }
      }
    }
    anchor = -1;
  }

  if (!count || (!known && strong < 3)) return { lyrics, tr: "", count: 0 };
  const clean = [];
  const tr = [];
  for (let i = 0; i < parsed.length; i++) {
    if (notice[i]) continue;
    if (owner[i] >= 0) {
      tr.push(`${parsed[owner[i]].stamps}${parsed[i].text}`);
      continue;
    }
    clean.push(parsed[i].raw);
  }
  return { lyrics: clean.join("\n"), tr: tr.join("\n"), count };
}

export function mergeBakedTranslationLRC(a, b) {
  if (!a) return b;
  if (!b) return a;
  const rows = [];
  const at = new Map();
  for (const src of [a, b]) {
    for (const line of splitLyricLines(src)) {
      const m = [...line.matchAll(lrcTimestampCaptureRe)];
      const text = line.replace(lrcTimestampRe, "").trim();
      if (!m.length || !text) continue;
      for (const hit of m) {
        const ms = lrcStampToMs(hit[1], hit[2], hit[3]);
        const stamp = hit[0];
        if (at.has(stamp)) rows[at.get(stamp)].text += ` ${text}`;
        else {
          at.set(stamp, rows.length);
          rows.push({ stamp, ms, text });
        }
      }
    }
  }
  rows.sort((x, y) => x.ms - y.ms);
  return rows.map((r) => `${r.stamp}${r.text}`).join("\n");
}

export function adoptBakedTranslation(candidate, artist = "", title = "") {
  if (!candidate?.lyrics) return candidate;
  const res = splitBakedTranslation(candidate.lyrics, artist, title, candidate.yrc ?? "");
  if (!res.count) return candidate;
  const next = { ...candidate, lyrics: res.lyrics, yrc: res.yrc };
  if (!next.tr && res.tr) {
    next.tr = res.tr;
    next.trLang = "zh";
  }
  return next;
}

export function adoptKuwoBakedTranslation(candidate, artist = "", title = "") {
  let next = adoptBakedTranslation(candidate, artist, title);
  const ownTr = Boolean(next.tr);
  const shared = splitSharedStampTranslation(next.lyrics, ownTr);
  if (!shared.count) return next;
  next = {
    ...next,
    lyrics: shared.lyrics,
    tr: ownTr ? mergeBakedTranslationLRC(next.tr, shared.tr) : shared.tr,
    trLang: ownTr ? (next.trLang || "zh") : "zh",
  };
  return next;
}

// Enhanced LRC / YRC / TTML -> structured YesPlayMusic Lyrics.lines conversion.
export function parseLRC(lrc, tr = "") {
  const offset = extractLRCOffsetMs(lrc);
  const lines = [];
  for (const raw of splitLyricLines(lrc)) {
    const matches = [...raw.matchAll(lrcTimestampCaptureRe)];
    if (!matches.length) continue;
    const text = decodeLyricEntities(raw.replace(lrcTimestampRe, "").trim());
    if (!text) continue;
    for (const m of matches) {
      const start = Math.max(0, lrcStampToMs(m[1], m[2], m[3]) - offset);
      lines.push({ start, text });
    }
  }
  lines.sort((a, b) => a.start - b.start);
  return tr ? attachTranslationLRC(lines, tr) : lines;
}

export function parseYRC(yrc, tr = "") {
  const cleaned = yrcMergeWhitespaceTokens(decodeLyricEntities(normalizeLyricText(yrc)));
  const lines = [];
  for (const raw of splitLyricLines(cleaned)) {
    const line = raw.trim();
    const m = yrcLineTimeRe.exec(line);
    if (!m) continue;
    const start = Number.parseInt(m[1], 10);
    const dur = Number.parseInt(m[2], 10);
    if (!Number.isFinite(start) || start < 0) continue;
    const body = line.slice(m[0].length);
    const marks = [...body.matchAll(yrcWordTokenRe)];
    if (!marks.length) continue;
    const words = [];
    let fullText = "";
    for (let i = 0; i < marks.length; i++) {
      const mk = marks[i];
      const wStart = Number.parseInt(mk[1], 10);
      const wDur = Number.parseInt(mk[2], 10);
      const textStart = mk.index + mk[0].length;
      const textEnd = i + 1 < marks.length ? marks[i + 1].index : body.length;
      const text = body.slice(textStart, textEnd);
      if (!text) continue;
      const safeStart = Math.max(start, Number.isFinite(wStart) ? wStart : start);
      const safeEnd = safeStart + Math.max(0, Number.isFinite(wDur) ? wDur : 0);
      words.push({ start: safeStart, end: safeEnd, text });
      fullText += text;
    }
    const trimmed = fullText.trim();
    if (!trimmed) continue;
    const end = dur > 0 ? start + dur : (words.at(-1)?.end ?? start);
    lines.push({
      start,
      ...(end > start ? { end } : {}),
      text: trimmed,
      ...(words.length ? { words } : {}),
    });
  }
  lines.sort((a, b) => a.start - b.start);
  return tr ? attachTranslationLRC(lines, tr) : lines;
}

export function linesToLRC(lines) {
  return (lines ?? [])
    .filter((l) => l?.text?.trim() && Number.isFinite(l.start))
    .map((l) => `${formatLRCTime(l.start)}${l.text.trim()}`)
    .join("\n");
}

export function linesTranslationsToLRC(lines) {
  return (lines ?? [])
    .filter((l) => l?.translation?.trim() && Number.isFinite(l.start))
    .map((l) => `${formatLRCTime(l.start)}${l.translation.trim()}`)
    .join("\n");
}

// Attach timed translation LRC to structured lines via global nearest-first strict 1:1 matching.
// Never reuses an already-assigned translation line and avoids attaching sung translations to
// leading "Title - Artist" or credit header lines.
export function attachTranslationLRC(lines, trLRC, slackMs = 150) {
  if (!Array.isArray(lines) || !lines.length || !trLRC) return lines;
  const offset = extractLRCOffsetMs(trLRC);
  const trLines = [];
  for (const raw of splitLyricLines(trLRC)) {
    const matches = [...raw.matchAll(lrcTimestampCaptureRe)];
    if (!matches.length) continue;
    const text = decodeLyricEntities(raw.replace(lrcTimestampRe, "").trim());
    if (!text || text === "//") continue;
    for (const m of matches) {
      trLines.push({ start: Math.max(0, lrcStampToMs(m[1], m[2], m[3]) - offset), text });
    }
  }
  if (!trLines.length) return lines;
  trLines.sort((a, b) => a.start - b.start);

  const speakers = lyricSpeakerLabels(linesToLRC(lines));
  const lineIsHeader = lines.map(
    (line, i) =>
      isRelaxedCreditLine(line?.text, speakers) ||
      isLeadingTitleHeaderLine(line?.text, i, line?.start, lines, speakers),
  );
  const trIsCredit = trLines.map((tr) => isRelaxedCreditLine(tr.text, speakers));

  const pairs = [];
  let startK = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.text?.trim() || !Number.isFinite(line.start)) continue;
    const minMs = line.start - slackMs;
    const maxMs = line.start + slackMs;
    while (startK < trLines.length && trLines[startK].start < minMs) startK++;
    for (let k = startK; k < trLines.length && trLines[k].start <= maxMs; k++) {
      const dist = Math.abs(trLines[k].start - line.start);
      if (lineIsHeader[i]) {
        // Header / credit lines only accept an exact-timestamp credit translation, never sung lyrics.
        if (dist > 30 || !trIsCredit[k]) continue;
      } else if (trIsCredit[k] && dist > 30) {
        continue;
      }
      pairs.push({ i, k, dist });
    }
  }

  pairs.sort((a, b) => (a.dist - b.dist) || (a.i - b.i) || (a.k - b.k));
  const assigned = new Array(lines.length).fill("");
  const usedTr = new Array(trLines.length).fill(false);
  for (const p of pairs) {
    if (assigned[p.i] || usedTr[p.k]) continue;
    assigned[p.i] = trLines[p.k].text;
    usedTr[p.k] = true;
  }

  return lines.map((line, i) => (assigned[i] ? { ...line, translation: assigned[i] } : line));
}

// Enhanced TTML parser supporting both Apple Music TTML and AMLL TTML (inline x-translation / x-roman / head translations).
function xmlAttribute(tag, name) {
  return tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`))?.[2];
}

function ttmlMilliseconds(value) {
  if (!value) return undefined;
  const offset = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (offset) {
    const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
    return Math.round(Number(offset[1]) * scale[offset[2] ?? "s"]);
  }
  if (!/^(?:\d+:){1,2}\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
  return Math.round(value.trim().split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000);
}

function decodeXML(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (entity, name) => {
    if (!name.startsWith("#")) return named[name];
    const point = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

function parseTTMLMarkup(markup, { amll = false } = {}) {
  const spans = [];
  const words = [];
  const inlineTranslations = [];
  let previousWord;
  let mainText = "";
  let bgText = "";

  for (const [token] of markup.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/g)) {
    const parent = spans.at(-1);
    if (/^<span\b/i.test(token) && !token.endsWith("/>")) {
      const role = xmlAttribute(token, "ttm:role") ?? "";
      const background = parent?.background || role === "x-bg";
      const isTranslation = parent?.isTranslation || role === "x-translation";
      const isRoman = parent?.isRoman || role === "x-roman";
      let trEntry = parent?.trEntry;
      if (role === "x-translation" && !parent?.isTranslation) {
        trEntry = {
          lang: (xmlAttribute(token, "xml:lang") ?? xmlAttribute(token, "lang") ?? "").trim(),
          text: "",
        };
        inlineTranslations.push(trEntry);
      }
      const start = ttmlMilliseconds(xmlAttribute(token, "begin"));
      const end = ttmlMilliseconds(xmlAttribute(token, "end"));
      let word = parent?.word;
      if (!background && !isTranslation && !isRoman && !word && start !== undefined && end > start) {
        word = { start, end, text: "" };
        words.push(word);
        previousWord = word;
      }
      spans.push({ background, isTranslation, isRoman, trEntry, word });
    } else if (/^<\/span\s*>$/i.test(token)) {
      spans.pop();
    } else {
      let part;
      if (/^<br\b/i.test(token)) part = " ";
      else if (token.startsWith("<![CDATA[")) part = token.slice(9, -3);
      else if (!token.startsWith("<")) part = decodeXML(token);
      else continue;

      if (parent?.isTranslation) {
        if (parent.trEntry) parent.trEntry.text += part;
        continue;
      }
      if (parent?.isRoman) continue;
      if (parent?.background) {
        bgText += part;
        continue;
      }

      mainText += part;
      if (previousWord) previousWord.text += part;
    }
  }

  const timed = words
    .filter((word) => word.text.trim())
    .map((word) => ({ ...word, text: word.text.replace(/\s+/g, " ") }));
  if (timed.length) timed.at(-1).text = timed.at(-1).text.trimEnd();
  // Port of Lyrimuse applemusic.go/amllttml.go: exclude x-bg background vocals from main text
  // when primary sung text exists (prevents breaking LCS translation borrowing).
  const cleanMain = mainText.replace(/\s+/g, " ").trim();
  const cleanBg = bgText.replace(/\s+/g, " ").trim();
  const text = cleanMain || (!amll ? cleanBg : "");
  return {
    text,
    words: timed,
    inlineTranslations: inlineTranslations
      .map((entry) => ({ lang: entry.lang, text: entry.text.replace(/\s+/g, " ").trim() }))
      .filter((entry) => entry.text),
  };
}

export function parseTTMLDetailed(document, language = "en", { amll = false } = {}) {
  const body = String(document ?? "").match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1];
  if (!body) return { lines: [], lrc: "", tr: "", trLang: "", hasWordTiming: false, headTitles: [], headAlbums: [] };

  const target = language === "" ? "" : String(language || "en");
  const headTranslations = new Map();
  let headTrLang = "";
  const blocks = [...document.matchAll(/<translation\b([^>]*)>([\s\S]*?)<\/translation\s*>/gi)]
    .map(([, tag, content]) => ({
      type: (xmlAttribute(tag, "type") ?? "").toLowerCase(),
      language: (xmlAttribute(tag, "xml:lang") ?? xmlAttribute(tag, "lang") ?? "").trim(),
      content,
    }))
    .filter((block) => !block.type || block.type === "subtitle");

  let bestBlock = null;
  let bestRank = -1;
  if (target) {
    for (const block of blocks) {
      const rank = ttmlTranslationLangRank(block.language, target);
      if (rank > bestRank) {
        bestRank = rank;
        bestBlock = block;
      }
    }
  }
  if (bestBlock && bestRank > 0) {
    headTrLang = ttmlTrLangTag(bestBlock.language);
    for (const [, tag, content] of bestBlock.content.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text\s*>/gi)) {
      const key = xmlAttribute(tag, "for");
      const parsedText = parseTTMLMarkup(content, { amll }).text;
      if (key && parsedText) headTranslations.set(key, parsedText);
    }
  }

  const rawLines = [];
  for (const [, tag, content] of body.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p\s*>/gi)) {
    const { text, words, inlineTranslations } = parseTTMLMarkup(content, { amll });
    if (!text) continue;
    const start = ttmlMilliseconds(xmlAttribute(tag, "begin")) ?? words[0]?.start ?? 0;
    const end = ttmlMilliseconds(xmlAttribute(tag, "end")) ?? words.at(-1)?.end;
    const key = xmlAttribute(tag, "itunes:key") ?? "";
    rawLines.push({ start, end, text, words, key, inlineTranslations });
  }
  if (!rawLines.length) {
    return { lines: [], lrc: "", tr: "", trLang: "", hasWordTiming: false, headTitles: [], headAlbums: [] };
  }

  // Pick inline translation language using Lyrimuse amllPickTranslationLang rules.
  let inlineBestLang = "";
  let inlineBestRank = -1;
  let hasAnyInline = false;
  if (target) {
    for (const row of rawLines) {
      for (const trEntry of row.inlineTranslations) {
        hasAnyInline = true;
        if (!trEntry.lang) continue;
        const rank = ttmlTranslationLangRank(trEntry.lang, target);
        if (rank > inlineBestRank) {
          inlineBestRank = rank;
          inlineBestLang = trEntry.lang;
        }
      }
    }
  }

  let hasWordTiming = false;
  let usedInlineTr = false;
  let usedHeadTr = false;
  const allowUntaggedInline = Boolean(target && baseLang(target) === "zh");
  const lines = rawLines.map((row) => {
    if (row.words.length) hasWordTiming = true;
    let translated = "";
    if (target && hasAnyInline) {
      if (inlineBestLang && inlineBestRank > 0) {
        const hit = row.inlineTranslations.find(
          (entry) => entry.lang.toLowerCase() === inlineBestLang.toLowerCase(),
        );
        if (hit) {
          translated = hit.text;
          usedInlineTr = true;
        }
      } else if (!inlineBestLang && allowUntaggedInline) {
        // Untagged inline translation (common in older AMLL Chinese submissions).
        const hit = row.inlineTranslations[0];
        if (hit) {
          translated = hit.text;
          usedInlineTr = true;
        }
      }
    }
    if (target && !translated && row.key && headTranslations.has(row.key)) {
      translated = headTranslations.get(row.key);
      usedHeadTr = true;
    }
    return {
      start: row.start,
      ...(row.end > row.start ? { end: row.end } : {}),
      text: row.text,
      ...(row.words.length ? { words: row.words } : {}),
      ...(translated ? { translation: translated } : {}),
    };
  });

  const headTitles = [];
  const headAlbums = [];
  if (amll) {
    for (const [, tag] of document.matchAll(/<amll:meta\b([^>]*)\/?>/gi)) {
      const k = xmlAttribute(tag, "key");
      const v = decodeXML(xmlAttribute(tag, "value") ?? "").trim();
      if (!v) continue;
      if (k === "musicName") headTitles.push(v);
      else if (k === "album") headAlbums.push(v);
    }
  }

  const lrc = linesToLRC(lines);
  const tr = linesTranslationsToLRC(lines);
  let trLang = "";
  if (usedInlineTr) {
    trLang = inlineBestLang ? ttmlTrLangTag(inlineBestLang) : (cjkRatio(tr) > 0.3 ? "zh" : "");
  } else if (usedHeadTr) {
    trLang = headTrLang;
  }
  return { lines, lrc, tr, trLang, hasWordTiming, headTitles, headAlbums };
}

export function parseTTML(document, language = "en") {
  return parseTTMLDetailed(document, language, { amll: false }).lines;
}

// Sanitize structured lines for YesPlayMusic 3.2.0 (`lookup_lyrics.go` & `convert.go`).
export function sanitizeLines(lines) {
  const out = [];
  let prev = 0;
  for (const line of lines ?? []) {
    if (out.length >= MAX_LYRICS_LINES) break;
    const text = String(line?.text ?? "").trim();
    if (!text || !Number.isInteger(line.start) || line.start < 0 || line.start > MAX_MS) continue;
    const start = Math.max(prev, line.start);
    const end = Number.isInteger(line.end) && line.end >= start && line.end <= MAX_MS ? line.end : undefined;
    let words = [];
    if (Array.isArray(line.words)) {
      let prevW = 0;
      for (const w of line.words) {
        if (words.length >= MAX_WORDS_PER_LINE) break;
        if (!w?.text || !Number.isInteger(w.start) || w.start < 0 || w.start > MAX_MS) continue;
        const ws = Math.max(prevW, w.start);
        const we = Number.isInteger(w.end) && w.end >= ws && w.end <= MAX_MS ? w.end : undefined;
        words.push({ start: ws, ...(we !== undefined ? { end: we } : {}), text: w.text });
        prevW = ws;
      }
    }
    const translation = typeof line.translation === "string" && line.translation.trim()
      ? line.translation.trim()
      : undefined;
    out.push({
      start,
      ...(end !== undefined ? { end } : {}),
      text,
      ...(words.length ? { words } : {}),
      ...(translation ? { translation } : {}),
    });
    prev = start;
  }
  return out;
}

// Enforce YesPlayMusic MaxLyricsBytes (256 KiB): drop word timings first if payload exceeds budget.
export function fitLyricsBudget(lines) {
  const sanitized = sanitizeLines(lines);
  if (!sanitized.length) return [];
  const encodedLen = (list) => {
    const json = JSON.stringify({ lines: list });
    let bytes = 0;
    for (let i = 0; i < json.length; i++) {
      const code = json.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  };
  if (encodedLen(sanitized) <= MAX_LYRICS_BYTES - 2048) return sanitized;
  // Drop word-level arrays first to stay well inside 256 KB while keeping all lines + translations.
  const withoutWords = sanitized.map(({ words: _words, ...rest }) => rest);
  if (encodedLen(withoutWords) <= MAX_LYRICS_BYTES - 2048) return withoutWords;
  // Final safety cap: truncate trailing lines if extraordinarily huge.
  const trimmed = [];
  for (const row of withoutWords) {
    trimmed.push(row);
    if (encodedLen(trimmed) > MAX_LYRICS_BYTES - 4096) {
      trimmed.pop();
      break;
    }
  }
  return trimmed;
}

// ============================================================================
// QQ Music QRC & Kugou KRC Parsers (Ported from Lyrimuse qq.go & kugou.go)
// ============================================================================

const qrcLineHeadRe = /^\[(\d+),(\d+)\]/;
const qrcWordTimingRe = /\((\d+),(\d+)\)/g;
const krcLineRe = /^\[(\d+),(\d+)\](.*)$/;
const krcWordRe = /<(-?\d+),(\d+),(\d+)>/g;
const krcLanguageLineRe = /^\[language:(.*)\]$/;
const tmeNoticeRe = /TME享有本翻译|翻译作品的著作权|著作权归|^(?:翻译|翻譯|译者|譯者)\s*[:：]/i;

function isAuxTranslationNotice(text) {
  return translationNoticeRe.test(text) || tmeNoticeRe.test(text);
}

function formatLRCTimeMs3(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const totalSec = Math.floor(safe / 1000);
  const mm = Math.floor(totalSec / 60);
  const ss = totalSec % 60;
  const frac = safe % 1000;
  return `[${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(frac).padStart(3, "0")}]`;
}

export function extractQRCLyricContent(xmlText) {
  const s = String(xmlText ?? "");
  const start = s.indexOf('LyricContent="');
  if (start < 0) return "";
  let seg = s.slice(start);
  const next = seg.indexOf("<Lyric_");
  if (next >= 0) seg = seg.slice(0, next);
  const m = /LyricContent="([\s\S]*)"\s*\/>/.exec(seg);
  return m ? decodeLyricEntities(m[1]) : "";
}

export function qrcToLineLRC(qrc) {
  const out = [];
  for (const raw of splitLyricLines(qrc)) {
    const line = raw.trim();
    if (/^\[offset:/i.test(line)) {
      out.push(line);
      continue;
    }
    const m = qrcLineHeadRe.exec(line);
    if (!m) continue;
    const startMs = Number.parseInt(m[1], 10);
    if (!Number.isFinite(startMs)) continue;
    const text = decodeLyricEntities(line.slice(m[0].length).replace(qrcWordTimingRe, "")).replace(/\s+/g, " ").trim();
    if (!text || text === "//" || isAuxTranslationNotice(text)) continue;
    out.push(`${formatLRCTimeMs3(startMs)}${text}`);
  }
  return out.join("\n");
}

export function qrcToYRC(qrc) {
  const out = [];
  for (const raw of splitLyricLines(qrc)) {
    const line = raw.trim();
    const headMatch = qrcLineHeadRe.exec(line);
    if (!headMatch) {
      out.push(line);
      continue;
    }
    const head = headMatch[0];
    const body = line.slice(head.length);
    const marks = [...body.matchAll(qrcWordTimingRe)];
    if (!marks.length) continue;
    let built = head;
    let prev = 0;
    for (const mk of marks) {
      const word = decodeLyricEntities(body.slice(prev, mk.index));
      built += `(${mk[1]},${mk[2]},0)${word}`;
      prev = mk.index + mk[0].length;
    }
    out.push(built);
  }
  return yrcMergeWhitespaceTokens(out.join("\n"));
}

export function cleanQQAuxiliaryLRC(rawPlain) {
  let plain = normalizeLyricText(String(rawPlain ?? ""));
  if (!plain) return "";
  const extracted = extractQRCLyricContent(plain);
  if (extracted) plain = normalizeLyricText(extracted);
  const hasQrcLines = splitLyricLines(plain).some((l) => qrcLineHeadRe.test(l.trim()));
  let lrc;
  if (hasQrcLines) {
    lrc = qrcToLineLRC(plain);
  } else {
    const out = [];
    for (const raw of splitLyricLines(plain)) {
      const trimmed = raw.trim();
      if (/^\[offset:/i.test(trimmed)) {
        out.push(trimmed);
        continue;
      }
      if (!trimmed.startsWith("[") || !lrcTimestampRe.test(trimmed)) continue;
      lrcTimestampRe.lastIndex = 0;
      const text = decodeLyricEntities(trimmed.replace(lrcTimestampRe, "").trim());
      if (!text || text === "//" || isAuxTranslationNotice(text)) continue;
      out.push(trimmed);
    }
    lrc = out.join("\n");
  }
  return isTimedLRC(lrc) ? lrc : "";
}

export function parseQRCContent(xmlOrQrc, trLrc = "") {
  const extracted = extractQRCLyricContent(xmlOrQrc) || String(xmlOrQrc ?? "");
  const normalized = normalizeLyricText(extracted);
  if (!normalized) return { lrc: "", yrc: "", tr: trLrc, hasWordTiming: false, lines: [] };
  const lrc = qrcToLineLRC(normalized);
  if (!isTimedLRC(lrc)) return { lrc: "", yrc: "", tr: trLrc, hasWordTiming: false, lines: [] };
  const yrc = qrcToYRC(normalized);
  const yrcLines = parseYRC(yrc, trLrc);
  if (yrcLines.length >= 3) {
    return { lrc, yrc, tr: trLrc, hasWordTiming: true, lines: yrcLines };
  }
  return { lrc, yrc: "", tr: trLrc, hasWordTiming: false, lines: parseLRC(lrc, trLrc) };
}

// Port of Lyrimuse kugou.go KRC language track & word-timing parser (also used by Soda Music).
export function parseKRCContent(rawKrc, externalTr = "") {
  const normalized = normalizeLyricText(String(rawKrc ?? ""));
  if (!normalized) return { lrc: "", yrc: "", tr: "", hasWordTiming: false, lines: [] };

  let langB64 = "";
  const restLines = [];
  for (const line of splitLyricLines(normalized)) {
    const m = krcLanguageLineRe.exec(line.trim());
    if (m && !langB64) {
      langB64 = m[1].trim();
      continue;
    }
    restLines.push(line);
  }

  const timedStarts = [];
  const lrcRows = [];
  const yrcRows = [];
  for (const raw of restLines) {
    const trimmed = raw.trim();
    const m = krcLineRe.exec(trimmed);
    if (!m) continue;
    const lineStart = Number.parseInt(m[1], 10);
    const lineDur = Number.parseInt(m[2], 10);
    const body = m[3];
    if (!Number.isFinite(lineStart)) continue;
    if (body.trimStart().startsWith("<") || body.trimStart().startsWith("(")) {
      timedStarts.push(lineStart);
    }
    const marks = [...body.matchAll(krcWordRe)];
    if (!marks.length) continue;

    let plainText = "";
    let yrcLine = `[${lineStart},${lineDur}]`;
    for (let i = 0; i < marks.length; i++) {
      const mk = marks[i];
      const relStart = Number.parseInt(mk[1], 10) || 0;
      const wDur = Number.parseInt(mk[2], 10) || 0;
      const wFlag = mk[3] ?? "0";
      const textStart = mk.index + mk[0].length;
      const textEnd = i + 1 < marks.length ? marks[i + 1].index : body.length;
      const word = decodeLyricEntities(body.slice(textStart, textEnd));
      const absStart = Math.max(0, lineStart + relStart);
      plainText += word;
      yrcLine += `(${absStart},${wDur},${wFlag})${word}`;
    }
    const cleanText = plainText.replace(/\s+/g, " ").trim();
    if (!cleanText) continue;
    lrcRows.push(`${formatLRCTimeMs3(lineStart)}${cleanText}`);
    yrcRows.push(yrcLine);
  }

  const lrc = lrcRows.join("\n");
  if (!isTimedLRC(lrc)) return { lrc: "", yrc: "", tr: "", hasWordTiming: false, lines: [] };

  let tr = "";
  if (langB64 && timedStarts.length) {
    try {
      const payload = JSON.parse(bytesToUtf8(base64ToBytes(langB64)));
      const track = (payload?.content ?? []).find((t) => t?.type === 1 && Array.isArray(t?.lyricContent));
      if (track && track.lyricContent.length === timedStarts.length) {
        const trRows = [];
        for (let i = 0; i < track.lyricContent.length; i++) {
          const frags = Array.isArray(track.lyricContent[i]) ? track.lyricContent[i] : [];
          const text = decodeLyricEntities(frags.join("")).replace(/\s+/g, " ").trim();
          if (!text || text === "//" || isAuxTranslationNotice(text)) continue;
          trRows.push(`${formatLRCTimeMs3(timedStarts[i])}${text}`);
        }
        const candidateTr = trRows.join("\n");
        if (isTimedLRC(candidateTr)) tr = candidateTr;
      }
    } catch {
      // Ignore malformed [language:] payload.
    }
  }
  if (!tr && externalTr && isTimedLRC(externalTr)) {
    tr = externalTr;
  }

  const yrc = yrcMergeWhitespaceTokens(yrcRows.join("\n"));
  const yrcLines = parseYRC(yrc, tr);
  if (yrcLines.length >= 3) {
    return { lrc, yrc, tr, hasWordTiming: true, lines: yrcLines };
  }
  return { lrc, yrc: "", tr, hasWordTiming: false, lines: parseLRC(lrc, tr) };
}

// ============================================================================
// Migu Music LRC Metadata Stripping & MRC Parser (Ported from migu.go & migumrc.go)
// ============================================================================

const miguMetaLineRe = /^(歌曲名|歌手名)(\s|[:：]|$)|^@migu music@$/;
const miguMetaLineStampRe = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g;
const miguMetaLineStampTestRe = /\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/;

export function stripMiguMetaLines(lrc) {
  const out = [];
  for (const line of splitLyricLines(lrc)) {
    const hasStamp = miguMetaLineStampTestRe.test(line);
    const text = line.replace(miguMetaLineStampRe, "").trim();
    if ((!text && !hasStamp) || miguMetaLineRe.test(text)) continue;
    out.push(line.replace(/[ \t]+$/, ""));
  }
  return out.join("\n");
}

export function parseMiguMRCContent(mrcText, trLrc = "") {
  const normalized = normalizeLyricText(String(mrcText ?? ""));
  if (!normalized) return { lrc: "", yrc: "", tr: trLrc, hasWordTiming: false, lines: [] };
  const kept = [];
  let timed = false;
  for (const raw of splitLyricLines(normalized)) {
    const line = raw.trim();
    const m = qrcLineHeadRe.exec(line);
    if (!m) continue;
    if (m[1] === "0" && m[2] === "0") continue;
    const body = line.slice(m[0].length);
    qrcWordTimingRe.lastIndex = 0;
    if (!qrcWordTimingRe.test(body)) continue;
    timed = true;
    kept.push(line);
  }
  if (!timed) return { lrc: "", yrc: "", tr: trLrc, hasWordTiming: false, lines: [] };
  return parseQRCContent(kept.join("\n"), trLrc);
}
