import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 2027-01-02：注入读数改用真实装填算法。旧 liveInjection 把全部 project 桶累加、单池顺序装填，
// 实测读数 182 条而宿主真实注入 155 条（虚高 27 条），indexBytes 也虚高 762 B。
// 本测试锁住 renderMemoryIndexDetail 的四条结构：净预算、两层 60/40 配额、pinned 优先、截断名单。
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()
const M = await import('../packages/core/lib/domains/hub/hub-metrics.mjs')

const root = mkdtempSync(join(tmpdir(), 'si-inject-'))
const userDir = join(root, '_user')
mkdirSync(userDir, { recursive: true })
const CWD = 'F:\\deepseek-work'
const slug = M.projectSlugFor(CWD)
const projDir = join(root, slug)
mkdirSync(projDir, { recursive: true })
const writeIdx = (dir, rows) => writeFileSync(join(dir, 'MEMORY.md'), rows.join('\n') + '\n', 'utf8')
const row = (name, size = 0) => `- [${name}](${name}.md)` + (size > 0 ? ' — ' + 'x'.repeat(size) : '')

test('净预算 = maxBytes - 1747（策略文本 + 协议壳 + 截断余量）', () => {
  assert.equal(M.INDEX_OVERHEAD_BYTES, 1747)
  const r = M.realInjection({ memoryDir: root, cwd: CWD, maxBytes: 16384 })
  assert.equal(r.netBudget, 16384 - 1747)
})

test('索引装得下时全部注入、不产生截断', () => {
  writeIdx(userDir, [row('u1'), row('u2')])
  writeIdx(projDir, [row('p1')])
  const r = M.realInjection({ memoryDir: root, cwd: CWD, maxBytes: 16384 })
  assert.deepEqual(r.scopes, ['user', 'project'])
  assert.equal(r.injectedCount, 3)
  assert.equal(r.truncatedCount, 0)
  assert.deepEqual(r.injected.sort(), ['p1', 'u1', 'u2'])
})

test('预算不够时 pinned 行优先保留（单层情况下按 📌 排序）', () => {
  const bulk = Array.from({ length: 20 }, (_, i) => row('bulk' + i, 40))
  writeIdx(userDir, ['- [pin](pin.md) 📌 — 核心', ...bulk])
  writeIdx(projDir, [])
  // 净预算有 1024 下限（宿主 indexByteBudget 同式），所以用「总行字节 > 1024」触发截断
  const r = M.realInjection({ memoryDir: root, cwd: CWD, maxBytes: M.INDEX_OVERHEAD_BYTES + 1024 })
  assert.ok(r.injected.includes('pin'), 'pinned 必须保住，实际注入：' + r.injected.join(','))
  assert.ok(r.truncated.length >= 1, '超预算的行必须进截断名单')
})

test('两层并存时 project 层先拿 60% 配额，user 长尾被截', () => {
  const users = Array.from({ length: 20 }, (_, i) => row('u' + i, 40))
  writeIdx(userDir, users)
  writeIdx(projDir, [row('p1', 30), row('p2', 30), row('p3', 30)])
  const r = M.realInjection({ memoryDir: root, cwd: CWD, maxBytes: M.INDEX_OVERHEAD_BYTES + 1024 })
  const proj = r.injected.filter((n) => n.startsWith('p'))
  assert.strictEqual(proj.length, 3, 'project 层在 60% 配额内应全部注入')
  assert.ok(r.truncated.length >= 1, 'user 超预算部分必须出现在截断名单')
  r.truncated.forEach((n) => assert.strictEqual(n.startsWith('p'), false, 'project 层不应被截断：' + n))
})

test('project 桶名与宿主 projectKey 同算法（漂移即失败）', () => {
  assert.strictEqual(slug, '--f-deepseek-work~p2~d0b1a67a1e21ac9fad6b2cb4b68345319952b395e0d9efbc2c56ff19423a0a43--')
})
