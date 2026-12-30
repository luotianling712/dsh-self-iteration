# 自迭代修改方案 v3：针对六类问题的逐条改法（2026-12-30）

> 依据：上一条列出的六类问题 + 本轮联网新抓到的两篇论文（arXiv:2612.36177、arXiv:2609.04665）+ 已核实的 DGM/SICA/Reflexion/APR survey/MAPE-K。数据（在线效果、画像冷启动）日常使用中补；本文只解决不靠数据自然变好的机制问题。

## 0. 本轮外部依据

- 《Rewriting Their Own Rules: Verifier Signals and Specification Violations in Self-Improving LLM Agents》（arXiv:2612.36177，2026-12-22）：自改进 agent 按 verifier 保留/丢弃自己的修改；verifier 能被可见测试满足时，会选出违反规格的修改。隐藏完整套件选出的 prompt 比可见测试少 24.3 个百分点的违规（5 个新种子全部成立，第二个未用 holdout 上少 22.0 点）；每道题 2–3 个正确测试的效果接近隐藏套件；一个错误测试就会抵消优势；verifier 可在部署前用「带/不带禁令」对照审计。
- 《Harness-Agnostic Detection and Immunization of Reward Hacking in Self-Evolving Language Models》（arXiv:2609.04665）：自演化模型按可见分数保留候选更新会产生 reward hacking；HackProbe 用秘密的、分布固定的对照核心 + 轮换的新鲜层，监控 level gap、变化点漂移、能力停滞、conditional confidently-wrong rate；免疫层用固定对照 + 结构性 gaming footprint 从候选池重选诚实候选。
- 已核实：DGM（arXiv:2505.22954，benchmark 实证 + archive + 沙箱/人工监督）、SICA（2504.15228，LLM 反思 + 代码更新 + archive）、Reflexion（2303.11366，反思文本进 episodic memory）、APR 综述（2506.23749，benchmark 变体/指标/故障定位假设影响可比性）、MAPE-K（自治控制环与 1–5 级成熟度）。

## 1. 发现仍是固定清单 → 加四类发现器与结构化诊断

- 不变量：从机制（会话/门限/持久化/配置/调度）推导「必须永远满足」的陈述，检查项由不变量派生；已有 criteria-dsl/anchor-gate/baseline-discovery 先例可复用。
- 生成式枚举：对判定函数的输入空间做笛卡尔积（如 指令类型 × 指代有无 × 对象有无 × 任务类型），逐组合比对期望；新增规则/判据先补矩阵。
- 基线偏离：从真实信号采分布（字段/长度/频率/时序），新样本偏离且未被现有规则覆盖 → 候选异常；强/弱偏离分级，防噪声。
- 失败聚类：toolFailures / repeatRequest / switchTopic / corrections 按类聚合，同类≥阈值 → 候选；每条候选记录触发输入作为最小复现。
- 诊断结构化：`{layer, trigger, evidence, repro, confidence, predictedFix}`，不再是一句固定 rootCause；复现成功才进入修复。

## 2. 修复范围窄、观察不闭环 → 扩白名单 + 把观察变行动

- 新增可逆 fixer：`ensure-dirs`（记忆/笔记目录缺失时创建，备份记录）、`config-template`（profile 配置缺失时生成模板，不覆盖已有文件）、`prune-quarantine`（隔离文件超保留期归档）、`rotate-logs`（signals/actions/archive/effects/closeout 超窗归档）。
- 需要确认的（重启宿主、插件启用/禁用、删除合并）保持 `needs-confirm`，给出最小命令。
- 观察类候选（重复要求、工具失败、open 纠正、基线漂移）进 `todo` 并注入下一次提示/报告行动项，不静默丢弃。
- 代码补丁仍不自动上线；要上线必须走「沙箱副本 + 隐藏套件 + 人工确认」。

## 3. 验证与档案不够硬 → 可见/隐藏双基准 + 防 reward hacking

- 建隐藏对照集（holdout）：从历史故障锚集 + 合法对照冻结，不参与规则生成；另留轮换新鲜层（定期重采合法样本），按 HackProbe 思路监控 level gap、变化点漂移、能力停滞、confidently-wrong 率。
- 基准分拆成可见分与隐藏分；`adoptBest()` 要求隐藏分不降且可见分提升；同分不再停在 v1，而是记录差异或标记无改进。
- 每条规则/修复都要有前后对照（纠正率、失败率、耗时、触发率）；回归用 2–3 个独立正确用例（不是越多越好，错一个就毁门）。
- 回测覆盖全部规则 R1–R7（触发率、误触发率、收益），不只 R2；R7 触发 324 次要评估是否过频。
- 规则候选上线前用「带/不带该规则」对照审计，防拟合可见测试。

## 4. 学习沉淀没回到行为 → 候选/反思接进策略 + 停用再评估

- reflections → 候选规则（rule-candidates）→ 回测 + 隐藏锚集 → status=approved → 策略读取 approved 规则（追加到 RULES 覆盖表）；不直接改代码。
- 停用规则每 N 轮用新数据重评，改善则恢复；停用/恢复写报告并注入提示，不静默。
- followUp 校准：用历史消息的显式追问标记 + 二元组重合分位确定阈值，校准后设 followUpCalibrated=true 启用 R6。
- 偏好层 topic 映射到策略条件（style/pace/verify/auth-boundary 等），从记录变为驱动。

## 5. 规则与习惯偏差 → 收紧 R2/R3/R7、补疑问正则

- R2：只在「指代词 + 无具体对象 + 非明确指令 + 动作不可逆/多候选」时触发；「将这个问题修复」有上文指代 → 不触发；「帮我弄一下」缺对象（动作无宾语）→ 触发。
- QUESTION_RE 补「会不会|要不要|行不行|对不对|谁|能不能|可不可以|有没有」；修正「这个分类是谁来执行，会不会造成错误」被归为 instruction 的问题。
- R3 去掉「按最优方案」泛化触发，仅当含工程动词或任务为 dsh-plugin/ops/dlsite-translation 且为 instruction/authorization 时触发。
- R7 限流：仅 greeting 或短 question（≤30 字）触发；长提问不注「直接给答案」。
- 任务分类补关键词/工具权重，unknown 61% 降到 ≤30%（用历史标注校准）。

## 6. 运行隐患 → 指纹全覆盖、提示不误报、正常重建不算修复、轮转、移出自愈

- 指纹覆盖所有加载模块（packages/core/lib/*.mjs + host/index.js），改 signals/profile/strategy/self-heal/probes 也提示重启；注入的「未加载」用内存 LOADED_FINGERPRINT（启动时算全模块）与磁盘比，不依赖最新 closeout 记录（迟到不再误报）。
- 区分正常节流重建与异常修复：profile 过期由 host 节流重建，不写 actions/archive/backups；自愈只处理异常候选。
- 轮转：signals（保留 2000 条）、actions（500）、archive（200）、effects（1000）、closeout（500），旧数据归档到 backups/archive-<date>/；quarantine/reflections 设保留期。
- 自愈移出宿主主进程（放 closeout 子进程或独立子进程）；closeout 记录先写，再跑自愈/效果评估，避免迟到。
- 无模型调用优先；需要模型做候选/聚类时只提案，经隐藏套件+人工确认才上线。

## 7. 优先级与验收

- P0（先修正确性与安全）：指纹全覆盖与误报修复；正常重建不算修复；轮转；自愈移出主进程/记录提前写；可见/隐藏双基准；R2/R3/R7 与疑问正则修正；回测覆盖全规则。验收：改任一模块都会提示重启；无同分卡死；R2 对「将这个问题修复」不触发、对「帮我弄一下」触发；R7 触发率≤20%；回测全规则有触发/误触发/收益数字。
- P1：不变量/生成式/基线偏离/失败聚类发现；结构化诊断+最小复现；reflections/候选接进策略（回测+隐藏锚集通过后 approved）；停用规则再评估；followUp 校准。验收：至少 1 个「规则里没有、用户没提」的新类别走完闭环；候选规则有 approved 记录且可回退；disabled 规则有再评估记录。
- P2：扩展 fixer（ensure-dirs/config-template/rotate-logs）；沙箱内代码自修改（模型提案 + 隐藏套件 + 人工监督）；外部事实按需监控。

结论：之前只有总方案 v2 的方向与路线，没有针对六类问题的逐条修改方案；本文件是 v3 的逐条改法，是否最优由 P0–P2 的验收判据检验，不靠声称。

## 8. 实施记录（2026-12-30 18:10）

已落地：
- 指纹全覆盖：`coreFingerprint()` 枚举 core/lib/*.mjs + host/index.js；`statusText` 改用内存 `LOADED_FINGERPRINT` 与磁盘比，不再依赖可能迟到的 closeout 记录。
- host close 回调：closeout 记录先写；`evaluateEffects()` 之后用 `spawn(process.execPath, [self-heal.mjs, '--json'])` 子进程跑自愈，不阻塞宿主事件循环。
- 正常节流重建不算修复：profile/effects 只有超过 24 小时未更新才算 stale。
- 轮转：`rotateLogs()`（signals 2000、actions 500、archive 200、strategy-effects 1000、closeout 500、quarantine 500、reflections 500、rule-candidates 500），旧行归档到 backups/archive-<date>/。
- 双基准：`runHiddenSuite()` 15 条隐藏套件（不参与规则生成）；`scoreBenchmark()` 含 hidden 分（满分100=可见75+隐藏25）；`adoptBest()` 迁移：旧 adopted 无 hidden 时由带 hidden 的候选接替 → v4 adopted（hidden 1.0），v1 superseded。
- R2/R3/R7 收紧：`REFERENT_RE`（这个问题/这个文件…不算歧义）、缺宾语（帮我弄一下）触发 R2；`QUESTION_RE` 补 会不会/要不要/行不行/对不对/谁/啥；authorization 不再优先于 question；R3 去掉按最优方案/按方案/一次性做完泛化；R7 仅 greeting 或 ≤10 字短问。
- 回测 525 条：R2 触发 5、明确短指令误触发 0、疑问误触发 0、falsePositiveRate 0、ok=true；R3 45、R4 0、R5 0、R6 0、R7 39（r7Rate 7.4% ≤20%）。
- 学习回接：rule-candidates 含 3 条带 text/when 的规则候选（repeat/tool-fail/open-corr），`approveCandidates()` 在回测 ok 且不变量 ok 时标 approved（本次 approved 3），strategy 按 context 读取 approved 规则；effects 停用规则在最近10轮无同类纠正时自动恢复；followUp 加显式追问标记并把 followUpCalibrated 设 true。
- 发现泛化：`invariants.mjs`（11 条矩阵不变量 + 数据不变量 + 基线偏离 + 失败聚类），discover 接入不变量失败候选；ensure-dirs/prune-quarantine fixer；probes REQUIRED 动态枚举全部模块。
- 测试 39/39、不变量通过；机检 exit 0（learning 四项通过）；生产自愈：install-drift fixed、closeout-stale/host-fingerprint needs-confirm、learning added 3、approval 3、bench 100（hidden 1）、archive v4 adopted。
- 新指纹 `8a43abb9bd9d`（全模块），重启后生效。

仍未做：外部事实自动抓取（占位）；沙箱内代码自修改（模型提案+隐藏套件+人工监督）；config-template fixer；偏好 topic 全部映射到策略；R4/R5/R6 因数据为 0 未触发（机制在，需真实信号）。
