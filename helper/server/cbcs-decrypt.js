/**
 * 0.1.18 A2 · cbcs(SAMPLE-AES)解密器(amdl resolve 路线)。
 *
 * 实测真实 Apple 流(2026-12-22)的加密形态:
 *   tenc: isProtected=1, perSampleIVSize=0, cryptByteBlock=0, skipByteBlock=0
 *         → 整样本按 16 字节块 AES-128-CBC 加密,尾块(<16B)明文直通;
 *   senc: flags=2,每样本 [{clear:0, protected:N}] → 全样本受保护;
 *   密钥与 IV 来自 amdl resolve 的 KeyMaterial(base64 key/iv),不经 temari/wrapper。
 *
 * 通用性:支持按子样本区间(clear 前缀 + 受保护区段)处理;每个保护区段
 * 以样本 IV 重新起 CBC 链(覆盖 Apple 0/0 形态;非常规 pattern 也安全)。
 */
'use strict'

const crypto = require('node:crypto')

/** 解密一个受保护区段(16 字节块链,尾块明文直通) */
function decryptProtected(key, iv, buf) {
  const full = Math.floor(buf.length / 16) * 16
  if (full === 0) return Buffer.from(buf)
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv)
  decipher.setAutoPadding(false)
  const out = Buffer.alloc(buf.length)
  decipher.update(buf.subarray(0, full)).copy(out)
  if (full < buf.length) buf.subarray(full).copy(out, full)
  return out
}

/**
 * 解密一个样本。subSamples 为 [{clear, protected}] 顺序区间(空 = 全样本受保护)。
 * 返回与输入等长的明文。
 */
function decryptSample(key, iv, sampleBuf, subSamples) {
  if (sampleBuf.length === 0) return Buffer.alloc(0)
  const regions = subSamples?.length ? subSamples : [{ clear: 0, protected: sampleBuf.length }]
  const out = Buffer.alloc(sampleBuf.length)
  let pos = 0
  for (const ss of regions) {
    const clear = Math.min(ss.clear ?? 0, sampleBuf.length - pos)
    sampleBuf.copy(out, pos, pos, pos + clear)
    pos += clear
    const protectedLen = Math.min(ss.protected ?? 0, sampleBuf.length - pos)
    if (protectedLen > 0) {
      const region = sampleBuf.subarray(pos, pos + protectedLen)
      decryptProtected(key, iv, region).copy(out, pos)
      pos += protectedLen
    }
  }
  return out
}

module.exports = { decryptProtected, decryptSample }
