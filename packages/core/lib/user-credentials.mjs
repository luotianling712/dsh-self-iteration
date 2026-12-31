// 用户凭据完整性：检测 ~/.ssh 与 ~/.oci 是否「曾经存在、现在消失」。
// 来由（2026-12-31）：一次误删把整个用户目录清掉，~/.ssh 与 ~/.oci 一起没了；
// 但自迭代的 data-root 检查只覆盖 DSH_HOME 内部，凭据属盲区，于是没人报、也没人修。
// 判据用两层证据避免误报：① DATA_DIR 指纹；② 工作区里「用过凭据」的痕迹（notes/工具脚本）。
// 指纹会随 ~/.dsh 一起被清空，所以第二层证据是主判据。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

const STATE_PATH = join(DATA_DIR, 'user-credentials.json')

function readState() {
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')) } catch { return null }
}

function writeState(s) {
  // 合并写：调用方常只带 ssh/oci/lastSeen，直接覆盖会把 lastBackupAt 抹掉，
  // 导致备份节流每轮失效（2026-12-31 实测：detect 每轮重写状态 → 每轮都备份）。
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(STATE_PATH, JSON.stringify({ ...(readState() || {}), ...s }, null, 2)) } catch {}
}

/** 有私钥（id_* 且非 .pub）或 ssh config 才算 ssh 可用；仅 known_hosts 不算。 */
export function sshUsable(home = homedir()) {
  const dir = join(home, '.ssh')
  if (!existsSync(dir)) return false
  let names = []
  try { names = readdirSync(dir) } catch { return false }
  const hasKey = names.some((n) => /^id_[a-z0-9]+$/.test(n))
  const hasConfig = names.includes('config')
  return hasKey || hasConfig
}

/** OCI 需要 config；若 config 里声明了 key_file，该文件也得在。 */
export function ociUsable(home = homedir()) {
  const cfg = join(home, '.oci', 'config')
  if (!existsSync(cfg)) return false
  let text = ''
  try { text = readFileSync(cfg, 'utf8') } catch { return false }
  if (!/tenancy|fingerprint|user/i.test(text)) return false
  const km = /key_file\s*=\s*([^\r\n]+)/i.exec(text)
  if (km) {
    const raw = km[1].trim().replace(/^~/, home)
    const keyPath = raw.match(/^[A-Za-z]:/) || raw.startsWith('/') ? raw : join(home, raw)
    if (!existsSync(keyPath)) return false
  }
  return true
}

/** 工作区里「用过用户凭据」的痕迹：notes 提到 ssh 私钥/oci 配置，或存在 oci 工具脚本。 */
export function workspaceCredentialEvidence(workspace) {
  if (!workspace) return { notes: [], tool: false }
  const hitNotes = []
  const notesDir = join(workspace, 'notes')
  const needles = [/oci_free_a1/, /\.ssh[/\\]config/, /\.oci[/\\]config/, /authorized_keys/]
  const walk = (dir, depth) => {
    if (depth > 3 || hitNotes.length >= 3) return
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      const p = join(dir, n)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) { walk(p, depth + 1); continue }
      if (!n.endsWith('.md')) continue
      let txt = ''
      try { txt = readFileSync(p, 'utf8') } catch { continue }
      if (needles.some((re) => re.test(txt))) hitNotes.push(n)
      if (hitNotes.length >= 3) return
    }
  }
  walk(notesDir, 0)
  const tool = existsSync(join(workspace, 'tools', 'oci')) || existsSync(join(workspace, 'tools', 'oci', 'oci-client.mjs'))
  return { notes: hitNotes, tool }
}

/**
 * 返回 { status, missing, detail, evidence }
 * - first-seen：指纹与工作区证据都显示「从未配置过」，只记录不报警
 * - missing：曾有证据，现在没了 → 报出（有备份时再由上层恢复）
 */
export function detectUserCredentials({ home = homedir(), workspace = null, now = true } = {}) {
  const ssh = sshUsable(home)
  const oci = ociUsable(home)
  const prev = readState()
  const ev = workspaceCredentialEvidence(workspace)
  const hadEvidence = !!(prev && (prev.ssh || prev.oci)) || ev.notes.length > 0 || ev.tool

  if (!hadEvidence) {
    if (now) writeState({ ssh, oci, firstSeenAt: new Date().toISOString(), lastSeen: { ssh, oci } })
    return { status: 'first-seen', missing: [], detail: `首次记录凭据状态 ssh=${ssh} oci=${oci}`, evidence: ev }
  }

  const missing = []
  if (!ssh) missing.push('~/.ssh')
  if (!oci) missing.push('~/.oci')

  if (now && (ssh || oci)) writeState({ ssh: ssh || (prev && prev.ssh), oci: oci || (prev && prev.oci), firstSeenAt: (prev && prev.firstSeenAt) || new Date().toISOString(), lastSeen: { ssh, oci } })

  if (!missing.length) return { status: 'ok', missing: [], detail: `ssh=${ssh} oci=${oci}`, evidence: ev }
  return {
    status: 'missing',
    missing,
    detail: `曾有使用痕迹、现在不存在：${missing.join(' 与 ')}（工作区证据：notes=${ev.notes.length} tool=${ev.tool}，指纹=${JSON.stringify(prev)}）`,
    evidence: ev,
  }
}

/** 恢复后重置指纹，避免旧记录一直报缺失。 */
export function markUserCredentialsRestored(home = homedir()) {
  writeState({ ssh: sshUsable(home), oci: ociUsable(home), firstSeenAt: new Date().toISOString(), lastSeen: { ssh: sshUsable(home), oci: ociUsable(home) } })
}

/** 备份节流：凭据没变时不必每轮收尾都起 powershell 写 vault（默认 12 小时一次）。 */
export function backupDue({ hours = 12 } = {}) {
  const s = readState()
  return !s?.lastBackupAt || Date.now() - Date.parse(s.lastBackupAt) > hours * 3600000
}

export function noteBackupAt(at = new Date().toISOString()) {
  const s = readState() || {}
  writeState({ ...s, lastBackupAt: at })
}

/** 调 tools/credentials-backup.ps1 做加密备份/恢复；失败返回 { ok:false, reason }。 */
export function runCredentialsScript(mode, { workspace, script } = {}) {
  const ps1 = script || join(workspace || '', 'tools', 'credentials-backup.ps1')
  if (!existsSync(ps1)) return { ok: false, reason: `找不到备份脚本 ${ps1}` }
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Mode', mode], {
    encoding: 'utf8',
    timeout: 120000,
  })
  const out = ((r.stdout || '') + (r.stderr || '')).trim()
  const lines = { BACKUP_OK: /BACKUP_OK/, RESTORE_OK: /RESTORE_OK/, NO_BACKUP: /NO_BACKUP/, NOTHING_TO_BACKUP: /NOTHING_TO_BACKUP/ }
  const kind = Object.keys(lines).find((k) => lines[k].test(out)) || 'unknown'
  return { ok: kind === 'BACKUP_OK' || kind === 'RESTORE_OK', kind, out: out.slice(0, 300), status: r.status }
}

/** 检测到凭据缺失时尝试从 DPAPI 加密备份恢复。 */
export function tryRestoreCredentials(opts = {}) {
  const r = runCredentialsScript('Restore', opts)
  if (!r.ok) return { ...r, restored: false }
  const home = opts.home || homedir()
  const ssh = sshUsable(home)
  const oci = ociUsable(home)
  if (ssh || oci) { markUserCredentialsRestored(home); return { ...r, restored: true, ssh, oci } }
  return { ...r, restored: false, reason: 'restore 脚本返回成功但凭据仍不可用' }
}
