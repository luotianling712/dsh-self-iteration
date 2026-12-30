// 归因提示：config-missing 与 memory=0 同时出现时，不能再按「单点配置」判（2026-12-30 的误诊）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-attr-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = join(ROOT, 'data')
const HOME = join(ROOT, 'home')
// 造一个「其余都正常、只缺配置 + 记忆为 0」的家目录，避免 data-root-lost（≥3 症状）先触发。
const SESSION = 'session-x'
mkdirSync(join(HOME, 'sessions', '--F-deepseek-work--', SESSION), { recursive: true })
writeFileSync(join(HOME, 'sessions', '--F-deepseek-work--', SESSION, 'session.v4.jsonl.zstd'), 'x')
mkdirSync(join(HOME, 'storages'), { recursive: true })
writeFileSync(join(HOME, 'storages', 'workspace.json'), '{}')
process.env.DSH_HOME = HOME

const { discover } = await import('../packages/core/lib/self-heal.mjs')

test('config-missing 在记忆为 0 时给出「家目录被替换/清空」的根因提示', () => {
  const cands = discover({ probes: { config: { profilePatch: false }, memory: { memoryFiles: 0 } }, signals: [], profile: null, effects: null, backtest: null, preferences: [] })
  const hit = cands.find((c) => c.id === 'config-missing')
  assert.ok(hit)
  assert.match(hit.rootCause, /家目录被替换/)
  assert.match(hit.needsConfirm, /junction|镜像/)
})

test('记忆非 0 时仍按单点配置处理', () => {
  const cands = discover({ probes: { config: { profilePatch: false }, memory: { memoryFiles: 3 } }, signals: [], profile: null, effects: null, backtest: null, preferences: [] })
  const hit = cands.find((c) => c.id === 'config-missing')
  assert.match(hit.rootCause, /profile 配置缺失/)
})
