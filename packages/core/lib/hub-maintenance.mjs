#!/usr/bin/env node
// 无模型维护器（2026-12-31）：DSH 其他功能里那些「确定性、不需要 LLM 判断」的修复，
// 不排队等会话轮，直接在宿主收尾/巡检子进程里做。往返于：记忆 description 过期值、
// 笔记 frontmatter triggers、skill whenToUse/version。
// 边界：只碰 frontmatter 元数据，不改正文；幂等；原文件先备份；合并/软静音/门限不在这里（需判断）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

const DATEISH = /[（(]?2026-(?:12-30|12-31)[）)]?|\b[0-9a-f]{12}\b|[（(]v\d+\.\d+(?:\.\d+)?[）)]/g

function splitFrontmatter(text) {
  if (!text.startsWith('---\n')) return null
  const end = text.indexOf('\n---', 4)
  if (end < 0) return null
  return { head: text.slice(0, end + 4), body: text.slice(end + 4) }
}

function backup(file, stamp) {
  try {
    const dir = join(DATA_DIR, 'hub-maintenance-backup', stamp)
    mkdirSync(dir, { recursive: true })
    copyFileSync(file, join(dir, basename(file)))
  } catch {}
}

/** 去掉 description 行里的日期/哈希/小版本号；多行 description 跳过，避免误伤。 */
function cleanDescriptions(root, stamp, apply) {
  const out = { changed: [], skipped: [] }
  const walk = (dir, depth) => {
    if (depth > 3) return
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      const p = join(dir, n)
      if (n.startsWith('.')) continue
      let isDir = false
      try { isDir = statSync(p).isDirectory() } catch { continue }
      if (isDir) { walk(p, depth + 1); continue }
      if (!n.endsWith('.md')) continue
      let text = ''
      try { text = readFileSync(p, 'utf8') } catch { continue }
      const fm = splitFrontmatter(text)
      if (!fm) continue
      const lines = fm.head.split('\n')
      const di = lines.findIndex((l) => l.startsWith('description: '))
      if (di < 0) continue
      const next = lines[di + 1] ?? ''
      if (next.startsWith('  ')) { out.skipped.push(p); continue } // YAML 折行，保守跳过
      const before = lines[di]
      const after = before.replace(DATEISH, '').replace(/：\s*$/, '：').replace(/（\s*）/g, '').replace(/\s{2,}/g, ' ').trimEnd()
      if (after === before) continue
      if (apply) {
        backup(p, stamp)
        lines[di] = after
        writeFileSync(p, lines.join('\n') + fm.body, 'utf8')
      }
      out.changed.push(p)
    }
  }
  walk(root, 0)
  return out
}

/** 笔记缺 triggers：用 tags 派生（每 tag 一个 hyphen 形式），幂等。 */
function fixNoteTriggers(root, stamp, apply) {
  const out = { changed: [], skipped: [] }
  const walk = (dir, depth) => {
    if (depth > 3) return
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      const p = join(dir, n)
      if (n.startsWith('.')) continue
      let isDir = false
      try { isDir = statSync(p).isDirectory() } catch { continue }
      if (isDir) { walk(p, depth + 1); continue }
      if (!n.endsWith('.md')) continue
      let text = ''
      try { text = readFileSync(p, 'utf8') } catch { continue }
      const fm = splitFrontmatter(text)
      if (!fm) continue
      if (/^triggers:\s*/m.test(fm.head)) continue
      const tags = /^tags:\s*\[(.*?)\]/m.exec(fm.head)?.[1] ?? ''
      const tagList = tags.split(',').map((t) => t.trim()).filter(Boolean)
      const triggers = tagList.map((t) => t.replace(/\s+/g, '-')).slice(0, 6)
      if (!triggers.length) { out.skipped.push(p); continue }
      if (apply) {
        backup(p, stamp)
        const lines = fm.head.split('\n')
        const ti = lines.findIndex((l) => l.startsWith('tags: '))
        lines.splice(ti + 1, 0, `triggers: [${triggers.join(', ')}]`)
        writeFileSync(p, lines.join('\n') + fm.body, 'utf8')
      }
      out.changed.push(p)
    }
  }
  walk(root, 0)
  return out
}

/** skill 缺 whenToUse/version：用 description 首句填空，幂等。 */
function fixSkillMeta(root, stamp, apply) {
  const out = { changed: [], skipped: [] }
  let dirs = []
  try { dirs = readdirSync(root) } catch { return out }
  for (const d of dirs) {
    const p = join(root, d, 'SKILL.md')
    if (!existsSync(p)) continue
    let text = ''
    try { text = readFileSync(p, 'utf8') } catch { continue }
    const fm = splitFrontmatter(text)
    if (!fm) continue
    const hasWhen = /^whenToUse:/m.test(fm.head)
    const hasVer = /^version:/m.test(fm.head)
    if (hasWhen && hasVer) continue
    const desc = (/^description:\s*(.+)$/m.exec(fm.head)?.[1] ?? '').replace(/\s+/g, ' ').trim()
    if (apply) {
      backup(p, stamp)
      const lines = fm.head.split('\n')
      const di = lines.findIndex((l) => l.startsWith('description: '))
      if (!hasVer) lines.splice(di + 1, 0, 'version: 1.0.0')
      if (!hasWhen) lines.splice(di + 1, 0, `whenToUse: ${desc.slice(0, 100) || d}`)
      writeFileSync(p, lines.join('\n') + fm.body, 'utf8')
    }
    out.changed.push(p)
  }
  return out
}

export function runHubMaintenance({ dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'), workspace = WORKSPACE, apply = true, memoryDescriptions = false } = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const memoryRoot = join(dshHome, 'memory')
  const notesRoot = join(workspace, 'notes')
  const skillsRoot = join(dshHome, 'skills')
  const result = { at: new Date().toISOString(), apply, memory: null, notes: null, skills: null }
  // 记忆 description 涉及语义判断（删哪段日期/哈希会丢证据），默认只报告候选，不自动改；
  // 需要改时显式传 memoryDescriptions: true（agent 判断后执行）。
  try { result.memory = cleanDescriptions(memoryRoot, stamp, apply && memoryDescriptions) } catch (e) { result.memory = { error: String(e && e.message) } }
  try { result.notes = fixNoteTriggers(notesRoot, stamp, apply) } catch (e) { result.notes = { error: String(e && e.message) } }
  try { result.skills = fixSkillMeta(skillsRoot, stamp, apply) } catch (e) { result.skills = { error: String(e && e.message) } }
  return result
}

if (process.argv[1]?.endsWith('hub-maintenance.mjs')) {
  const apply = !process.argv.includes('--dry')
  console.log(JSON.stringify(runHubMaintenance({ apply }), null, 2))
}
