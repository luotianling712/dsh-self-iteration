# 自迭代 v4.2 实施记录（2026-12-31）

> 目标定义见 `docs/self-iteration-goal-definition-2026-12-30.md`（第六节已同步）。提交 `3cb5e07`。

## 断点（实施前实测）

1. 发现后没有执行者：巡检把可修项写成「needs-confirm 提示给人看」，17 条 host-fingerprint 没有一条被执行过。
2. 改了不生效：插件代码其实可热重载（同 pid 实测可往返），但没有一步自动去做。
3. 发现太晚：巡检 60 分钟；当轮只有数据根类能在 turn/end 判出。
4. 学习入口单一：habit 只从用户纠正学。

## 改动

| 文件 | 改动 |
|---|---|
| `packages/core/lib/tasks.mjs`（新） | 执行队列：`tasks.jsonl`；幂等（同 id 已有 open 则跳过）；停机线（24h 内同 id failed≥3 拒绝）；`markRunning/Done/Failed`；`tasksText()` 注入文本；`pruneTasks()` |
| `packages/core/lib/inspect.mjs` | 候选入队（白名单修掉的除外）；重载请求同时入队；report 加 `tasks` |
| `packages/host/index.js` | 指纹不一致时自动 `enqueueReload`；注入追加 `tasksText()`（【自迭代待办】）；巡检默认先改 10 分钟、2026-12-31 已回退 60 分钟 |
| `packages/core/lib/domains/hub/hub-metrics.mjs` | 新增 `hostCoreFingerprint`（宿主模块图口径）；`apply-marker.loaded` 与它比较，避免子进程模块改动误报 |
| `packages/core/lib/ci-watch.mjs` | `resolveRepo`：从安装副本取不到 origin 时回退源码仓库（修复 `no-repo`） |
| `packages/core/lib/domains/hub/hub-metrics.mjs` | **真根因修复**：`CLOSEOUT`/`SELF_CHECK` 原用 `join(HERE,…)`，而本模块在 `domains/hub`，路径不存在 → 宿主 spawn 得到 `MODULE_NOT_FOUND`，收尾长期被记 `interrupted/failed`；改到 `LIBROOT` |
| `packages/core/lib/self-heal.mjs` | `closeout-interrupted` 候选：只统计「最近一次同 id done 之后」的收尾记录，历史不反复记账 |
| `packages/core/lib/anomaly.mjs` | `detectTaskAnomalies`：按 signals 的 task 分组的场景基线（全局基线不再把不同任务混在一起） |
| `packages/core/lib/inspect.mjs` | 接入 `anomaly-task:<task>:<metric>` 候选 |
| `packages/core/lib/habits.mjs` | `implicitTexts`：重复要求/追问/换话题的文本可作隐式习惯来源（只收能落到具体场景的） |
| 测试 | `tasks.test.mjs`（6）、`v42.test.mjs`（3）、`paths.test.mjs`（3）；`npm test` 110/110 |

## 真实验证

- **热重载**：同一宿主 pid 14608，`loaded` 与磁盘往返一致（`931678bb99bc` → `f5bbe0518a9e` → 回滚 `931678bb99bc` → `bc66e820cf86` 等），全程未重启 DSH。
- **收尾机检**：修复后实跑 `closeout.mjs --json --workspace F:\deepseek-work` → `ok=true`、`blocking 0`、`pass 33`、`advisory 5`（全属记忆中枢）。这是收尾第一次真正执行。
- **宿主 turn/end 实证**：2026-12-31 02:46:27 `closeout.jsonl` 新增 `outcome:"ok"`、`exitCode:0`、`failed:false`、`pass 33 / blocking 0 / advisory 5`、`coreFingerprint:"bc66e820cf86"`。此前 42 条无 outcome、9 条 interrupted（stderr 均为 `Cannot find module …/domains/hub/closeout.mjs`）。这是插件第一次在真实 turn/end 上收尾成功。
- **队列闭环**：巡检生成 2 条待办（host-fingerprint / closeout-interrupted）→ 注入【自迭代待办】→ 执行重载与路径修复 → `tasks.mjs done` 写回 → 再巡检 `tasks: 0`。
- **注入**：`【自迭代待办】N 条待执行（不需要询问用户，用户零干涉）` + 执行约定；指纹修复后「宿主未加载最新代码」消失。
- **指纹口径**：热重载后 `apply-marker.loaded == fingerprint == 5b4eb06f4872`（hostCoreFingerprint），子进程模块改动不再误报；纠正 seq=2071 已 `closeEntry` 闭环（open=0）。
- **CI**：修复 `resolveRepo` 后推送 `b4df67f`，`ci-watch` 实测 `skipped:false`、sha `b4df67f`、两 job 绿。

## 验收命令

```powershell
npm test
node packages/core/lib/tasks.mjs list
node packages/core/lib/inspect.mjs
node packages/core/lib/closeout.mjs --json --workspace F:\deepseek-work
```

## 残余（不随本轮消失）

- 无人对话时没有 agent，代码类修复只能等下一次会话轮自动执行；宿主内能做的白名单修复与巡检不受影响。
- 改 DSH 自身（asar 内）代码仍必须重启整個 DSH。
- 自评自只能靠前瞻评估与回填收敛。
