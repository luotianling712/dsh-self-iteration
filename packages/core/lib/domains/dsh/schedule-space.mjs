#!/usr/bin/env node
// 形态空间单源（S-022）：调度任务的 target 形态不由脚本手写，而是从机制源码提取；
// 矩阵（invariant-matrix.mjs）与探测器（failure-pattern-probes.mjs）都从这里取输入空间，
// 机制新增一种形态时枚举自动包含它，而不是等谁想起来补一行。
import { closeSync, existsSync, openSync, readdirSync, readSync, readlinkSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname } from 'node:path'
import { join, parse } from 'node:path'
import { WORKSPACE } from '../hub/hub-metrics.mjs'

// DSH 安装目录下的 asar；按运行时安装位置顺序探测，也可用 DSH_ASAR 覆盖。
// 不写死盘符/用户目录：从已安装的 dsh 运行时、环境变量、常见安装位置推导候选。
function defaultAsar() {
  if (process.env.DSH_ASAR) return process.env.DSH_ASAR
  const roots = []
  // 运行时上下文给出的安装根（可能是 asar 内的 dsh 目录）与 Node 可执行文件所在目录。
  // 逐级向上找 resources/app.asar，兼容 asar 内伪路径与真实安装目录。
  for (const k of ['DSH_INSTALL_DIR', 'DSH_RUNTIME_DIR', 'DSH_CHECKOUT', 'ELECTRON_APP_PATH']) {
    if (process.env[k]) roots.push(process.env[k])
  }
  if (process.env.DSH_NODE_EXECUTABLE) roots.push(dirname(process.env.DSH_NODE_EXECUTABLE))
  if (process.env.DSH_PROFILE_DIR) roots.push(process.env.DSH_PROFILE_DIR)
  // 从 DSH_HOME/junction 反推：~/.dsh 可能是同机其它盘的联接，安装目录常与 home 同盘。
  const home = homedir()
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const common = platform() === 'win32'
    ? [
        'deepseek', 'DeepSeek', 'DSH', 'dsh',
      ].flatMap((n) => [
        join(parse(home).root, n),
        join(localAppData, 'Programs', n),
        join(programFiles, n),
      ])
    : []
  // 同盘优先：从 DSH_HOME 真实所在盘符**扫一级目录**（安装目录通常不在盘根，只在盘根扫描会漏）。
  const dshHome = process.env.DSH_HOME || join(home, '.dsh')
  try {
    const realHome = existsSync(dshHome) ? readlinkSync(dshHome) : ''
    if (realHome) {
      const root = parse(realHome).root
      try {
        for (const d of readdirSync(root, { withFileTypes: true })) {
          if (d.isDirectory()) roots.push(join(root, d.name))
        }
      } catch {}
      roots.push(root)
    }
  } catch {}
  roots.push(...common)
  const seen = new Set()
  for (const root of roots) {
    if (!root || seen.has(root)) continue
    seen.add(root)
    let cur = root
    for (let depth = 0; depth < 8 && cur && cur !== parse(cur).root; depth += 1) {
      for (const rel of ['resources/app.asar', 'app.asar']) {
        const p = join(cur, rel)
        if (existsSync(p)) return p
      }
      cur = dirname(cur)
    }
  }
  return ''
}
export const DSH_ASAR = defaultAsar()
export const SCHEDULE_ENTRY = 'dsh/node_modules/@deepseek-ai/dsh-schedule/lib/index.js'

// 工具层对外的 target 取值（schedule_create 的 target 参数），是源码形态的上位集合。
export const TOOL_LAYER_KINDS = ['new', 'new_once', 'this_session']

/** 从 asar 直接读出一个文件的原始内容（不落盘、不起子进程）。 */
export function extractAsarEntry(asarPath, relPath) {
  let fd
  // Electron 主进程会给 fs 打 asar 补丁：把 *.asar 当目录解析，直接 openSync 会报
  // 「ENOENT, not found in <path>」。读取归档字节本身必须在 noAsar 模式下进行。
  const prevNoAsar = process.noAsar
  try {
    process.noAsar = true
    fd = openSync(asarPath, 'r')
    const head = Buffer.alloc(8)
    readSync(fd, head, 0, 8, 0)
    const headerSize = head.readUInt32LE(4)
    const pickle = Buffer.alloc(headerSize)
    readSync(fd, pickle, 0, headerSize, 8)
    const strLen = pickle.readUInt32LE(4)
    const header = JSON.parse(pickle.slice(8, 8 + strLen).toString('utf8'))
    let node = header
    for (const part of relPath.split('/').filter(Boolean)) {
      node = node?.files?.[part]
      if (!node) return { ok: false, error: 'entry not found: ' + relPath }
    }
    if (node.files) return { ok: false, error: 'entry is a directory: ' + relPath }
    const buf = Buffer.alloc(node.size)
    readSync(fd, buf, 0, node.size, 8 + headerSize + Number(node.offset))
    return { ok: true, text: buf.toString('utf8'), size: node.size }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err).slice(0, 120) }
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
    process.noAsar = prevNoAsar
  }
}

/** 从调度机制源码提取 target.kind 的全部形态。提取失败必须显式失败，不能静默当成「没有新形态」。 */
export function extractTargetKinds(asarPath = DSH_ASAR, entry = SCHEDULE_ENTRY) {
  const r = extractAsarEntry(asarPath, entry)
  if (!r.ok) return { ok: false, error: r.error, kinds: [] }
  const kinds = new Set()
  for (const re of [/target\.kind\s*===?\s*"([a-z_]+)"/g, /target:\s*\{\s*kind:\s*"([a-z_]+)"/g, /target\.kind\s*===?\s*'([a-z_]+)'/g]) {
    const m = r.text.matchAll(re)
    for (const hit of m) kinds.add(hit[1])
  }
  return { ok: true, kinds: [...kinds].sort(), size: r.size }
}

/** 判定函数的完整输入空间：形态（源码∪工具层）× 工作区 × 收藏状态。 */
export function inputSpace(asarPath = DSH_ASAR) {
  const src = extractTargetKinds(asarPath)
  const kinds = [...new Set([...src.kinds, ...TOOL_LAYER_KINDS])].sort()
  return {
    kinds,
    cwds: [WORKSPACE, 'F:\\other', 'none'],
    favs: [true, false],
    source: src.ok
      ? { kindsFrom: SCHEDULE_ENTRY, extracted: src.kinds, toolLayer: TOOL_LAYER_KINDS, bytes: src.size }
      : { error: src.error, fallback: TOOL_LAYER_KINDS.slice() },
  }
}
