# 模块归属（自迭代插件，2026-12-31 分域后）

## 为什么做分域

原来 `packages/core/lib` 是一个平铺目录，`tools/` 里的一批薄包装（memory-lint、hub-baseline-check、growth-budget-check、schedule-space…）都转发到这里——
结果「记忆中枢的容量/基线检查」和「DSH 调度形态」的实现在自迭代包里，归属却是别的功能。分域后按归属落位，公开入口保持稳定。

## 三层归属

| 层 | 路径 | 归属 | 典型模块 |
|---|---|---|---|
| 自迭代核心 | `packages/core/lib/*.mjs` | dsh-self-iteration | discover/diagnose/repair/verify 相关：`inspect`、`self-heal`、`diagnose`、`closeout`、`repair`、`revocation`、`snapshots`、`experiments`、`in`、`data-root`、`incident`、`cause-log`、`profile-integrity`、`probes`、`signals`、`trace`、`profile`、`preferences`、`strategy`、`habits`、`backtest`、`benchmark`、`effects`、`evaluate` 等 |
| 记忆中枢域 | `packages/core/lib/domains/hub/*.mjs` | dsh-memory-hub-local（消费方） | `hub-limits`、`hub-metrics`（运行时定位与只读指标）；2027-01-02 起 `memory-lint`/`hub-baseline-check`/`growth-budget-check` 实现已归记忆中枢（`hub-health.js`/`hub-baseline.js`/`hub-growth-budget.js`），自迭代只调其 `tools/*.mjs` 读结果 |
| DSH 域 | `packages/core/lib/domains/dsh/*.mjs` | 自迭代验证机制（读宿主数据，2027-01-02 更正） | `schedule-space`：生成不变量矩阵的输入空间，读宿主 `schedule.json`；**不属宿主功能实现**，移出会破坏自迭代验证能力，故保留 |

- 判断一个模块该放哪：它读写的**事实来源**属于谁。读记忆索引口径 → hub；读 schedule/宿主 schema → dsh；读自迭代自己的台账/信号 → 核心。
- 自迭代对 hub 域只做「读 + 调检查」，不拥有它的阈值（`hub-limits` 是单源，改阈值属记忆中枢决策）。

## 兼容垫片

`packages/core/lib/hub-metrics.mjs` 等 6 个旧路径保留为**转发垫片**（`export * from './domains/.../x.mjs'`），供工作区 `tools/` 与外部脚本继续引用；实现只在 `domains/` 下有一份，禁止在垫片里写逻辑。

## 检查

- `npm test`：151/151（2027-01-02 基线；分域后补了递归扫描的 install-drift 与 fingerprint）。
- `coreFingerprint` 与 `requiredFiles` 都改成**递归扫描 core/lib**（含 domains），否则移动后的模块改动不会触发「需重启」提示。
- `node tools/check-repo-invariants.mjs` 全过：I3/I6/I8 原有项，另加
  - **I9 域归属单源**：顶层旧路径只能是纯转发垫片（目标必须存在、不得写逻辑）；顶层同名实现与 `domains/` 重复即判单源破坏。
  - **I10 归属文档覆盖**：`domains/{hub,dsh}` 下每个模块名都必须出现在本文件，防新增域模块不登记。
- CI（`.github/workflows/ci.yml`）在 push/PR 上跑 Node 22/24 双版本测试 + 本检查 + `npm pack`，实测全绿。

