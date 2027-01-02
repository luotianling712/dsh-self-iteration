#!/usr/bin/env node
// 门限单源（S-022 落地配套）：所有上限与基线只在此定义，其它脚本一律 import，禁止任何裸数字比较。
// 抽出原因：hub-baseline-check 同时要 import 不变量覆盖门，若覆盖门再回头 import 门限会形成模块环。
// LIMIT_KIND 是给「零余量」通用探测器用的分类：absolute 必须留缓冲，soft 是软上限（超出只降级不丢数据，
// 不参与零余量），delta/ratio 是相对项，baseline 只作警示。
// 2026-12-27-v6：promptChars 口径修正——该值由记忆索引字数驱动（自动写入 prompt 含索引全文），
// 用绝对值做硬门会在索引合法增长时永久误拦（S-016 同类）。改为「相对索引字数的膨胀比」做门，绝对值降为警告。
export const THRESHOLDS_VERSION = '2026-12-27-v6'

export const LIMITS = Object.freeze({
  indexBytes: 16384,
  indexBytesDelta: 1200,
  rolling3BytesDelta: 1800,
  // 注入条数（2027-01-02 明确目标后由 130 调至 160）：它是**软上限**——超出部分按行序装不进索引行，
  // 条目本身仍在磁盘、memory_search 可检索，不丢数据；真正的硬门是索引字节（净预算内零截断）与
  // 记忆层重复对。137 条记忆 × 平均约 94 B ≈ 12896 B，字节门在约 148 条时才先触发，条数门设 160
  // 是为了不让两个门互相打架（此前 130 与字节门同时贴线，任何新增都同时触发两条红）。
  // 仍保留 15% 余量口径：160×0.85=136，当前 129 条有余量。
  injectedCount: 160,
  injectedCountDelta: 4,
  warnings: 5,
  highSimilar: 15,
  promptChars: 5700,
  promptCharsPerIndexChar: 1.5,
  promptCharsRatio: 0.2,
  unknown: 1,
  maxTokensWritten: 6,
  // 索引字数的「成本提示线」（memory-lint 用，仅提示不阻断）；单源化后 lint 不得再写裸 6000。
  indexCharsHint: 6000,
})

// absolute：绝对上限，必须同时满足「未撞线」与「有余量」。
// delta：单版净增上限。ratio：相对增幅上限。baseline：只作警示的基线值，不是硬门。
export const LIMIT_KIND = Object.freeze({
  indexBytes: 'absolute',
  indexBytesDelta: 'delta',
  rolling3BytesDelta: 'delta',
  // 2027-01-02 口径修正：注入条数是软上限（超出只是索引行装不进上下文，正文仍可检索），
  // 不参与「零余量」硬判；此前标 absolute 导致 139/160（13.1% 余量）被当成永久零余量告警。
  injectedCount: 'soft',
  injectedCountDelta: 'delta',
  warnings: 'absolute',
  highSimilar: 'absolute',
  promptChars: 'baseline',
  promptCharsPerIndexChar: 'ratio',
  promptCharsRatio: 'ratio',
  unknown: 'absolute',
  maxTokensWritten: 'baseline',
  indexCharsHint: 'baseline',
})

// 余量口径：上限 ≤ 2 的资源「留一份余量」等于清空，只能按绝对余量判定（value 必须低于上限）。
export const ZERO_MARGIN_RATIO = 0.15
