#!/usr/bin/env node
// CI 观察：本地对 GitHub Actions 无感知，巡检主动查最近提交的 check-runs（匿名 API，只提醒不自动改）。
// 结果落 DATA_DIR/ci-status.json；probes/discover 读它，让「CI 红了要人提醒」变成自发现。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, WORKSPACE } from './hub-metrics.mjs'
import { DATA_DIR } from './data-dir.mjs'

const API = 'https://api.github.com'
export const CI_STATUS = join(DATA_DIR, 'ci-status.json')

/**
 * 运行态安装在 profile/node_modules 下，从安装副本取不到 origin（不是 git 仓库），
 * 直接拿 REPO_ROOT 会得到 no-repo。按候选顺序找真正的源码仓库。
 */
export function resolveRepo({ repo = null } = {}) {
  const candidates = [repo, process.env.DSH_SELF_ITERATION_SOURCE, REPO_ROOT, join(WORKSPACE, 'projects', 'dsh-self-iteration')].filter(Boolean)
  for (const c of candidates) {
    try { if (existsSync(join(c, '.git', 'HEAD'))) return c } catch {}
  }
  return repo ?? REPO_ROOT
}

export function repoSlug({ repo = REPO_ROOT } = {}) {
  try {
    const url = execFileSync('git', ['-C', repo, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()
    const m = /github\.com(?::|\/)([^/]+)\/([^/.]+)/.exec(url)
    return m ? `${m[1]}/${m[2]}` : null
  } catch { return null }
}
export function headSha({ repo = REPO_ROOT } = {}) {
  try { return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } catch { return null }
}

/** 查 HEAD 的 CI 结论；网络/权限问题一律 skipped（不制造假告警）。 */
export async function checkCi({ repo = REPO_ROOT, slug = null, sha = null, fetchImpl = globalThis.fetch } = {}) {
  const target = resolveRepo({ repo })
  const full = slug ?? repoSlug({ repo: target })
  const head = sha ?? headSha({ repo: target })
  if (!full || !head) return { ok: true, skipped: true, reason: 'no-repo' }
  if (typeof fetchImpl !== 'function') return { ok: true, skipped: true, reason: 'no-fetch' }
  try {
    const res = await fetchImpl(`${API}/repos/${full}/commits/${head}/check-runs?per_page=10`, { headers: { 'User-Agent': 'dsh-self-iteration', Accept: 'application/vnd.github+json' } })
    if (!res.ok) return { ok: true, skipped: true, reason: 'api-' + res.status }
    const data = await res.json()
    const runs = data.check_runs || []
    const failures = runs.filter((r) => ['failure', 'timed_out', 'cancelled'].includes(r.conclusion))
    return { ok: failures.length === 0, skipped: false, sha: head, repo: full, total: runs.length, failures: failures.map((r) => ({ name: r.name, conclusion: r.conclusion, html: r.html_url })) }
  } catch (e) { return { ok: true, skipped: true, reason: 'fetch-failed' } }
}

if (process.argv[1]?.endsWith('ci-watch.mjs')) {
  checkCi().then((r) => {
    try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(CI_STATUS, JSON.stringify({ at: new Date().toISOString(), ...r }, null, 2), 'utf8') } catch {}
    console.log(JSON.stringify(r, null, 2))
  }).catch((e) => { console.error(String((e && e.message) || e)); process.exitCode = 1 })
}
