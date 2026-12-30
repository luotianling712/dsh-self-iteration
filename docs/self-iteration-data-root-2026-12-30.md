# data-root 检测与镜像恢复（2026-12-30）

> 背景事故见 `logs`/笔记：清理脚本 `$home` 变量冲突删掉了 `~/.dsh`。本条改造针对用户反馈：
> 「自迭代需要我提醒才能找到原因并修复，没有达到预期目标」。

## 1. 事故暴露的两个缺口

| 缺口 | 当时的实际表现 |
|---|---|
| 只做单症状发现 | 巡检只报 `config-missing`（`cordis.patch.yml` 不存在），把「家目录整体被清空」误诊成「配置没写」；记忆=0、会话目录空这两条同时出现的强证据没有被合并。 |
| 没有可执行修复 | `config-missing` 的 `autoFixable=false`、`needsConfirm=检查 DSH profile 配置`；恢复数据要靠会话模型手工做。 |

## 2. 改造内容

### 2.1 `packages/core/lib/data-root.mjs`（新增）

- `inspectHome(home)`：现场观测 6 项事实（memory md 数、会话目录数、profilePatch、workspaces、skills、attachments）。
- `detectDataRoot({home, mirror, probes})`：四症状 `memoryEmpty / configMissing / sessionsEmpty / storagesMissing`
  - **≥3 症状 → `present=true`**：判为「数据根被整体清空或删除」，`fixable` 取决于镜像是否可用；
  - 2 症状 → `partial`：只记录、不自动修；
  - 0–1 症状 → 数据根完整（恢复后的真实家目录实测 `hits=0`，不误报）。
- 判据只取对 home 的现场 fs 观测，探针快照仅作附带证据（防止 probes 过期导致误判）。
- `restoreFromMirror({home, mirror, parts})`：**只补目标中缺失的文件，已存在的一律跳过**（新写入的记忆/当前会话不会被覆盖）；`profiles` 只搬 5 个配置文件（不搬 `node_modules`）；`attachments`（本机 350MB+）默认不搬，需显式指定；每次恢复写 manifest 到 `DATA_DIR/repair-backups/<stamp>-data-root/manifest.json`，并追加 `actions.jsonl`。
- `verifyRestored()`：三症状全部消失才算 ok。
- 镜像来源：`DSH_SELF_ITERATION_MIRROR_HOME` 环境变量，或 `DATA_DIR/home-mirror.json` 的 `{"mirror":"<备份家目录>"}`。

### 2.2 接入既有链路（改 2 个文件）

- `self-heal.mjs`：`discover()` 在 `config-missing` 之前先跑 `detectDataRoot`；命中时产出 `data-root-lost`（`autoFixable` 随镜像可用性，`fixer:'restore-home-from-mirror'`），并**抑制** `config-missing` / `memory-missing` 这两条单症状候选；`FIXERS` 新增 `restore-home-from-mirror`（apply=`restoreFromMirror`、verify=`verifyRestored().ok`），自动获得既有的备份/验证/**失败回滚**与停线（同候选最多 3 次）保护。
- `diagnose.mjs`：`gatherContext()` 增加 `dataRoot`；`PREDICATES['data-root-lost']`；`buildHypotheses` 增加两条竞争假设（整体清空 vs 单点缺失，后者在镜像不可用时才成立）→ 得到 `repro` 命令 `node packages/core/lib/diagnose.mjs --repro data-root-lost`。

## 3. 验证（2026-12-30 23:2x 实测）

| 检查 | 结果 |
|---|---|
| `npm test` | **69/69**（原 63 + 新增 `test/data-root.test.mjs` 6 条） |
| `node tools/check-repo-invariants.mjs` | **全部通过**（顺带修掉既有 I3「写死本机路径」，这也是前一轮 CI `Node tests` 失败的原因） |
| 端到端：空家目录 + 镜像 | `present=true hits=4 fixable=true`（模拟事故现场） |
| 端到端：恢复后的真实家目录 | `present=false hits=0`（无误报） |
| 恢复不覆盖 | 测试覆盖：目标已有的 `a.md` 内容保持「本轮新写入，不许覆盖」 |

## 4. 生效条件与边界

- 宿主需**重启 DSH**（插件提示：内存 `e85fcc41ef86` ≠ 磁盘 `9f977b45bbaf`）；安装副本已同步（宿主家目录与备份家目录各一份 `profiles/desktop/node_modules/dsh-self-iteration`）。
- 无镜像时仍会产出 `data-root-lost` 候选，但只给确认项（`needsConfirm` 指向配置镜像路径），不自动修。
- 恢复是「补齐缺失」而非「合并冲突」：镜像里较新、目标里已有同名文件时不覆盖；如需强制覆盖，人工决定。
- 附件默认不恢复（体积/敏感性），需要时显式 `parts: ['attachments']`。
