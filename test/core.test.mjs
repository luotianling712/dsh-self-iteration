import test from 'node:test'
import assert from 'node:assert/strict'
import { TEMPLATES } from '../packages/core/lib/criteria-dsl.mjs'

test('判据模板至少 7 种，且包含已知模板', () => {
  const keys = Object.keys(TEMPLATES)
  assert.ok(keys.length >= 7, `模板数不足：${keys.length}`)
  for (const k of ['shape-target', 'text-forbid', 'pattern-forbid', 'time-window', 'combo-forbid', 'joint-forbid']) {
    assert.ok(keys.includes(k), `缺少模板：${k}`)
  }
})

test('每个模板都声明 describe 与 needs', () => {
  for (const [k, t] of Object.entries(TEMPLATES)) {
    assert.equal(typeof t.describe, 'string', `${k} 缺 describe`)
    assert.ok(Array.isArray(t.needs) || t.needs === undefined, `${k} 的 needs 必须是数组`)
  }
})

test('core 公开入口可导入（具名导出无歧义）', async () => {
  const mod = await import('../packages/core/index.js')
  for (const name of ['allCriteria', 'compileSpec', 'TEMPLATES', 'auditAnchors', 'LIMITS']) {
    assert.ok(name in mod, `core 缺少导出：${name}`)
  }
})
