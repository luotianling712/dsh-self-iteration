import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 2027-01-02 待办层：任务有归属，会话只认领属于自己的那条，处理完移出。
// 结构：无主池（assignee=null）不广播 → 会话在轮结束时 claimInbox 移入自己的层 → 完成后 done 移出。
const DATA = mkdtempSync(join(tmpdir(), 'si-layer-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()
delete process.env.DSH_SELF_ITERATION_ASSIGNEE

const T = await import('../packages/core/lib/tasks.mjs')

const A = 'session-a'
const B = 'session-b'
const file = () => join(DATA, 'tasks.jsonl')
const patchRows = (fn) => {
  const f = file()
  const lines = readFileSync(f, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  writeFileSync(f, lines.map((l) => { try { return JSON.stringify(fn(JSON.parse(l)) ?? JSON.parse(l)) } catch { return l } }).join('\n') + '\n', 'utf8')
}

test('无主任务不广播给任何会话（结构性隔离，不靠可见性+抢占补救）', () => {
  T.enqueue({ id: 'pool-1', kind: 'runtime', severity: 'high', title: '无主任务', action: 'reload' })
  assert.equal(T.pendingTasks({ limit: 100, sessionId: A }).some((t) => t.id === 'pool-1'), false)
  assert.equal(T.pendingTasks({ limit: 100, sessionId: B }).some((t) => t.id === 'pool-1'), false)
  assert.equal(T.tasksText({ sessionId: A }).includes('pool-1'), false)
  // 巡检/CLI 视角（不带 sessionId）仍看全量
  assert.ok(T.pendingTasks({ limit: 100 }).some((t) => t.id === 'pool-1'))
})

test('会话自己认领：claimInbox 把无主任务移入本会话层', () => {
  const claimed = T.claimInbox({ sessionId: A, pid: process.pid, limit: 1 })
  assert.ok(claimed.includes('pool-1'))
  const row = T.latestTasks().find((t) => t.id === 'pool-1')
  assert.equal(row.assignee, A)
  assert.ok(T.pendingTasks({ limit: 100, sessionId: A }).some((t) => t.id === 'pool-1'))
  assert.equal(T.pendingTasks({ limit: 100, sessionId: B }).some((t) => t.id === 'pool-1'), false)
})

test('并发认领同一条无主任务：只有一个会话拿到（乐观 CAS）', () => {
  T.enqueue({ id: 'pool-race', kind: 'runtime', severity: 'high', title: '认领竞争' })
  // 同一个进程内两次 claimInbox 模拟两个会话几乎同时来领
  const first = T.claimInbox({ sessionId: A, pid: process.pid, limit: 1 })
  const second = T.claimInbox({ sessionId: B, pid: process.pid, limit: 1 })
  const owner = T.latestTasks().find((t) => t.id === 'pool-race')?.assignee
  assert.ok(first.includes('pool-race') || second.includes('pool-race'))
  assert.equal(second.includes('pool-race') && first.includes('pool-race'), false, '同一条不得被两个会话都认领成功')
  assert.ok([A, B].includes(owner))
})

test('层外任务不能领取也不能写回（not-assigned-to-you）', () => {
  const owner = T.latestTasks().find((t) => t.id === 'pool-race').assignee
  const other = owner === A ? B : A
  const r = T.markRunning('pool-race', { sessionId: other, pid: process.pid })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'not-assigned-to-you')
  const w = T.markDone('pool-race', { detail: 'hijack', sessionId: other, pid: process.pid })
  assert.equal(w.ok, false)
  assert.equal(w.error, 'not-assigned-to-you')
  // 归属会话本人可领取与写回
  assert.equal(T.markRunning('pool-race', { sessionId: owner, pid: process.pid }).ok, true)
  assert.equal(T.markDone('pool-race', { detail: 'own', sessionId: owner, pid: process.pid }).ok, true)
  // 完成后从活跃层移出
  assert.equal(T.pendingTasks({ limit: 100, sessionId: owner }).some((t) => t.id === 'pool-race'), false)
})

test('会话结束：releaseSession 把名下未完成任务退回无主池', () => {
  T.enqueue({ id: 'rel-1', kind: 'runtime', severity: 'high', title: '待退', assignee: A })
  assert.ok(T.pendingTasks({ limit: 100, sessionId: A }).some((t) => t.id === 'rel-1'))
  const n = T.releaseSession(A)
  assert.ok(n >= 1)
  assert.equal(T.latestTasks().find((t) => t.id === 'rel-1').assignee, null)
  // 退回后任何会话都看不到（回到无主池），但可被重新认领
  assert.equal(T.pendingTasks({ limit: 100, sessionId: A }).some((t) => t.id === 'rel-1'), false)
  assert.ok(T.claimInbox({ sessionId: B, pid: process.pid, limit: 50 }).includes('rel-1'))
})

test('层内同一会话重复领取仍允许（attempts 递增）；跨会话由归属拦在外层', () => {
  T.enqueue({ id: 'twice', kind: 'runtime', severity: 'high', title: '层内并发', assignee: A })
  assert.equal(T.markRunning('twice', { sessionId: A, pid: process.pid }).ok, true)
  const second = T.markRunning('twice', { sessionId: A, pid: process.pid })
  assert.equal(second.ok, true)
  assert.equal(T.latestTasks().find((t) => t.id === 'twice').attempts, 2)
  // 别的会话连领都领不到（归属不是它）
  assert.equal(T.markRunning('twice', { sessionId: B, pid: process.pid }).error, 'not-assigned-to-you')
})

test('层外久无活动的归属可被回收（死会话不卡任务）', () => {
  T.enqueue({ id: 'stale-1', kind: 'runtime', severity: 'high', title: '死会话名下', assignee: 'session-dead' })
  patchRows((row) => (row.id === 'stale-1' ? { ...row, assignedAt: Date.now() - 40 * 60000 } : row))
  assert.ok(T.claimInbox({ sessionId: B, pid: process.pid, limit: 50 }).includes('stale-1'))
  assert.equal(T.latestTasks().find((t) => t.id === 'stale-1').assignee, B)
})

test('注入只列本会话层；无主池不进任何会话的注入', () => {
  T.enqueue({ id: 'inj-pool', kind: 'runtime', severity: 'high', title: '无主不进注入' })
  T.enqueue({ id: 'inj-mine', kind: 'runtime', severity: 'high', title: '我的待办', assignee: A })
  const textA = T.tasksText({ sessionId: A })
  assert.match(textA, /inj-mine/)
  assert.equal(textA.includes('inj-pool'), false)
  assert.match(textA, /先完成当前用户任务/)
  assert.equal(textA.includes('先逐条执行再继续本任务'), false)
  // 空层会话拿不到任何文本
  assert.equal(T.tasksText({ sessionId: 'session-empty' }), '')
})

test('空队列时注入为空；大队列只列 limit 条', () => {
  const d2 = mkdtempSync(join(tmpdir(), 'si-layer-big-'))
  return (async () => {
    process.env.DSH_SELF_ITERATION_DATA_DIR = d2
    const T2 = await import('../packages/core/lib/tasks.mjs?d=' + encodeURIComponent(d2))
    assert.equal(T2.tasksText({ sessionId: 'x' }), '')
    for (let i = 0; i < 20; i++) T2.enqueue({ id: 'b-' + i, kind: 'runtime', severity: 'high', title: 't' + i, assignee: 'x' })
    const listed = (T2.tasksText({ sessionId: 'x', limit: 5 }).match(/^- /gm) || []).length
    assert.equal(listed, 5)
  })()
})
