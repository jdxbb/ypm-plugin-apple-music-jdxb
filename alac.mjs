// Inspect a clear M4A served by the existing upload helper. Never scan media
// payloads for strings: cover art and metadata can also contain "alac".
const block = 48 * 1024;
const limit = 512 * 1024;

function requireValid(ok) {
  if (!ok) throw new Error("Unsupported MP4 structure");
}

function typeAt(view, pos) {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + pos, 4));
}

function header(view, offset, remaining) {
  requireValid(remaining >= 8);
  let size = view.getUint32(offset);
  const type = typeAt(view, offset + 4);
  const bytes = size === 1 ? 16 : 8;
  if (size === 1) size = view.getUint32(offset + 8) * 2 ** 32 + view.getUint32(offset + 12);
  else if (!size) size = remaining;
  requireValid(size >= bytes && size <= remaining);
  return { type, size, bytes };
}

function boxes(view, start = 0) {
  const result = [];
  for (let p = start; p < view.byteLength;) {
    requireValid(result.length < 256);
    const { type, size, bytes } = header(view, p, view.byteLength - p);
    result.push({ type, data: new DataView(view.buffer, view.byteOffset + p + bytes, size - bytes) });
    p += size;
  }
  return result;
}

function one(list, name) {
  const matches = list.filter(b => b.type === name);
  requireValid(matches.length === 1);
  return matches[0].data;
}

function parseMovie(view) {
  const audio = [];
  for (const track of boxes(view).filter(b => b.type === "trak")) {
    const media = boxes(one(boxes(track.data), "mdia"));
    if (typeAt(one(media, "hdlr"), 8) !== "soun") continue;
    const table = one(boxes(one(media, "minf")), "stbl");
    const stsd = one(boxes(table), "stsd");
    requireValid(stsd.getUint32(4) === 1);
    const entries = boxes(stsd, 8);
    requireValid(entries.length === 1);
    audio.push(entries[0]);
  }
  requireValid(audio.length === 1);
  const {type, data} = audio[0];
  if (type === "mp4a") return null;
  requireValid(type === "alac");
  const version = data.getUint16(8);
  requireValid(version <= 1);
  const children = boxes(data, version === 1 ? 44 : 28);
  requireValid(!children.some(b => b.type === "sinf"));
  const config = one(children, "alac");
  requireValid(config.byteLength >= 28 && config.getUint32(4) > 0);
  const bits = config.getUint8(9), channels = config.getUint8(13), rate = config.getUint32(24);
  requireValid([16,20,24,32].includes(bits) && channels >= 1 && channels <= 8 && rate > 0 && rate <= 384000);
  return { bits, channels, rate };
}

export async function probeUpload(url, size, timeout = 6000) {
  requireValid(Number.isSafeInteger(size) && size >= 16);
  const signal = AbortSignal.timeout(Math.min(timeout, 6000));
  let windowStart = 0, windowBytes = new Uint8Array(), budget = limit + 3 * block;
  async function read(start, length) {
    requireValid(start >= 0 && start + length <= size && length <= limit);
    if (start < windowStart || start + length > windowStart + windowBytes.length) {
      const count = Math.min(size - start, Math.max(length, block));
      budget -= count;
      requireValid(budget >= 0);
      const end = start + count - 1;
      const res = await fetch(url, {headers:{Range:`bytes=${start}-${end}`}, signal});
      requireValid(res.status === 206 && res.headers.get("Content-Range") === `bytes ${start}-${end}/${size}`);
      windowBytes = await res.bytes();
      requireValid(windowBytes.length === count);
      windowStart = start;
    }
    return new DataView(windowBytes.buffer, windowBytes.byteOffset + start - windowStart, length);
  }
  for (let pos = 0, n = 0; pos < size && n < 64; n++) {
    const h = header(await read(pos, Math.min(16, size - pos)), 0, size - pos);
    if (h.type === "moov") return parseMovie(await read(pos + h.bytes, h.size - h.bytes));
    pos += h.size;
  }
  return null;
}
