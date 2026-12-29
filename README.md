# dsh-self-iteration

DeepSeek Harness 的自迭代运行时：把「发现 → 判定 → 修复 → **可审计撤销**」四环接成一套可安装的插件，而不是一堆手动脚本。

## 它做什么

- **判定**：判据引擎（DSL 模板 + 注册表 + 冻结锚集）对真实树跑检查，输出 `blocking` / `advisory` 分级结果。
- **感知**：Cordis 宿主挂 `session/event`，每轮结束自动跑收尾检查；有未闭环项就在下一轮开头提醒。
- **纠错**：用户纠正会被结构化成台账（`corrections.jsonl`），每条必须指定「晚于该纠错的机制文件」才算闭环。
- **撤销**：判据/锚样本/迁移都可撤，且每次撤销留痕可回放。

## 它不做什么

- 不做外部事实自动抓取（账户计费、政策、价格）。
- 不会在需要授权的动作上替你决策（插件代码、删除合并、门限数值、对外发布）。
- 不承诺「不用人确认就改一切」——目标是「自己发现、自己提修、自己验证、自动回滚」。

## 安装

```bash
# 从 npm（发布后）
plugin_manager install_bundle  dsh-self-iteration@0.1.0

# 或从本地 tarball
npm pack
plugin_manager install_bundle  ./dsh-self-iteration-0.1.0.tgz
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

- **只读本机会话日志与本机台账，不外传任何数据**；包内不含用户数据，也没有网络请求。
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
npm run pack:all            # 打包子包与 bundle
```

## 状态

v0.1.0 只做「判定 + 感知 + 台账」的最小闭环；撤销通道（单条回滚、锚集隔离、判据失效、多源交叉）在 v0.2 落地，见仓库 issues。

## 许可

MIT。派生自本机既有实现的部分在 `THIRD-PARTY-NOTICES.md` 标注来源。
