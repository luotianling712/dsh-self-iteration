// profile-integrity：配置声明了插件、但包没装（2026-12-30 重启后「插件全挂」的直接原因）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-profile-'))
const PROFILE = join(ROOT, 'profiles', 'desktop')
mkdirSync(join(PROFILE, 'node_modules', 'installed-plugin'), { recursive: true })
writeFileSync(join(PROFILE, 'node_modules', 'installed-plugin', 'package.json'), '{"name":"installed-plugin"}\n')
writeFileSync(join(PROFILE, 'cordis.patch.yml'), [
  '- id: core-ui',
  '  name: "@deepseek-ai/dsh-client-ui-chat"',
  '- id: installed',
  '  name: installed-plugin',
  '- id: missing',
  '  name: "@scope/missing-plugin"',
  '- id: subpath',
  '  name: installed-plugin/sub',
  '',
].join('\n'))

process.env.DSH_HOME = ROOT
process.env.DSH_PROFILE = 'desktop'
const { inspectProfile, declaredModules, packageRoot, profileDir } = await import('../packages/core/lib/profile-integrity.mjs')

test('声明的模块能被解析出来（id/name 配对）', () => {
  const mods = declaredModules(join(PROFILE, 'cordis.patch.yml'))
  assert.equal(mods.length, 4)
  assert.deepEqual(mods.map((m) => m.id), ['core-ui', 'installed', 'missing', 'subpath'])
})

test('包根名处理 scoped 与子路径', () => {
  assert.equal(packageRoot('@scope/pkg/sub'), '@scope/pkg')
  assert.equal(packageRoot('pkg/sub'), 'pkg')
})

test('profile 路径接受 profile 名与绝对路径', () => {
  assert.equal(profileDir(), PROFILE)
  process.env.DSH_PROFILE = PROFILE
  assert.equal(profileDir(), PROFILE)
  process.env.DSH_PROFILE = 'desktop'
})

test('缺包被识别，内置 @deepseek-ai 不算缺，子路径按包根判断', () => {
  const r = inspectProfile(PROFILE)
  assert.equal(r.declared, 4)
  assert.equal(r.bundled, 1)
  assert.equal(r.missing.length, 1)
  assert.equal(r.missing[0].root, '@scope/missing-plugin')
  assert.deepEqual(r.installed.map((m) => m.id).sort(), ['installed', 'subpath'])
})

test('discover 把「声明了但没装」报成 profile-packages-missing 候选', async () => {
  const broken = join(ROOT, 'profiles', 'broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, 'cordis.patch.yml'), '- id: ghost\n  name: ghost-plugin-not-installed\n')
  process.env.DSH_PROFILE = broken
  const { discover } = await import('../packages/core/lib/self-heal.mjs')
  const cands = discover({ probes: {}, signals: [], profile: null, effects: null, backtest: null, preferences: [] })
  process.env.DSH_PROFILE = 'desktop'
  const hit = cands.find((c) => c.id === 'profile-packages-missing')
  assert.ok(hit, '应产出 profile-packages-missing')
  assert.equal(hit.severity, 'high')
  assert.match(hit.evidence, /ghost-plugin-not-installed/)
})
