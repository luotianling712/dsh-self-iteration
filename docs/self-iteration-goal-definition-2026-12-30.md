# 自迭代目标定义（权威版，2026-12-30）

> 本文是自迭代项目的唯一目标口径。方案见 `docs/self-iteration-master-plan-v4.1-2026-12-30.md`，实施记录见 `docs/self-iteration-implementation-v4.1-2026-12-30.md`。
> 用户原话（出处见记忆 `self-iteration-user-definition`）：seq=3274「能主动思考检查并修复，不用每次都要我检查」；seq=5450「你也是系统的一部分…我给你最高权限」；seq=2260/2328「出错时能修改甚至改正自身，不受限于原本的错误」。

## 一、目标（一句话）

在用户零干涉的前提下，系统自己发现（含未预设类别）、自己诊断、自己修、自己验证，并持续变好；覆盖记忆、插件、DSH 配置、运行时、助手自身行为，**并包括 DSH 的其他功能与其他插件（记忆中枢的容量/质量门与索引、笔记库、技能库、会话管理、工具与模型配置）**，逐步学会用户的使用习惯。

**范围扩展（2026-12-31 用户明确）**：自迭代不只管自身，agent 的其他功能出问题（如记忆中枢容量告警、笔记索引登记缺失、skill 元数据不全）也要自动发现并修复；不能因为「属其他功能」就只记不修。合并/删除/软静音记忆、记忆中枢产品门限调整由助手全权执行（快照+留痕+可回滚），**不再需要用户确认**；仍需用户确认的只剩发布门、交接单 `auth: required` 项、用户明确声明的个人原文件（见三·一）。

**自迭代自身问题必须自修（2026-12-31 用户明确）**：自迭代功能自己的问题（检测盲区、检查项缺失、代码/副本不一致、自身状态损坏）属于系统可自足的部分，**修复不得以用户提供任何内容为前提**；需要用户补充才能修，视为该功能不合格。
外部问题（第三方凭据、他人机器、需实物才能恢复的资产）不在此列：这类缺实物无法自修没关系，用户可提供实物，但不得把它和「自身问题也要用户出手」混为一谈。

## 二、系统定义

系统 = ①DSH 宿主与运行时（进程、事件流、配置加载）②自迭代插件（`packages/core/lib/*.mjs`、`packages/host/index.js`）及其数据层 `DATA_DIR` ③**助手自身**（会话模型及其行为：读巡检简报、登记假设与检查、修代码、写记忆笔记）④外部约束（用户手维的 AGENTS.md 与全局约定）。

用户不属于系统执行面，角色是目标与方向的提供者。

## 三、对象范围：负责 / 邻近 / 不负责

「自迭代负责什么」只按三层划分，避免把交付链路和用户产物混进运行时巡检。

| 层 | 对象 | 谁负责 | 记录落在哪 |
|---|---|---|---|
| **核心（运行时自迭代）** | DSH 运行时与配置、自迭代插件自身、记忆与偏好习惯、助手行为、外部事实（配置后）；**含自迭代自身缺陷**（检测盲区、检查项未注册、源码与安装副本不一致、自身台账/状态文件损坏/丢失、自身修复动作失效）；**含 DSH 其他功能与其他插件**（记忆中枢容量/质量门与索引、笔记库登记、技能库元数据、会话管理、工具与模型配置） | 巡检/诊断/修复常驻链路；其他功能的「无损项」（lint、description、元数据、索引登记）由 agent 按执行队列自动修；合并/删除/软静音/记忆中枢产品门限由**助手全权**（快照+留痕+可回滚），不设确认闸门 | `DATA_DIR` 各 jsonl + `checks.jsonl` + `tasks.jsonl` |
| **邻近层（交付与维护）** | 插件发布链路（CI、包元数据、GitHub 推送）、工作区工具、方案与文档 | 收尾（`closeout`）与发布流程 | 交付记录、笔记、提交说明；不进运行时告警 |
| **不负责** | 用户交付物（论文、翻译、代码项目）、第三方系统与账号凭据、他人机器；**以及需实物才能恢复的资产**（如已被删除且无备份的 SSH/OCI 私钥——目标态是「系统自报并给出可执行恢复路径」，实际恢复由用户提供实物） | 用户自己或对应流程 | 不写入自迭代台账 |

**自身问题 vs 外部问题的判据（2026-12-31）**：修复所需的全部输入是否已在系统内（源码、台账、备份、镜像、配置）。在 → 属核心层，必须自动修；不在且只能由用户提供 → 属外部，系统负责发现+自报+给出恢复路径，不承诺自修。

### 三·一 判定顺序与冲突消解（2026-12-31 用户确认）

「覆盖其他功能」与「自身/外部分类」不冲突，但必须按顺序判定，不能拿二维分类把其他功能漏掉：

1. **域排除**：用户交付物（论文、翻译、代码项目）、第三方系统、他人机器 → 不负责层，即使输入在系统内也不动。
2. **实物依赖**：修复需要用户提供实物（第三方凭据、设备、账号、未备份的资产）→ 外部问题：发现、自报、给出恢复路径，不承诺自修。
3. **系统内（自身 + DSH 其他功能）**：修复输入在系统内（源码、台账、数据库、配置、备份、镜像）→ **必须自修，由助手全权负责**，不设「需用户确认」闸门。

「其他功能」的安全阀不是「等确认」，而是**可回滚 + 留痕 + 回归检查**：
- 批量合并/软静音/删除记忆前先快照（`snapshots`/版本历史），单次改动有上限，异常自动回滚；
- 每次改动附依据（证据、影响面、复跑检查），写入台账；
- **产品门限可调**（记忆中枢 `hub-limits`、注入预算等），但必须记录依据与前后对照；
- **自评基准不自动改**：自迭代自身的判据门限单源（`severity`/`benchmark`/`criteria-dsl`）改动等于放水，只能提案待复核，不自动生效。

**用户零干涉的边界（2026-12-31 用户确认）**：不要求系统在无人对话时也能跑模型；只要用户不需要主动提醒——巡检/队列在宿主内照跑，代码类修复在用户下一次正常对话时自动执行，即算满足。

**当轮修完的默认（2026-12-31）**：能当轮做完的必须当轮做完——输入在系统内、改动确定性或可判断、可逆、影响当下使用，任一满足即不留到下一轮。仅三类可延后：需时间验证（观察窗口/≥20 轮评估）、需用户提供实物、单轮上下文装不下（须给出量化理由并当轮先开第一批）。留后续必须进 `tasks.jsonl` 并写触发点，不得变成「待确认」。

判定三问（辅助口径，与三·一顺序冲突时以顺序为准）：①是否在日常使用中遇到？②是否影响 DSH/记忆/插件/助手行为？③是否在授权内可自动修？三问皆「是」→核心；属交付链路但非使用场景→邻近层只记录、不承诺常驻发现；涉及用户产物或第三方→不负责。

CI 失败属**邻近层**：由 `ci-watch.mjs` 记录（`ci-status.json`），候选标 `kind: delivery`，不冒充运行时故障；修复走发布流程（读 annotation → 改 → 推送 → 等绿），完成后写交付记录。

## 四、判据

目标是「**用户零干涉**」下系统自迭代，不是「助手零主动」。助手主动执行属系统内行为，不计为依赖人；不得以「需要用户保管锚集 / 需要用户审批代码」为前提。

### G1–G6（可判定口径）

| 判据 | 含义 | 可判定化 |
|---|---|---|
| G1 发现 | 不用提醒发现问题 | 巡检/实验/纠正三路；先预设类别用「可观测范围内新类别」，每月新增并被复检 |
| G2 诊断 | 根因可验证 | 竞争假设 + 最小复现 + 实验式差分（`experiment.mjs`） |
| G3 修复 | 授权内自动、可回滚 | 白名单可用 `repairOne` 自动修；代码走影子验证+检查+回滚点；配置/依赖先进沙箱 |
| G4 验证 | 修后回归 | 观察窗口（N 轮同 id 不复现）+ 回归集 + 隐藏集 + 前瞻登记评估 |
| G5 学习 | 沉淀规则与习惯 | 实验证据改规则；习惯提取并真注入（`strategyText` 的【习惯】段） |
| G6 覆盖 | 六域 | 记忆/插件/配置/运行时/行为/外部事实各有探针 |
| **G7 自身自修** | 自身问题不依赖用户提供内容 | 修复所需输入全部在系统内（源码/台账/备份/镜像/配置）即必须自动修；缺实物类只报+给可执行恢复路径；每例留 `actions.jsonl` 证据 |

### 三条「基本达成」判据（同时满足）

1. 至少一次**清单外**问题走完「发现→诊断→自动修→验证」，且修后有可复跑检查；
2. 前瞻登记评估在真实 ≥20 轮后结算为 met；
3. 六域中至少三域各发生过一次自动发现或自动修复。

### 2026-12-31 追加（G7 落地要求）

- **自身问题的修复输入必须闭环**：检测项写的对象，其恢复来源（镜像/备份/安装副本/源码）必须同时存在，否则该检查等于「只能报不能修」。
- **发现不得只靠预设清单**：除穷举检查项外，必须有从实际使用痕迹自建的基线（已落地 `resource-baseline.mjs`：从会话命令提取用过的路径，`self` 类消失即候选）。
- **「缺实物」必须与「自身可修」分开记账**：前者报 blocking + 给恢复路径（如 OCI Console Connection），后者必须进自动修白名单，不得都停在「等你处理」。

### 不可验收项的可判定化

- 「全部使用习惯」→ 高频习惯 + 可查询习惯库（覆盖率）。
- 「任意未预设类别」→ 可观测范围内的新类别（每月新增并被复检）。
- 「完全不用人」→ 执行面不需要用户介入（用户作为目标提供者不计）。

## 五、结构性残余（不阻碍基本达成，但永久存在）

开放发现受观测面限制；自评自只能靠前瞻评估与回填收敛；DSH 自身代码改动需重启（插件代码可热重载）；成本与响应性二选一。

## 六、当前进度快照（2026-12-31 01:55 实测）

| 项 | 数据 |
|---|---|
| 测试 | 96/96（`npm test`，含 CI-like 空 home 环境） |
| 机检 | ok、blocking 0、pass 33、advisory 5（全属 memory-hub） |
| 判据 1 | 已达成（R7 误触发：实验 → 假设 → 修 → 检查 → 回测/隐藏/实验验证） |
| 判据 2 | **已达成**：`eval-83a5d9a39a` 29 轮真实样本结算 met（toolFailureRate 0.025 ≤ 0.05、followUpRate 0 ≤ 0.1）；2026-12-31 修好「结算不落盘」（此前周复核 criteria2 恒为 met=0） |
| 判据 3 | 数据域已自动修（preferences-missing）；策略域已闭环；运行时域热重载链路已通 |
| 观察窗口 | 4 条完成结算（`install-drift` verified；3 条 `signals-state-dirty` unverifiable） |
| 收尾口径 | `closeout.jsonl` 记 `outcome`（`ok`/`failed`/`interrupted`/`parse-error`）；打断记 `interrupted` 不冒充机检失败。根因（2026-12-31 实测）：宿主 `process.execPath` 是 Electron 可执行文件，`ELECTRON_RUN_AS_NODE` 只在 DSH 工具子进程环境里出现，宿主 `spawn` 起来的是 GUI 实例（stdout 空/exit 1）——已改为所有子进程显式 `env: { ELECTRON_RUN_AS_NODE:'1' }`，不靠继承；非 ok 记录留 `closeout-error.log`（stdout/stderr 尾部） |
| 邻近层 | CI 两 job success（`3e6ac8f`），`ci-status.json` 已更新；`6872f3f`（评估落盘修复）推送后待 CI |
| 宿主加载 | `apply-marker.loaded` 与磁盘 `coreFingerprint()` 一致（重启后核验） |
| GitHub | `origin/master` 同步，`origin/master..HEAD` 为 0 |

三条「基本达成」判据（1/2/3）当前全部满足；周复核 `weekly-review.json` 记为 `criteria1.met`、`criteria2.met=1`、`criteria3.met`。

### 2026-12-31 02:45 v4.2 补丁（用户零干涉口径）

| 项 | 状态 |
|---|---|
| 执行队列 | `tasks.jsonl` + `tasks.mjs`；巡检/诊断的可修项入队，`turn/end` 注入【自迭代待办】给 agent，下一轮自动消费并写回；幂等、停机线 24h/3 次 |
| 自动生效 | 指纹不一致自动入队重载；插件代码热重载实测可用（同 pid 往返），文案不再要求用户重启 |
| 收尾真根因 | `hub-metrics` 在 `domains/hub` 却用 `join(HERE,'closeout.mjs')` → `MODULE_NOT_FOUND`；改到 `LIBROOT` 后 `closeout --json` 实跑 `ok=true blocking 0 pass 33` |
| 发现面 | 巡检默认 60 分钟（v4.2 试过 10 分钟，2026-12-31 已回退，`inspectIntervalMs` 可覆盖）；`detectTaskAnomalies` 按任务类型场景基线（minHistory 15、mad=0 不判）；`closeout-interrupted` 只算上次修复之后的记录 |
| 宿主指纹 | `hostCoreFingerprint`：只哈希宿主模块图（host/index.js + 宿主直接 import 的 core 模块），子进程模块改动不再误报「未加载」；`apply-marker.loaded` 与它比较 |
| CI 观察 | `ci-watch` 从安装副本取不到 origin（`no-repo`）已修：`resolveRepo` 回退源码仓库；推送后实测 `skipped:false`、sha `b4df67f`、两 job 绿 |
| 学习入口 | habits 接受隐式文本（重复要求/追问/换话题），只收具体场景 |
| 测试 | 110/110（tasks 6 + v42 3 + paths 3） |

### 2026-12-31 14:30 G7 落地补丁（自身可修）

| 项 | 状态 |
|---|---|
| 用户凭据检测 | `user-credentials.mjs`：`sshUsable`（要有 `id_*` 或 `config`）/`ociUsable`（config + key_file 都在）；两层判据 = DATA_DIR 指纹 + **工作区使用证据**（指纹会随 `~/.dsh` 一起被清空，故以工作区证据为主）；接入 `closeout`，缺失先自愈、失败才 blocking |
| 凭据备份闭环 | `tools/credentials-backup.ps1`（DPAPI `CurrentUser`，落 `F:\dsh-vault-backup\credentials\`）；**凭据正常时收尾自动刷新备份**——能自愈的前提是「有来源」 |
| 泛化发现 | `resource-baseline.mjs`：从会话命令提取用过的绝对路径自建基线 → `self` 类用过 ≥2 次且已消失即候选；接入 `self-heal.discover` + `closeout` 每次刷新；默认不报 `external`（远程机路径本地本就不存在） |
| 目标口径 | `G7 自身自修` 已写入本文件第一、三、四节 |
| 实测 | 四个改动文件 `node --check` 全过；扫 2 个会话提取 381 条路径、`minCount=3` 误报 0；`closeout --json` 实跑含 `resourceBaseline {scanned:2, paths:381}` |

详见 `docs/self-iteration-implementation-v4.2-2026-12-31.md`。仍缺：无人对话时的代码类执行者（等下一会话轮）、DSH 自身代码需重启、自评自盲区、`resource-vanished` 目前只报不修（workspace 内缺统一备份来源）。

### 2026-12-31 18:10 G7 补丁的隔离与验收修补（实测发现后）

| 项 | 处理 | 证据 |
|---|---|---|
| I3 硬编码 | `resource-baseline.mjs` 的 `seedRoots()` 去掉写死的 home/workspace 路径，改用 `DSH_HOME`（连同 junction 真实路径）与推算的 `WORKSPACE` | `check-repo-invariants` I3 转绿 |
| 候选队列被测试污染 | `closeout` 只在 `isProductionScope(workspace)`（规范工作区且 `DSH_SELF_ITERATION_DATA_DIR` 未重定向）时写 `logs/class-candidates.jsonl`；`proposeFromIncidents` / `enqueuePendingCandidates` 只写传入队列与 `DATA_DIR` | 全量测试前后生产队列字节数不变（3310→3310） |
| 自愈误覆盖安装副本 | `self-heal.sync-install-copy` 增加 `canSyncInstallCopy()`：只接受规范源码仓库（`WORKSPACE/projects/dsh-self-iteration` 或 `DSH_SELF_ITERATION_SOURCE_REPO`；CI 无工作区布局时只认带 `.git` 且包名为 `dsh-self-iteration` 的仓库工作树）；临时导出副本/测试一律拒绝 | 在临时 HEAD 导出里跑 host 测试，自愈台账记录 `install-drift … 不同 73` 并 `sync-install-copy`。修补后 `canSyncInstallCopy(临时副本)=false` |
| 测试余量 | `host.test.mjs` 的 `waitFor` 上限 15s → 45s；判据未放宽 | 收尾单跑 14.4–15.0s，全量并行时 15s 仅余约 0.4s（5 次里 3 次超时） |
| 清理 | 备份后删除生产候选队列里的测试伪候选 `class-20261231-004`（来自临时目录 `si-data-root-*` 的 `data-root-lost` 事故） | 队列恢复 3 条（1 rejected / 2 adopted） |

验收：`node --test` 117/117（新增 `test/isolation.test.mjs` 5 例）；`check-repo-invariants` 全过；安装副本与源码 80 个文件 0 差异，`hostCoreFingerprint=9bfca4238387`，热重载后 `apply-marker.loaded=9bfca4238387`；`closeout --json` 实跑 `ok=true`、`proactiveExit=0`、`blocking=0`、`recallStrong=0`。

CI 首轮（e37d05a）暴露 `canSyncInstallCopy` 在无工作区布局的 Linux runner 上把真实仓库误判为非规范仓库；已改为无工作区布局时认「带 `.git` 且包名为 `dsh-self-iteration`」的工作树，归档副本仍拒绝，并在 `isolation.test.mjs` 补该形态用例。修复提交 `3c2f066` 的 CI 两 job（node 22/24）均 success、invariants 全过。

## 七、验收命令

```powershell
npm test                                   # 59 条
node packages/core/lib/closeout.mjs --json --workspace <工作区目录>
node packages/core/lib/inspect.mjs          # 巡检：候选/诊断/自动修/热重载请求
node packages/core/lib/diagnose.mjs --all   # 竞争假设 + 可执行复现
node packages/core/lib/experiment.mjs --disable R7 --limit 120
node packages/core/lib/evaluate.mjs due
node packages/core/lib/observe.mjs
node packages/core/lib/external.mjs
```

## 八、待明确的定义（附暂定默认，2026-12-31）

以下项原只有实现、没有成文口径。除第 4 项（成本预算，已定为不引入模型调用、预算 0）与第 12 项（外部输入，待用户提供 URL）外，其余已由助手按最优解定稿（2026-12-31），可直接执行。

### P0 影响正确性

1. **权限边界清单**：可自动改 = `DATA_DIR` 各 jsonl 与 `backups/`、插件自身代码（影子+检查+回滚+热重载）、白名单数据修复；合并/删除/软静音记忆、记忆中枢产品门限调整由助手全权（快照+留痕+可回滚）。需确认 = 发布门、交接单 `auth: required` 项、用户明确声明的个人原文件（含用户手维的 `AGENTS.md` 与 base system prompt）。永不自动改 = 判据门限单源（`severity.mjs` 分级、`benchmark.mjs` 的 HIDDEN 常量、`criteria-dsl.mjs` 门限）。（已定，2026-12-31；与本文第一节、三·一一致）
2. **撤销通道**：修复撤销 = `snapshots.restore(id)`；候选撤销 = 从 `repair-blacklist.json` 移除并留痕；规则撤销 = 改 `rule-candidates.jsonl` 的 `status`。（已定，2026-12-31）
3. **失败重试与黑名单解除**：失败回滚后不自动重试；黑名单解除条件 = 用户纠正或诊断出新根因（先写 `reflections.jsonl`）；停机线 = 同 id 24 小时内最多 3 次。（已定，2026-12-31）
4. **成本预算**：巡检 60 分钟、CI 60 分钟、外部事实 6 小时、评估与观察按 5 轮节流。**结论（2026-12-31）：不引入额外模型调用，预算为 0**；未来若引入模型参与假设生成，需用户给定每日上限。

### P1 影响可维护

5. **severity 定级**：blocking = 影响可用性或数据完整性（数据根丢失、插件全挂）；high = 功能退化（副本漂移、CI 红）；medium = 观测异常；low = 记录过期；advisory = 归属其他功能。（已定，2026-12-31）
6. **时间阈值依据**：15 分钟（收尾新鲜度）、24 小时（画像/效果过期）、5 轮（观察窗口）、20 轮（前瞻评估）、60 分钟（巡检）均为经验值；调整须同时改本文档与测试。（已定，2026-12-31）
7. **数据保留与隐私**：jsonl 台账长期保留（体积小）；诊断证据只存摘要（≤200 字/条）；外部事实只存 hash 与字节数，不存正文；`backups/` 保留最近 20 份。（已定，2026-12-31）
8. **术语表**：候选 candidate、检查 check、观察窗口 observation、黑名单 blacklist、前瞻登记评估 evaluation、停机线 stopline、邻近层 delivery。（暂定，随代码注释同步）
9. **发布语义**：版本语义化；发布门 = 测试 91/91 + 不变量全过 + CI 两 job 绿 + 机检 ok；回滚 = 恢复旧 tgz 或还原安装副本快照。（已定，2026-12-31）

### P2 影响体验

10. **交互契约**：只在「需要重启 / 破坏性操作 / 需要用户提供输入」时告知；其余只报完成结果，不逐步汇报。
11. **暂停语义**：用户说停 = 关巡检与 CI 定时（`inspect:false`、`ciWatch:false`），已登记待办保留；恢复即重开。
12. **外部输入清单**：外部事实监控对象（URL 列表）；成本预算上限（若采用模型参与假设生成）。
13. **周复核**：三条达成判据由收尾流程每周核对一次，数据来自 closeout 与 `evaluations.jsonl`。

### 补充（2026-12-31，同属待明确）

14. **并发与单实例**：多个会话或多个宿主可能同时跑巡检并写同一 `DATA_DIR`。暂定：巡检以 `inspect.lock` 串行化，写文件一律「临时文件 + rename」，冲突时后到者跳过本轮。
15. **退役与退场条件**：插件何时停止自迭代。暂定：连续 4 周无新候选且无修复，或 CI 连续 2 次红未修 → 降级为只记录、不再自动改。
16. **审计查询入口**：`diagnostics.jsonl` / `actions.jsonl` / `observations.jsonl` / `evaluations.jsonl` 为四本台账，查「某次改动为什么发生」先看 `cause-log.jsonl` 与 `reflections.jsonl`；暂定以此为准，不另建 UI。
