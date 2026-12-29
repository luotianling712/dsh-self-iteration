# Changelog

## 0.1.0

- 初始发布：判据 DSL（7 模板）、注册表与冻结锚集门（append-only + sha256 manifest）、探测器与注册表元规则。
- 收尾检查器：`proactive-self-check` 打包机检、`session-correction-check` 纠正台账（open 未闭环即失败）。
- 工程不变量检查器 `check-repo-invariants`：薄包装纯 export、不写死本机路径、入口一致、CI 覆盖。
- 工作区 `tools/*.mjs` 转为薄包装，实现迁入 `packages/core/lib`，保持闸门单源。
