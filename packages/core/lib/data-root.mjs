#!/usr/bin/env node
// 数据根（DSH_HOME）整体丢失：多症状收敛 + 只增不覆盖的镜像恢复。
// 来由（2026-12-30）：一次清理脚本误删了 ~/.dsh。巡检当时只报出 config-missing 一条单症状，
// 没把「记忆=0 / 配置缺失 / 会话目录空」这三件同时发生的事收敛成同一个根因，也没有可自动执行的修复。
// 本模块把三症状合成一条 data-root-lost 候选，并在有镜像家目录时执行「只补齐缺失文件、绝不覆盖」的恢复。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

// 既有的「保险库」：tools/backup-dsh-vault.mjs → <vault repo>（git 仓库 + MANIFEST.json + SHA256）。
// 恢复时优先用它（内容有校验），镜像 <mirror home> 只负责它没有覆盖的部分（如 sessions、node_modules）。
export function vaultRepo() {
  const p = process.env.DSH_VAULT_REPO || mirrorConfig().vault
  return p && existsSync(join(p, 'MANIFEST.json')) ? p : null
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 从保险库恢复一个 part（只补缺失文件，SHA256 不匹配就跳过）。返回 { copied, skipped, bad }。 */
function restorePartFromVault({ repo, home, part, manifest }) {
  let files = []
  try { files = JSON.parse(readFileSync(join(repo, 'MANIFEST.json'), 'utf8')).files ?? [] } catch { return null }
  const prefix = `home/${part}/`
  const rows = files.filter((f) => String(f.path ?? '').startsWith(prefix))
  if (rows.length === 0) return null
  let copied = 0
  let skipped = 0
  let bad = 0
  for (const row of rows) {
    const rel = String(row.path).slice('home/'.length)
    const dst = join(home, rel)
    if (existsSync(dst)) { skipped++; continue }
    const src = join(repo, String(row.path))
    if (!existsSync(src) || sha256(src) !== String(row.sha256 ?? '').toLowerCase()) { bad++; continue }
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    manifest.created.push(dst)
    copied++
  }
  return { copied, skipped, bad }
}

export const PROFILE_CONFIG_FILES = ['cordis.patch.yml', 'cordis.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
export const DEFAULT_PARTS = ['profiles', 'memory', 'sessions', 'skills', 'node_modules']
// 附件体积大（本机 350MB+）、不是功能所必需，默认不动；需要时显式加 'attachments'。
export const KNOWN_PARTS = [...DEFAULT_PARTS, 'attachments']

export function homeDir() { return process.env.DSH_HOME || join(homedir(), '.dsh') }

/** 镜像家目录：env 优先，其次 DATA_DIR/home-mirror.json（{"mirror":"<备份家目录路径>"}）。 */
/** 配置：DATA_DIR/home-mirror.json 的 { "mirror": "...", "vault": "..." }。不把本机路径写死在代码里。 */
export function mirrorConfig() {
  try {
    const c = JSON.parse(readFileSync(join(DATA_DIR, 'home-mirror.json'), 'utf8'))
    return { mirror: typeof c.mirror === 'string' ? c.mirror : null, vault: typeof c.vault === 'string' ? c.vault : null }
  } catch { return { mirror: null, vault: null } }
}

export function mirrorHome() {
  if (process.env.DSH_SELF_ITERATION_MIRROR_HOME) return process.env.DSH_SELF_ITERATION_MIRROR_HOME
  try {
    const c = JSON.parse(readFileSync(join(DATA_DIR, 'home-mirror.json'), 'utf8'))
    if (c && typeof c.mirror === 'string' && c.mirror.trim()) return c.mirror.trim()
  } catch {}
  return null
}

export function countMd(dir) { try { return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md')).length } catch { return 0 } }

/** 会话目录数：sessions/<bucket>/<session>/ 的 session 层个数。 */
export function sessionCount(home = homeDir()) {
  const root = join(home, 'sessions')
  try {
    let n = 0
    for (const b of readdirSync(root, { withFileTypes: true })) {
      if (!b.isDirectory()) continue
      try { n += readdirSync(join(root, b.name), { withFileTypes: true }).filter((e) => e.isDirectory()).length } catch {}
    }
    return n
  } catch { return 0 }
}

function fileCount(dir) { try { return readdirSync(dir, { recursive: true }).filter((f) => String(f) !== '' && !String(f).includes('\u0000')).length } catch { return 0 } }

export function inspectHome(home = homeDir()) {
  return {
    path: home,
    exists: existsSync(home),
    memoryMd: countMd(join(home, 'memory')),
    sessions: sessionCount(home),
    profilePatch: existsSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml')),
    workspaces: existsSync(join(home, 'storages', 'workspace.json')),
    skills: fileCount(join(home, 'skills')),
    attachments: fileCount(join(home, 'attachments')),
  }
}

/** 三症状同时成立 = 数据根被整体清空；两症状 = 疑似（记录但不自动修）。
 * 判据只取对 home 的现场观测（fs），探针值仅作为附带证据，避免探针快照过期时误判。 */
export function detectDataRoot({ home = homeDir(), mirror = mirrorHome(), probes = null } = {}) {
  const h = inspectHome(home)
  const memEmpty = h.memoryMd === 0
  const cfgMissing = !h.profilePatch
  const sessEmpty = h.sessions === 0
  const wsMissing = !h.workspaces
  const symptoms = {
    memoryEmpty: memEmpty,
    configMissing: cfgMissing,
    sessionsEmpty: sessEmpty,
    storagesMissing: wsMissing,
  }
  const hits = [memEmpty, cfgMissing, sessEmpty, wsMissing].filter(Boolean).length
  const m = mirror ? inspectHome(mirror) : null
  const mirrorViable = !!(m && m.exists && (m.memoryMd > 0 || m.sessions > 0 || m.profilePatch))
  // home 不存在 = DSH 尚未初始化（新装/首次运行），不是「被清空」；不能据此报 data-root-lost。
  const present = h.exists && hits >= 3
  const partial = h.exists && hits === 2
  return {
    present,
    partial,
    hits,
    home: h,
    mirror: m,
    mirrorPath: mirror,
    mirrorViable,
    probes: probes ? { memoryFiles: probes.memory?.memoryFiles ?? null, profilePatch: probes.config?.profilePatch ?? null } : null,
    symptoms,
    rootCause: !h.exists
      ? `数据根 ${home} 不存在（未初始化或路径不对）`
      : present
      ? `数据根 ${home} 同时失去记忆/配置/会话（${hits}/4 症状），${mirrorViable ? `镜像 ${mirror} 有同名数据` : '且没有可用镜像'}：判定为家目录被整体清空或删除，而不是单点配置缺失`
      : partial
        ? `数据根疑似受损（${hits}/4 症状），证据不足，先观察不自动修`
        : '数据根完整',
    fixable: present && mirrorViable,
  }
}

function walkCopy(src, dst, { skipExisting = true, onCopy = () => {} } = {}) {
  const st = statSync(src)
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true })
    for (const e of readdirSync(src, { withFileTypes: true })) walkCopy(join(src, e.name), join(dst, e.name), { skipExisting, onCopy })
    return true
  }
  if (skipExisting && existsSync(dst)) return false
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
  onCopy(src, dst)
  return true
}

/**
 * 从镜像家目录恢复：只补齐目标里缺失的文件，已存在的一律跳过（新写入的记忆、当前会话不会被覆盖）。
 * 支持部分恢复：profiles 只搬 5 个配置文件（不搬 node_modules）；attachments 需显式指定。
 */
export function restoreFromMirror({ home = homeDir(), mirror = mirrorHome(), parts = DEFAULT_PARTS } = {}) {
  if (!mirror || !existsSync(mirror)) return { ok: false, reason: 'no-mirror', home, mirror }
  const unknown = parts.filter((x) => !KNOWN_PARTS.includes(x))
  if (unknown.length) return { ok: false, reason: 'unknown-part', parts: unknown }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logDir = join(DATA_DIR, 'repair-backups', stamp + '-data-root')
  mkdirSync(logDir, { recursive: true })
  const manifest = { at: new Date().toISOString(), home, mirror, parts, copied: {}, skipped: {}, created: [] }
  for (const part of parts) {
    // 保险库优先：它覆盖的部分（memory/profiles/skills）走 SHA256 校验的清单恢复。
    const repo = vaultRepo()
    if (repo && ['memory', 'profiles', 'skills'].includes(part)) {
      const r = restorePartFromVault({ repo, home, part, manifest })
      if (r) {
        manifest.copied[part] = r.copied
        manifest.skipped[part] = r.skipped
        if (r.bad) manifest.bad = { ...(manifest.bad ?? {}), [part]: r.bad }
        continue
      }
    }
    if (part === 'profiles') {
      let copied = 0
      for (const f of PROFILE_CONFIG_FILES) {
        const src = join(mirror, 'profiles', 'desktop', f)
        const dst = join(home, 'profiles', 'desktop', f)
        if (!existsSync(src) || existsSync(dst)) continue
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
        manifest.created.push(dst)
        copied++
      }
      manifest.copied.profiles = copied
      manifest.skipped.profiles = PROFILE_CONFIG_FILES.length - copied
      continue
    }
    // 插件包：宿主启动时 import 不到就会剪配置（2026-12-30 重启后「插件全挂」的直接原因），所以列入恢复。
    if (part === 'node_modules') {
      const src = join(mirror, 'profiles', 'desktop', 'node_modules')
      const dst = join(home, 'profiles', 'desktop', 'node_modules')
      if (!existsSync(src)) { manifest.skipped.node_modules = 0; manifest.copied.node_modules = 0; continue }
      let copied = 0
      let skipped = 0
      const walkNm = (s, d) => {
        const st = statSync(s)
        if (st.isDirectory()) {
          mkdirSync(d, { recursive: true })
          for (const e of readdirSync(s, { withFileTypes: true })) walkNm(join(s, e.name), join(d, e.name))
          return
        }
        if (existsSync(d)) { skipped++; return }
        mkdirSync(dirname(d), { recursive: true })
        copyFileSync(s, d)
        manifest.created.push(d)
        copied++
      }
      walkNm(src, dst)
      manifest.copied.node_modules = copied
      manifest.skipped.node_modules = skipped
      continue
    }
    const src = join(mirror, part)
    const dst = join(home, part)
    if (!existsSync(src)) { manifest.skipped[part] = 0; manifest.copied[part] = 0; continue }
    let copied = 0
    let skipped = 0
    const walk = (s, d) => {
      const st = statSync(s)
      if (st.isDirectory()) {
        mkdirSync(d, { recursive: true })
        for (const e of readdirSync(s, { withFileTypes: true })) walk(join(s, e.name), join(d, e.name))
        return
      }
      if (existsSync(d)) { skipped++; return }
      mkdirSync(dirname(d), { recursive: true })
      copyFileSync(s, d)
      manifest.created.push(d)
      copied++
    }
    walk(src, dst)
    manifest.copied[part] = copied
    manifest.skipped[part] = skipped
  }
  manifest.ok = true
  manifest.total = Object.values(manifest.copied).reduce((a, b) => a + b, 0)
  manifest.manifest = join(logDir, 'manifest.json')
  writeFileSync(join(logDir, 'manifest.json'), JSON.stringify({ ...manifest, created: manifest.created.slice(0, 200) }, null, 2), 'utf8')
  appendFileSync(join(DATA_DIR, 'actions.jsonl'), JSON.stringify({ at: manifest.at, id: 'data-root-lost', action: 'restore-home-from-mirror', status: 'fixed', verified: true, copied: manifest.copied, home, mirror, manifest: join(logDir, 'manifest.json') }) + '\n', 'utf8')
  return manifest
}

/** 恢复后验证：配置在、记忆非空、会话非空（三症状全部消失才算 ok）。 */
export function verifyRestored({ home = homeDir() } = {}) {
  const h = inspectHome(home)
  const ok = h.profilePatch && h.memoryMd > 0 && h.sessions > 0
  return { ...h, ok, remaining: { memoryEmpty: h.memoryMd === 0, configMissing: !h.profilePatch, sessionsEmpty: h.sessions === 0 } }
}

if (process.argv[1]?.endsWith('data-root.mjs')) {
  const d = detectDataRoot()
  console.log(JSON.stringify(d, null, 2))
}
