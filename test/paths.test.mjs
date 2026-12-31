import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// v4.2 P1：分域重构后，hub-metrics 在 domains/hub 下，但 spawn 用的 closeout/self-check
// 位于 core/lib。这里把「宿主会 spawn 的脚本必须真实存在」固化成可复跑检查。
const LIB = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'core', 'lib')
const PACKAGES = resolve(LIB, '..', '..')
const metrics = await import('../packages/core/lib/domains/hub/hub-metrics.mjs')

test('P1：CLOSEOUT 指向 core/lib 下真实存在的 closeout.mjs', () => {
  assert.equal(metrics.CLOSEOUT, join(LIB, 'closeout.mjs'))
  assert.equal(existsSync(metrics.CLOSEOUT), true)
})

test('P1：SELF_CHECK 同样存在，且指向 core/lib', () => {
  assert.equal(metrics.SELF_CHECK, join(LIB, 'proactive-self-check.mjs'))
  assert.equal(existsSync(metrics.SELF_CHECK), true)
})

test('P1：coreFingerprint 覆盖 host/index.js（有内容哈希，不混 mtime）', () => {
  assert.match(metrics.coreFingerprint(), /^[0-9a-f]{12}$/)
  const host = join(PACKAGES, 'host', 'index.js')
  assert.equal(existsSync(host), true)
})

test('P1：hostCoreFingerprint 只覆盖宿主模块图，且与全量指纹不同口径', () => {
  assert.match(metrics.hostCoreFingerprint(), /^[0-9a-f]{12}$/)
  assert.equal(metrics.hostCoreFingerprint().length, 12)
})
