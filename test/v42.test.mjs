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

test('P3（2027-01-01 收紧）：隐式文本只有在本身就是明确否定指令时才收录', () => {
  const h = extractHabits({ implicitTexts: ['排版还是有问题，数字和单位之间还是有空格', '就这样吧', '改一下这个'] })
  assert.equal(h.length, 0) // 追问/抱怨不是偏好指令
  const h2 = extractHabits({ implicitTexts: ['不要再每轮都重新排版'] })
  assert.equal(h2.length, 1)
  assert.equal(h2[0].source, 'implicit')
  assert.equal(h2[0].scene, 'style')
})

test('审计回归：问句/抱怨/含「特别」的陈述不沉淀为习惯，明确否定指令才收录', () => {
  const h = extractHabits({
    texts: ['如果单独将自迭代安装到别的agent中，是否还能实现基本功能', '这个方案特别贵'],
    corrections: [
      { snippet: '我说的是要我提醒自迭代才能修复问题根因，这个有改进吗' },
      { snippet: '定时巡检只能发现已有的类似问题，我说的是未遇到过的问题' },
      { snippet: '回答要结论先行，不要太长' },
    ],
    implicitTexts: ['以后不要分阶段，一次做完', '回答要结论先行，不要太长'],
  })
  assert.deepEqual(h.map((x) => x.scene).sort(), ['pace', 'style'])
  assert.equal(h.some((x) => /[?？]|吗|是否/.test(x.avoid)), false)
})
