// 运行期数据的唯一定位模块：锚集、注册表、台账都从这里取路径。
// 优先 dataDir（可经 DSH_SELF_ITERATION_DATA_DIR 覆盖），找不到时回退到旧工作区路径（迁移期兼容）。
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'

export const DATA_DIR =
  process.env.DSH_SELF_ITERATION_DATA_DIR || join(homedir(), '.dsh', 'data', 'dsh-self-iteration')

const primaryAnchors = join(DATA_DIR, 'anchors')
const legacyAnchors = join(WORKSPACE, 'logs', 'anchors')
export const ANCHOR_DIR = existsSync(join(primaryAnchors, 'manifest.json')) ? primaryAnchors : legacyAnchors

const primaryRegistry = join(DATA_DIR, 'criteria-registry.json')
const legacyRegistry = join(WORKSPACE, 'tools', 'criteria-registry.json')
export const REGISTRY_PATH = existsSync(primaryRegistry) ? primaryRegistry : legacyRegistry

export const CORRECTIONS_LEDGER = join(DATA_DIR, 'corrections.jsonl')
export const MIGRATIONS_LEDGER = join(DATA_DIR, 'migrations.jsonl')
