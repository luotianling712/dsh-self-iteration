// systemPrompt 注入：环境事故要出现在下一轮提示里（2026-12-30 事故的缺口：只写文件、没人被通知）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(tmpdir(), 'si-inject-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = ROOT

const { recordIncident, closeIncident } = await import('../packages/core/lib/incident.mjs')
const { statusText } = await import('../packages/host/index.js')

test('有未闭环事故时，注入文本包含事故 id 与根因', () => {
  recordIncident({ id: 'data-root-lost', title: '数据根整体丢失', rootCause: '家目录被清空', fix: '镜像/保险库自动恢复' })
  const text = statusText(true)
  assert.match(text, /未闭环事故/)
  assert.match(text, /data-root-lost/)
  assert.match(text, /建议/)
})

test('事故关闭后注入文本不再出现', () => {
  closeIncident('data-root-lost', '已自动恢复')
  const text = statusText(true)
  assert.equal(text.includes('未闭环事故'), false)
})
