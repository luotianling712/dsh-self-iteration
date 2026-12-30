// 检查项分类注册表（S-027 元规则）：自检里每一个 check 都必须归属到一个失败模式类别或显式记为 structural，
// 新增检查项不登记就过不了元规则——这是「结构变化强制补覆盖」的可执行形态。
// 为什么需要：检查项按「想起什么就加什么」增长时，没人能回答「这条检查覆盖的是哪类失败」，也就无法判断缺口。
export const CATEGORIES = [
  'zero-margin',
  'reuse-accumulation',
  'assumption-invalid',
  'drift-single-source',
  'temporal-inversion',
  'unbounded-append',
  'implicit-exemption',
  // structural：结构性/环境类断言（文件存在、skill 版本、任务数量），不属七类失败模式，但必须显式登记。
  'structural',
]

export const CHECK_CLASS = {
  // 基线指标
  lintErrors: ['structural'],
  lintWarnings: ['zero-margin', 'drift-single-source'],
  indexBytes: ['zero-margin', 'drift-single-source'],
  highSimilar: ['zero-margin', 'drift-single-source'],
  // 分诊
  triagePlugin: ['unbounded-append', 'structural'],
  triageUnknown: ['zero-margin'],
  // 发布门
  baselineSelfCheck: ['temporal-inversion'],
  // skill 口径
  skillExists: ['structural'],
  skillCurrent: ['drift-single-source'],
  // 任务绑定与不变量
  weeklyTaskCount: ['reuse-accumulation', 'structural'],
  weeklyDedicatedSession: ['assumption-invalid', 'reuse-accumulation'],
  handoffExemptionScope: ['assumption-invalid'],
  weeklyFreshSessionPerRun: ['reuse-accumulation', 'assumption-invalid'],
  weeklySessionProtected: ['structural', 'reuse-accumulation'],
  // 余量与增长
  noZeroMargin: ['zero-margin'],
  growthBudget: ['zero-margin', 'reuse-accumulation'],
  // 生成式机制自身
  failurePatterns: ['structural'],
  invariantGatePositive: ['implicit-exemption'],
  invariantGateNegative: ['implicit-exemption'],
  registryMeta: ['structural'],
  probeSelfTest: ['structural'],
  weeklyJudgeFuzz: ['assumption-invalid'],
  classCandidates: ['structural'],
  anchorAudit: ['structural'],
  discoveryIntake: ['assumption-invalid'],
  baselineDiscovery: ['assumption-invalid'],
  weeklyEntryResolvable: ['structural'],
  // 防复发断言
  computerUseFact: ['structural'],
  // 全功能补齐：分级/交叉/外部意见/自述/行为/运行/回放/恢复
  multiSourceCrossCheck: ['assumption-invalid', 'drift-single-source'],
  externalFixture: ['assumption-invalid'],
  criteriaSelfDescription: ['implicit-exemption'],
  behaviorRepeatCorrection: ['reuse-accumulation'],
  runtimeProbeHealth: ['structural'],
  replayAudit: ['implicit-exemption'],
  recoveryGate: ['implicit-exemption'],
  // 读取失败兜底项
  multiSourceInspectable: ['structural'],
  externalFixtureInspectable: ['structural'],
  criteriaSelfDescriptionInspectable: ['structural'],
  behaviorInspectable: ['structural'],
  runtimeProbeInspectable: ['structural'],
  replayInspectable: ['structural'],
  recoveryInspectable: ['structural'],
  // 学习闭环（信号 → 画像 → 策略）
  learningSignals: ['structural'],
  learningProfileFresh: ['assumption-invalid'],
  learningInspectable: ['structural'],
  learningPreferences: ['assumption-invalid', 'drift-single-source'],
  learningBacktest: ['assumption-invalid'],
  learningPreferencesInspectable: ['structural'],
  learningBacktestInspectable: ['structural'],
  // 读取失败类（异常兜底项）
  scheduleInspectable: ['structural'],
  growthInspectable: ['structural'],
  failurePatternsInspectable: ['structural'],
  invariantGateInspectable: ['structural'],
  zeroMarginInspectable: ['structural'],
  registryMetaInspectable: ['structural'],
  probeSelfTestInspectable: ['structural'],
  weeklyJudgeFuzzInspectable: ['structural'],
  classCandidatesInspectable: ['structural'],
  anchorAuditInspectable: ['structural'],
  discoveryIntakeInspectable: ['structural'],
  baselineDiscoveryInspectable: ['structural'],
}
