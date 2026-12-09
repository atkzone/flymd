// 文件系统桥核心（纯逻辑，依赖注入，无 Tauri 依赖 → 可单测）
//
// 目标：让上游那套「按路径操作文件」的代码在 Android 上原样可用。
// 桌面端路径是真实绝对路径；Android 端路径是虚拟 SAF 路径（见 androidUri.ts）。
//
// 判断依据只看路径形态（`content://` 开头 → 走 SAF），不看平台，
// 这样 App 私有目录（plugin-fs 能用）和用户选的库目录（只能走 SAF）可以共存。

import {
  baseNameOf,
  isContentUri,
  isSafeSegment,
  joinSegments,
  mimeForName,
  normalizeVirtualPath,
  parentPath,
  relSegments,
  treeBaseOf,
} from './androidUri'
import { decodeBase64, encodeBase64 } from './base64'

export type SafEntry = {
  name: string
  uri: string
  isDir: boolean
  size?: number
  mtimeMs?: number
}

export type DirEntryLike = {
  name: string
  isDirectory: boolean
  isFile: boolean
  isSymlink: boolean
  /**
   * 目录列表自带的元数据（SAF 的 `listDir` 本来就有，plugin-fs 也有）：
   * 外部改动轮询全靠它比 (size, mtimeMs) —— 没有这两个字段，扫描就只能看出
   * 「新增 / 删除」，**内容改动永远发现不了**（每轮快照都是 0/0，diff 恒空）。
   */
  size?: number
  mtimeMs?: number
}

export type FileInfoLike = {
  isFile: boolean
  isDirectory: boolean
  isSymlink: boolean
  size: number
  mtime: Date | null
  atime: Date | null
  birthtime: Date | null
  readonly: boolean
}

/** Kotlin SafPlugin 的方法调用器（生产实现是 invoke('android_fs', ...)） */
export type SafCaller = (method: string, payload?: Record<string, unknown>) => Promise<any>

/** 桌面端实现（生产实现直接转发 @tauri-apps/plugin-fs） */
export type DesktopFs = {
  readDir: (path: string, opts?: unknown) => Promise<any[]>
  stat: (path: string, opts?: unknown) => Promise<any>
  exists: (path: string, opts?: unknown) => Promise<boolean>
  mkdir: (path: string, opts?: unknown) => Promise<void>
  rename: (src: string, dst: string) => Promise<void>
  remove: (path: string, opts?: unknown) => Promise<void>
  readTextFile: (path: string, opts?: unknown) => Promise<string>
  writeTextFile: (path: string, content: string, opts?: unknown) => Promise<void>
  readFile: (path: string, opts?: unknown) => Promise<Uint8Array>
  writeFile: (path: string, data: Uint8Array, opts?: unknown) => Promise<void>
  copyFile: (src: string, dst: string, opts?: unknown) => Promise<void>
}

/**
 * 目录列举选项。
 *
 * `fresh`：跳过 SAF 的目录缓存、重新问一次 Kotlin。
 * 目录缓存是为了 fileTree / 侧栏这类**反复渲染同一目录**的场景，命中就 O(1)；
 * 但「这目录里到底有什么」需要真实答案的场合（全库扫描、外部改动轮询、同步前比对），
 * 吃缓存等于永远看同一份旧快照 —— 别的 App 刚加的文件扫不到，删掉的还在。
 */
export type ReadDirOptions = { recursive?: boolean; fresh?: boolean }

// 文本编解码交给 TextEncoder/TextDecoder 是桥外的事：这里只按 SAF 方法名分流，
// 二进制走 base64（见 ./base64.ts），不做「字节 → 文本」的失真转换。

export function createFsBridge(deps: { saf: SafCaller; desktop: DesktopFs }) {
  /** 虚拟目录 → 子项（含真实 URI）。SAF 的 document id 不可推导，只能缓存走查结果。 */
  const dirCache = new Map<string, SafEntry[]>()

  function invalidate(dirPath?: string): void {
    if (!dirPath) {
      dirCache.clear()
      return
    }
    dirCache.delete(normalizeVirtualPath(dirPath))
  }

  function safPath(p: unknown): boolean {
    return isContentUri(p)
  }

  function requireTree(p: unknown): { base: string; segs: string[] } {
    const base = treeBaseOf(p)
    const segs = relSegments(p)
    if (!base || segs === null) {
      throw new Error(`不是有效的 SAF 路径: ${String(p)}`)
    }
    return { base, segs }
  }

  /** 单个文件选择器返回的 URI 不在树里（`content://auth/document/<id>`）——
   *  这种没有可拼接的路径结构，原样交给 SAF 用即可。 */
  function isOpaqueUri(p: unknown): boolean {
    return isContentUri(p) && treeBaseOf(p) === null
  }

  /** 把虚拟路径解析成 SAF 真实文档 URI（逐段按名字走查，命中缓存则 O(1)） */
  async function resolveUri(p: unknown): Promise<string> {
    const { base, segs } = requireTree(p)
    if (segs.length === 0) return base
    let curPath = base
    let curUri = base
    for (let i = 0; i < segs.length; i++) {
      const name = segs[i]
      if (!isSafeSegment(name)) throw new Error(`非法路径段: ${name}`)
      const entries = await listSaf(curPath)
      const hit = entries.find((e) => e.name === name)
      if (!hit) throw new Error(`找不到路径: ${normalizeVirtualPath(p)}（缺 ${name}）`)
      curPath = joinSegments(base, segs.slice(0, i + 1))
      curUri = hit.uri
    }
    return curUri
  }

  async function resolveUriOrNull(p: unknown): Promise<string | null> {
    if (isOpaqueUri(p)) return String(p)
    try {
      return await resolveUri(p)
    } catch {
      return null
    }
  }

  /** 读/写/删/查的统一入口：树内虚拟路径 → 解析；树外单文件 URI → 原样 */
  async function uriFor(p: unknown): Promise<string> {
    if (isOpaqueUri(p)) return String(p)
    return resolveUri(p)
  }

  async function listSaf(dirPath: unknown): Promise<SafEntry[]> {
    const key = normalizeVirtualPath(dirPath)
    const cached = dirCache.get(key)
    if (cached) return cached
    const uri = await resolveUri(key)
    const res = await deps.saf('listDir', { uri })
    const raw: any[] = Array.isArray(res?.entries) ? res.entries : []
    const entries: SafEntry[] = raw
      .filter((e) => e && isSafeSegment(e.name) && typeof e.uri === 'string' && e.uri)
      .map((e) => ({
        name: String(e.name),
        uri: String(e.uri),
        isDir: !!e.isDir,
        size: Number(e.size) || 0,
        mtimeMs: Number(e.mtimeMs) || 0,
      }))
    // 目录在前、同类按名字排；保证每次刷新顺序稳定（fileTree 依赖顺序做渲染 diff）
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    dirCache.set(key, entries)
    return entries
  }

  // ==================== SAF 实现 ====================

  async function readDirSaf(p: unknown, opts?: ReadDirOptions): Promise<DirEntryLike[]> {
    // fresh：先丢缓存再列 —— 缓存是给「反复渲染同一目录」用的，扫描类场景必须拿真值
    if (opts?.fresh) invalidate(normalizeVirtualPath(p))
    const entries = await listSaf(p)
    return entries.map((e) => ({
      name: e.name,
      isDirectory: e.isDir,
      isFile: !e.isDir,
      isSymlink: false,
      // listDir 已经带了 size/lastModified，白白丢掉会让轮询失去「内容有没有改」的判据
      size: e.size ?? 0,
      mtimeMs: e.mtimeMs ?? 0,
    }))
  }

  async function existsSaf(p: unknown): Promise<boolean> {
    const uri = await resolveUriOrNull(p)
    if (!uri) return false
    try {
      const res = await deps.saf('exists', { uri })
      return !!res?.exists
    } catch {
      return false
    }
  }

  async function statSaf(p: unknown): Promise<FileInfoLike> {
    const uri = await uriFor(p)
    const res = await deps.saf('stat', { uri })
    if (!res || !res.exists) throw new Error(`文件不存在: ${normalizeVirtualPath(p)}`)
    const size = Number(res.size) || 0
    const ms = Number(res.mtimeMs) || 0
    const mtime = ms > 0 ? new Date(ms) : null
    return {
      isFile: !res.isDir,
      isDirectory: !!res.isDir,
      isSymlink: false,
      size,
      mtime,
      atime: mtime,
      birthtime: null,
      readonly: false,
    }
  }

  async function mkdirSaf(dirPath: unknown): Promise<void> {
    const { base, segs } = requireTree(dirPath)
    // 逐段创建，等价于桌面端的 { recursive: true }
    for (let i = 0; i < segs.length; i++) {
      const name = segs[i]
      if (!isSafeSegment(name)) throw new Error(`非法目录名: ${name}`)
      const parent = joinSegments(base, segs.slice(0, i))
      const current = joinSegments(base, segs.slice(0, i + 1))
      const entries = await listSaf(parent)
      if (entries.some((e) => e.name === name)) continue
      const parentUri = await resolveUri(parent)
      await deps.saf('mkdir', { parentUri, name })
      invalidate(parent)
    }
  }

  async function readTextFileSaf(p: unknown): Promise<string> {
    const uri = await uriFor(p)
    const res = await deps.saf('readText', { uri })
    return String(res?.content ?? '')
  }

  /**
   * 写文件前置：把目标解析成「可直接写的真实 URI」。
   *
   * - 树外单文件（系统选择器给的可写文档）：没有可建的父目录，原样返回；
   * - 树内已有文件：直接返回；
   * - 树内新文件：逐段建父目录 + createFile（SAF 不允许往树根直接塞文件）。
   *
   * 文本/二进制共用这一份：两条写入路径必须对「要不要建父目录」给出同一判断，
   * 否则写图片会莫名丢到根上或者直接失败。
   */
  async function ensureWritableUri(p: unknown): Promise<string> {
    if (isOpaqueUri(p)) return String(p)
    const name = baseNameOf(p)
    if (!isSafeSegment(name)) throw new Error(`非法文件名: ${name}`)
    const existing = await resolveUriOrNull(p)
    if (existing && (await existsSaf(p))) return existing
    const parent = parentPath(p)
    if (!parent) throw new Error('不能往 SAF 树根直接写文件')
    await mkdirSaf(parent)
    const parentUri = await resolveUri(parent)
    const created = await deps.saf('createFile', {
      parentUri,
      name,
      mime: mimeForName(name),
    })
    const uri = String(created?.uri || '')
    if (!uri) throw new Error(`创建文件失败: ${name}`)
    invalidate(parent)
    return uri
  }

  async function writeTextFileSaf(p: unknown, content: string): Promise<void> {
    const uri = await ensureWritableUri(p)
    await deps.saf('writeText', { uri, content })
  }

  /** 二进制读：Kotlin 侧返回 base64（JSON 通道传不了 Uint8Array） */
  async function readFileSaf(p: unknown): Promise<Uint8Array> {
    const uri = await uriFor(p)
    const res = await deps.saf('readBytes', { uri })
    const b64 = String(res?.base64 ?? '')
    return decodeBase64(b64)
  }

  /** 二进制写：与文本共用 ensureWritableUri，字节原样过 base64，不经 UTF-8 中转 */
  async function writeFileSaf(p: unknown, data: Uint8Array): Promise<void> {
    const uri = await ensureWritableUri(p)
    await deps.saf('writeBytes', { uri, base64: encodeBase64(data) })
  }

  async function removeSaf(p: unknown): Promise<void> {
    const uri = await uriFor(p)
    await deps.saf('remove', { uri })
    invalidate(parentPath(p) || undefined)
  }

  async function renameSaf(src: unknown, dst: unknown): Promise<void> {
    const name = baseNameOf(dst)
    if (!isSafeSegment(name)) throw new Error(`非法文件名: ${name}`)
    const srcParent = parentPath(src)
    const dstParent = parentPath(dst)
    if (srcParent && dstParent && normalizeVirtualPath(srcParent) === normalizeVirtualPath(dstParent)) {
      const uri = await uriFor(src)
      await deps.saf('rename', { uri, newName: name })
      invalidate(srcParent)
      return
    }
    // SAF 的 rename 不能跨目录移动：退回「读 → 写新 → 删旧」
    // 必须按字节搬运（图片/PDF 走文本会把字节烧掉），所以不再复用 readTextFile
    const data = await readFileSaf(src)
    await writeFileSaf(dst, data)
    await removeSaf(src)
  }

  // ==================== 对外统一 API ====================

  return {
    safPath,
    /** 供测试/调试：清缓存（真实修改后也会自动清） */
    invalidateCache: invalidate,
    /** 虚拟路径解析成真实 URI（排障用，找不到返回 null） */
    resolveUriOrNull,

    async readDir(path: string, opts?: ReadDirOptions): Promise<DirEntryLike[]> {
      return safPath(path) ? readDirSaf(path, opts) : ((await deps.desktop.readDir(path, opts)) as any)
    },

    async stat(path: string, opts?: unknown): Promise<FileInfoLike> {
      return safPath(path) ? statSaf(path) : ((await deps.desktop.stat(path, opts)) as any)
    },

    async exists(path: string, opts?: unknown): Promise<boolean> {
      return safPath(path) ? existsSaf(path) : deps.desktop.exists(path, opts)
    },

    async mkdir(path: string, opts?: unknown): Promise<void> {
      if (safPath(path)) return mkdirSaf(path)
      return deps.desktop.mkdir(path, opts)
    },

    async rename(src: string, dst: string): Promise<void> {
      if (safPath(src) || safPath(dst)) return renameSaf(src, dst)
      return deps.desktop.rename(src, dst)
    },

    async remove(path: string, opts?: unknown): Promise<void> {
      if (safPath(path)) return removeSaf(path)
      return deps.desktop.remove(path, opts)
    },

    async readTextFile(path: string, opts?: unknown): Promise<string> {
      return safPath(path) ? readTextFileSaf(path) : deps.desktop.readTextFile(path, opts)
    },

    async writeTextFile(path: string, content: string, opts?: unknown): Promise<void> {
      if (safPath(path)) return writeTextFileSaf(path, content)
      return deps.desktop.writeTextFile(path, content, opts)
    },

    async readFile(path: string, opts?: unknown): Promise<Uint8Array> {
      return safPath(path) ? readFileSaf(path) : deps.desktop.readFile(path, opts)
    },

    async writeFile(path: string, data: Uint8Array, opts?: unknown): Promise<void> {
      if (safPath(path)) return writeFileSaf(path, data)
      return deps.desktop.writeFile(path, data, opts)
    },

    async copyFile(src: string, dst: string, opts?: unknown): Promise<void> {
      if (safPath(src) || safPath(dst)) {
        await writeFileSaf(dst, await readFileSaf(src))
        return
      }
      return deps.desktop.copyFile(src, dst, opts)
    },
  }
}

export type FsBridge = ReturnType<typeof createFsBridge>
