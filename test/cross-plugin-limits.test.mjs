// 跨插件门限一致性：同一个门限在两处各存一份（自迭代判据 + 记忆中枢被检产品自带），
// 任何一侧单独改动都会造成「一边判红一边判绿」。这里在测试期对拍，漂移即失败。
// 记忆中枢仓库不存在时（CI/干净检出）静默跳过，不把缺席当失败。
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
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

// 2027-01-02 追加：只对拍两份 LIMITS 挡不住「第三个副本」。
// 实证：记忆中枢 auto-sink 两处曾硬编码 130，130→160 后未同步，而本对拍扫不到，
// 于是「门限单源」声明成立、事实不成立。
test('记忆中枢仓库内没有第三份门限副本（auto-sink 等）', () => {
	if (!existsSync(HUB)) {
		console.log('skip：记忆中枢仓库不在同一父目录，跳过第三副本扫描')
		return
	}
	const hubRoot = resolve(REPO, '..', 'dsh-memory-hub')
	const mustRef = [
		join(hubRoot, 'packages', 'core', 'lib', 'auto-sink.js'),
		join(hubRoot, 'tools', 'auto-sink.mjs'),
	]
	for (const f of mustRef) {
		assert.ok(existsSync(f), `记忆中枢缺少 ${f}（路径迁移需同步本测试）`)
		assert.match(readFileSync(f, 'utf8'), /LIMITS\.injectedCount/, `${f} 的阈值必须取 LIMITS.injectedCount`)
	}
	const dirs = [join(hubRoot, 'packages', 'core', 'lib'), join(hubRoot, 'tools')]
	const bad = []
	for (const d of dirs) {
		for (const ent of readdirSync(d, { withFileTypes: true })) {
			if (!ent.isFile() || !/\.(js|mjs)$/.test(ent.name)) continue
			if (ent.name === 'hub-health-limits.js') continue
			const code = readFileSync(join(d, ent.name), 'utf8')
				.replace(/\/\*[\s\S]*?\*\//g, '')
				.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n')
			if (/THRESHOLD_COUNT\s*=\s*\d+/.test(code)) bad.push(`${ent.name}(阈值硬编码)`)
			if (/\b130\b/.test(code)) bad.push(`${ent.name}(废弃门限130)`)
		}
	}
	assert.deepEqual(bad, [], `记忆中枢仍有门限硬编码：${bad.join(', ')}`)
})
