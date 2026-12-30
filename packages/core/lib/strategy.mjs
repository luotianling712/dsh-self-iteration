#!/usr/bin/env node
// 策略层：用画像 + 本轮输入推断「这轮该怎么服务」，并生成极短的注入策略段。
// 这一步把「轻档/工程档」从记忆里的文字规则变成可执行机制（原 work-tier-routing 只是描述）。
// 注入控制在 1-3 行、约 100 字内，避免把省下的 token 又花回去。
import { classifyTask } from './signals.mjs'
import { readProfile } from './profile.mjs'

/** 从画像与本轮用户输入推断策略。纯函数，便于测试。 */
export function deriveStrategy(profile, userText = '', opts = {}) {
  // 没有用户输入就没有可判断的语境：返回空策略，不注入任何噪声。
  if (!String(userText).trim() && !(opts.tools ?? []).length) {
    return { at: new Date().toISOString(), task: 'qa', tier: 'light', verbosity: 'balanced', followUpRate: 0, topHotspot: null, rules: [] }
  }
  const task = classifyTask(userText, opts.tools ?? [])
    const p = profile ?? {}
  const followUpRate = p.followUpRate ?? 0
  const hotspots = p.correctionHotspots ?? {}
  const hotKey = Object.entries(hotspots).sort((a, b) => b[1] - a[1])[0]
  // 工程档信号：要落盘/改代码/验收
  const engineering = /实现|落地|修改|修复|写代码|提交|发布|验收|一次性做完|按最优方案/i.test(userText)
    || ['dsh-plugin'].includes(task)
  const shortAsk = String(userText).length <= 24

  const rules = []
  // 1) 歧义优先：历史纠正热点是 ambiguity，且本轮很短 → 先问再动手
  if (hotKey && hotKey[0] === 'ambiguity' && shortAsk) rules.push('本轮输入很短，先确认对象再动手（历史上多次因误读被纠正）')
  // 2) 详略：画像判定我偏啰嗦 → 压缩；追问率高 → 补足依据
  if (p.verbosityHint === 'too-verbose') rules.push('回答压缩到结论+必要证据，不铺陈')
  else if (followUpRate >= 0.25) rules.push('追问率偏高：把关键结论的依据一并给出，减少来回')
  // 3) 纠正热点对应约束
  if (hotKey && hotKey[1] >= 2) {
    const map = {
      overreach: '不做超出用户所指的扩展',
      incompleteness: '收尾前逐项核对是否留下半截',
      wrongTarget: '先确认改的是哪个对象',
      noVerify: '改完必须实测，不凭推断声明完成',
      style: '注意排版与用词习惯',
      ambiguity: '遇到歧义先问',
    }
    if (map[hotKey[0]]) rules.push(map[hotKey[0]])
  }
  // 4) 分档：工程档要走完整闭环，轻档不跑全套
  const tier = engineering ? 'engineering' : 'light'
  if (tier === 'light' && shortAsk) rules.push('轻问答：直接给答案，不展开流程')

  const strategy = {
    at: new Date().toISOString(),
    task,
    tier,
    verbosity: p.verbosityHint ?? 'balanced',
    followUpRate,
    topHotspot: hotKey ? { key: hotKey[0], count: hotKey[1] } : null,
    rules,
  }
  return strategy
}

/** 注入文本：只在有可行动规则时才注入，空数组返回空串（不污染上下文）。 */
export function strategyText(strategy) {
  if (!strategy || !strategy.rules?.length) return ''
  // 只注入最关键的 2 条：规则太多会反向增加噪声与 token
  return `【自适应】${strategy.rules.slice(0, 2).join('；')}。`
}

export function currentStrategy(userText = '', opts = {}) {
  return deriveStrategy(readProfile(), userText, opts)
}

if (process.argv[1]?.endsWith('strategy.mjs')) {
  const text = process.argv.slice(2).join(' ')
  const s = currentStrategy(text)
  console.log(JSON.stringify(s, null, 2))
  console.log(strategyText(s))
}
