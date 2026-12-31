import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-hubmaint-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = join(ROOT, 'data')
process.env.DSH_SELF_ITERATION_WORKSPACE = ROOT

const HOME = join(ROOT, 'home')
const DSH = join(HOME, '.dsh')
const WS = join(ROOT, 'ws')
mkdirSync(join(DSH, 'memory', '_user'), { recursive: true })
mkdirSync(join(DSH, 'skills', 'demo'), { recursive: true })
mkdirSync(join(WS, 'notes'), { recursive: true })

writeFileSync(join(DSH, 'memory', '_user', 'm1.md'), '---\nname: m1\ndescription: 测试记忆（2026-12-30）：带过期日期\ntype: project\n---\n正文\n', 'utf8')
writeFileSync(join(WS, 'notes', 'n1.md'), '---\ntitle: 测试笔记\ntags: [oci, ssh]\ncreated: 2026-12-31\n---\n正文\n', 'utf8')
writeFileSync(join(DSH, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: 演示 skill 的用途说明\n---\n# demo\n', 'utf8')

const M = await import('../packages/core/lib/hub-maintenance.mjs')

test('确定性维护：记忆 description 去日期、笔记补 triggers、skill 补元数据', () => {
  const r = M.runHubMaintenance({ dshHome: DSH, workspace: WS, apply: true, memoryDescriptions: true })
  assert.equal(r.memory.changed.length, 1)
  assert.equal(r.notes.changed.length, 1)
  assert.equal(r.skills.changed.length, 1)
  assert.match(readFileSync(join(DSH, 'memory', '_user', 'm1.md'), 'utf8'), /description: 测试记忆：带过期日期/)
  assert.match(readFileSync(join(WS, 'notes', 'n1.md'), 'utf8'), /triggers: \[oci, ssh\]/)
  const skill = readFileSync(join(DSH, 'skills', 'demo', 'SKILL.md'), 'utf8')
  assert.match(skill, /whenToUse: 演示 skill 的用途说明/)
  assert.match(skill, /version: 1.0.0/)
})

test('幂等：第二次什么都不改', () => {
  const r = M.runHubMaintenance({ dshHome: DSH, workspace: WS, apply: true, memoryDescriptions: true })
  assert.equal(r.memory.changed.length, 0)
  assert.equal(r.notes.changed.length, 0)
  assert.equal(r.skills.changed.length, 0)
})

test('dry-run 不写文件', () => {
  const f = join(DSH, 'memory', '_user', 'm2.md')
  writeFileSync(f, '---\nname: m2\ndescription: 另一个（2026-12-31）\ntype: project\n---\n', 'utf8')
  const r = M.runHubMaintenance({ dshHome: DSH, workspace: WS, apply: false, memoryDescriptions: true })
  // dry-run 仍会列出「将会改」的项，但不写文件。
  assert.equal(r.memory.changed.length, 1)
  assert.match(readFileSync(f, 'utf8'), /（2026-12-31）/)
})
