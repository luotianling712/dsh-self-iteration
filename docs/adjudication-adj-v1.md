# 修改裁定 adj-v1（2027-01-01）

授权：用户只负责目标制定；裁定规则由助手制定、编纂与维护。本文件是运行侧口径说明，目标定义仍以 `self-iteration-goal-definition-2026-12-30.md` 为准。

## 裁定章程

| 改动类型 | 准入条件 | 结果 |
|---|---|---|
| 代码补丁 code-patch | P1 非 `severity/benchmark/criteria-dsl` 禁改目标；P2 有 checks；P3 影子语法通过；P4 全部检查通过；P5 有快照回滚点 | 全部 → approve 写入并待热重载；任一失败 → reject |
| 通用规则候选 rule | R1 有 text/when；R2 自身回测 ok；R3 不变量 ok | approve 后按触发条件注入 |
| 习惯 habit | H1 原文是明确否定/禁止指令且命中具体场景；H2 含持久性措辞（以后/每次/一律/默认…）或已有≥1次 candidate 复现 | 同时过 H1/H2 → active（30 天过期）；只过 H1 → candidate（只存不注入）；H1 不过 → rejected |
| 偏好 preference | 自动抽取（纠正/用户消息）只写 candidate 台账 | 不参与注入；人工维护的 STATIC_PREFERENCES 保持 active，不被候选覆盖降级 |

## 关键行为

- 裁定台账 `DATA_DIR/adjudications.jsonl` 为 append-only；每条含 version、kind、subject、verdict、reason、gates。
- 不设自评总分自动放行；机器可验证类别靠测试与快照，主观规则靠来源强度（持久措辞/两次复现）与过期退出。
- `node packages/core/lib/adjudication.mjs charter` 打印章程；`list` 打印最近 20 条裁定。
- `candidate` 不入 `activeHabits()` 与 `strategyText`；第二次同文复现由 `registerHabits` 升级为 active。
- 过期 active 习惯自动退出注入（不删除台账）。

## 回归

`test/adjudication.test.mjs`（3 条：纯函数门、习惯候选→复现升级/持久生效/问句拒绝、偏好自动只候选）。
