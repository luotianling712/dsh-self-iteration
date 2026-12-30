# 自迭代总方案 v4：能基本达到目标的实现路线（2026-12-30）

> 依据：用户定义的目标（自己发现含新类别的问题→自己诊断→自己修→自己验证，覆盖记忆/插件/DSH 配置/运行时/agent 行为，学会全部使用习惯）；上一轮评估的差距（约完成 30–40%）；本轮联网检索的 GitHub 案例（Prime Agent、Reef、OpenEvolve、HolmesGPT、Letta、DGM、active-monitor）与之前已核实的论文（DGM、SICA、Reflexion、APR survey、MAPE-K、2612.36177、2609.04665）。

## 一、从 GitHub 案例学到的可复制做法

- **Prime Agent（PrimeIntellect-ai/prime-agent，约 23k stars）**：Continual Harness——把 supplemental prompts、memories、skill descriptions、可复用 subagent specs 作为**可变的持久状态**，用 `/refine` 做「小而证据支撑的更新」；**永不重写不可变的 base system prompt**；记录快照支持回滚。→ 自迭代的对象应是「可变 harness 状态」，不是核心代码；小步、有证据、有快照。
- **Reef（Human-Agent-Society/reef，约 7.6k stars）**：记录每次 model call 与反馈（test result、grader score、user rating），从反馈训练新版本模型权重或 **harness（prompts、rules、skills）**，再由 serving 选择版本。→ 反馈要系统化记录；harness 要版本化、可切换。
- **OpenEvolve（algorithmicsuperintelligence/openevolve，8k+ stars）**：用 LLM 变异程序 + MAP-Elites + 岛种群 + evaluator 打分，面向「任何可打分的问题」。→ 候选变异要有可靠 evaluator、保留多样性（岛/档案），不是只留一个最优。
- **HolmesGPT（robusta-dev/holmesgpt，CNCF sandbox）**：agentic loop 查询 live observability 数据找根因；Operator mode 24/7 后台巡检（scheduled health checks、deployment verification），可开 PR 修复；有工具输出预算与内存安全限制。→ 诊断要查 live 数据并工具化；发现要后台定时巡检，不等用户提醒。
- **Letta（letta-ai/letta，约 26k stars）**：stateful agents 的高级记忆，可随时间学习与自我改进。→ 记忆/偏好是持续演化的状态，不是一次性写入。
- **DGM（jennyzzt/dgm）**：Docker + SWE-bench/Polyglot 评估、DGM_outer.py、output 目录；README 明确警告模型生成代码是不可信代码（安全风险）。→ 代码自修改必须隔离评估、人工监督。
- **active-monitor（keikoproj/active-monitor）**：Kubernetes 深度监控 + self-healing workflow（healthcheck → remedy）。→ 「健康检查 → 修复动作」要可编排、可观测。

## 二、目标与差距（一句话）

当前完成约 30–40%：有信号/画像/R1–R7/偏好/效果/回测/自愈/探针/archive/invariants，但发现以手写清单为主、诊断是固定标签、修复只覆盖数据健康、学习只到「何时用/停用」、验证区分度低、外部事实占位。

v4 的目标是让系统具备：**可变的 harness 状态（规则/偏好/反思/技能/子代理规格）+ 系统化反馈记录 + 后台巡检与工具化 RCA + 可验证的版本选择 + 代码补丁沙箱与人工确认**，从而基本达到用户定义的自迭代。

## 三、v4 架构

```
┌─ 不可变基线：base system prompt、核心代码、门限单源（只能人工/PR 改）
│
├─ 可变 Harness 状态（版本化，可快照/回滚/切换）
│    ├─ rules：策略规则（R1–R7 + approved 候选）
│    ├─ memories：偏好条目、反思、教训、反例
│    ├─ skills / playbooks：可复用修复动作（含前置条件/验证/回滚）
│    └─ subagent specs：诊断/修复专用子代理模板（可选）
│
├─ 反馈记录（每次调用/轮次/动作）：输入、输出、工具结果、机检/测试分数、用户纠正/追问/评分、动作结果
│
├─ 后台巡检（scheduled，不等用户提醒）：六域探针、健康检查、部署/版本验证、基线偏离、失败聚类
│      ↓
│  发现候选 → 工具化 RCA（查 live 数据：probes/signals/logs/配置/记忆/代码）→ 根因假设 + 最小复现 + 可验证预测
│      ↓
│  修复提案：① harness 状态更新（自动，小步，快照）② 配置/记忆/运行时（可逆自动或确认）
│            ③ 代码补丁（模型提案 → 沙箱副本 → 单测/锚集/隐藏套件 → PR/人工确认）
│      ↓
│  验证：可见基准 + 隐藏 holdout + 轮换新鲜层 + 不变量矩阵 + 前后对照；失败回滚
│      ↓
│  学习：成功→沉淀 rules/memories/skills 新版本；失败→反例/黑名单；候选→评估→approved→serving 版本
└─ 治理：不可变基线、快照/回滚、停机线、审计、人工确认边界、周报
```

### 3.1 可变 Harness 状态（Prime Agent Continual Harness + Reef 的借鉴）

- 新增 `harness-state.mjs`：维护 `harness/` 目录（或单个 `harness.json`）里的四类状态：
  - `rules`：R1–R7 的触发条件/文本/权重，以及 approved 候选规则；
  - `memories`：偏好条目（topic/status/confidence/来源）、反思文本（失败原因/教训/下次避免）、反例；
  - `skills`：修复 playbook（前置条件/动作/验证/回滚），从成功修复沉淀；
  - `subagentSpecs`：诊断/修复子代理模板（先做 schema，后续可接模型）。
- 版本化：每次更新生成 `harness-v<N>` 快照（含 diff、证据、分数、作者/来源），支持回滚、切换 serving 版本；不可变基线（base prompt、核心代码、门限单源）不在自动修改范围。
- 规则加载：`strategy.mjs` 从 harness state 读取规则/触发条件，不再只读写死的 RULES 常量（写死版本作为 fallback）。

### 3.2 反馈记录（Reef 式）

- 新增 `feedback.mjs`：`feedback.jsonl` 记录每条反馈：轮次 id、来源（user_correction / user_followup / grader / test / probe / action）、分数/标签、时间、关联的规则命中/动作。
- 与现有 signals/corrections/effects/actions 打通：每条反馈带来源与版本号，供评估/学习使用。
- 用户评分/纠正/追问、机检分数、回测/隐藏分、修复动作结果都进同一反馈流。

### 3.3 后台巡检与工具化 RCA（HolmesGPT Operator mode 式）

- 定时巡检：`scheduler.mjs` 或 host 的 `setInterval`（每 N 分钟，可配置），跑 `collectProbes()` + `discover()` + 健康检查（安装副本/配置/记忆/运行时/closeout 新鲜度/基线偏离/失败聚类），不等用户提醒；也可用 DSH 调度任务实现。
- 工具化 RCA：新增 `diagnose.mjs`，对候选执行一组只读检查工具（读 probes/signals/最近日志/配置 diff/记忆索引/代码定位），生成结构化诊断 `{layer, trigger, evidence[], repro, confidence, predictedFix}`；有最小复现（复现命令/输入）才算完成；无法复现则标 `needs-more-evidence`。
- 参考 HolmesGPT 的工具输出预算：只取需要的字段/截断，避免上下文爆炸。

### 3.4 修复扩展（含代码补丁沙箱）

- harness 状态更新：自动（小步、快照、可回滚、隐藏套件/回测通过）。
- 配置/记忆/运行时：可逆自动（备份→应用→验证→回滚）；不可逆/权限类 needs-confirm。
- 代码补丁：模型提案（或模板）→ 复制到沙箱目录（`DATA_DIR/sandbox/<id>/` 或临时副本）→ `node --check`/单测/不变量矩阵/隐藏套件 → 通过后写 PR/补丁文件，**不自动合并**；DGM 的安全警告（untrusted model-generated code）→ 沙箱隔离 + 人工监督。
- 停机线：同类自动修复/注册在窗口内超过阈值即暂停并告警（防循环/自我豁免）。
- 新增 playbook：ensure-dirs、config-template、prune-quarantine、rotate-logs、sync-install-copy、rebuild-profile 等；每个 playbook 带验证与回滚。

### 3.5 评估与版本选择（OpenEvolve + DGM + HackProbe 式）

- 可见基准：backtest（525 条）+ 不变量矩阵（11 条）+ 机检 + 数据健康分。
- 隐藏 holdout：15 条固定套件（不参与规则生成）；轮换新鲜层：定期从真实会话重采合法样本/合成扰动样本，监控 level gap、变化点漂移、能力停滞、confidently-wrong 率（HackProbe 思路）。
- 候选版本（harness 更新/规则/playbook）进 archive（现有 archive 扩展为 harness 版本档案）；`adoptBest()` 要求隐藏分不降且可见分提升；支持回滚到旧版本。
- 前后对照：每个修复/规则更新记录前后指标（纠正率、失败率、耗时、触发率、隐藏分）。
- 规则上线前做「带/不带该规则」的对照审计（2612.36177 的 verifier 审计思路）。

### 3.6 学习闭环（把沉淀变成行为）

- reflections/memories → 生成规则/偏好/playbook 候选 → 回测 + 隐藏套件 + 前后对照 → approved → harness 版本 → serving。
- 停用规则定期再评估，改善则恢复并通知。
- 覆盖全部习惯维度：交互节奏、表达风格、工作方式、授权边界、成本/延迟、任务领域偏好；每条偏好带验证用例（如「一次性做完」「结论先行」「数字与单位不加空格」），学习回路能调整其触发与权重。
- 模型只做提案（零额外模型调用优先；需要时用会话模型/子代理生成候选，不直接改判据）。

## 四、实施阶段与验收

- **M1（可先做，1–2 天级）**：`harness-state.mjs`（四类状态 + 版本/快照/回滚 + 规则从 state 读取）、`feedback.mjs`（反馈流）、后台巡检（setInterval/调度跑 probes+discover）、`diagnose.mjs`（工具化 RCA + 最小复现）。验收：harness 有 v1 快照且可回滚；后台巡检无需用户触发产生候选；≥1 个候选有结构化根因与复现。
- **M2（2–3 天级）**：修复扩展（配置/记忆可逆项/运行时 + 停机线）、playbook 从成功修复沉淀、诊断→修复自动衔接（白名单）；验收：≥3 类真实问题自动修+验证+回滚；停机线生效。
- **M3（3–5 天级）**：学习生成（反思→规则/偏好/playbook 候选→回测+隐藏套件+前后对照→approved→harness 版本→serving）、停用再评估、全习惯维度覆盖；验收：≥1 条新规则/偏好由学习生成并影响策略；隐藏分不降；坏规则可停用/回滚。
- **M4（3–5 天级）**：代码补丁沙箱（模型提案→沙箱→单测/锚集/隐藏套件→PR/人工确认）、外部事实按需监控（抓取快照+变更比对+提醒）、周报；验收：至少 1 个代码补丁经沙箱验证并生成 PR/补丁（不自动合并）；外部事实变更能提醒。
- **M5（持续）**：在线效果（≥20 轮真实信号）、A/B 版本、监控 level gap/停滞/confidently-wrong、人工抽检；验收：在线规则命中后同类纠正率低于基线；无改善规则被停用；隐藏分稳定。

## 五、与现有代码的映射

- 保留：signals/profile/strategy(R1–R7)/preferences/effects/backtest/benchmark/archive/self-heal/probes/invariants/host 接入。
- 新增：harness-state.mjs、feedback.mjs、diagnose.mjs、scheduler（或 host setInterval）、sandbox（代码补丁）。
- 修改：strategy 从 harness state 读规则；self-heal 接入 diagnose/playbook；benchmark 加轮换新鲜层与 harness 版本；probes 加运行时/部署验证；host 后台巡检与反馈记录。

## 六、边界

- 不可变基线（base prompt、核心代码、门限单源）不自动改；代码补丁需沙箱+人工确认；对外发布/删除/权限类需确认。
- 模型只提案，不直接改判据/配置；零额外模型调用优先。
- 只读会话日志；只存结构化统计与规则；隐私面控制。
- 外部事实只监控提醒，不自动改。
- 真实运行数周才暴露的问题靠周期观测/基线漂移，不能靠一次枚举消灭。

## 七、结论

v4 不再往现有「固定规则 + 数据健康自愈」上继续加检查，而是按 GitHub 上已验证的 harness 工程做法重排：可变的 harness 状态 + 反馈流 + 后台巡检 + 工具化 RCA + 版本化评估 + 代码补丁沙箱。这是能基本达到用户定义目标的路线；是否达到由 M1–M5 验收判据检验，不靠声称。
