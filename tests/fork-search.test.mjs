// fork 搜索前端单测：
// 1. 纯函数（searchRank）：模式解析、限制、摘要高亮拆分、合并去重排序；
// 2. 胶水层（indexedSearch）：索引可用/不可用两条路，以及"必须回退"的契约。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

function loadCommonJs(code, filename, globals = {}) {
  const sandbox = { exports: {}, console, setTimeout, ...globals }
  vm.runInNewContext(code, sandbox, { filename })
  return sandbox.exports
}

// vm 里创建的对象/数组与宿主 realm 原型不同，assert(strict).deepEqual 会误判
// "same structure but not reference-equal"，这里统一过一遍 JSON 转成宿主对象。
const plain = (v) => JSON.parse(JSON.stringify(v))

const rankPath = new URL('../src/fork/searchRank.ts', import.meta.url)
const rank = loadCommonJs(transpile(readFileSync(rankPath, 'utf8')), fileURLToPath(rankPath))

/** 用假 invoke 装载 forkApi：responses[method] = 值或函数(payload) */
function loadForkApi(responses) {
  const invoke = async (cmd, args) => {
    assert.equal(cmd, 'fork_api', '前端只允许调用 fork_api 单入口')
    const { method, payload } = args || {}
    const h = responses[method]
    if (h === undefined) throw new Error(`fake invoke 未定义方法: ${method}`)
    if (typeof h === 'function') return h(payload)
    return h
  }
  const apiPath = new URL('../src/fork/forkApi.ts', import.meta.url)
  return loadCommonJs(transpile(readFileSync(apiPath, 'utf8')), fileURLToPath(apiPath), {
    require(id) {
      if (id === '@tauri-apps/api/core') return { invoke }
      if (id === './searchRank') return rank
      throw new Error(`unexpected require: ${id}`)
    },
  })
}

function loadIndexedSearch(forkApi, spies = {}) {
  const p = new URL('../src/fork/indexedSearch.ts', import.meta.url)
  const pushedCalls = []
  const pushed = {
    warmPushedIndex: (root) => {
      pushedCalls.push(root)
      return Promise.resolve(true)
    },
  }
  const androidUri = {
    isContentUri: (v) => /^content:\/\//i.test(String(v ?? '').trim()),
  }
  // 首次建索引提示：这里只关心调用链路，提示本身在 index-notice.test.mjs 里测
  const noopNotice = { beginIndexNotice: () => ({ progress() {}, done() {}, dispose() {}, isShown: () => false }) }
  const mod = loadCommonJs(transpile(readFileSync(p, 'utf8')), fileURLToPath(p), {
    require(id) {
      if (id === './forkApi') return forkApi
      if (id === './searchRank') return rank
      if (id === './pushedIndex') return pushed
      if (id === './indexNotice') return noopNotice
      if (id === '../core/androidUri') return androidUri
      throw new Error(`unexpected require: ${id}`)
    },
  })
  mod.__pushedCalls = pushedCalls
  return mod
}

function rawHit(over = {}) {
  return {
    rel_path: 'a/b.md',
    abs_path: 'C:/lib/a/b.md',
    name: 'b.md',
    snippet: '有 <<命中>> 的片段',
    score: 1,
    size: 10,
    mtime_ms: 1,
    source: 'content',
    ...over,
  }
}

// ---------------- searchRank ----------------

test('parseMode: 只有明确写 content/both 才切模式，其余按路径', () => {
  assert.equal(rank.parseMode('content'), 'content')
  assert.equal(rank.parseMode('fulltext'), 'content')
  assert.equal(rank.parseMode('both'), 'both')
  assert.equal(rank.parseMode('PATH'), 'path')
  assert.equal(rank.parseMode(''), 'path')
  assert.equal(rank.parseMode(undefined), 'path')
})

test('clampLimit: 非法值回落默认，超上限截断', () => {
  assert.equal(rank.clampLimit(0), 30)
  assert.equal(rank.clampLimit(-5), 30)
  assert.equal(rank.clampLimit('abc'), 30)
  assert.equal(rank.clampLimit(12), 12)
  assert.equal(rank.clampLimit(9999), 200)
  assert.equal(rank.clampLimit(50, 10, 100), 50)
})

test('splitSnippet: 多段命中全部拆出来，且纯文本可还原', () => {
  const segs = rank.splitSnippet('前<<甲>>中<<乙>>后')
  assert.deepEqual(plain(segs.map((s) => s.text)), ['前', '甲', '中', '乙', '后'])
  assert.deepEqual(plain(segs.map((s) => s.hit)), [false, true, false, true, false])
  assert.equal(rank.plainSnippet('前<<甲>>中<<乙>>后'), '前甲中乙后')
  // 半个标记不吞内容
  assert.equal(rank.plainSnippet('没有闭合 << 标记'), '没有闭合 << 标记')
})

test('mergeHits: 同路径只留高分那条，并按分数/路径长度排序', () => {
  const a = {
    relPath: 'x/a.md',
    absPath: '/l/x/a.md',
    name: 'a.md',
    snippet: '',
    score: 1,
    size: 1,
    mtimeMs: 1,
    source: 'path',
  }
  const b = { ...a, relPath: 'y/bb.md', absPath: '/l/y/bb.md', name: 'bb.md', score: 5 }
  const dupLow = { ...a, score: 0.2, source: 'content' }
  const merged = rank.mergeHits([a], [b, dupLow], 10)
  assert.equal(merged.length, 2, '同路径应去重')
  assert.equal(merged[0].relPath, 'y/bb.md', '分数高的排前面')
  assert.equal(merged[1].score, 1, '重复路径保留高分那条')
  assert.equal(rank.mergeHits([a], [b], 1).length, 1, 'limit 生效')
})

test('hitToEntry: 转成库侧栏条目形状', () => {
  const e = rank.hitToEntry({
    relPath: 'a/b.md',
    absPath: 'C:/lib/a/b.md',
    name: 'b.md',
    snippet: '',
    score: 1,
    size: 0,
    mtimeMs: 0,
    source: 'path',
  })
  assert.deepEqual(plain(e), { name: 'b.md', path: 'C:/lib/a/b.md', isDir: false })
})

// ---------------- indexedSearch ----------------

test('loadLibraryFiles: 索引为空时返回 null 并触发后台建索引', async () => {
  const calls = []
  const api = loadForkApi({
    'search.status': (p) => {
      calls.push(['status', p.root])
      return { root: p.root, db_path: '', doc_count: 0, fts: true, tokenizer: 'trigram', last_sync_ms: 0, db_bytes: 0 }
    },
    'search.sync': (p) => {
      calls.push(['sync', p.root])
      return { scanned: 3, added: 3, updated: 0, removed: 0, unchanged: 0, bytes_read: 9, truncated: false, elapsed_ms: 5, fts: true, tokenizer: 'trigram', doc_count: 3 }
    },
  })
  const bridge = loadIndexedSearch(api)
  const got = await bridge.loadLibraryFiles('C:/lib')
  assert.equal(got, null, '空索引必须回退到原实现')
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(
    calls.some(([k]) => k === 'sync'),
    '空索引时应触发一次后台 sync',
  )
})

test('loadLibraryFiles: 有索引时一次拿到全部条目（替代全树遍历）', async () => {
  const api = loadForkApi({
    'search.status': { root: 'C:/lib', db_path: 'x', doc_count: 2, fts: true, tokenizer: 'trigram', last_sync_ms: 1, db_bytes: 100 },
    'search.list': (p) => {
      assert.equal(p.limit, 0, '应请求全量')
      return {
        count: 2,
        files: [
          { rel_path: 'a.md', abs_path: 'C:/lib/a.md', name: 'a.md', size: 1, mtime_ms: 1 },
          { rel_path: 'd/b.md', abs_path: 'C:/lib/d/b.md', name: 'b.md', size: 2, mtime_ms: 2 },
        ],
      }
    },
  })
  const bridge = loadIndexedSearch(api)
  const files = await bridge.loadLibraryFiles('C:/lib')
  assert.equal(files.length, 2)
  assert.deepEqual(plain(files.map((f) => f.path)), ['C:/lib/a.md', 'C:/lib/d/b.md'])
  assert.equal(files[0].isDir, false)
})

test('indexedFulltextSearch: 命中转 camelCase 并保留摘要标记', async () => {
  const api = loadForkApi({
    'search.status': { root: 'C:/lib', db_path: 'x', doc_count: 5, fts: true, tokenizer: 'trigram', last_sync_ms: 1, db_bytes: 1 },
    'search.query': (p) => {
      assert.equal(p.mode, 'content', '全文检索必须走 content 模式')
      assert.equal(p.query, '关键词')
      return { count: 1, hits: [rawHit()] }
    },
  })
  const bridge = loadIndexedSearch(api)
  const hits = await bridge.indexedFulltextSearch('C:/lib', '关键词', 20)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].relPath, 'a/b.md')
  assert.equal(hits[0].absPath, 'C:/lib/a/b.md')
  assert.equal(hits[0].source, 'content')
  assert.match(hits[0].snippet, /<<命中>>/)
})

test('indexedFulltextSearch: invoke 抛错时返回 null（必须能回退，不能抛到 UI）', async () => {
  const api = loadForkApi({
    'search.status': () => {
      throw new Error('命令不存在（旧版本）')
    },
  })
  const bridge = loadIndexedSearch(api)
  const hits = await bridge.indexedFulltextSearch('C:/lib', '关键词', 20)
  assert.equal(hits, null, '旧版本/无命令时必须回退而不是抛错')
})

test('indexedFulltextSearch: 索引可用但零命中返回空数组（区别于不可用）', async () => {
  const api = loadForkApi({
    'search.status': { root: 'C:/lib', db_path: 'x', doc_count: 9, fts: true, tokenizer: 'trigram', last_sync_ms: 1, db_bytes: 1 },
    'search.query': { count: 0, hits: [] },
  })
  const bridge = loadIndexedSearch(api)
  const hits = await bridge.indexedFulltextSearch('C:/lib', '没有任何命中', 20)
  assert.deepEqual(plain(hits), [], '零命中返回 []，交给 quickSearch 走原快速扫描')
})

// ---------------- warmIndex：桌面 / SAF 分流 ----------------

test('warmIndex: 本地库走 search.sync', async () => {
  const calls = []
  const api = loadForkApi({
    'search.sync': (p) => {
      calls.push(['sync', p.root])
      return { scanned: 1, added: 1, updated: 0, removed: 0, unchanged: 0, bytes_read: 1, truncated: false, elapsed_ms: 1, fts: true, tokenizer: 'trigram', doc_count: 1 }
    },
  })
  const bridge = loadIndexedSearch(api)
  await bridge.warmIndex('C:/lib')
  assert.deepEqual(plain(calls), [['sync', 'C:/lib']])
  assert.deepEqual(plain(bridge.__pushedCalls), [], '本地库不该走推送通道')
})

test('warmIndex: content:// 的库交给推送通道（Rust 读不到 SAF）', async () => {
  const calls = []
  const api = loadForkApi({
    'search.sync': (p) => {
      calls.push(['sync', p.root])
      throw new Error('SAF 库不该调 sync')
    },
  })
  const bridge = loadIndexedSearch(api)
  const root = 'content://com.android.externalstorage.documents/tree/primary%3ANotes'
  await bridge.warmIndex(root)
  assert.deepEqual(plain(bridge.__pushedCalls), [root], '必须由前端遍历读正文后推送')
  assert.deepEqual(plain(calls), [], 'content:// 绝不能调 search.sync（后端会明确报错）')
})
