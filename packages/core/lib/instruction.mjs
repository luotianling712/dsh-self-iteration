#!/usr/bin/env node
// 指令类型识别：区分明确指令/疑问/讨论/纠正/授权，并判断「指代不明」。
// 目的：短消息不等于歧义。历史 503 条真实用户消息中 ≤24 字的占 61%，其中 104 条是明确指令；
// 把「短」当「歧义」会让策略对所有短指令注入「先确认对象」，与用户「一次性做完」的习惯冲突。
const ACTION_RE = /继续|重启|执行|开始|按照|按最优|按方案|照做|处理|修改|改一下|改成|修复|修一下|实现|落地|写|查|看|读|删|装|跑|提交|发布|部署|验收|确认|发|给|弄|帮|试|检查|搜|打开|关|更新|同步|上传|下载|整理|制定|说明|评估|复盘|分析|补|加|建|测|验|回滚|安装|卸载|重做|替换|换成|清理|合并|拆分|保存|导出|生成|完成|搞定|优化|接入|升级|迁移|配置|调整/
const QUESTION_RE = /[？?]|吗|怎么|为什么|什么|哪|是否|能不能|可不可以|如何|多少|是不是|有没有|会不会|要不要|行不行|对不对|谁|啥|呢$/
const AUTHORIZATION_RE = /我给你最高权限|你自己评判|自行决定|你决定|授权|不做限制|一次性做完|只要成果|只要结果|按最优方案|按你的方案|照你的方案|你自己定|你看着办/
const GREETING_RE = /^(你好|您好|嗨|hi|hello|在吗|谢谢|感谢|ok|好的)[!！。.~～\s]*$/i
const DEMONSTRATIVE_RE = /那个|这个|它|那块|这件|那件|上面那个|之前那个|那个东西|那个文件|那个插件|这块|这件事|那件事|那个问题|那个方案/
const CONCRETE_RE = /[A-Za-z0-9_\-./\\]{3,}|`[^`]+`|「[^」]+」|"[^"]+"|'[^']+'|\.(mjs|js|ts|json|md|yml|yaml|txt|py|ps1)\b/
// 上文已给出对象的指代（「将这个问题修复」不算歧义）。
const REFERENT_RE = /(这个|那个|该|此)(问题|文件|插件|方案|分类|会话|项目|任务|bug|功能|错误|报错|需求|改动|模块|脚本|目录|版本|配置|工具|规则|报告)/
// 动作缺宾语（「帮我弄一下」）：没有指代词也算指代不明。
const ACTION_NO_OBJECT_RE = /帮我(弄|搞|做|处理|改|修)一下|处理一下|弄一下|搞一下|改一下|修一下|看下|看一下/
const CORRECTION_CUE = /我说过|我说了|我说的是|按设定|按约定|为什么你|你怎么|你搞错|不对|错了|别老是|再这样|要我提醒|要我骂|我要骂|不是这个意思|你根本没|说了用|又这样/
// 明确短指令：即使很短也不需要澄清，直接执行。
const EXPLICIT_SHORT_RE = /^(继续|重启吧?|按最优方案(做|执行|处理)?|按照最优方案(做|执行|处理)?|按你的方案(做|执行|处理)?|开始|执行|确认|可以|好的?|行|对|不用|不要|停|暂停)[!！。.~～\s]*$/

export function classifyInstruction(text = '', opts = {}) {
  const t = String(text ?? '').trim()
  const base = { kind: 'unknown', explicit: false, explicitShort: false, ambiguous: false, question: false, correction: false, authorization: false, greeting: false, reason: '' }
  if (!t) return base
  const question = QUESTION_RE.test(t)
  const greeting = GREETING_RE.test(t)
  const authorization = AUTHORIZATION_RE.test(t)
  const correction = CORRECTION_CUE.test(t)
  const explicitShort = EXPLICIT_SHORT_RE.test(t)
  const demonstrative = DEMONSTRATIVE_RE.test(t)
  const concrete = CONCRETE_RE.test(t) || REFERENT_RE.test(t)
  const actionNoObject = ACTION_NO_OBJECT_RE.test(t) && !concrete
  // 指代不明：有指代词、没有具体对象，且不是明确短指令/问候/授权/纠正。
  const ambiguous = ((demonstrative && !concrete) || actionNoObject) && !explicitShort && !greeting && !authorization && !correction
  let kind = 'discussion'
  let reason = ''
  if (correction) { kind = 'correction'; reason = '命中纠正 cue' }
  else if (greeting) { kind = 'question'; reason = '问候' }
  else if (question) { kind = 'question'; reason = '含疑问标记' }
  else if (authorization) { kind = 'authorization'; reason = '含授权/按最优方案语义' }
  else if (explicitShort) { kind = 'instruction'; reason = '明确短指令' }
  else if (ACTION_RE.test(t)) { kind = 'instruction'; reason = '含动作词' }
  else if (t.length <= 24) { kind = 'discussion'; reason = '短陈述/无动作词' }
  const explicit = kind === 'instruction' || kind === 'authorization'
  return { kind, explicit, explicitShort, ambiguous, question, correction, authorization, greeting, reason }
}

export function isAmbiguousReference(text = '') {
  return classifyInstruction(text).ambiguous
}

if (process.argv[1]?.endsWith('instruction.mjs')) {
  const text = process.argv.slice(2).join(' ')
  console.log(JSON.stringify(classifyInstruction(text), null, 2))
}
