# 自迭代项目巡检清单（2026-12-30 22:00）

## 模块（`packages/core/lib/`，15 个 + host）

| 模块 | 职责 |
|---|---|
| `hub-metrics.mjs` | 路径/指纹/日志读取基座 |
| `data-dir.mjs` | 运行数据唯一定位（`DSH_SELF_ITERATION_DATA_DIR` 可覆盖） |
| `signals.mjs` / `profile.mjs` | 轮级信号与画像 |
| `strategy.mjs` | 条件化规则 R1–R7 + 习惯注入（`strategyText(strategy, { habits })`） |
| `preferences.mjs` / `habits.mjs` | 偏好层与条件习惯（提取、验证用例、去重） |
| `effects.mjs` / `backtest.mjs` / `benchmark.mjs` | 效果统计、离线回测、隐藏集与 archive |
| `invariants.mjs` | 11 条不变量（生成式枚举） |
| `probes.mjs` | 六域探针（runtime 含 memMB/activeResources/markerFingerprint；config 含 profilePatchHasInsert） |
| `self-heal.mjs` | 发现 + 白名单修复（`FIXERS`、`repairOne()`） |
| `inspect.mjs` | 巡检：探针→发现→诊断→自动修→热重载请求→假设请求 |
| `diagnose.mjs` | 竞争假设 + 证据 + 可执行复现（`--repro` exit 0=问题仍在） |
| `experiment.mjs` | 同语料双跑差分（只改一条规则） |
| `snapshots.mjs` | 快照/回滚/崩溃自愈（boot-clean + pending-restart） |
| `repair.mjs` | 代码修补准入（影子→检查→写生产→待重启→启动自检回滚） |
| `observe.mjs` | 观察窗口（复现即拉黑 + 反例） |
| `evaluate.mjs` | 前瞻登记评估（哈希锁定、未来样本结算、A/B） |
| `external.mjs` | 外部事实只读监控（默认空配置不联网） |
| `corrections.mjs` / `closeout.mjs` / `replay.mjs` | 纠正台账、收尾机检、回放 |
| `packages/host/index.js` | 宿主接入：轨迹采集、启动自检、巡检/外部事实定时（unref）、注入（待办/热重载/待重启）、`apply-marker.json` |

## 运行数据（`DATA_DIR`）

`signals.jsonl`、`profile.json`、`preferences.jsonl`、`habits.jsonl`、`strategy-effects.jsonl`、`effects-report.json`、`backtest-report.json`、`benchmark.json`、`archive.jsonl`、`actions.jsonl`、`reflections.jsonl`、`rule-candidates.jsonl`、`traces.jsonl`、`hypotheses.jsonl`、`checks.jsonl`、`diagnostics.jsonl`、`observe.jsonl→observations.jsonl`、`repair-blacklist.json`、`repairs.jsonl`、`snapshots/index.jsonl`、`watchdog.jsonl`、`pending-restart.json`、`apply-marker.json`、`reload-request.json`、`requests.jsonl`、`experiments.jsonl`、`evaluations.jsonl`、`inspect-report.json`、`probes.json`、`closeout.jsonl`、`external-targets.json`（默认空）、`external-facts.jsonl`、`external-state.json`、`backups/`。

## 校验命令

见 `docs/self-iteration-goal-definition-2026-12-30.md` 第六节；另加热重载判据：`apply-marker.json` 的 fingerprint == 磁盘 `coreFingerprint()`。

## 已知缺口与风险

1. 外部事实 `external-targets.json` 为空（未配置具体监控对象，只保证机制可用）。
2. G2 的实验式诊断目前以「同语料双跑」为主，尚未接「假设→实验自动执行」（登记假设时不会自动跑实验）。
3. 运行时域：热重载请求链路已通（巡检写 `reload-request.json` → 注入提示 → 执行 `set_plugin` 关开 → `apply-marker` 校验），但「关开」这一动作仍由助手执行（属系统内执行，不需要用户）。
4. 观察窗口与前瞻评估需真实轮次累积；代码无法替代时间。
5. `repair-blacklist.json` 为空（尚无被拉黑的候选）。

## 回滚与安全

- 数据修复：`repairOne` 先备份到 `backups/<stamp>/`，验证失败自动回滚并写 `reflections.jsonl`。
- 代码修补：`repair.mjs` 影子 `node --check` + 检查 + 快照；启动自检失败回滚到快照。
- 崩溃：`watchdog.jsonl` boot 无 clean + `pending-restart.json` → 启动自动回滚。
- 候选择优：`observe.mjs` 复现即写黑名单，巡检不再自动修该 id。

## 仓库与发布

- 仓库 `F:\deepseek-work\projects\dsh-self-iteration`，remote `https://github.com/luotianling712/dsh-self-iteration.git`（master）。
- 运行态=安装副本 `~/.dsh/profiles/desktop/node_modules/dsh-self-iteration`（59 个必需文件与源码一致）。
- 插件代码热重载：`plugin_manager set_plugin` 对 `include:self-iteration` 做 enabled=false → true。
