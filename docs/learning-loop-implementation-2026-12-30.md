# 自迭代学习闭环重做：实施与验证（2026-12-30）

## 交付状态

按 `learning-loop-redesign-2026-12-30.md` 实施，提交 `8e5289b`（主实现）与 `eb53657`（隐性信号扩展），仓库工作树干净。安装副本 packages 47 文件逐哈希一致。磁盘指纹 `5c2f610e0c2d`，重启 DSH 后由新宿主加载生效。

## 改动清单

新增：
- `packages/core/lib/instruction.mjs`：指令类型识别（instruction/question/discussion/correction/authorization）+ 指代不明判定（explicitShort 明确短指令不算歧义）。
- `packages/core/lib/preferences.mjs`：偏好记忆层 preferences.jsonl（8 条静态偏好只留 memory: 指针 + 从纠正台账同步 object-first 等条目；明确偏好陈述保守抽取；误判不计；同 topic 合并）。
- `packages/core/lib/effects.mjs`：效果追踪（strategy-effects.jsonl 记录规则命中；effects-report.json 统计命中后 1–3 轮同类纠正与基线；命中≥5 且纠正率不低于基线 → rule-status.json 停用）。
- `packages/core/lib/backtest.mjs`：离线回测（只读会话日志，写 backtest-report.json；验收门槛明确短指令误触发≤5%、疑问误触发 0）。

修改：
- `signals.mjs`：isSystemUserText 过滤 [会话交接]/[自动交接]/[记忆自检]/<system-reminder>；assistantChars 取最终回复（不累加过程消息）；task 多标签 + 置信度，不确定归 unknown；新增 instructionKind、taskLabels、taskConfidence、assistantMsgs、schemaVersion=2；隐性信号 switchTopic/repeatRequest/fastEnd/interrupted/reason；有效信号要求 userChars>0（无用户消息的自动续跑轮不进画像）。
- `profile.mjs`：schemaVersion=2；instructionMix；热点分类 objectScope/pace/ambiguity/overreach/incompleteness/noVerify/style；误判剔除；未闭环权重1、已闭环30天内0.3、超30天不计；followUpCalibrated=false（追问阈值未校准，R6 不启用）。
- `strategy.mjs`：条件化规则 R1–R7（R1 明确指令不澄清只是决策；R2 仅指代不明才先问；R3 工程必实测；R4 近30天风格热点≥2；R5 too-verbose；R6 校准追问率高且工程；R7 轻问答直答）；最多2条；无有效画像不注入；停用规则不注入。
- `host/index.js`：过滤系统生成文本、指令类型随信号采集、记录规则命中、新纠正同步偏好、评估规则效果、turn/end 传 reason。
- `proactive-self-check.mjs` + `check-registry.mjs` + `severity.mjs`：新增 learningPreferences、learningBacktest（blocking）及 Inspectable 兜底项。
- `test/learning.test.mjs`、`test/host.test.mjs`：新增指令类型、策略条件、热点时效/误判、偏好层、隐性信号、系统文本过滤等用例。

## 验证结果

- `npm test`：30/30 通过（隔离 DSH_SELF_ITERATION_DATA_DIR）。
- 仓库不变量：4/4 通过。
- 离线回测（511 条真实用户消息）：instruction 133、question 313、correction 24、authorization 12、discussion 29；R2 触发 8 条，其中明确短指令误触发 0、疑问误触发 0，falsePositiveRate=0%（门槛≤5%），ok=true；R3 触发 55、R7 触发 324。任务分布：unknown 314（61%）、qa 50（10%，原兜底 73%）、dsh-plugin 56、ops 37、dlsite-translation 19、thesis 14、memory-curation 11、computer-use 8、game-review 2。
- 生产画像（profile.json）：schemaVersion=2、turns=10、dominantTask=qa、correctionHotspots={pace:0.3, ambiguity:0.3, objectScope:0.6}、followUpCalibrated=false、verbosityHint=balanced。
- 偏好层（preferences.jsonl）：9 条 active（8 条静态指针 + object-first 来自纠正）。
- 效果层（effects-report.json）：baseline=0.444、hitWindows=0、rules={}、disabled=[]（等待重启后的真实轮次积累）。
- 机检（清理后重跑）：learningSignals ✓（近7天有效信号10轮）、learningProfileFresh ✓（turns=10）、learningPreferences ✓（9 active）、learningBacktest ✓（511条误触发0%），exit 0、blocking 0；advisory 5 归其他功能（memory-hub/工作区），非自迭代自身。

## 运行方式（重启后）

每轮：只采真实用户消息（过滤交接/自动交接/记忆自检/系统注入）→ 记录指令类型、最终回复字数、工具与失败、隐性信号 → 策略按条件从 R1–R7 选最多2条（明确指令不澄清；仅指代不明才问；工程必实测；轻问答直答）→ 轮末写 signals、记规则命中、跑 closeout 机检（学习四项+信号/画像新鲜度）→ 每5轮或10分钟重建画像 → 新纠正同步偏好并评估规则效果（无改善自动停用）。

## 仍属边界（未宣称完成的部分）

- 在线效果验收需 ≥20 轮真实信号（当前 effects hits=0，机制就位但数据未积累）。
- 追问阈值未校准：followUpCalibrated=false，R6 暂不启用（校准前不注入补依据）。
- 任务分类采用零成本启发式 + unknown（未引入小模型）；偏好与记忆中枢仅指针级去重（未做运行时联动）。
- memory-hub 的 5 项 advisory 属其他功能，本轮未动。
