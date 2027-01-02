# dsh-self-iteration

DeepSeek Harness 的自迭代运行时（v4.2 + G7）：把「发现 → 诊断 → 实验 → 修复 → 验证 → 学习」接成一套可安装、可回滚、可审计的插件。包版本与内部阶段代号的区别见 `VERSIONING.md`（当前对外版本 0.4.5）。

## 它做什么

- **感知**：六域探针（runtime/config/memory/plugins/behavior/external）+ 轮级信号 + 轨迹（工具序列/耗时/重试）+ 轨迹分布偏离检测（不依赖手写清单）。
- **诊断**：每个候选至少两条竞争假设，带可执行复现（`diagnose.mjs --repro`，exit 0 = 问题仍在）；规则类问题用同语料双跑实验（`experiment.mjs`）证实。
- **修复**：数据类白名单自动修（备份→应用→验证→失败回滚）；代码类走影子副本 `node --check`+检查+快照，写生产后热重载。
- **验证**：5 轮观察窗口（复现即拉黑）、前瞻登记评估（内容哈希锁定、未来 20 轮结算）、回归集/隐藏集不退化。
- **安全**：全量快照与一键回滚、崩溃自愈（boot/clean + pending-restart）、同类修复停机线、`apply-marker` 版本真值。
- **学习**：只有明确的否定/禁止指令才沉淀为条件习惯（验证用例直接复用原文），命中场景才注入；追问、抱怨、讨论句不再自动升级为长期习惯。
- **统计偏离只观察**：轨迹/场景基线偏离写入巡检报告（`anomalies`/`taskAnomalies`），不直接生成强制待办；需先有诊断与根因才入队。
- **修改裁定（adj-v1）**：见 `docs/adjudication-adj-v1.md`。习惯须是明确指令并有持久性措辞或二次复现才激活（否则只存 candidate 不注入）；自动抽取的偏好只作候选；代码补丁/规则候选的准入裁定写入 `adjudications.jsonl`。
- **自修（G7）**：每轮收尾检测用户凭据（`~/.ssh`、`~/.oci`）与资源基线（会话里用过的路径消失即报）；事故自动转成类别候选并进入执行队列；系统定义常驻注入。

## 它不做什么

- 外部事实只读监控：配置了 `external-targets.json` 才抓取，变更只提醒，不改任何东西。
- 不自动改 `base system prompt` 与判据门限单源（改坏会失去判断基准），其余自身代码可自动改（影子+检查+回滚+热重载）。
- 不承诺「一次改完就永远正确」——目标是「自己发现、自己修、自己验证、坏了能回滚」。

## 安装

```bash
# 从 npm（发布后）
plugin_manager install_bundle  dsh-self-iteration@0.4.5

# 或从本地 tarball
npm pack
plugin_manager install_bundle  ./dsh-self-iteration-0.4.5.tgz
```

安装后在 profile patch 里会出现 `id: self-iteration`，可用 `list_plugins` 确认。

## 配置

`cordis.patch.yml` 提供默认行；需要覆盖时在 profile patch 里按 id 整表改写。常用项：

| 项 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `~/.dsh/data/dsh-self-iteration` | 锚集、注册表、台账、迁移记录 |
| `injectOpenItems` | `true` | 有未闭环纠错时是否在下一轮注入提醒 |
| `runOnTurnEnd` | `true` | 是否在每轮结束自动跑收尾检查 |

## 数据与隐私

- **只读本机会话日志与本机台账，不外传用户数据**；包内不含用户数据。除只读的 GitHub CI 状态查询与配置后的外部事实监控外，不发起网络请求。
- 台账里的摘要会截断；路径以 `~/.dsh` 抽象表达，不写死本机绝对路径。
- 运行期状态全部落在 `dataDir`，可直接删除重置。

## 架构

```
packages/core    判据 DSL / 锚集门 / 注册表 / 探测器 / 台账模型（私有包）
packages/host    Cordis 插件行：session/event、tools/pre-execute、工具与注入
packages/probes  运行时探针（后续版本）
tools/           构建与仓库不变量检查（不进运行路径）
test/            节点测试；fixtures 内放脱敏会话样例，CI 可独立跑
```

## 开发

```bash
npm test                    # 节点测试（含契约与幂等）
npm run check:invariants    # 仓库不变量（薄包装纯 export、不写死本机路径等）
npm run pack:all            # 打包 bundle（= npm pack，产出 dsh-self-iteration-<version>.tgz）
```

## 状态

- 0.1.0：只做「判定 + 感知 + 台账」的最小闭环。
- 0.2.0（v4.1）：撤销通道（单条回滚、锚集隔离、判据失效、多源交叉）、诊断/实验式修复、观察窗口、前瞻登记评估落盘。
- 0.3.0（v4.2 + G7）：执行队列与自动生效、宿主指纹口径、自身自修（凭据/资源基线/事故→候选/系统定义常驻注入）、测试隔离护栏。版本规则见 `VERSIONING.md`。
- 0.4.0（2027-01-02）：注入读数统一到真实装填口径（`realInjection`）、注入条数门限改为软上限 160、记忆层重复对单独计数、写入侧校验拒绝不再计为插件缺陷、认领链路无论结果都留痕。
- 0.4.1（2027-01-02）：系统定义段新增【全权边界】，约束类规则由插件常驻注入，不再寄存于记忆条目（记忆治理静音后不会消失）。
- 0.4.2（2027-01-02）：`closeout` 常驻注入自检加内容断言——注入里必须同时出现【系统定义】【助手自身】【全权边界】三段，整段被删改写即报错。
- 0.4.3（2027-01-02）：跨插件门限一致性测试（本插件 `domains/hub/hub-limits.mjs` 与记忆中枢 `hub-health-limits.js` 的 `injectedCount` / `indexBytes` / `highSimilar` 对拍）+ 新增记忆中枢侧硬编码扫描；修复工作区 `tools/hub-baseline-check.mjs`、`tools/growth-budget-check.mjs` 的陈旧转发壳（原来指向已删除文件，执行即 `ERR_MODULE_NOT_FOUND`）。测试基线 151/151。
- 0.4.4（2027-01-02）：把「第三副本」也纳入对拍（记忆中枢 auto-sink 必须取 `LIMITS.injectedCount`、废弃 130）；待办注入标注入年龄并要求执行前复跑核实，消除「复跑已绿、注入仍报旧红」；文档数字刷新到 152/152。
- 0.4.5（2027-01-02）：`injectedCount` 分类由 `absolute` 改 `soft`——软上限不再参与零余量判据（139/160 曾被误报为永久零余量）；`registry-meta` 的合法分类集合加 `soft`。

## 许可

MIT。派生自本机既有实现的部分在 `THIRD-PARTY-NOTICES.md` 标注来源。
