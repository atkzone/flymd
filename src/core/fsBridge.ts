// 文件系统桥（生产接线）：桌面走 @tauri-apps/plugin-fs，Android SAF 走 android_fs 命令。
//
// 上游代码里的 `import { readDir, ... } from '@tauri-apps/plugin-fs'` 换成从这里导入即可，
// 调用签名保持一致 —— 判断分支在 core/bridgeCore.ts 里按「路径是不是 content://」决定。

import { invoke } from '@tauri-apps/api/core'
import {
  readDir as fsReadDir,
  stat as fsStat,
  exists as fsExists,
  mkdir as fsMkdir,
  rename as fsRename,
  remove as fsRemove,
  readTextFile as fsReadTextFile,
  writeTextFile as fsWriteTextFile,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
  copyFile as fsCopyFile,
} from '@tauri-apps/plugin-fs'
import { createFsBridge } from './bridgeCore'
import { notifyFsWritten } from './fsWriteNotify'

export { isContentUri } from './androidUri'

/**
 * 调 Kotlin SafPlugin 的唯一通路。
 *
 * 失败时把后端错误原样抛出（前端能看到「目录不允许写入」这类真实原因），
 * 而不是吞成 undefined —— SAF 的失败几乎都和权限/目录可写性有关，静默失败最难查。
 */
export const safCall = async (method: string, payload: Record<string, unknown> = {}): Promise<any> => {
  return await invoke('android_fs', { method, payload })
}

const bridge = createFsBridge({
  saf: safCall,
  desktop: {
    readDir: (p, o) => fsReadDir(p as any, o as any),
    // stat / exists / readFile / readTextFile 也必须透传 opts：上游会把它们和
    // `{ baseDir: BaseDirectory.AppLocalData }` 一起用（同步日志、元数据都在 App 私有目录），
    // 吞掉 opts 等于让相对路径直接找不到文件。
    stat: (p, o) => fsStat(p as any, o as any),
    exists: (p, o) => fsExists(p as any, o as any),
    mkdir: (p, o) => fsMkdir(p as any, o as any),
    rename: (a, b) => fsRename(a as any, b as any),
    remove: (p, o) => fsRemove(p as any, o as any),
    readTextFile: (p, o) => fsReadTextFile(p as any, o as any),
    writeTextFile: (p, c, o) => fsWriteTextFile(p as any, c, o as any),
    readFile: (p, o) => fsReadFile(p as any, o as any),
    writeFile: (p, d, o) => fsWriteFile(p as any, d as any, o as any),
    copyFile: (a, b, o) => fsCopyFile(a as any, b as any, o as any),
  },
})

export const readDir = bridge.readDir
export const stat = bridge.stat
export const exists = bridge.exists
export const mkdir = bridge.mkdir
export const rename = bridge.rename
export const remove = bridge.remove
export const readTextFile = bridge.readTextFile
export const readFile = bridge.readFile
export const copyFile = bridge.copyFile

// 写入类包一层：成功后广播，让 fork 的索引刷新跟上（Android 上 Rust 读不到 SAF，
// 不刷新的话刚保存的笔记搜不到）。广播失败不影响写入 —— 见 fsWriteNotify。
export const writeTextFile = async (
  ...args: Parameters<typeof bridge.writeTextFile>
): Promise<void> => {
  await bridge.writeTextFile(...args)
  notifyFsWritten(args[0])
}

export const writeFile = async (
  ...args: Parameters<typeof bridge.writeFile>
): Promise<void> => {
  await bridge.writeFile(...args)
  notifyFsWritten(args[0])
}

/** 供 SAF 相关 UI 复用 */
export { bridge as fsBridge }
