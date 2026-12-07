// Android SAF 虚拟路径工具（纯函数，无 Tauri 依赖，便于单测）
//
// 为什么需要虚拟路径：SAF 的真实文档 URI 长这样
//   content://com.android.externalstorage.documents/tree/primary%3ABooks/document/primary%3ABooks%2Fsub%2Fa.md
// 其中 `document id` 是 provider 自造的不透明串，前端拼不出来（也没法拼）——
// 只能由 listDir 返回真实 URI，前端再按「名字 → URI」缓存。
//
// 所以前端统一用虚拟路径表示库内位置：
//   content://<authority>/tree/<treeDocId>/<子目录>/<文件名>
// 它可拼接、可比较前缀，和桌面端的绝对路径同构；解析成真实 URI 由 bridgeCore 负责。

const TREE_BASE_RE = /^content:\/\/[^/]+\/tree\/[^/]+/i

/** 是否 content:// URI（Android SAF 的路径形态） */
export function isContentUri(p: unknown): boolean {
  return /^content:\/\//i.test(String(p ?? '').trim())
}

/** 去掉尾部斜杠（不动 query / 片段） */
export function trimSlashes(p: unknown): string {
  return String(p ?? '').trim().replace(/\/+$/, '')
}

/** 取树根 base：`content://<authority>/tree/<treeDocId>`；不是 SAF 树 URI 则返回 null */
export function treeBaseOf(p: unknown): string | null {
  const s = String(p ?? '').trim()
  const m = s.match(TREE_BASE_RE)
  return m ? m[0] : null
}

/** 是否正好是树根（没有子路径） */
export function isTreeBase(p: unknown): boolean {
  const base = treeBaseOf(p)
  return !!base && trimSlashes(p) === base
}

/** 相对于树根的路径段；不是树 URI 返回 null */
export function relSegments(p: unknown): string[] | null {
  const base = treeBaseOf(p)
  if (!base) return null
  const rest = trimSlashes(p).slice(base.length)
  if (!rest) return []
  if (!rest.startsWith('/')) return null
  const segs = rest.slice(1).split('/').filter((s) => s.length > 0)
  return segs
}

/** 由 base + 段拼出虚拟路径 */
export function joinSegments(base: string, segs: string[]): string {
  const b = trimSlashes(base)
  const clean = (segs || []).filter((s) => s.length > 0)
  return clean.length > 0 ? `${b}/${clean.join('/')}` : b
}

/** 子路径：目录 + 名字 */
export function childPath(dir: unknown, name: string): string {
  return `${trimSlashes(dir)}/${String(name ?? '')}`
}

/** 父路径；已经是树根则返回 null */
export function parentPath(p: unknown): string | null {
  const base = treeBaseOf(p)
  const segs = relSegments(p)
  if (!base || !segs || segs.length === 0) return null
  return joinSegments(base, segs.slice(0, -1))
}

/** 末段名字（文件名 / 目录名） */
export function baseNameOf(p: unknown): string {
  const segs = relSegments(p)
  if (segs && segs.length > 0) return segs[segs.length - 1]
  const s = trimSlashes(p)
  const tail = s.split('/').filter(Boolean).pop() || ''
  // 树根取到 `primary%3ABooks` 这种 docId，getDocumentId 解码后更可读
  try {
    return decodeURIComponent(tail)
  } catch {
    return tail
  }
}

/** 路径段合法性：拒绝空、`.`、`..`、含分隔符（防止跳出库根 / 拼坏 URI） */
export function isSafeSegment(name: unknown): boolean {
  const s = String(name ?? '').trim()
  if (!s || s === '.' || s === '..') return false
  return !/[/\\]/.test(s)
}

/** 末尾的扩展名推导 MIME（SAF 创建文件必须给 MIME） */
export function mimeForName(name: string): string {
  const n = String(name ?? '').toLowerCase()
  if (n.endsWith('.md') || n.endsWith('.markdown')) return 'text/markdown'
  if (n.endsWith('.txt')) return 'text/plain'
  if (n.endsWith('.pdf')) return 'application/pdf'
  if (n.endsWith('.json')) return 'application/json'
  return 'application/octet-stream'
}

/** 规范化虚拟路径：压缩重复斜杠、去尾杠；保留 `%3A` 等编码不动 */
export function normalizeVirtualPath(p: unknown): string {
  const base = treeBaseOf(p)
  const segs = relSegments(p)
  if (!base || !segs) return String(p ?? '')
  return joinSegments(base, segs)
}

/** a 是否等于 b 或在 b 之下（虚拟路径前缀判断） */
export function isInsideTree(root: unknown, p: unknown): boolean {
  const r = normalizeVirtualPath(root)
  const x = normalizeVirtualPath(p)
  if (!r || !x) return false
  return x === r || x.startsWith(`${r}/`)
}
