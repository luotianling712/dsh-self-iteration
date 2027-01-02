// 跨插件门限一致性：同一个门限在两处各存一份（自迭代判据 + 记忆中枢被检产品自带），
// 任何一侧单独改动都会造成「一边判红一边判绿」。这里在测试期对拍，漂移即失败。
// 记忆中枢仓库不存在时（CI/干净检出）静默跳过，不把缺席当失败。
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const HUB = resolve(REPO, '..', 'dsh-memory-hub', 'packages', 'core', 'lib', 'hub-health-limits.js')
const LIMITS = join(REPO, 'packages', 'core', 'lib', 'domains', 'hub', 'hub-limits.mjs')

function grab(src, key) {
	const m = src.match(new RegExp(`['"]?${key}['"]?\\s*:\\s*(\\d+)`))
	return m ? Number(m[1]) : null
}

test('跨插件门限一致：injectedCount / indexBytes / highSimilar', () => {
	if (!existsSync(HUB)) {
		console.log('skip：记忆中枢仓库不在同一父目录，跳过跨插件对拍')
		return
	}
	const mine = readFileSync(LIMITS, 'utf8')
	const theirs = readFileSync(HUB, 'utf8')
	const keys = ['injectedCount', 'indexBytes', 'highSimilar']
	for (const k of keys) {
		const a = grab(mine, k)
		const b = grab(theirs, k)
		if (a === null || b === null) continue
		assert.equal(a, b, `门限 ${k} 漂移：自迭代 ${a} vs 记忆中枢 ${b}（两处必须同步改）`)
	}
})
