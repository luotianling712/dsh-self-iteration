#!/usr/bin/env node
// 仓库不变量检查（I1/I3/I6/I8 的最小实现）
// 用法：node tools/check-repo-invariants.mjs [--json]
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const ok = (id, detail) => console.log(`  ✓ ${id} — ${detail}`)
const bad = (id, detail) => { problems.push({ id, detail }); console.log(`  ✗ ${id} — ${detail}`) }

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist'].includes(ent.name)) continue
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

// I3：仓库内不得写死本机绝对路径
{
  const offenders = []
  for (const f of walk(REPO)) {
    if (!/\.(js|mjs|json|yml|yaml|md)$/.test(f)) continue
    const text = readFileSync(f, 'utf8')
    const hit = text.match(/(F:\\+deepseek|C:\\+Users|F:\\+dsh-home)/)
    if (hit) offenders.push(`${f.replace(REPO, '.')}: ${hit[0]}`)
  }
  offenders.length ? bad('I3 不写死本机路径', offenders.join(' | ')) : ok('I3 不写死本机路径', '未发现本机绝对路径')
}

// I6：cordis.patch.yml 的 name 与 package.json name 一致
{
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  const patch = readFileSync(join(REPO, 'cordis.patch.yml'), 'utf8')
  const m = patch.match(/name:\s*([^\s#]+)/)
  const patchName = m?.[1]
  patchName === pkg.name
    ? ok('I6 入口一致', `cordis.patch.yml name=${patchName}`)
    : bad('I6 入口一致', `patch=${patchName} 与 package.json name=${pkg.name} 不一致`)
}

// I8：至少一个 workflow 跑 test
{
  const wfDir = join(REPO, '.github', 'workflows')
  const wf = existsSync(wfDir) ? readdirSync(wfDir).filter((f) => /\.(yml|yaml)$/.test(f)) : []
  const hasTest = wf.some((f) => /npm test|node --test/.test(readFileSync(join(wfDir, f), 'utf8')))
  hasTest ? ok('I8 CI 覆盖', `${wf.length} 个 workflow，含测试步骤`) : bad('I8 CI 覆盖', '没有 workflow 跑测试')
}

// I1：工作区 tools 薄包装（仅当工作区存在时检查）
{
  const workspaceTools = join(REPO, '..', '..', 'tools')
  if (existsSync(workspaceTools)) {
    const thin = readdirSync(workspaceTools).filter((f) => f.endsWith('.mjs'))
    const offenders = []
    for (const f of thin) {
      const text = readFileSync(join(workspaceTools, f), 'utf8')
      if (!/薄包装/.test(text)) continue
      const body = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'))
      if (body.length > 4 || /^\s*(function|const\s+\w+\s*=)/m.test(body.join('\n'))) offenders.push(f)
    }
    offenders.length ? bad('I1 薄包装纯 export', offenders.join(', ')) : ok('I1 薄包装纯 export', '所有薄包装仅含转发语句')
  }
}

console.log(problems.length ? `\n不变量失败 ${problems.length} 项` : '\n不变量全部通过')
process.exitCode = problems.length ? 1 : 0
