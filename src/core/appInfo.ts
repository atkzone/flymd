// 应用基础信息
// 统一提供版本号等元数据，避免在各处重复解析 package.json

import pkg from '../../package.json'

// fork 版本规则：完整版号形如 `1.4.5.Modify26120702`（上游基线 . ModifyYYMMDD 当日序号）。
// package.json 里只能放 semver 基线（1.4.5），完整版号由 vite.config 从仓库根 VERSION 注入；
// `node --test` 直接跑单测时没有注入，typeof 保护会回退到基线。
declare const __FLYMD_FULL_VERSION__: string | undefined

const INJECTED: string =
  typeof __FLYMD_FULL_VERSION__ === 'string' ? __FLYMD_FULL_VERSION__.trim() : ''

export const APP_VERSION: string = INJECTED || (pkg as any)?.version || '0.0.0'

