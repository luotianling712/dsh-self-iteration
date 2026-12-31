#!/usr/bin/env node
// 探测器合成回验（S-027）：七类探测器各喂一组「应红」与「应绿」样本，验证判据真的能分正反。
// 目的：防止探测器变成「当前恰好通过」的纸面绿——判据失效时通过合成样本就能暴露，不依赖真实故障。
// 全部合成，不碰用户数据。用法：node tools/probe-selftest.mjs [--json]
import { LIMITS } from './domains/hub/hub-limits.mjs'
import { runProbes } from './failure-pattern-probes.mjs'
import { allCriteria } from './criteria-dsl.mjs'
import { WORKSPACE } from './domains/hub/hub-metrics.mjs'


const HANDOFF_GATE_SRC = 'capturedAt <= after.capturedAt; thresholdsVersion; sourceFingerprint'

const RAW_CASES = [
  // 凭据/资源消失：用过之后消失必须红；完整时必须绿。
  { id: 'credential-resource-loss', name: '曾用过的凭据消失应红', probe: 'credential-resource-loss', expectPass: false,
    ctx: { credentials: { hadUse: true, ssh: false, oci: true } } },
  { id: 'credential-resource-loss', name: '凭据完整应绿', probe: 'credential-resource-loss', expectPass: true,
    ctx: { credentials: { hadUse: true, ssh: true, oci: true } } },
  // 1. 零余量：等于上限必须红；有余量必须绿；绝对上限缺读数即盲区，必须红。
  { id: 'zero-margin', name: '等于上限应红', probe: 'zero-margin', expectPass: false,
    ctx: { measure: { indexBytes: LIMITS.indexBytes, injectedCount: 90, warnings: 2, highSimilar: 3, promptChars: 4000, unknown: 0 } } },
  { id: 'zero-margin', name: '有余量应绿', probe: 'zero-margin', expectPass: true,
    ctx: { measure: { indexBytes: Math.round(LIMITS.indexBytes * 0.55), injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 } } },
  { id: 'zero-margin', name: '绝对上限缺读数应红', probe: 'zero-margin', expectPass: false,
    ctx: { measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, promptChars: 4000, unknown: 0 } } },
  { id: 'zero-margin', name: '上限≤2 未用应绿', probe: 'zero-margin', expectPass: true,
    ctx: { measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 } } },
  // 阈值敏感性：门限减半/加倍后，余量判据必须仍然单调（缩小则更严、放大则更松），不能出现反直觉结果。
  { id: 'zero-margin', name: '阈值减半后应红（单调性）', probe: 'zero-margin', expectPass: false,
    ctx: { limits: { ...LIMITS, indexBytes: Math.round(LIMITS.indexBytes / 2) },
      measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 } } },
  { id: 'zero-margin', name: '阈值加倍后应绿（单调性）', probe: 'zero-margin', expectPass: true,
    ctx: { limits: { ...LIMITS, indexBytes: LIMITS.indexBytes * 2 },
      measure: { indexBytes: 9000, injectedCount: 90, warnings: 2, highSimilar: 5, promptChars: 4000, unknown: 0 } } },

  // 2. 复用累积：复用会话占比 ≥30% 应红；无复用应绿；同会话多任务应红。
  { id: 'reuse-accumulation', name: '复用会话占比过高应红', probe: 'reuse-accumulation', expectPass: false,
    ctx: { tasks: [{ record: { title: 't1' }, target: { kind: 'session', sessionId: 's1' } }],
      capBytes: 1000, handoffRatio: 0.5, sessionBytes: 800 } },
  { id: 'reuse-accumulation', name: '无复用应绿', probe: 'reuse-accumulation', expectPass: true,
    ctx: { tasks: [{ record: { title: 't2' }, target: { kind: 'new', create: { cwd: WORKSPACE } } }], capBytes: 1000, handoffRatio: 0.5 } },
  { id: 'reuse-accumulation', name: '同会话多任务共享应红', probe: 'reuse-accumulation', expectPass: false,
    ctx: { tasks: [
      { record: { title: 'a' }, target: { kind: 'new_once', sessionId: 's1' } },
      { record: { title: 'b' }, target: { kind: 'session', sessionId: 's1' } },
    ], capBytes: 1000, handoffRatio: 0.5, sessionBytes: 100 } },

  // 3. 假设失效：源码提取失败应红；矩阵仍手写形态表应红；两者都合规应绿。
  { id: 'assumption-invalid', name: '源码提取失败应红', probe: 'assumption-invalid', expectPass: false,
    ctx: { space: { kinds: [], source: { error: 'asar missing', extracted: [] } }, matrixSrc: "import { inputSpace } from './domains/dsh/schedule-space.mjs'\ninputSpace()" } },
  { id: 'assumption-invalid', name: '矩阵手写形态表应红', probe: 'assumption-invalid', expectPass: false,
    ctx: { space: { kinds: ['new', 'new_once', 'session'], source: { extracted: ['new', 'new_once', 'session'], toolLayer: [] } }, matrixSrc: "for (const kind of ['new', 'new_once']) {}" } },
  { id: 'assumption-invalid', name: '源码生成形态空间应绿', probe: 'assumption-invalid', expectPass: true,
    ctx: { space: { kinds: ['new', 'new_once', 'session', 'this_session'], source: { extracted: ['new', 'new_once', 'session'], toolLayer: ['new', 'new_once', 'this_session'] } },
      matrixSrc: "import { inputSpace } from './domains/dsh/schedule-space.mjs'\nconst space = inputSpace()" } },

  // 4. 口径漂移：与门限同值且讲同一语义应红；无裸数字应绿；与 0 比较不算阈值。
  { id: 'drift-single-source', name: '阈值裸数字应红', probe: 'drift-single-source', expectPass: false,
    ctx: { tools: ['x.mjs'], toolSources: { 'x.mjs': 'if (highSimilar <= 15) { fail() }' } } },
  { id: 'drift-single-source', name: '单源取数应绿', probe: 'drift-single-source', expectPass: true,
    ctx: { tools: ['x.mjs'], toolSources: { 'x.mjs': 'if (highSimilar <= LIMITS.highSimilar) { fail() }' } } },
  { id: 'drift-single-source', name: '与 0 比较不算阈值', probe: 'drift-single-source', expectPass: true,
    ctx: { tools: ['x.mjs'], toolSources: { 'x.mjs': 'if (highSimilar <= 0) { fail() }' } } },

  // 5. 时序倒置：缺 capturedAt 应红；快照对倒置应红；三项齐全且有序应绿。
  { id: 'temporal-inversion', name: '缺时序校验应红', probe: 'temporal-inversion', expectPass: false,
    ctx: { gateSrc: 'const x = 1', baseline: [] } },
  { id: 'temporal-inversion', name: '快照时序倒置应红', probe: 'temporal-inversion', expectPass: false,
    ctx: { gateSrc: HANDOFF_GATE_SRC, baseline: [{ version: 'v', snaps: [{ capturedAt: '2026-12-27T02:00:00Z', thresholdsVersion: 'v1' }, { capturedAt: '2026-12-27T01:00:00Z', thresholdsVersion: 'v1' }] }] } },
  { id: 'temporal-inversion', name: '三项齐全且有序应绿', probe: 'temporal-inversion', expectPass: true,
    ctx: { gateSrc: HANDOFF_GATE_SRC, baseline: [{ version: 'v', snaps: [{ capturedAt: '2026-12-27T01:00:00Z', thresholdsVersion: 'v1' }, { capturedAt: '2026-12-27T02:00:00Z', thresholdsVersion: 'v1' }] }] } },

  // 6. 无轮转增长：未登记的大文件应红；已登记且工具存在应绿。
  { id: 'unbounded-append', name: '未登记大文件应红', probe: 'unbounded-append', expectPass: false,
    ctx: { registry: [], candidates: [{ file: 'C:\\tmp\\big.log', size: 200000, lines: null }], toolExists: true } },
  { id: 'unbounded-append', name: '已登记且工具存在应绿', probe: 'unbounded-append', expectPass: true,
    ctx: { registry: [{ file: 'C:\\tmp\\big.log', label: 'big', tool: 'tools/archive-audit.mjs', keepDays: 7 }],
      candidates: [{ file: 'C:\\tmp\\big.log', size: 200000, lines: null }], toolExists: true } },

  // 7. 无豁免假设：硬编码放行名单应红；只有显式 check 应绿。
  { id: 'implicit-exemption', name: '硬编码名单应红', probe: 'implicit-exemption', expectPass: false,
    // 样本用拼接构造：合成数据不能以「会被静态扫描命中的字面量」存在，否则判据会把自己测自己的样本当成真缺陷。
    ctx: { sources: [{ file: 'x.mjs', src: 'const ' + 'known = ["注入条目"]\ncheck("a", true, "")' }] } },
  { id: 'implicit-exemption', name: '显式记账应绿', probe: 'implicit-exemption', expectPass: true,
    ctx: { sources: [{ file: 'x.mjs', src: 'check("a", true, "无撞线项")' }] } },
]

// 合成样本一律走 offline 模式：数据由样本提供，禁止回退真实采集（否则会 spawn lint/triage，锚集审核慢到 26s）。
export const CASES = RAW_CASES.map((c) => ({ ...c, ctx: { ...(c.ctx ?? {}), offline: true } }))

// 注册判据的合成样本：新类别判据也必须能红能绿，否则「自动注册」会退化成「登记即绿」。
export const REGISTRY_CASES = [
  { probe: 'title-control-chars', expectPass: false, name: '标题含控制字符应红',
    ctx: { offline: true, entry: { record: { title: '每周自巡检\u0007' } } } },
  { probe: 'title-control-chars', expectPass: true, name: '合法标题应绿',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢' } } } },
  { probe: 'task-created-not-future', expectPass: false, name: '未来时间应红',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢', createdAt: '2999-01-01T00:00:00.000Z' } } } },
  { probe: 'task-created-not-future', expectPass: true, name: '过去时间应绿',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢', createdAt: '2026-12-26T15:39:53.319Z' } } } },
  { probe: 'new-target-no-sessionid', expectPass: false, name: 'new 携带 sessionId 应红',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢' }, target: { kind: 'new', create: { cwd: WORKSPACE }, sessionId: 's-drift' } } } },
  { probe: 'new-target-no-sessionid', expectPass: true, name: 'new 无 sessionId 应绿',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢' }, target: { kind: 'new', create: { cwd: WORKSPACE } } } } },
  { probe: 'task-prompt-not-empty', expectPass: false, name: '空 prompt 应红',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢', prompt: '' } } } },
  { probe: 'task-prompt-not-empty', expectPass: true, name: '非空 prompt 应绿',
    ctx: { offline: true, entry: { record: { title: '每周自巡检记忆中枢', prompt: '按周巡检记忆中枢' } } } },
  // 模板 7（joint-forbid）：联合约束判据也必须能红能绿，否则「跨字段/跨文件」只是登记了模板。
  { probe: 'rrule-task-fields', expectPass: false, name: 'rrule 任务缺规则字段应红',
    ctx: { offline: true, entry: { record: { kind: 'rrule', title: '每周自巡检记忆中枢', createdAt: '2026-12-26T15:39:53.319Z' } } } },
  { probe: 'rrule-task-fields', expectPass: true, name: 'rrule 任务字段齐全应绿',
    ctx: { offline: true, entry: { record: { kind: 'rrule', title: '每周自巡检记忆中枢', prompt: '按周巡检',
      rrule: 'DTSTART;TZID=Asia/Shanghai:20261227T100000\nRRULE:FREQ=WEEKLY;BYDAY=SU', scheduledAt: '2027-01-03T02:00:00.000Z' } } } },
  { probe: 'limit-single-source', expectPass: false, name: '其它脚本重复写门限应红',
    ctx: { offline: true, toolSources: {
      'hub-limits.mjs': 'export const LIMITS = { indexBytes: 16384 }',
      'memory-lint.mjs': 'const BUDGET = { indexBytes: 16384 }' } } },
  { probe: 'limit-single-source', expectPass: true, name: '单源取数应绿',
    ctx: { offline: true, toolSources: {
      'hub-limits.mjs': 'export const LIMITS = { indexBytes: 16384 }',
      'memory-lint.mjs': "import { LIMITS } from './domains/hub/hub-limits.mjs'\nconst BUDGET = { indexBytes: LIMITS.indexBytes }" } } },
]

export function runRegistrySelftest() {
  const { criteria } = allCriteria()
  const rows = REGISTRY_CASES.map((c) => {
    const crit = criteria.find((x) => x.id === c.probe)
    const pass = crit ? crit.run(c.ctx).pass : false
    return {
      class: c.probe,
      name: c.name,
      probe: c.probe,
      expectPass: c.expectPass,
      got: pass,
      hit: !!crit && pass === c.expectPass,
      detail: crit ? (pass === c.expectPass ? '符合期望' : '与期望相反') : '判据未注册（回滚后自证用例缺对象）',
    }
  })
  return { ok: rows.every((r) => r.hit), total: rows.length, rows }
}

export function runSelftest() {
  const baseRows = CASES.map((c) => {
    const r = runProbes([c.probe], c.ctx)[0]
    const pass = !!r?.pass
    return { class: c.id, name: c.name, probe: c.probe, expectPass: c.expectPass, got: pass, hit: pass === c.expectPass, detail: r?.detail ?? '无结果' }
  })
  const rows = [...baseRows, ...runRegistrySelftest().rows]
  const failed = rows.filter((r) => !r.hit)
  return { ok: failed.length === 0, total: rows.length, failed: failed.length, rows }
}

function main() {
  const asJson = process.argv.includes('--json')
  const r = runSelftest()
  if (asJson) console.log(JSON.stringify(r, null, 2))
  else {
    console.log('探测器合成回验：' + r.total + ' 例，' + (r.ok ? '全部符合期望 ✓' : r.failed + ' 例不符合 ✗'))
    for (const row of r.rows) console.log((row.hit ? '  ✓ ' : '  ✗ ') + row.class + '｜' + row.name
      + ' → ' + (row.expectPass ? '期望绿' : '期望红') + '，实际' + (row.got ? '绿' : '红'))
  }
  if (!r.ok) process.exitCode = 2
}

if (process.argv[1]?.endsWith('probe-selftest.mjs')) main()
