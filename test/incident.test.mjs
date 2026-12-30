// 事故台账：环境事故单独记账并注入提醒（2026-12-30 事故的缺口：只写文件、没人被通知）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-incident-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = ROOT

const { recordIncident, openIncidents, closeIncident, incidentText, readIncidents } =
  await import('../packages/core/lib/incident.mjs')

test('登记事故后 openIncidents 可见，重复登记不刷屏', () => {
  const r1 = recordIncident({ id: 'data-root-lost', title: '数据根整体丢失', rootCause: '家目录被清空', evidence: 'mem=0 cfg=0 sess=0' })
  assert.equal(r1.status, 'open')
  assert.equal(recordIncident({ id: 'data-root-lost', title: 'again' }).title, '数据根整体丢失')
  assert.equal(openIncidents().length, 1)
  const rows = readIncidents()
  assert.equal(rows.length, 1)
})

test('incidentText 给注入用的单行文本（含根因与建议）', () => {
  recordIncident({ id: 'profile-packages-missing', title: '配置声明了插件但没装', rootCause: 'node_modules 缺失', fix: '从镜像补 node_modules' })
  const text = incidentText()
  assert.match(text, /data-root-lost/)
  assert.match(text, /profile-packages-missing/)
  assert.match(text, /建议/)
})

test('closeIncident 后不再 open，且留下关闭记录', () => {
  assert.equal(closeIncident('data-root-lost', '已自动恢复'), true)
  assert.ok(!openIncidents().some((r) => r.id === 'data-root-lost'))
  assert.equal(incidentText().includes('data-root-lost'), false)
  assert.equal(readIncidents().filter((r) => r.id === 'data-root-lost').at(-1).status, 'closed')
})

test('超过窗口的 open 事故不再计入（避免陈年条目一直注入）', () => {
  const old = '2026-12-30T00:00:00.000Z'
  recordIncident({ id: 'stale-one', title: '旧事故', at: old })
  assert.equal(openIncidents().some((r) => r.id === 'stale-one'), false)
})
