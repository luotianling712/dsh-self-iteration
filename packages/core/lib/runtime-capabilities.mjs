#!/usr/bin/env node
// 运行时能力探测：自迭代插件不依赖记忆中枢的代码，但依赖它产出的文件。
// 本模块把「文件契约是否存在」显式化，让机检在缺失依赖时跳过相关项（n/a），
// 而不是把「没装记忆中枢」误判成「记忆库坏了」——否则只装自迭代的新环境一安装就报错。
import { existsSync, readdirSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

/** 找记忆中枢的体检入口：先看源码工作区，再看 DSH profile 的安装副本。
 * 找到即说明「记忆中枢这个插件在」，找不到就是没装——不猜、不自己补算。 */
/** 找记忆中枢某个 CLI 工具（tools/<file>）：先源码工作区，后 profile 安装副本。 */
function findHubTool({ dshHome, workspace, file }) {
  const candidates = []
  if (workspace) candidates.push(join(workspace, 'projects', 'dsh-memory-hub', 'tools', file))
  try {
    const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
    const profRoot = join(home, 'profiles')
    if (existsSync(profRoot)) {
      for (const d of readdirSync(profRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        candidates.push(join(profRoot, d.name, 'node_modules', 'dsh-memory-hub-local', 'tools', file))
      }
    }
  } catch {}
  for (const p of candidates) if (existsSync(p)) return p
  return null
}
function findHubHealthCli(opts) { return findHubTool({ ...opts, file: 'hub-health.mjs' }) }

export function detectCapabilities(opts = {}) {
  const home = opts.home || homedir()
  const memoryDir = opts.memoryDir || join(home, '.dsh', 'memory')
  const skillsDir = opts.skillsDir || join(home, '.dsh', 'skills')
  const workspace = opts.workspace || WORKSPACE
  // 读真实 DSH_HOME（可能是 junction），避免按 cwd 误判宿主安装环境。
  let dshHome = opts.dshHome || process.env.DSH_HOME || join(home, '.dsh')
  try { if (existsSync(dshHome)) dshHome = readlinkSync(dshHome) || dshHome } catch {}
  const dshStorages = opts.dshStorages || join(dshHome, 'storages')
  const hostMemoryDir = opts.hostMemoryDir || join(dshHome, 'memory')
  const hostSkillsDir = opts.hostSkillsDir || join(dshHome, 'skills')

  const actualMem = existsSync(hostMemoryDir) ? hostMemoryDir : memoryDir
  const actualSkills = existsSync(hostSkillsDir) ? hostSkillsDir : skillsDir
  const memoryIndex = existsSync(join(actualMem, '_user', 'MEMORY.md')) ||
    (existsSync(actualMem) && readdirSync(actualMem, { withFileTypes: true }).some((d) => d.isDirectory() && existsSync(join(actualMem, d.name, 'MEMORY.md'))))
  const auditLog = existsSync(join(actualMem, 'audit.jsonl'))
  const autoWriteLog = existsSync(join(actualMem, '_user', 'auto-write-debug.log'))
  const skills = existsSync(actualSkills) && readdirSync(actualSkills, { withFileTypes: true }).some((d) => d.isDirectory() && existsSync(join(actualSkills, d.name, 'SKILL.md')))
  const notes = existsSync(join(workspace, 'notes'))
  const baselineDir = existsSync(join(workspace, 'logs', 'baseline'))
  const schedule = existsSync(join(dshStorages, 'schedule.json'))
  const handoffHost = existsSync(join(workspace, 'projects', 'dsh-memory-hub', 'packages', 'auto-handoff', 'lib', 'auto-handoff-host.js'))
  const weeklySkill = existsSync(join(actualSkills, 'memory-hub-release', 'SKILL.md'))

  // 记忆体检的实现归记忆中枢自己（2027-01-02 边界整理）：自迭代只探测它的 CLI 是否存在，
  // 存在就读结果，不存在就把记忆域标 n/a —— 绝不自己再算一份。
  const hubHealthCli = opts.hubHealthCli || findHubHealthCli({ dshHome, workspace })
  const hubBaselineCli = opts.hubBaselineCli || findHubTool({ dshHome, workspace, file: 'hub-baseline.mjs' })
  const hubGrowthCli = opts.hubGrowthCli || findHubTool({ dshHome, workspace, file: 'hub-growth-budget.mjs' })

  // 记忆中枢产出：索引 + 审计 + 自动写入日志；三者具备才算「完整记忆体在跑」。
  const memoryHubData = memoryIndex && auditLog && autoWriteLog
  const workspaceBaseline = notes && baselineDir
  const hostSchedule = schedule && handoffHost

  return {
    memoryIndex,
    auditLog,
    autoWriteLog,
    memoryHubData,
    skills,
    notes,
    baselineDir,
    workspaceBaseline,
    schedule,
    handoffHost,
    hostSchedule,
    weeklySkill,
    hubHealthCli,
    hubBaselineCli,
    hubGrowthCli,
    // 检查项分组 → 需要的能力
    groups: {
      // 体检要有「记忆数据」+「记忆中枢的体检入口」两者；只装自迭代时后者不存在 → n/a
      memoryLint: memoryHubData && !!hubHealthCli,
      triage: autoWriteLog,
      baselineGuard: memoryHubData && workspaceBaseline && !!hubBaselineCli,
      weeklySkill: weeklySkill,
      weeklyInvariants: hostSchedule,
      growthBudget: memoryHubData && existsSync(join(workspace, 'logs', 'plugin-runtime-issues.md')) && !!hubGrowthCli,
      failurePatterns: memoryHubData && workspaceBaseline,
      recallCheck: existsSync(join(workspace, 'tools', 'session-recall-check.js')) && noteCount(workspace, 'notes') > 0,
    },
  }
}

function noteCount(workspace, sub) {
  try {
    const dir = join(workspace, sub)
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.md')).length
  } catch { return 0 }
}

if (process.argv[1]?.endsWith('runtime-capabilities.mjs')) {
  console.log(JSON.stringify(detectCapabilities(), null, 2))
}
