#!/usr/bin/env node
// profile 包完整性：cordis.patch.yml 声明了哪些插件，这些包在 profile 的 node_modules 里是否真的装上了。
// 来由（2026-12-30 家目录误删后重启）：配置声明了 10 个第三方插件，而 node_modules 只剩 1 个，
// 启动时 import 失败、宿主又把配置里加载不了的条目剪掉回写——「插件全挂 + 配置丢失」由此发生。
// 当时没有任何检查覆盖「配置声明 vs 实际安装」这一层，所以只能等用户报障。本模块把这一层补上。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export function profileDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const p = process.env.DSH_PROFILE
  // DSH_PROFILE 既可能是完整路径，也可能只是 profile 名（如 "desktop"）。
  if (p) return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') ? p : join(home, 'profiles', p)
  return join(home, 'profiles', 'desktop')
}

/** 从 patch yml 的 `- id:` / `  name:` 配对里取出声明的插件模块名（不依赖 yaml 解析器）。 */
export function declaredModules(patchPath = join(profileDir(), 'cordis.patch.yml')) {
  let text = ''
  try { text = readFileSync(patchPath, 'utf8') } catch { return [] }
  const out = []
  let id = null
  for (const line of text.split(/\r?\n/)) {
    const idM = /^- id:\s*(.+)$/.exec(line)
    if (idM) { id = idM[1].trim(); continue }
    const nameM = /^\s+name:\s*(.+)$/.exec(line)
    if (nameM && id) {
      let name = nameM[1].trim().replace(/^["']|["']$/g, '')
      out.push({ id, name })
      id = null
    }
  }
  return out
}

/** 取包根名：@scope/pkg/sub -> @scope/pkg；pkg/sub -> pkg。 */
export function packageRoot(name) {
  const parts = String(name).split('/')
  return name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

export function inspectProfile(profile = profileDir()) {
  const mods = declaredModules(join(profile, 'cordis.patch.yml'))
  const missing = []
  const installed = []
  const bundled = [] // @deepseek-ai/* 由客户端内置，不在 profile node_modules 里，不能算缺失
  for (const m of mods) {
    const root = packageRoot(m.name)
    if (root.startsWith('@deepseek-ai/')) { bundled.push({ id: m.id, name: m.name, root }); continue }
    const ok = existsSync(join(profile, 'node_modules', root, 'package.json'))
    ;(ok ? installed : missing).push({ id: m.id, name: m.name, root })
  }
  return { profile, patch: existsSync(join(profile, 'cordis.patch.yml')), declared: mods.length, installed, missing, bundled: bundled.length }
}

if (process.argv[1]?.endsWith('profile-integrity.mjs')) {
  console.log(JSON.stringify(inspectProfile(), null, 2))
}
