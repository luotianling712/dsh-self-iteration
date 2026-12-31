import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// v4.2 收尾节流：凭据备份 12 小时一次，不能每轮收尾都起 powershell。
const DATA = mkdtempSync(join(tmpdir(), 'si-cred-'))
process.env.DSH_SELF_ITERATION_DATA_DIR = DATA
process.env.DSH_SELF_ITERATION_WORKSPACE = process.cwd()

const U = await import('../packages/core/lib/user-credentials.mjs')

test('凭据备份：无记录时到期，记录后 12 小时内不到期', () => {
  assert.equal(U.backupDue(), true)
  U.noteBackupAt(new Date().toISOString())
  assert.equal(U.backupDue(), false)
})

test('凭据备份：超过 12 小时再次到期，且保留指纹字段', () => {
  const old = new Date(Date.now() - 13 * 3600000).toISOString()
  mkdirSync(DATA, { recursive: true })
  writeFileSync(join(DATA, 'user-credentials.json'), JSON.stringify({ ssh: true, oci: true, firstSeenAt: old, lastBackupAt: old }), 'utf8')
  assert.equal(U.backupDue(), true)
  U.noteBackupAt()
  const s = JSON.parse(readFileSync(join(DATA, 'user-credentials.json'), 'utf8'))
  assert.equal(s.ssh, true)
  assert.equal(s.oci, true)
  assert.ok(s.lastBackupAt)
})
