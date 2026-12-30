// data-root：多症状收敛 + 只增不覆盖的镜像恢复（2026-12-30 家目录被误删事故的回归用例）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-data-root-'))
const HOME = join(ROOT, 'home')
const MIRROR = join(ROOT, 'mirror')
const DATA = join(ROOT, 'data')
process.env.DSH_HOME = HOME
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_MIRROR_HOME = MIRROR
process.env.DSH_VAULT_REPO = join(ROOT, 'no-vault')

const { detectDataRoot, restoreFromMirror, verifyRestored, homeDir, mirrorHome } =
  await import('../packages/core/lib/data-root.mjs')

function seedMirror() {
  mkdirSync(join(MIRROR, 'memory', '_user'), { recursive: true })
  writeFileSync(join(MIRROR, 'memory', '_user', 'a.md'), '# memory a\n', 'utf8')
  writeFileSync(join(MIRROR, 'memory', '_user', 'b.md'), '# memory b\n', 'utf8')
  mkdirSync(join(MIRROR, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(MIRROR, 'profiles', 'desktop', 'cordis.patch.yml'), 'plugins: []\n', 'utf8')
  writeFileSync(join(MIRROR, 'profiles', 'desktop', 'package.json'), '{}\n', 'utf8')
  mkdirSync(join(MIRROR, 'sessions', '--F-deepseek-work--', 'session-1'), { recursive: true })
  writeFileSync(join(MIRROR, 'sessions', '--F-deepseek-work--', 'session-1', 'session.v4.jsonl.zstd'), 'x', 'utf8')
  mkdirSync(join(MIRROR, 'skills', 'demo'), { recursive: true })
  writeFileSync(join(MIRROR, 'skills', 'demo', 'SKILL.md'), '# demo\n', 'utf8')
  mkdirSync(join(MIRROR, 'profiles', 'desktop', 'node_modules', 'demo-plugin'), { recursive: true })
  writeFileSync(join(MIRROR, 'profiles', 'desktop', 'node_modules', 'demo-plugin', 'package.json'), '{"name":"demo-plugin"}\n', 'utf8')
}
seedMirror()

test('detectDataRoot 把三症状收敛成 data-root-lost', () => {
  mkdirSync(HOME, { recursive: true })
  const d = detectDataRoot({ probes: { memory: { memoryFiles: 0 }, config: { profilePatch: false } } })
  assert.equal(d.present, true)
  assert.ok(d.hits >= 3, `hits=${d.hits}`)
  assert.equal(d.mirrorViable, true)
  assert.equal(d.fixable, true)
  assert.match(d.rootCause, /清空/)
  assert.equal(homeDir(), HOME)
  assert.equal(mirrorHome(), MIRROR)
})

test('半残（两症状）只记疑似，不自动修', () => {
  const d = detectDataRoot({
    home: MIRROR, // 完整家目录：只有外部塞进来的两症状
    probes: { memory: { memoryFiles: 0 }, config: { profilePatch: false }, runtime: {} },
    mirror: null,
  })
  assert.equal(d.present, false)
  assert.equal(d.fixable, false)
})

test('restoreFromMirror 只补缺失文件，不覆盖新写入', () => {
  mkdirSync(join(HOME, 'memory', '_user'), { recursive: true })
  writeFileSync(join(HOME, 'memory', '_user', 'a.md'), '# 本轮新写入，不许覆盖\n', 'utf8')
  const m = restoreFromMirror({ home: HOME, mirror: MIRROR, parts: ['profiles', 'memory', 'sessions', 'skills'] })
  assert.equal(m.ok, true)
  assert.equal(m.copied.profiles, 2)
  assert.equal(m.copied.memory, 1)
  assert.equal(m.copied.sessions, 1)
  assert.equal(m.copied.skills, 1)
  assert.equal(m.total, 5)
  assert.match(readFileSync(join(HOME, 'memory', '_user', 'a.md'), 'utf8'), /新写入/)
  assert.equal(readFileSync(join(HOME, 'memory', '_user', 'b.md'), 'utf8'), '# memory b\n')
  assert.ok(existsSync(join(HOME, 'profiles', 'desktop', 'cordis.patch.yml')))
  assert.ok(m.manifest.endsWith('manifest.json'))
  assert.ok(existsSync(m.manifest))
})

test('幂等：第二次恢复全部跳过', () => {
  const m2 = restoreFromMirror({ home: HOME, mirror: MIRROR, parts: ['profiles', 'memory', 'sessions', 'skills'] })
  assert.equal(m2.total, 0)
  assert.equal(m2.skipped.memory >= 2, true)
})

test('verifyRestored 三症状消失才算 ok', () => {
  const v = verifyRestored({ home: HOME })
  assert.equal(v.ok, true)
  assert.equal(v.remaining.memoryEmpty, false)
  assert.equal(v.remaining.sessionsEmpty, false)
  const empty = verifyRestored({ home: join(ROOT, 'empty-home') })
  assert.equal(empty.ok, false)
})

test('未知 part 拒绝执行；无镜像时明确报原因', () => {
  const bad = restoreFromMirror({ home: HOME, mirror: MIRROR, parts: ['nope'] })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'unknown-part')
  const none = restoreFromMirror({ home: HOME, mirror: join(ROOT, 'no-such'), parts: ['memory'] })
  assert.equal(none.ok, false)
  assert.equal(none.reason, 'no-mirror')
})

test('node_modules 也属于恢复范围（插件包缺失会导致重启后插件全挂）', () => {
  const m = restoreFromMirror({ home: HOME, mirror: MIRROR, parts: ['node_modules'] })
  assert.equal(m.ok, true)
  assert.equal(m.copied.node_modules, 1)
  assert.ok(existsSync(join(HOME, 'profiles', 'desktop', 'node_modules', 'demo-plugin', 'package.json')))
})

test('保险库优先：有 MANIFEST 时按 SHA256 校验恢复 memory，篡改的条目跳过', async () => {
  const { createHash } = await import('node:crypto')
  const vault = join(ROOT, 'vault')
  const vHome = join(ROOT, 'vhome3')
  mkdirSync(join(vault, 'home', 'memory', '_user'), { recursive: true })
  mkdirSync(vHome, { recursive: true })
  const goodBody = '# 来自保险库\n'
  writeFileSync(join(vault, 'home', 'memory', '_user', 'vault-good.md'), goodBody, 'utf8')
  writeFileSync(join(vault, 'home', 'memory', '_user', 'vault-bad.md'), '# tampered\n', 'utf8')
  writeFileSync(join(vault, 'MANIFEST.json'), JSON.stringify({
    files: [
      { path: 'home/memory/_user/vault-good.md', sha256: createHash('sha256').update(goodBody).digest('hex') },
      { path: 'home/memory/_user/vault-bad.md', sha256: 'deadbeef' },
    ],
  }), 'utf8')
  process.env.DSH_VAULT_REPO = vault
  const m = restoreFromMirror({ home: vHome, mirror: MIRROR, parts: ['memory'] })
  process.env.DSH_VAULT_REPO = join(ROOT, 'no-vault')
  assert.equal(m.copied.memory, 1)
  assert.equal(m.bad?.memory, 1)
  assert.equal(readFileSync(join(vHome, 'memory', '_user', 'vault-good.md'), 'utf8'), goodBody)
  assert.equal(existsSync(join(vHome, 'memory', '_user', 'vault-bad.md')), false)
})

test('收尾机检本轮就判数据根并自动恢复（不等巡检）', async () => {
  const home2 = join(ROOT, 'home2')
  mkdirSync(home2, { recursive: true })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home2
  const { runCloseout } = await import('../packages/core/lib/closeout.mjs')
  const r = await runCloseout({
    proactive: { status: 0, out: '{"checks":[],"severity":{"counts":{"pass":0,"blocking":0,"advisory":0,"skipped":0}}}' },
    ledger: join(ROOT, 'ledger.jsonl'),
    workspace: ROOT,
    autoRepair: true,
  })
  process.env.DSH_HOME = prev
  assert.equal(r.dataRoot.present, true)
  assert.ok(r.issues.some((s) => /已从镜像自动恢复/.test(s)), JSON.stringify(r.issues))
  assert.equal(existsSync(join(home2, 'profiles', 'desktop', 'cordis.patch.yml')), true)
  assert.equal(existsSync(join(home2, 'sessions', '--F-deepseek-work--', 'session-1', 'session.v4.jsonl.zstd')), true)
  // 环境事故要单独记进 incidents.jsonl，并在恢复后关闭（供 systemPrompt 注入）。
  const { openIncidents, readIncidents } = await import('../packages/core/lib/incident.mjs')
  assert.equal(readIncidents().some((x) => x.id === 'data-root-lost'), true)
  assert.equal(openIncidents().some((x) => x.id === 'data-root-lost'), false)
})
