import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA = mkdtempSync(join(tmpdir(), 'si-ciwatch-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA

const { checkCi } = await import('../packages/core/lib/ci-watch.mjs')
const { CI_STATUS } = await import('../packages/core/lib/ci-watch.mjs')

test('CI 观察：远端 failure 被识别；API 非 2xx 或网络错误一律 skipped', async (t) => {
  const fail = await checkCi({ slug: 'o/r', sha: 'abc', fetchImpl: async () => ({ ok: true, json: async () => ({ check_runs: [{ name: 'test (22)', conclusion: 'failure', html_url: 'x' }, { name: 'test (24)', conclusion: 'success' }] }) }) })
  assert.equal(fail.ok, false)
  assert.equal(fail.failures.length, 1)
  const good = await checkCi({ slug: 'o/r', sha: 'abc', fetchImpl: async () => ({ ok: true, json: async () => ({ check_runs: [{ name: 'test', conclusion: 'success' }] }) }) })
  assert.equal(good.ok, true)
  const api404 = await checkCi({ slug: 'o/r', sha: 'abc', fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) })
  assert.equal(api404.skipped, true)
  const offline = await checkCi({ slug: 'o/r', sha: 'abc', fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(offline.skipped, true)
})

test('CI 状态落盘后，discover 产出 ci-failing 候选', async () => {
  writeFileSync(CI_STATUS, JSON.stringify({ at: new Date().toISOString(), ok: false, failures: [{ name: 'test (22)', conclusion: 'failure' }] }))
  const { discover } = await import('../packages/core/lib/self-heal.mjs')
  const cands = discover({ probes: { runtime: { ciFailing: true } }, signals: [], profile: null, effects: null, backtest: null, preferences: [] })
  const hit = cands.find((c) => c.id === 'ci-failing')
  assert.ok(hit, 'should report ci-failing')
  assert.equal(hit.severity, 'high')
})
