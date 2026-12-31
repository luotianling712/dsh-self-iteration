import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// v4.2 P2/P3：场景基线 + 隐式习惯来源。
const DATA = mkdtempSync(join(tmpdir(), 'si-v42-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const { detectTaskAnomalies } = await import('../packages/core/lib/anomaly.mjs')
const { extractHabits } = await import('../packages/core/lib/habits.mjs')

function signalsFor(task, values) {
  return values.map((v) => ({ task, durationMs: v, toolFailures: 0, events: 5, userChars: 20 }))
}

test('P2：按任务类型的场景基线能检出偏离，且不影响其他任务', () => {
  // 基线要有波动（真实数据不是全常数），否则 mad=0 时按设计不判。
  const base = (n) => new Array(n).fill(0).map((_, i) => 1000 + (i % 5) * 10)
  const rows = [
    ...signalsFor('dsh-plugin', base(40)),
    ...signalsFor('thesis', base(40)),
  ]
  // dsh-plugin 最近 5 轮突然变慢；thesis 保持稳定。
  rows[40 - 5 + 0] = { task: 'dsh-plugin', durationMs: 9000, toolFailures: 0, events: 5, userChars: 20 }
  rows[40 - 5 + 1] = { task: 'dsh-plugin', durationMs: 9000, toolFailures: 0, events: 5, userChars: 20 }
  rows[40 - 5 + 2] = { task: 'dsh-plugin', durationMs: 9000, toolFailures: 0, events: 5, userChars: 20 }
  const r = detectTaskAnomalies({ rows })
  assert.equal(r.ok, true)
  assert.ok(r.deviations.some((d) => d.task === 'dsh-plugin' && d.metric === 'durationMs' && d.direction === 'up'))
  assert.equal(r.deviations.some((d) => d.task === 'thesis'), false)
})

test('P2：样本不足时不判偏离（避免小样本误报）', () => {
  const rows = signalsFor('x', new Array(10).fill(1000))
  assert.equal(detectTaskAnomalies({ rows }).ok, false)
})

test('P2：基线无波动（mad=0）时不判，防止小样本误报', () => {
  const rows = [...signalsFor('flat', new Array(30).fill(1000))]
  rows[28] = { task: 'flat', durationMs: 50000, toolFailures: 0, events: 5, userChars: 20 }
  const r = detectTaskAnomalies({ rows })
  assert.equal(r.deviations.length, 0)
})

test('P3：隐式文本（无否定词）命中场景时收录，泛化文本不收', () => {
  const h = extractHabits({ implicitTexts: ['排版还是有问题，数字和单位之间还是有空格', '就这样吧', '改一下这个'] })
  assert.ok(h.some((x) => x.source === 'implicit'))
  assert.equal(h.length, 1) // 其余两条落不到具体场景
})
