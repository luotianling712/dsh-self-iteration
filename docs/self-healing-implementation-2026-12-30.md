# 自愈运行时实施记录（P0 执行面最小闭环，2026-12-30）

对应总方案 `self-iteration-master-plan-2026-12-30.md` 的 P0：把「机检发现的问题」第一次交给系统自己发现、自己修、自己验、自己记录。本轮落地 P0 与 P1/P2 的关键零件，P1–P4 其余项见文末未完成清单。

## 交付

新增：
- `packages/core/lib/benchmark.mjs`：自迭代基准 + 版本档案。`scoreBenchmark()` 用固定基准打分（离线回测 ok/falsePositiveRate/r2OnQuestion + 数据健康：有效信号数、画像新鲜、偏好 active 数、效果报告存在、停用规则数），`archiveVersion()` 写 `archive.jsonl`，`adoptBest()` 按分数择优（旧 adopted 标 superseded），`rollbackTo(version)` 回退档案状态。
- `packages/core/lib/self-heal.mjs`：发现→诊断→修复→验证→学习。
  - 发现/诊断：`discover()` 产出候选（脏信号、画像缺失/过期、效果报告过期、偏好缺失、回测缺失/失败、重复要求、工具失败率、宿主指纹不一致），每条带证据与根因假设。
  - 修复白名单（可逆）：`quarantine-signals`（脏信号移入 signals.quarantine.jsonl）、`rebuild-profile`、`refresh-effects`、`bootstrap-preferences`、`rerun-backtest`。修复前备份到 `backups/<stamp>/`；验证失败自动回滚。
  - 记录：`actions.jsonl`（每次动作：问题、证据、根因、动作、验证结果、是否回滚、备份文件）、`reflections.jsonl`（失败修复/被停用规则的反思）、`archive.jsonl`。
  - 需确认项不自动做：宿主指纹不一致 → needs-confirm「重启 DSH」；回测失败 → 需人工检查；行为候选（重复要求/工具失败）只观察。
- `test/self-heal.test.mjs`：4 例——基准档案择优与回退、脏信号/缺画像/缺偏好修复+台账、验证失败自动回滚+反思、指纹不一致列为需确认。

修改：
- `packages/host/index.js`：轮末 close 回调在 evaluateEffects 之后调用 `runSelfHealing()`（try/catch），每轮自动自愈。

## 验证

- `npm test`：34/34 通过（隔离 DSH_SELF_ITERATION_DATA_DIR）；仓库不变量 4/4 通过。
- 生产首次自愈（`node packages/core/lib/self-heal.mjs`）：
  - 发现 2 个候选：dirty-signals（signals.jsonl 有 1 条无效记录，invalid=1 valid=21）→ quarantine-signals 修复并验证通过；host-fingerprint（5c2f610e0c2d ≠ 62b0eadcc081）→ needs-confirm「重启 DSH」，未自动修。
  - 基准分 value=100（回测 ok、falsePositiveRate 0、r2OnQuestion 0；有效信号 21、画像新鲜、偏好 active 9、效果报告存在）。
  - archive v1 创建并 adopted（change=dirty-signals）；备份在 backups/<stamp>/；actions.jsonl 有 2 条记录。
- 磁盘/安装副本指纹 `62b0eadcc081`（新增 host 调用后变化），重启 DSH 后生效。

## 未完成（不宣称已达成）

- P1 运行时探针：插件进程/端口/代理/记忆索引的定时巡检（本轮只有文件级健康检查与指纹）。
- P2 发现泛化：不变量+生成式枚举、基线偏离、失败聚类、根因最小复现（本轮发现仍是固定健康规则+行为阈值）。
- P3 学习扩展：自动生成新判据/规则/偏好（本轮只沉淀 actions/reflections/archive，不生成新规则）；覆盖全部习惯维度。
- P4 六域覆盖：记忆/插件/DSH配置/运行时/agent行为/外部事实 的完整闭环（当前自愈只覆盖数据健康类的 5 个可逆动作）。
- 外部事实监控、沙箱内代码自修改（本轮未做代码自修改）。

当前自迭代成熟度：从 L2 向 L3 迈了一步（有白名单自动修复+回滚+回归+档案），未达 L4。

## 扩展（17:10）：探针、发现泛化、学习沉淀与报告

- `probes.mjs`：六域探针（runtime / config / memory / plugins / behavior / external），写 `probes.json`（最新快照）；runtime 含进程 uptime、磁盘/加载指纹匹配、closeout 新鲜度；plugins 含安装副本缺失/不一致文件；memory 含记忆/笔记文件数；behavior 含工具失败率、重复要求/换题/快速结束/打断计数、open 纠正、回测/效果状态；external 仅占位（按需抓取，不自动改）。
- `self-heal.mjs` 扩展：
  - discover 接入探针：install-drift（安装副本与源码不一致）、config-missing、memory-missing、closeout-stale、signals-state-dirty、open-corrections、baseline-drift（instructionKind unknown 比例）。
  - 新增 fixer：`sync-install-copy`（把源码 REQUIRED 文件同步到安装副本，旧文件备份到 backups/<stamp>/inst/，verify 重新采集探针确认一致）、`clean-state`（删除 signals-state.json 里的非会话键）。
  - 学习沉淀：`buildRuleCandidates()` 从反思与成功修复生成 `rule-candidates.jsonl`（只提案，不直接改策略，requires 回测/锚集）；`writeReport()` 生成 `self-iteration-report.md`（信号/画像/偏好/效果/自愈/基准/探针摘要与未完成边界）。
- 验证：`npm test` 36/36、不变量通过；生产自愈：候选 3——install-drift 经 sync-install-copy 修复并验证通过；closeout-stale 列为 needs-confirm（收尾记录超 15 分钟未更新，因新宿主尚未完成首轮收尾）；baseline-drift 列为 observe（旧信号缺 instructionKind）；learning added=2；bench value=100；archive v2 candidate（与 adopted v1 同分，未采用）。
- 仍未做：外部事实自动抓取（仅占位）、沙箱内代码自修改、在线效果≥20轮、候选规则自动上线（只提案）。
