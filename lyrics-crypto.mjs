// Pure-JS Zlib/DEFLATE inflate, QQ Music QRC 3DES decrypt, Kugou KRC decrypt, and Migu MRC XXTEA decrypt.
// Zero Node built-ins; runs natively in QuickJS-ng.
// - QRC 3DES bit-table & key ported from Yudaotor/lyrimuse (GPL-3.0): des3_qmusic.go, qq.go
// - KRC XOR key & format ported from Yudaotor/lyrimuse (GPL-3.0): kugou.go
// - Migu MRC 64-bit signed XXTEA decrypt ported from Yudaotor/lyrimuse (GPL-3.0): migumrc.go

const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const KRC_XOR_KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69];
const QRC_DES_KEY_STR = "!@#)(*$%123ZXC!@!@#)(NHL";

export function utf8ToBytes(str) {
  const s = String(str ?? "");
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

export function bytesToUtf8(bytes) {
  if (typeof TextDecoder === "function") {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      // Fall through to pure JS decoder.
    }
  }
  const chunks = [];
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      out += String.fromCodePoint(cp);
    } else {
      out += "\ufffd";
    }
    if (out.length >= 16384) {
      chunks.push(out);
      out = "";
    }
  }
  if (out) chunks.push(out);
  return chunks.join("");
}

export function base64ToBytes(b64) {
  const clean = String(b64 ?? "").replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function utf8ToBase64(str) {
  return bytesToBase64(utf8ToBytes(str));
}

function hexToBytes(hex) {
  const clean = String(hex ?? "").trim();
  if (!clean || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const v = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}

// ============================================================================
// Pure-JS RFC 1950 (Zlib) / RFC 1951 (DEFLATE) Inflate
// ============================================================================

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildHuffman(lengths, numSyms) {
  const counts = new Int32Array(16);
  let maxLen = 0;
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i];
    if (l > 0) {
      counts[l]++;
      if (l > maxLen) maxLen = l;
    }
  }
  const offsets = new Int32Array(16);
  let total = 0;
  for (let bits = 1; bits <= 15; bits++) {
    offsets[bits] = total;
    total += counts[bits];
  }
  const syms = new Int32Array(total);
  const next = offsets.slice();
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i];
    if (l > 0) syms[next[l]++] = i;
  }
  return { counts, syms, maxLen };
}

let fixedLitTree;
let fixedDistTree;
function ensureFixedTrees() {
  if (fixedLitTree) return;
  const lit = new Uint8Array(288);
  for (let i = 0; i <= 143; i++) lit[i] = 8;
  for (let i = 144; i <= 255; i++) lit[i] = 9;
  for (let i = 256; i <= 279; i++) lit[i] = 7;
  for (let i = 280; i <= 287; i++) lit[i] = 8;
  fixedLitTree = buildHuffman(lit, 288);
  const dist = new Uint8Array(32).fill(5);
  fixedDistTree = buildHuffman(dist, 32);
}

export function inflateZlib(src, maxBytes = MAX_DECOMPRESSED_BYTES) {
  if (!(src instanceof Uint8Array) || src.length < 6) return null;
  const cmf = src[0];
  const flg = src[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0) return null;
  let pos = 2;
  if (flg & 0x20) pos += 4; // preset dictionary header
  if (pos >= src.length) return null;

  let bitBuf = 0;
  let bitLen = 0;
  const readBits = (n) => {
    while (bitLen < n) {
      if (pos >= src.length) throw new Error("truncated deflate");
      bitBuf |= src[pos++] << bitLen;
      bitLen += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitLen -= n;
    return val;
  };
  const decodeSym = (tree) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tree.maxLen; len++) {
      code |= readBits(1);
      const count = tree.counts[len];
      if (code - count < first) return tree.syms[index + (code - first)];
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("invalid huffman code");
  };

  let out = new Uint8Array(Math.min(Math.max(src.length * 4, 1024), maxBytes));
  let outLen = 0;
  const ensureCap = (need) => {
    if (outLen + need > maxBytes) throw new Error("decompressed size exceeded");
    if (outLen + need <= out.length) return;
    let cap = out.length;
    while (cap < outLen + need) cap = Math.min(cap * 2, maxBytes);
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, outLen));
    out = next;
  };

  try {
    let bfinal = 0;
    while (!bfinal) {
      bfinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        bitBuf = 0;
        bitLen = 0;
        if (pos + 4 > src.length) return null;
        const len = src[pos] | (src[pos + 1] << 8);
        const nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xffff) !== nlen || pos + len > src.length) return null;
        ensureCap(len);
        out.set(src.subarray(pos, pos + len), outLen);
        pos += len;
        outLen += len;
      } else if (btype === 1 || btype === 2) {
        let litTree;
        let distTree;
        if (btype === 1) {
          ensureFixedTrees();
          litTree = fixedLitTree;
          distTree = fixedDistTree;
        } else {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          const clLens = new Uint8Array(19);
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
          const clTree = buildHuffman(clLens, 19);
          const total = hlit + hdist;
          const lengths = new Uint8Array(total);
          let idx = 0;
          while (idx < total) {
            const sym = decodeSym(clTree);
            if (sym < 16) {
              lengths[idx++] = sym;
            } else if (sym === 16) {
              if (idx === 0) return null;
              const rep = readBits(2) + 3;
              const prev = lengths[idx - 1];
              for (let r = 0; r < rep && idx < total; r++) lengths[idx++] = prev;
            } else if (sym === 17) {
              const rep = readBits(3) + 3;
              idx = Math.min(idx + rep, total);
            } else if (sym === 18) {
              const rep = readBits(7) + 11;
              idx = Math.min(idx + rep, total);
            } else {
              return null;
            }
          }
          litTree = buildHuffman(lengths, hlit);
          distTree = buildHuffman(lengths.subarray(hlit), hdist);
        }

        while (true) {
          const sym = decodeSym(litTree);
          if (sym < 256) {
            ensureCap(1);
            out[outLen++] = sym;
          } else if (sym === 256) {
            break;
          } else {
            const li = sym - 257;
            if (li < 0 || li >= LEN_BASE.length) return null;
            const length = LEN_BASE[li] + (LEN_EXTRA[li] ? readBits(LEN_EXTRA[li]) : 0);
            const di = decodeSym(distTree);
            if (di < 0 || di >= DIST_BASE.length) return null;
            const dist = DIST_BASE[di] + (DIST_EXTRA[di] ? readBits(DIST_EXTRA[di]) : 0);
            if (dist <= 0 || dist > outLen) return null;
            ensureCap(length);
            for (let k = 0; k < length; k++) {
              out[outLen] = out[outLen - dist];
              outLen++;
            }
          }
        }
      } else {
        return null;
      }
    }
    return out.subarray(0, outLen);
  } catch {
    return null;
  }
}

// ============================================================================
// QQ Music QRC 3DES Decrypt (Exact port of Lyrimuse des3_qmusic.go)
// ============================================================================

const QM_SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
    0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
    15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
    3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
    13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
    13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
    1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
    13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
    3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
    14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
    11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
    10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
    4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
    13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
    6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
    1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
    2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

const QM_KEY_RND_SHIFT = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const QM_KEY_PERM_C = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
const QM_KEY_PERM_D = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
const QM_KEY_COMP = [
  13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1,
  40, 51, 30, 36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31,
];

function qmBitnum(a, off, b, c) {
  return (((a[off + ((b >>> 5) * 4) + 3 - ((b & 31) >>> 3)] >>> (7 - (b & 7))) & 1) << c) >>> 0;
}

function qmBitnumIntr(a, b, c) {
  return (((a >>> (31 - b)) & 1) << c) >>> 0;
}

function qmBitnumIntl(a, b, c) {
  return (((a << b) & 0x80000000) >>> c) >>> 0;
}

function qmSboxBit(a) {
  return (a & 32) | ((a & 31) >>> 1) | ((a & 1) << 4);
}

function qmInitialPermutation(data, off) {
  const s0 = (
    qmBitnum(data, off, 57, 31) | qmBitnum(data, off, 49, 30) | qmBitnum(data, off, 41, 29) | qmBitnum(data, off, 33, 28) |
    qmBitnum(data, off, 25, 27) | qmBitnum(data, off, 17, 26) | qmBitnum(data, off, 9, 25) | qmBitnum(data, off, 1, 24) |
    qmBitnum(data, off, 59, 23) | qmBitnum(data, off, 51, 22) | qmBitnum(data, off, 43, 21) | qmBitnum(data, off, 35, 20) |
    qmBitnum(data, off, 27, 19) | qmBitnum(data, off, 19, 18) | qmBitnum(data, off, 11, 17) | qmBitnum(data, off, 3, 16) |
    qmBitnum(data, off, 61, 15) | qmBitnum(data, off, 53, 14) | qmBitnum(data, off, 45, 13) | qmBitnum(data, off, 37, 12) |
    qmBitnum(data, off, 29, 11) | qmBitnum(data, off, 21, 10) | qmBitnum(data, off, 13, 9) | qmBitnum(data, off, 5, 8) |
    qmBitnum(data, off, 63, 7) | qmBitnum(data, off, 55, 6) | qmBitnum(data, off, 47, 5) | qmBitnum(data, off, 39, 4) |
    qmBitnum(data, off, 31, 3) | qmBitnum(data, off, 23, 2) | qmBitnum(data, off, 15, 1) | qmBitnum(data, off, 7, 0)
  ) >>> 0;
  const s1 = (
    qmBitnum(data, off, 56, 31) | qmBitnum(data, off, 48, 30) | qmBitnum(data, off, 40, 29) | qmBitnum(data, off, 32, 28) |
    qmBitnum(data, off, 24, 27) | qmBitnum(data, off, 16, 26) | qmBitnum(data, off, 8, 25) | qmBitnum(data, off, 0, 24) |
    qmBitnum(data, off, 58, 23) | qmBitnum(data, off, 50, 22) | qmBitnum(data, off, 42, 21) | qmBitnum(data, off, 34, 20) |
    qmBitnum(data, off, 26, 19) | qmBitnum(data, off, 18, 18) | qmBitnum(data, off, 10, 17) | qmBitnum(data, off, 2, 16) |
    qmBitnum(data, off, 60, 15) | qmBitnum(data, off, 52, 14) | qmBitnum(data, off, 44, 13) | qmBitnum(data, off, 36, 12) |
    qmBitnum(data, off, 28, 11) | qmBitnum(data, off, 20, 10) | qmBitnum(data, off, 12, 9) | qmBitnum(data, off, 4, 8) |
    qmBitnum(data, off, 62, 7) | qmBitnum(data, off, 54, 6) | qmBitnum(data, off, 46, 5) | qmBitnum(data, off, 38, 4) |
    qmBitnum(data, off, 30, 3) | qmBitnum(data, off, 22, 2) | qmBitnum(data, off, 14, 1) | qmBitnum(data, off, 6, 0)
  ) >>> 0;
  return [s0, s1];
}

function qmInversePermutation(s0, s1, out, off) {
  out[off + 3] = (qmBitnumIntr(s1, 7, 7) | qmBitnumIntr(s0, 7, 6) | qmBitnumIntr(s1, 15, 5) |
    qmBitnumIntr(s0, 15, 4) | qmBitnumIntr(s1, 23, 3) | qmBitnumIntr(s0, 23, 2) |
    qmBitnumIntr(s1, 31, 1) | qmBitnumIntr(s0, 31, 0)) & 0xff;
  out[off + 2] = (qmBitnumIntr(s1, 6, 7) | qmBitnumIntr(s0, 6, 6) | qmBitnumIntr(s1, 14, 5) |
    qmBitnumIntr(s0, 14, 4) | qmBitnumIntr(s1, 22, 3) | qmBitnumIntr(s0, 22, 2) |
    qmBitnumIntr(s1, 30, 1) | qmBitnumIntr(s0, 30, 0)) & 0xff;
  out[off + 1] = (qmBitnumIntr(s1, 5, 7) | qmBitnumIntr(s0, 5, 6) | qmBitnumIntr(s1, 13, 5) |
    qmBitnumIntr(s0, 13, 4) | qmBitnumIntr(s1, 21, 3) | qmBitnumIntr(s0, 21, 2) |
    qmBitnumIntr(s1, 29, 1) | qmBitnumIntr(s0, 29, 0)) & 0xff;
  out[off + 0] = (qmBitnumIntr(s1, 4, 7) | qmBitnumIntr(s0, 4, 6) | qmBitnumIntr(s1, 12, 5) |
    qmBitnumIntr(s0, 12, 4) | qmBitnumIntr(s1, 20, 3) | qmBitnumIntr(s0, 20, 2) |
    qmBitnumIntr(s1, 28, 1) | qmBitnumIntr(s0, 28, 0)) & 0xff;
  out[off + 7] = (qmBitnumIntr(s1, 3, 7) | qmBitnumIntr(s0, 3, 6) | qmBitnumIntr(s1, 11, 5) |
    qmBitnumIntr(s0, 11, 4) | qmBitnumIntr(s1, 19, 3) | qmBitnumIntr(s0, 19, 2) |
    qmBitnumIntr(s1, 27, 1) | qmBitnumIntr(s0, 27, 0)) & 0xff;
  out[off + 6] = (qmBitnumIntr(s1, 2, 7) | qmBitnumIntr(s0, 2, 6) | qmBitnumIntr(s1, 10, 5) |
    qmBitnumIntr(s0, 10, 4) | qmBitnumIntr(s1, 18, 3) | qmBitnumIntr(s0, 18, 2) |
    qmBitnumIntr(s1, 26, 1) | qmBitnumIntr(s0, 26, 0)) & 0xff;
  out[off + 5] = (qmBitnumIntr(s1, 1, 7) | qmBitnumIntr(s0, 1, 6) | qmBitnumIntr(s1, 9, 5) |
    qmBitnumIntr(s0, 9, 4) | qmBitnumIntr(s1, 17, 3) | qmBitnumIntr(s0, 17, 2) |
    qmBitnumIntr(s1, 25, 1) | qmBitnumIntr(s0, 25, 0)) & 0xff;
  out[off + 4] = (qmBitnumIntr(s1, 0, 7) | qmBitnumIntr(s0, 0, 6) | qmBitnumIntr(s1, 8, 5) |
    qmBitnumIntr(s0, 8, 4) | qmBitnumIntr(s1, 16, 3) | qmBitnumIntr(s0, 16, 2) |
    qmBitnumIntr(s1, 24, 1) | qmBitnumIntr(s0, 24, 0)) & 0xff;
}

function qmF(state, key) {
  const t1 = (
    qmBitnumIntl(state, 31, 0) | ((state & 0xf0000000) >>> 1) | qmBitnumIntl(state, 4, 5) |
    qmBitnumIntl(state, 3, 6) | ((state & 0x0f000000) >>> 3) | qmBitnumIntl(state, 8, 11) |
    qmBitnumIntl(state, 7, 12) | ((state & 0x00f00000) >>> 5) | qmBitnumIntl(state, 12, 17) |
    qmBitnumIntl(state, 11, 18) | ((state & 0x000f0000) >>> 7) | qmBitnumIntl(state, 16, 23)
  ) >>> 0;
  const t2 = (
    qmBitnumIntl(state, 15, 0) | ((state & 0x0000f000) << 15) | qmBitnumIntl(state, 20, 5) |
    qmBitnumIntl(state, 19, 6) | ((state & 0x00000f00) << 13) | qmBitnumIntl(state, 24, 11) |
    qmBitnumIntl(state, 23, 12) | ((state & 0x000000f0) << 11) | qmBitnumIntl(state, 28, 17) |
    qmBitnumIntl(state, 27, 18) | ((state & 0x0000000f) << 9) | qmBitnumIntl(state, 0, 23)
  ) >>> 0;

  const l0 = ((t1 >>> 24) & 0xff) ^ key[0];
  const l1 = ((t1 >>> 16) & 0xff) ^ key[1];
  const l2 = ((t1 >>> 8) & 0xff) ^ key[2];
  const l3 = ((t2 >>> 24) & 0xff) ^ key[3];
  const l4 = ((t2 >>> 16) & 0xff) ^ key[4];
  const l5 = ((t2 >>> 8) & 0xff) ^ key[5];

  const s = (
    ((QM_SBOX[0][qmSboxBit(l0 >>> 2)] << 28) >>> 0) |
    ((QM_SBOX[1][qmSboxBit(((l0 & 0x03) << 4) | (l1 >>> 4))] << 24) >>> 0) |
    ((QM_SBOX[2][qmSboxBit(((l1 & 0x0f) << 2) | (l2 >>> 6))] << 20) >>> 0) |
    ((QM_SBOX[3][qmSboxBit(l2 & 0x3f)] << 16) >>> 0) |
    ((QM_SBOX[4][qmSboxBit(l3 >>> 2)] << 12) >>> 0) |
    ((QM_SBOX[5][qmSboxBit(((l3 & 0x03) << 4) | (l4 >>> 4))] << 8) >>> 0) |
    ((QM_SBOX[6][qmSboxBit(((l4 & 0x0f) << 2) | (l5 >>> 6))] << 4) >>> 0) |
    (QM_SBOX[7][qmSboxBit(l5 & 0x3f)] >>> 0)
  ) >>> 0;

  return (
    qmBitnumIntl(s, 15, 0) | qmBitnumIntl(s, 6, 1) | qmBitnumIntl(s, 19, 2) |
    qmBitnumIntl(s, 20, 3) | qmBitnumIntl(s, 28, 4) | qmBitnumIntl(s, 11, 5) |
    qmBitnumIntl(s, 27, 6) | qmBitnumIntl(s, 16, 7) | qmBitnumIntl(s, 0, 8) |
    qmBitnumIntl(s, 14, 9) | qmBitnumIntl(s, 22, 10) | qmBitnumIntl(s, 25, 11) |
    qmBitnumIntl(s, 4, 12) | qmBitnumIntl(s, 17, 13) | qmBitnumIntl(s, 30, 14) |
    qmBitnumIntl(s, 9, 15) | qmBitnumIntl(s, 1, 16) | qmBitnumIntl(s, 7, 17) |
    qmBitnumIntl(s, 23, 18) | qmBitnumIntl(s, 13, 19) | qmBitnumIntl(s, 31, 20) |
    qmBitnumIntl(s, 26, 21) | qmBitnumIntl(s, 2, 22) | qmBitnumIntl(s, 8, 23) |
    qmBitnumIntl(s, 18, 24) | qmBitnumIntl(s, 12, 25) | qmBitnumIntl(s, 29, 26) |
    qmBitnumIntl(s, 5, 27) | qmBitnumIntl(s, 21, 28) | qmBitnumIntl(s, 10, 29) |
    qmBitnumIntl(s, 3, 30) | qmBitnumIntl(s, 24, 31)
  ) >>> 0;
}

function qmKeySchedule(key, off, encrypt) {
  const schedule = Array.from({ length: 16 }, () => new Int32Array(6));
  let c = 0;
  let d = 0;
  for (let i = 0; i < 28; i++) {
    c = (c | qmBitnum(key, off, QM_KEY_PERM_C[i], 31 - i)) >>> 0;
    d = (d | qmBitnum(key, off, QM_KEY_PERM_D[i], 31 - i)) >>> 0;
  }
  for (let i = 0; i < 16; i++) {
    const shift = QM_KEY_RND_SHIFT[i];
    c = (((c << shift) | (c >>> (28 - shift))) & 0xfffffff0) >>> 0;
    d = (((d << shift) | (d >>> (28 - shift))) & 0xfffffff0) >>> 0;
    const target = encrypt ? i : 15 - i;
    const rk = schedule[target];
    for (let j = 0; j < 24; j++) {
      rk[j >>> 3] |= qmBitnumIntr(c, QM_KEY_COMP[j], 7 - (j & 7));
    }
    for (let j = 24; j < 48; j++) {
      rk[j >>> 3] |= qmBitnumIntr(d, QM_KEY_COMP[j] - 27, 7 - (j & 7));
    }
  }
  return schedule;
}

let cachedQrcSchedules;
function ensureQrcSchedules() {
  if (cachedQrcSchedules) return cachedQrcSchedules;
  const keyBytes = utf8ToBytes(QRC_DES_KEY_STR);
  cachedQrcSchedules = [
    qmKeySchedule(keyBytes, 16, false),
    qmKeySchedule(keyBytes, 8, true),
    qmKeySchedule(keyBytes, 0, false),
  ];
  return cachedQrcSchedules;
}

function qmCryptBlock(buf, off, sched) {
  let [s0, s1] = qmInitialPermutation(buf, off);
  for (let i = 0; i < 15; i++) {
    const prev = s1;
    s1 = (qmF(s1, sched[i]) ^ s0) >>> 0;
    s0 = prev;
  }
  s0 = (qmF(s1, sched[15]) ^ s0) >>> 0;
  qmInversePermutation(s0, s1, buf, off);
}

export function decryptQRC(hexStr) {
  const raw = hexToBytes(hexStr);
  if (!raw || raw.length === 0 || raw.length % 8 !== 0) return "";
  const schedules = ensureQrcSchedules();
  const buf = new Uint8Array(raw);
  for (let off = 0; off + 8 <= buf.length; off += 8) {
    qmCryptBlock(buf, off, schedules[0]);
    qmCryptBlock(buf, off, schedules[1]);
    qmCryptBlock(buf, off, schedules[2]);
  }
  const inflated = inflateZlib(buf, MAX_DECOMPRESSED_BYTES);
  return inflated ? bytesToUtf8(inflated) : "";
}

export function decryptKRC(base64Str) {
  let raw;
  try {
    raw = base64ToBytes(base64Str);
  } catch {
    return "";
  }
  if (raw.length <= 4) return "";
  const body = new Uint8Array(raw.length - 4);
  for (let i = 0; i < body.length; i++) {
    body[i] = raw[i + 4] ^ KRC_XOR_KEY[i % KRC_XOR_KEY.length];
  }
  const inflated = inflateZlib(body, MAX_DECOMPRESSED_BYTES);
  return inflated ? bytesToUtf8(inflated) : "";
}

// ============================================================================
// Migu Music MRC 64-bit Signed XXTEA Decrypt (Ported from Lyrimuse migumrc.go)
// ============================================================================

const MIGU_MRC_MAX_HEX_LEN = 1 << 20; // 1 MiB cap matching miguMRCMaxSize
const MIGU_MRC_DELTA = 0x9e3779b9n;
const MIGU_MRC_KEY = [
  27303562373562475n,
  18014862372307051n,
  22799692160172081n,
  34058940340699235n,
];

function i64(x) {
  return BigInt.asIntN(64, x);
}

function miguXXTEAMix(sum, y, z, p, e) {
  const left = i64((z >> 5n) ^ i64(y << 2n));
  const right = i64((y >> 3n) ^ i64(z << 4n));
  const key = MIGU_MRC_KEY[Number((BigInt(p) & 3n) ^ e)];
  return i64(i64(left + right) ^ i64(i64(sum ^ y) + i64(key ^ z)));
}

function miguXXTEADecryptWords(v) {
  const n = v.length;
  const rounds = BigInt(6 + Math.trunc(52 / n));
  let sum = i64(rounds * MIGU_MRC_DELTA);
  let y = v[0];
  while (sum !== 0n) {
    const e = (sum >> 2n) & 3n;
    for (let p = n - 1; p > 0; p--) {
      const z = v[p - 1];
      v[p] = i64(v[p] - miguXXTEAMix(sum, y, z, p, e));
      y = v[p];
    }
    const z = v[n - 1];
    v[0] = i64(v[0] - miguXXTEAMix(sum, y, z, 0, e));
    y = v[0];
    sum = i64(sum - MIGU_MRC_DELTA);
  }
}

export function decryptMiguMRC(hexText) {
  const clean = String(hexText ?? "").trim();
  if (!clean || clean.length > MIGU_MRC_MAX_HEX_LEN) return "";
  const n = Math.floor(clean.length / 16);
  if (n < 2) return "";
  const body = clean.slice(0, n * 16);
  if (!/^[0-9a-fA-F]+$/.test(body)) return "";

  const v = new Array(n);
  for (let i = 0; i < n; i++) {
    v[i] = i64(BigInt(`0x${body.slice(i * 16, i * 16 + 16)}`));
  }
  miguXXTEADecryptWords(v);

  // Convert little-endian 64-bit signed words into UTF-16LE code units.
  const chunks = [];
  let acc = "";
  for (let i = 0; i < n; i++) {
    const u = BigInt.asUintN(64, v[i]);
    acc += String.fromCharCode(
      Number(u & 0xffffn),
      Number((u >> 16n) & 0xffffn),
      Number((u >> 32n) & 0xffffn),
      Number((u >> 48n) & 0xffffn),
    );
    if (acc.length >= 16384) {
      chunks.push(acc);
      acc = "";
    }
  }
  if (acc) chunks.push(acc);
  return chunks.join("").replace(/\0+$/, "");
}
