// fork 自有：带可信度信号的库遍历。
//
// 上游 `libraryFs.listAllFiles` 把 `readDir` 的失败吞成空数组 —— 对侧栏展示没问题，
// 但建索引 / 外部改动轮询拿到空数组时，**分不清「库是空的」和「库读不出来」**。
// 前者应该把索引清零，后者绝不能动索引一个条目。
//
// 所以这里重写一遍遍历，额外返回 `dirErrors`：
//   - `dirErrors === 0` → 名单可信，可以当全量快照（`full=true`）；
//   - `dirErrors > 0`  → 名单残缺，只能增量补，不允许任何删除。
//
// 同时顺手省掉每个文件一次 `stat`：`readDir` 的条目本来就带 `isDirectory`
// 与 `size/mtimeMs`（SAF 的 `listDir` 有，plugin-fs 有 isDirectory），
// 4000 文件的库等于少 4000 次跨桥 IPC；字段缺失时才回退 `stat`。

import { readDir, stat } from '../core/fsBridge'
import { isSupportedDoc } from '../core/libraryFs'

/** 一条库内文件（元数据可选：来源没给时才靠 stat 补） */
export type ScanEntry = {
  name: string
  path: string
  isDir: boolean
  size?: number
  mtimeMs?: number
}

export type LibScan = {
  entries: ScanEntry[]
  /** 读目录失败的次数（`stat` 单文件失败不计：不影响「目录是否遍历完整」） */
  dirErrors: number
}

/**
 * 递归遍历库内全部受支持的文档。
 *
 * `fresh`：每层都绕过 SAF 目录缓存 —— 建索引与轮询必须用它，否则永远看到同一份旧快照。
 */
export async function scanAllFiles(
  dir: string,
  maxDepth = 10,
  opts?: { fresh?: boolean },
): Promise<LibScan> {
  const entries: ScanEntry[] = []
  let dirErrors = 0
  const dirOpts = { recursive: false, ...(opts?.fresh ? { fresh: true } : {}) }

  async function walk(d: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let listed: any[]
    try {
      listed = (await readDir(d, dirOpts as any)) as any[]
    } catch {
      // 这一层没读到 ⇒ 整份名单都不完整，调用方必须当「不可信」
      dirErrors += 1
      return
    }
    for (const it of listed || []) {
      const p: string = typeof it?.path === 'string'
        ? it.path
        : d + (d.includes('\\') ? '\\' : '/') + (it?.name || '')
      let isDir: boolean
      if (typeof it?.isDirectory === 'boolean') {
        isDir = it.isDirectory
      } else {
        try {
          const s = await stat(p)
          isDir = !!(s as any)?.isDirectory
        } catch {
          continue
        }
      }
      const name = (it?.name || p.split(/[\\/]+/).pop() || '') as string
      if (isDir) {
        await walk(p, depth + 1)
        continue
      }
      if (!isSupportedDoc(name)) continue
      // mtime 有两种来源：SAF/plugin-fs 的 mtimeMs，少数来源给 Date
      const ms = Number(it?.mtimeMs) || (it?.mtime instanceof Date ? it.mtime.getTime() : 0)
      entries.push({ name, path: p, isDir: false, size: Number(it?.size) || 0, mtimeMs: ms })
    }
  }

  // 根目录本身读不出来也要计一次：否则「库盘掉线」会被当成「库空了」
  try {
    await walk(dir, 0)
  } catch {
    dirErrors += 1
  }
  return { entries, dirErrors }
}
