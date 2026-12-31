import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 2026-12-31 范围扩展：DSH 其他功能（记忆中枢）的告警要进候选，不再只当 advisory 旁注。
const DATA = mkdtempSync(join(tmpdir(), 'si-hub-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()
mkdirSync(DATA, { recursive: true })
writeFileSync(join(DATA, 'closeout.jsonl'), JSON.stringify({
  at: Date.now(), outcome: 'ok', failed: false,
  severity: { pass: 30, blocking: 0, advisory: 2 },
  tail: '机检 [advisory/memory-hub] noZeroMargin：零余量：highSimilar=152/15；机检 [advisory/memory-hub] lintErrors：errors=1',
}) + '\n', 'utf8')

const { discover } = await import('../packages/core/lib/self-heal.mjs')

test('其他功能告警：memory-hub 的零余量/lint 会变成候选', () => {
  const cs = discover({})
  const hub = cs.filter((c) => c.kind === 'hub')
  assert.ok(hub.length >= 1, '应至少产出 1 条 hub 候选')
  assert.ok(hub.every((c) => c.needsConfirm && c.needsConfirm.includes('无损')))
})

test('其他功能告警：同一告警不重复登记（id 稳定）', () => {
  const ids1 = discover({}).filter((c) => c.kind === 'hub').map((c) => c.id)
  const ids2 = discover({}).filter((c) => c.kind === 'hub').map((c) => c.id)
  assert.deepEqual(ids1, ids2)
})
