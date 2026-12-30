// dsh-self-iteration-core：判据引擎的公开入口
// 只做具名转发，避免 export * 造成的同名歧义。
export { allCriteria, compileSpec, TEMPLATES } from './lib/criteria-dsl.mjs'
export { auditAnchors, verifyCandidate, registerCandidate, rollbackEntry } from './lib/anchor-gate.mjs'
export { checkRegistryMeta } from './lib/registry-meta.mjs'
export { LIMITS, LIMIT_KIND } from './lib/domains/hub/hub-limits.mjs'
export { PATTERNS, runProbes } from './lib/failure-pattern-probes.mjs'
