# Changelog

版本号规则见 `VERSIONING.md`（n.n.n；主版本=重大更新，次版本=一般功能/行为改进，修订号=极小更新；低位归零、多层取最高；`package.json` / 本文件顶部 / git tag `vX.Y.Z` 三处一致）。

## 0.3.0 — 2026-12-31

### 新增：G7 自身自修

- `user-credentials.mjs`：检测 `~/.ssh`、`~/.oci` 是否可用（工作区使用证据 + 指纹）；缺失时先从 DPAPI 加密备份自愈，失败才 blocking；正常时收尾自动刷新加密备份。
- `resource-baseline.mjs`：从最近会话命令提取用过的绝对路径自建基线（self / external 分类）；self 类用过 ≥2 次且已消失即报候选。
- `incident-to-candidate.mjs`：事故台账 → 类别候选（幂等）→ 执行队列 `impl-candidate:*`；`enqueuePendingCandidates()` 为历史 proposed 候选补任务。
- `failure-pattern-probes.mjs`：新增 `credential-resource-loss` 判据（纯函数，只读传入 ctx）+ `probe-selftest` 红绿样本。
- 宿主每轮固定注入【系统定义】段（系统 = 宿主与运行时 + 自迭代插件 + 助手自身 + 外部约束）。
- 隔离护栏：`closeout.isProductionScope()`（仅规范工作区 + 默认数据目录才写候选队列）；`self-heal.canSyncInstallCopy()`（只允许规范源码仓库同步安装副本；CI 无工作区布局时认带 `.git` 的工作树，归档副本仍拒绝）；新增 `test/isolation.test.mjs` 5 例。

### v4.2 能力与修复

- 执行队列 `tasks.jsonl`：巡检/诊断的可修项自动入队，宿主注入【自迭代待办】，agent 用 `tasks.mjs running/done/failed` 领取并写回。
- 修复 CLOSEOUT 分域路径真根因（`domains/hub` 下路径解析）。
- `hostCoreFingerprint()`：宿主是否需要重载只看宿主模块图（host/index.js + 直接 import 的 core 模块）；`coreFingerprint()` 全量指纹仍用于 install-drift。
- CI `resolveRepo` 回退源码仓库；巡检间隔回退 60 分钟；`host.test` 的 `waitFor` 15s→45s（实测余量仅约 0.4s）。

### 验收

- `node --test` 117/117；`node tools/check-repo-invariants.mjs` 全过；GitHub Actions node 22/24 双 green；安装副本与源码 80 文件 0 差异；closeout `ok=true, blocking=0`。

## 0.2.0 — 2026-12-30

- 内部 v4.1 能力：文件快照/崩溃恢复、轨迹级观测、巡检简报与假设请求、竞争假设诊断（带可执行复现）、实验式修复、观察窗口、前瞻登记评估落盘、撤销通道、多源交叉、行为域/运行域探针、外部事实只读监控、习惯与偏好层、代码指纹与热重载判据。详见 `docs/self-iteration-implementation-v4.1-2026-12-30.md`。

## 0.1.0 — 2026-12-29

- 初始发布：判据 DSL（7 模板）、注册表与冻结锚集门（append-only + sha256 manifest）、探测器与注册表元规则。
- 收尾检查器：`proactive-self-check` 打包机检、`session-correction-check` 纠正台账（open 未闭环即失败）。
- 工程不变量检查器 `check-repo-invariants`：薄包装纯 export、不写死本机路径、入口一致、CI 覆盖。
- 工作区 `tools/*.mjs` 转为薄包装，实现迁入 `packages/core/lib`，保持闸门单源。
