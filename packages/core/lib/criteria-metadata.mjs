#!/usr/bin/env node
// 判据自述（总方案第 4 节第 7 条）：每条判据声明 mayWronglyBlock / mayMiss，
// 缺自述的自动注册判据降级 advisory，不得当门禁。
import { allCriteria } from './criteria-dsl.mjs'

const BUILTIN = {
  'title-control-chars': { mayWronglyBlock: '标题含合法制表符或全角控制字符被误判', mayMiss: 'Unicode 新控制字符未列入正则' },
  'task-created-not-future': { mayWronglyBlock: '系统时钟回拨导致正常任务被判未来', mayMiss: 'createdAt 缺失或格式非 ISO' },
  'new-target-no-sessionid': { mayWronglyBlock: 'new_once 归一为 session 前的合法中间态', mayMiss: 'target 字段嵌套更深' },
  'zero-margin': { mayWronglyBlock: '门限刚好等于上限但业务已冻结', mayMiss: '未测的指标恰好零余量' },
  'reuse-accumulation': { mayWronglyBlock: '一次性的重复引用被误认为累积', mayMiss: '跨目录复用未计入' },
  'assumption-invalid': { mayWronglyBlock: '结构变化属合法升级', mayMiss: '隐含假设未显式编码' },
  'drift-single-source': { mayWronglyBlock: '合法副本/文档引用被误判双源', mayMiss: '间接 import 未扫描到' },
  'temporal-inversion': { mayWronglyBlock: '快照时钟偏差', mayMiss: '未记录 capturedAt 的字段' },
  'unbounded-append': { mayWronglyBlock: '归档型增长被误判无界', mayMiss: '多文件分摊增长' },
  'implicit-exemption': { mayWronglyBlock: '显式豁免被误认为隐性', mayMiss: '新增豁免注释模式未覆盖' },
}

export function criteriaSelfDescription() {
  const { criteria } = allCriteria()
  const rows = criteria.map((c) => {
    const meta = BUILTIN[c.id] ?? (c.spec?.metadata ?? null)
    const described = !!(meta?.mayWronglyBlock && meta?.mayMiss)
    return {
      id: c.id,
      described,
      mayWronglyBlock: meta?.mayWronglyBlock ?? '',
      mayMiss: meta?.mayMiss ?? '',
      severity: described ? 'blocking' : 'advisory',
    }
  })
  const undescribed = rows.filter((r) => !r.described)
  return {
    ok: true, // 缺自述不是引擎故障，而是把该判据降级 advisory（不阻断）
    total: rows.length,
    described: rows.length - undescribed.length,
    advisories: undescribed.map((r) => r.id),
    rows,
  }
}

if (process.argv[1]?.endsWith('criteria-metadata.mjs')) {
  console.log(JSON.stringify(criteriaSelfDescription(), null, 2))
}
