/**
 * Temari WASM 解密层(流式方案 P2)。
 *
 * 实测得出的关键约束(2026-12-19,当前 HEAD 构建):
 * 1. 该 wasm 模块【不能容忍 JS 侧 memory.grow】——增长后 Rust 分配器内部缓存
 *    失效,后续 tmpl_from_json 返回 NULL、decrypt 触发 table 陷阱
 *    (官方绑定 0x80000 起点 + grow 的用法在真实负载下必炸)。
 * 2. 同一实例多次 tmpl_from_json 也会失败 → 【每个模板一个独立实例】。
 * 3. 实例初始内存 17 页(1.1MB),静态数据 + 栈大致占到 ~1.06MB;
 *    bump 从 0x80000 起、上限 ~1.0MB,可用约 480KB,必须【复用缓冲区】,
 *    绝不 grow —— 55KB 模板 JSON + 2×最大样本缓冲(约 34KB)远在预算内。
 *
 * API:
 *   createTemariSession() → { fromJson(jsonBuffer) → Temari, Temari }
 *   t.decrypt(ctBuffer) → 等长明文(16 字节对齐前缀解密,尾部直通)
 *   t.close()
 *
 * 正确性基准:test-golden.js(与官方 PyPI temari 0.3.1 cdylib 实测哈希一致)
 * 与 test-fragment-decrypt.js(真实 Apple 片段全样本解密 + ffmpeg 解码)。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const WASM_PATH = path.join(__dirname, 'wasm', 'temari.wasm')
const BUMP_START = 0x80000
const BUMP_LIMIT = 0x100000 // 1MB,绝不越过(栈/堆区)

const wasmBytes = fs.readFileSync(WASM_PATH)

async function instantiate() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: { abort: () => { throw new Error('temari wasm: abort') } }
  })
  return instance
}

/**
 * 创建一个独立的解密会话(独立 wasm 实例)。
 * 会话内 bump 分配器只进不退,禁止 memory.grow;调用方应按
 * (adamId, keyUri) 缓存会话,同一模板串行复用。
 */
async function createTemariSession() {
  const instance = await instantiate()
  const e = instance.exports
  const mem = e.memory

  let bump = BUMP_START
  const ensure = (bytes) => {
    const needed = bump + bytes
    if (needed > BUMP_LIMIT) {
      throw new Error(`temari: bump 超出安全区(需要 ${needed},上限 ${BUMP_LIMIT})`)
    }
    if (needed > mem.buffer.byteLength) {
      // 初始内存 17 页(1.1MB)足以覆盖 BUMP_LIMIT,正常不会走到;
      // 一旦走到说明构建变了,直接失败而不是 grow(见文件头约束 1)
      throw new Error('temari: 内存不足(该构建禁止 JS 侧 memory.grow)')
    }
  }
  const alloc = (buf) => {
    ensure(buf.byteLength)
    const p = bump
    bump += buf.byteLength
    new Uint8Array(mem.buffer, p, buf.byteLength).set(buf)
    return p
  }

  // 复用的输入/输出区:在 wasm 内存内预分配一次,逐次覆盖写入,不再增长 bump
  let ioRegion = null // { inPtr, outPtr, size }
  const ensureIo = (maxLen) => {
    if (!ioRegion || ioRegion.size < maxLen) {
      const inPtr = alloc(Buffer.alloc(maxLen))
      const outPtr = alloc(Buffer.alloc(maxLen))
      ioRegion = { inPtr, outPtr, size: maxLen }
    }
    return ioRegion
  }

  class Temari {
    constructor(handle) {
      this._h = handle
    }
    /** jsonBuffer: wrapper /key 返回的模板 JSON({ctx,state,rcx,rax,rdx,r9,rbp}) */
    static fromJson(jsonBuffer) {
      const jp = alloc(Buffer.from(jsonBuffer))
      const h = e.tmpl_from_json(jp, jsonBuffer.length)
      if (!h) throw new Error('temari: tmpl_from_json failed')
      return new Temari(h)
    }
    /** 预分配输入/输出区(该模板要解的最大样本字节数),bump 不再随解密增长 */
    ensureBuffers(maxSampleLen) {
      ensureIo(maxSampleLen)
    }
    decrypt(ctBytes) {
      if (!this._h) throw new Error('temari: closed')
      const len = ctBytes.length
      if (len === 0) return Buffer.alloc(0) // 对齐 Go 实现:空输入 → 空输出
      const io = ensureIo(len)
      // 直接写入 wasm 内存输入区(避免 JS 侧逐次分配)
      new Uint8Array(mem.buffer, io.inPtr, len).set(ctBytes)
      const n = e.decrypt_sample_ffi(this._h, io.inPtr, len, io.outPtr)
      if (n === 0 || n !== len) return null
      return Buffer.from(new Uint8Array(mem.buffer, io.outPtr, n))
    }
    close() {
      if (this._h) {
        e.tmpl_destroy(this._h)
        this._h = 0
      }
    }
  }

  return { Temari }
}

module.exports = { createTemariSession }
