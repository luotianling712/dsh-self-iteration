# Changelog

版本号规则见 `VERSIONING.md`（n.n.n；主版本=重大更新，次版本=一般功能/行为改进，修订号=极小更新；低位归零、多层取最高；`package.json` / 本文件顶部 / git tag `vX.Y.Z` 三处一致）。

## 0.4.5 — 2027-01-02

- 软上限口径修正：`LIMIT_KIND.injectedCount` 由 `absolute` 改为 `soft`。注入条数超出只是索引行装不进上下文、正文仍可检索，属降级不属数据错误，**不应参与「零余量」**；此前标 absolute 使 139/160（余量 13.1%）被当成永久零余量告警，收尾长期挂着一条假 advisory。
- `registry-meta.mjs`：`KIND_VALUES` 增加 `soft`，分类说明同步（新上限必须声明 absolute/soft/delta/ratio/baseline）。
- 零余量探针逻辑不变（只处理 `absolute`），因此软上限自动退出该判据，不需要在白名单里写死键名。
- 测试基线 152/152，不变量全过。

## 0.4.4 — 2027-01-02

- 门限单源补洞：跨插件对拍新增「记忆中枢第三副本扫描」——记忆中枢 `packages/core/lib/auto-sink.js` 与 `tools/auto-sink.mjs` 的阈值必须取 `LIMITS.injectedCount`，`THRESHOLD_COUNT` 不得再写数字，废弃门限 130 出现即失败（此前对拍只认两份 LIMITS，扫不到 auto-sink 的 130，等于单源声明没有执行面）。
- 待办注入防陈旧：`tasksText` 给每条待办标「N分钟/小时前入队」，并声明标题里的读数是巡检快照、执行前须复跑核实现值（实测复跑已绿、注入仍报旧红的假红）。
- 文档刷新：README 对外版本 0.4.3；状态节补 0.4.1–0.4.4；目标定义验收命令 59→151、发布门 91/91→151/151；`module-ownership.md` 同步。CHANGELOG 标题与版本规则移回文件顶部（此前被新条目挤到第 10 行）。
- 测试基线 152/152（新增跨插件第三副本扫描 1 条）。

## 0.4.3 — 2027-01-02

- 新增跨插件门限一致性测试：自迭代 domains/hub/hub-limits.mjs 与记忆中枢 hub-health-limits.js 的 injectedCount/indexBytes/highSimilar 必须相等，单侧改动即失败（记忆中枢仓库缺席时静默跳过）。
- 修正陈旧壳：工作区 	ools/hub-baseline-check.mjs 原先 import 自迭代已迁出的模块，实际 MODULE_NOT_FOUND；改为转发记忆中枢自己的 	ools/hub-baseline.mjs。

## 0.4.2 — 2027-01-02

- closeout 的常驻注入自检加内容断言：除【系统定义】【助手自身】外，还要求注入里出现【全权边界】，防止定义段被改写后规则悄悄消失（整段删除原本已能报出）。

## 0.4.1 — 2027-01-02

- 系统定义段新增【全权边界】：自迭代由助手全权负责，自身代码、门限以外的机制改动、其它插件功能修复、自身版本号与 tag/push/GitHub release、记忆与笔记的过时内容改正一律直接执行后报告；只有对外发布、个人原文件、凭据与 auth、不可逆外部动作才需确认。
- 起因：这条规则此前只作为记忆条目存在，被容量治理软静音后从注入里消失，助手随即回退成逐项请示。约束类规则改由插件自身常驻注入，不再寄存于记忆条目，因此不受记忆容量治理影响。

## 0.4.0 — 2027-01-02

### 注入读数与门限口径（行为改进）

- 新增 `realInjection()`（复刻宿主 `renderMemoryIndexDetail`：净预算 `maxBytes - 1747`、只取当前 cwd 的 project 桶、pinned 与 header 先装填、两层 60/40 配额 + 回流）与 `projectSlugFor()`；`failure-pattern-probes`、`proactive-self-check` 的 `injectedCount` / `indexBytes` 一律改真实装填口径，`liveInjection()` 只保留给多源全量交叉。
- `domains/hub/hub-limits.mjs`：`injectedCount` 由 130 调至 160，并在注释里明确它是软上限——超出只是索引行装不进上下文，条目自身仍在磁盘、`memory_search` 可检索；真正的硬门是索引字节与记忆层重复对。130 时条数门与字节门同时贴线，任何新增会同时触发两条红。
- `domains/hub/hub-metrics.mjs`：`writtenErrors` 不再把「写入被输入校验拒绝且 `written=0`」计为错误（名称未 kebab-case、超长等属校验按设计生效，无落盘副作用）。
- `packages/host/index.js`：`turn/end` 认领不再只在成功时写日志——无论是否认领到都写 `assign` 行（带认领前 `pool` 快照），异常写 `assign-error`，不再静默吞掉。
- 待办层：任务必须有 `assignee`，`pendingTasks({sessionId})` 只返回归属本会话的任务，无主池不广播；`turn/end` 用 `claimInbox` 乐观 CAS 认领，`session/disposed` 与 30 分钟超时回收。
- 分诊口径：`TIMEOUT` 归上游错误码，紧随其后的 `empty-output` 按伴生降级；写入被输入校验拒绝的条目不再计入插件缺陷。
- 文档：`docs/` 两个文件去掉 UTF-8 BOM。

### 多源交叉口径统一

- `domains/hub/hub-metrics.mjs`：`liveInjection()` 增加全量索引读数 `indexBytes` / `activeRows`，与 `memory-lint` 的 `indexBytesTotal` / `counts.memories` 同口径；`bytes` 仍是预算内注入字节，不再被用于跨源比较。
- `multi-source.mjs`：两套独立测量统一比「活跃索引条目数 + 全量 MEMORY.md 字节数」，并对实时会话并发写入做一次重采；修复索引超预算时 `live.bytes ≤ 16384` 与 `lint.indexBytes > 16384` 必然单侧分歧、被误判为自迭代自身 blocking 的问题。
- 测试新增「注入超预算但全量索引两侧一致不判分歧」回归；全量 136/136，不变量全过，closeout `ok=true, blocking=0`。

## 未发布 — 2027-01-01（审计修复：少把噪声当规则）

- `habits.mjs`：习惯提取只收明确否定/禁止指令；问句（`吗/是否/怎么/为什么` 等）与抱怨不再升级为长期习惯；隐式信号同标准；不再用裸「别」（避免命中「特别/分别」）；只在具体场景入库；同批重复去重。`habitCase` 改为直接用习惯原文当验证输入，`verifyHabits` 校验原文是指令且命中登记场景，不再用通用模板自证。
- `inspect.mjs`：全局轨迹基线与任务场景基线的统计偏离只进报告（`anomalies`/`taskAnomalies`），不再 `candidates.push` → 不再自动入强制待办。此前 slowestMs×2、retries 均已裁决为合法工作负载变化，steps 是第 4 次同形误报。
- `host/index.js`：更新隐式习惯注释；`extractHabits` 内统一把关。
- 测试：新增 4 条审计回归（v42 2 条、v41c 1 条、v41b 强化 1 条），全量 132/132。

### 修改裁定 adj-v1（2027-01-01，用户授权「目标归用户，裁定由助手制定与编纂」）

- 新增 `adjudication.mjs`：裁定章程 `ADJUDICATION_CHARTER`、纯函数 `adjudicateHabit()`、append-only 台账 `adjudications.jsonl`；`node adjudication.mjs charter|list` 可查。
- `habits.mjs`：`syncHabits/registerHabits` 不再直接激活。明确指令须含持久性措辞（以后/每次/一律…）或已有≥1次 candidate 复现（两次独立反馈）才 `active`；普通单次反馈只存 `candidate`、不进注入；非指令 `rejected`。active 习惯带 30 天 `expiresAt`，过期退出注入。
- `preferences.mjs`：`syncFromCorrections/syncFromUserText` 自动抽取只写 `candidate` 台账，不参与注入；8 条人工维护的 `STATIC_PREFERENCES` 保持 active 且不被候选覆盖降级。
- `repair.mjs`：`startPatch` 成功/失败均写裁定台账（P1–P5 门：非禁改目标、有检查、影子语法、检查通过、有快照）；`self-heal.approveCandidates()` 批准/拒绝规则候选也写裁定台账（R1–R3）。
- 新增 `test/adjudication.test.mjs` 3 条；全量 135/135，不变量全过。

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
