# 自迭代 v4.1 实施记录（2026-12-30）

> 方案见 `docs/self-iteration-master-plan-v4.1-2026-12-30.md`。本轮按 A→G 一次性落地，验收数据全部为实测。

## 交付物（新增 8 个模块 + 3 处修改）

| 阶段 | 文件 | 作用 |
|---|---|---|
| A | `packages/core/lib/snapshots.mjs` | 文件快照/回滚、boot/clean 崩溃标记、启动时自动回滚未生效补丁 |
| B | `packages/core/lib/trace.mjs` | 轨迹级观测：每轮工具序列、耗时、重试、失败，落 `traces.jsonl` |
| C | `packages/core/lib/hypothesize.mjs` | 巡检简报、假设请求（`requests.jsonl`）、假设登记（`hypotheses.jsonl`）、可复跑检查（`checks.jsonl`）、复检 |
| C | `packages/core/lib/inspect.mjs` | 后台巡检 CLI：探针→发现→诊断落盘→登记假设请求 |
| D | `packages/core/lib/diagnose.mjs` | 竞争假设+证据+可执行复现，`--repro` exit 0 = 问题仍在 |
| E | `packages/core/lib/repair.mjs` | 影子副本→语法/检查→写生产→待重启→启动自检失败回滚；无检查拒绝修补 |
| F | `packages/core/lib/habits.mjs` | 隐式信号（否定/纠正）→ 条件偏好 + 验证用例，幂等去重 |
| G | `packages/core/lib/evaluate.mjs` | 前瞻登记评估（内容哈希锁定、篡改可检）、未来样本结算、A/B 分流 |
| 改 | `packages/host/index.js` | 轨迹采集、启动自检、30 分钟定时巡检（子进程+unref）、dispose 清理、注入待办提示、习惯/评估节流执行 |
| 改 | `packages/core/lib/probes.mjs` | 新增 snapshots/pendingRestart/traceTurns/openRequests 观测项 |
| 新 | `test/v41.test.mjs` | 9 条测试覆盖 A–G |

## 验收实测

- 测试：`npm test` 48/48 通过（原 39 + 新 9），约 20 秒。
- A：`snapshots.mjs boot` 正常；对 `signals.jsonl/profile.json/preferences.jsonl` 快照成功（id `2026-12-30T11-38-50-975Z-data`，3 文件）；崩溃自愈路径由单测覆盖（boot 无 clean + 待重启补丁 → 回滚）。
- C：真实数据 `inspect.mjs` 巡检：候选 1、已诊断 1、待补证据 0、登记假设请求 1（`req-f5d845bed2`）。
- D：`diagnose.mjs --all` 对 `host-fingerprint` 输出 layer=runtime、两条竞争假设（ESM 不重载=支持；安装副本落后=否证）、confidence 0.45、可执行复现；`--repro host-fingerprint` 返回 present=true、exit 0。
- E：单测覆盖无检查拒绝、影子语法失败拒绝、成功写生产+待重启、启动自检失败回滚（文件恢复原内容）。
- F：否定句与纠正提取出条件偏好，带验证用例，重复文案不再写入。
- G：登记后内容哈希锁定，篡改可检出；未来 5 条信号结算 met；A/B 同一会话稳定。
- 机检：`closeout.mjs` pass 33、blocking 0、advisory 5（全部属 memory-hub 其他功能）；词面自检 1 条待补（已随本轮文档与记忆写入）。
- 指纹：磁盘 `0cc36b4581e2`；安装副本 56 个必需文件与源码 0 不一致（已同步，旧副本备份在 `backups/sync-2026-12-30-*`）。

## 状态与边界

- 宿主仍加载旧代码（closeout 记忆 `8a43abb9bd9d`），新机制需重启 DSH 后才在进程内生效；离线验收已全部通过。
- 自动改代码的准入已落地为代码（无检查拒绝修补、影子验证、启动自检回滚），尚未对真实生产代码发起补丁（避免在未重启前制造待生效改动）。
- 假设生成不额外调用模型：由宿主写简报 + 注入提示，助手读简报登记假设；预算口径见方案第四节。
- 公开回归集（benchmark.mjs 的 15 条）仍作回归守卫；锚集用前瞻登记评估，不依赖保管方。

## 2026-12-30 19:57 补齐三处机制断裂（不依赖数据积累）

- a 自动衔接：`self-heal.mjs` 导出 `FIXERS` 与 `repairOne()`；`inspect.mjs` 对 autoFixable+有 fixer+未拉黑+停机线（同 id 已修 3 次）未触发的候选直接修复，成功后 `startObservation()` 开观察窗口。
- b 习惯注入：`strategyText(strategy, { habits })` 命中场景时追加【习惯】段（最多 2 条）；host 注入时传 `activeHabits()`。
- c 观察窗口：新增 `observe.mjs`，修复后 N 轮内 `reproCheck` 复现 → repeated + 拉黑 + 写反思；到期无复现 → verified；无法判定 → unverifiable。
- d 升级路径：needs-more-evidence 积压 ≥3 时，巡检写 `needs-more-evidence-backlog` 请求，不再静默堆积。
- 测试 52/52 通过；安装副本 57 个必需文件 0 不一致；真实数据 `inspect.mjs` 跑通（候选 1、repaired 0、请求 1）；机检 ok、blocking 0。
- 待重启：宿主仍是 `0cc36b4581e2`，磁盘已是 `4c3e06a183c6`，重启后自动衔接与习惯注入才在进程内生效。
- 判据口径（用户 2026-12-30 再次强调）：系统 = DSH + 插件 + 助手自身；边界是「用户零干涉」，不是「助手零主动」。助手读简报、登记假设、按准入修代码属系统内执行，不计为依赖人。

## 2026-12-30 21:56 热重载实测（推翻「必须重启」）

- 做法：`plugin_manager set_plugin` 对 `include:self-iteration` 做 `enabled=false` → `true`。
- 证据：宿主进程 pid 未变（30076），`watchdog.jsonl` 在 13:56:12 新增 boot 行（apply 重跑）；`DATA_DIR/apply-marker.json` 写出只有新代码才有的 `version: reload-probe-1` 与 `fingerprint: f3d827975cda`（等于磁盘 `coreFingerprint()`）；注入里「宿主未加载最新代码」提示消失。
- 结论：插件代码可热重载，改代码后同步安装副本 + 关开插件即可，不中断会话；重启只在 reload 失败或改 DSH 自身代码时需要。
- 影响：运行时域的「代码不匹配」修复不再等于重启，可并入自动修复链（巡检发现 mismatch → 写 reload 请求 → 系统内执行关开并校验 marker）。
