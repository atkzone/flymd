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
  stat: (path: string) => Promise<any>
  exists: (path: string) => Promise<boolean>
  mkdir: (path: string, opts?: unknown) => Promise<void>
  rename: (src: string, dst: string) => Promise<void>
  remove: (path: string, opts?: unknown) => Promise<void>
  readTextFile: (path: string) => Promise<string>
  writeTextFile: (path: string, content: string, opts?: unknown) => Promise<void>
  readFile: (path: string) => Promise<Uint8Array>
  writeFile: (path: string, data: Uint8Array, opts?: unknown) => Promise<void>
  copyFile: (src: string, dst: string, opts?: unknown) => Promise<void>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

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

  async function readDirSaf(p: unknown): Promise<DirEntryLike[]> {
    const entries = await listSaf(p)
    return entries.map((e) => ({
      name: e.name,
      isDirectory: e.isDir,
      isFile: !e.isDir,
      isSymlink: false,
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

  async function writeTextFileSaf(p: unknown, content: string): Promise<void> {
    // 树外单文件（系统选择器给的可写文档）直接写，没有可建的父目录
    if (isOpaqueUri(p)) {
      await deps.saf('writeText', { uri: String(p), content })
      return
    }
    const name = baseNameOf(p)
    if (!isSafeSegment(name)) throw new Error(`非法文件名: ${name}`)
    let uri = await resolveUriOrNull(p)
    if (!uri || !(await existsSaf(p))) {
      const parent = parentPath(p)
      if (!parent) throw new Error('不能往 SAF 树根直接写文件')
      await mkdirSaf(parent)
      const parentUri = await resolveUri(parent)
      const created = await deps.saf('createFile', {
        parentUri,
        name,
        mime: mimeForName(name),
      })
      uri = String(created?.uri || '')
      if (!uri) throw new Error(`创建文件失败: ${name}`)
      invalidate(parent)
    }
    await deps.saf('writeText', { uri, content })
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
    // SAF 的 rename 不能跨目录移动：退回「读 → 写新 → 删旧」（文本文件等价）
    const content = await readTextFileSaf(src)
    await writeTextFileSaf(dst, content)
    await removeSaf(src)
  }

  // ==================== 对外统一 API ====================

  return {
    safPath,
    /** 供测试/调试：清缓存（真实修改后也会自动清） */
    invalidateCache: invalidate,
    /** 虚拟路径解析成真实 URI（排障用，找不到返回 null） */
    resolveUriOrNull,

    async readDir(path: string, opts?: unknown): Promise<DirEntryLike[]> {
      return safPath(path) ? readDirSaf(path) : ((await deps.desktop.readDir(path, opts)) as any)
    },

    async stat(path: string): Promise<FileInfoLike> {
      return safPath(path) ? statSaf(path) : ((await deps.desktop.stat(path)) as any)
    },

    async exists(path: string): Promise<boolean> {
      return safPath(path) ? existsSaf(path) : deps.desktop.exists(path)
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

    async readTextFile(path: string): Promise<string> {
      return safPath(path) ? readTextFileSaf(path) : deps.desktop.readTextFile(path)
    },

    async writeTextFile(path: string, content: string, opts?: unknown): Promise<void> {
      if (safPath(path)) return writeTextFileSaf(path, content)
      return deps.desktop.writeTextFile(path, content, opts)
    },

    async readFile(path: string): Promise<Uint8Array> {
      if (safPath(path)) return encoder.encode(await readTextFileSaf(path))
      return deps.desktop.readFile(path)
    },

    async writeFile(path: string, data: Uint8Array, opts?: unknown): Promise<void> {
      if (safPath(path)) return writeTextFileSaf(path, decoder.decode(data))
      return deps.desktop.writeFile(path, data, opts)
    },

    async copyFile(src: string, dst: string, opts?: unknown): Promise<void> {
      if (safPath(src) || safPath(dst)) {
        await writeTextFileSaf(dst, await readTextFileSaf(src))
        return
      }
      return deps.desktop.copyFile(src, dst, opts)
    },
  }
}

export type FsBridge = ReturnType<typeof createFsBridge>
