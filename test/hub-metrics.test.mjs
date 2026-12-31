import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 2026-12-31：runLint 曾解析文本输出，highSimilar 被「只展示前 12 条」截断成 ≤12，门限 15 永远测不到。
// 现改读 memory-lint --json 的 duplicatePairTotal；本用例锁死 runLint 与 JSON 全量口径一致。
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
process.env.DSH_SELF_ITERATION_WORKSPACE = resolve(ROOT, '..', '..')

const { runLint, WORKSPACE } = await import('../packages/core/lib/domains/hub/hub-metrics.mjs')

test('runLint 与 memory-lint --json 全量口径一致（highSimilar 用 duplicatePairTotal）', () => {
  // CI 空 home 下 lint 可能报 error 并以 exitCode=1 退出，stdout 仍是完整 JSON。
  let out = ''
  try {
    out = execFileSync(process.execPath, [join(ROOT, 'packages/core/lib/domains/hub/memory-lint.mjs'), '--json'], {
      cwd: WORKSPACE, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) { out = err.stdout ?? '' }
  const j = JSON.parse(out.slice(out.indexOf('{')))
  const l = runLint()
  assert.equal(l.highSimilar, j.duplicatePairTotal, 'highSimilar 必须是完整对数，不是文本展示的前 12 条')
  assert.equal(l.lintErrors, j.errors.length)
  assert.equal(l.lintWarnings, j.warnings.length)
  assert.equal(l.indexBytes, j.indexBytesTotal)
  assert.equal(l.indexChars, j.indexCharsTotal)
  assert.equal(l.activeMemories, j.counts.memories)
})
