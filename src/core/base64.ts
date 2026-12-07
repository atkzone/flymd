// 极简 base64（自有实现，不依赖 atob/btoa/Buffer）
//
// 为什么不用内置：
//  - WebView 里 `atob` 返回「二进制字符串」，中文/字节 >0x7F 要用 latin1 中转，容易出错；
//  - 单测跑在 node 里，Buffer 又不是浏览器 API；
//  - 一处实现，两端（生产/测试）行为完全一致，才好对二进制保真做断言。
//
// Android SAF 的 JSON 通道传不了 Uint8Array，二进制只能走 base64 字符串。

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// charCode -> 6bit 值；-1 非法，-2 填充 '='
const LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1)
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET.charCodeAt(i)] = i
  table['='.charCodeAt(0)] = -2
  return table
})()

const CHUNK = 0x8000

/** Uint8Array → base64（无换行，标准字母表） */
export function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  const n = bytes.length
  for (let start = 0; start < n; start += CHUNK) {
    const end = Math.min(start + CHUNK, n)
    let out = ''
    let i = start
    for (; i + 2 < end; i += 3) {
      const b0 = bytes[i]
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      out += ALPHABET[b0 >> 2]
      out += ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]
      out += ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)]
      out += ALPHABET[b2 & 0x3f]
    }
    // 尾部剩余 1~2 字节补 '='
    const rest = end - i
    if (rest === 1) {
      const b0 = bytes[i]
      out += ALPHABET[b0 >> 2]
      out += ALPHABET[(b0 & 0x03) << 4]
      out += '=='
    } else if (rest === 2) {
      const b0 = bytes[i]
      const b1 = bytes[i + 1]
      out += ALPHABET[b0 >> 2]
      out += ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]
      out += ALPHABET[(b1 & 0x0f) << 2]
      out += '='
    }
    parts.push(out)
  }
  return parts.join('')
}

/** base64 → Uint8Array（忽略空白；遇到非法字符/截断的尾组直接抛错，不静默丢字节） */
export function decodeBase64(input: string): Uint8Array {
  const s = String(input ?? '').replace(/[\s\r\n\t]/g, '')
  if (s.length === 0) return new Uint8Array(0)
  if (s.length % 4 !== 0) throw new Error(`非法 base64 长度: ${s.length}`)

  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  const out = new Uint8Array((s.length / 4) * 3 - pad)
  let o = 0
  for (let i = 0; i < s.length; i += 4) {
    const c0 = LOOKUP[s.charCodeAt(i)]
    const c1 = LOOKUP[s.charCodeAt(i + 1)]
    const c2raw = s.charCodeAt(i + 2)
    const c3raw = s.charCodeAt(i + 3)
    const c2 = LOOKUP[c2raw]
    const c3 = LOOKUP[c3raw]
    if (c0 < 0 || c1 < 0) throw new Error(`非法 base64 字符: ${s.slice(i, i + 2)}`)
    const tailTwo = c2 === -2
    const tailOne = c3 === -2
    if ((tailTwo && !tailOne) || (!tailTwo && c2 < 0) || (!tailOne && c3 < 0)) {
      throw new Error(`非法 base64 字符: ${s.slice(i, i + 4)}`)
    }
    out[o++] = (c0 << 2) | (c1 >> 4)
    if (!tailTwo) out[o++] = ((c1 & 0x0f) << 4) | (c2 >> 2)
    if (!tailOne) out[o++] = ((c2 & 0x03) << 6) | c3
  }
  return o === out.length ? out : out.subarray(0, o)
}
