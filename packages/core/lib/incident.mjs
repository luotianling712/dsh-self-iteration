#!/usr/bin/env node
// 事故台账：环境级事故（如家目录整体丢失）单独记账，并注入 systemPrompt，避免只写进文件等人来问。
// 来由（2026-12-30）：家目录被删后，收尾连续 19 次 failed，但没有一条是「事故」口径，用户是在界面上看到
// 「运行失败」才来问的。这里把「环境事故」与「自迭代自身指标不健康」分开记账，并给注入用的单行文本。
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.mjs'

export const INCIDENTS = join(DATA_DIR, 'incidents.jsonl')
export const DEDUPE_MS = 6 * 60 * 60 * 1000

export function readIncidents() {
  try {
    return readFileSync(INCIDENTS, 'utf8').trim().split(/\r?\n/).filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

/** 最新状态为 open、且在窗口内（默认 6 小时）的事故。 */
export function openIncidents({ withinMs = DEDUPE_MS, now = Date.now() } = {}) {
  const latest = new Map()
  for (const r of readIncidents()) if (r.id) latest.set(r.id, r)
  return [...latest.values()].filter((r) => r.status === 'open' && now - Date.parse(r.at) < withinMs)
}

/** 登记事故；同一个 id 在窗口内已有 open 记录则不重复记（避免每轮刷屏）。 */
export function recordIncident({ id, title, rootCause = '', evidence = '', fix = '', at = new Date().toISOString() }) {
  if (!id) return null
  const existing = openIncidents().find((r) => r.id === id)
  if (existing) return existing
  const row = { at, id, title: String(title).slice(0, 300), rootCause: String(rootCause).slice(0, 300), evidence: String(evidence).slice(0, 600), fix: String(fix).slice(0, 300), status: 'open' }
  appendFileSync(INCIDENTS, JSON.stringify(row) + '\n', 'utf8')
  return row
}

export function closeIncident(id, resolution = '') {
  if (!openIncidents().some((r) => r.id === id)) return false
  appendFileSync(INCIDENTS, JSON.stringify({ at: new Date().toISOString(), id, status: 'closed', resolution: String(resolution).slice(0, 300) }) + '\n', 'utf8')
  return true
}

/** 注入用的单行文本；无事故返回空串。 */
export function incidentText({ max = 2 } = {}) {
  const open = openIncidents()
  return open.slice(0, max).map((r) => `事故 ${r.id}：${r.title}${r.rootCause ? '（' + r.rootCause + '）' : ''}${r.fix ? '｜建议：' + r.fix : ''}`).join('；')
}

if (process.argv[1]?.endsWith('incident.mjs')) console.log(JSON.stringify({ open: openIncidents(), text: incidentText() }, null, 2))
