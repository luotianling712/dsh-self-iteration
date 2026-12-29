#!/usr/bin/env node
// 形态空间单源（S-022）：调度任务的 target 形态不由脚本手写，而是从机制源码提取；
// 矩阵（invariant-matrix.mjs）与探测器（failure-pattern-probes.mjs）都从这里取输入空间，
// 机制新增一种形态时枚举自动包含它，而不是等谁想起来补一行。
import { closeSync, openSync, readSync } from 'node:fs'

const WORKSPACE = process.env.DSH_SELF_ITERATION_WORKSPACE || process.cwd()

// DSH 安装目录下的 asar；运行环境变了可用 DSH_ASAR 覆盖。
export const DSH_ASAR = process.env.DSH_ASAR ?? ''
export const SCHEDULE_ENTRY = 'dsh/node_modules/@deepseek-ai/dsh-schedule/lib/index.js'

// 工具层对外的 target 取值（schedule_create 的 target 参数），是源码形态的上位集合。
export const TOOL_LAYER_KINDS = ['new', 'new_once', 'this_session']

/** 从 asar 直接读出一个文件的原始内容（不落盘、不起子进程）。 */
export function extractAsarEntry(asarPath, relPath) {
  let fd
  try {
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
