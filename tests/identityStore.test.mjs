// 首次身份绑定持久化存储（0600 文件、读写/清除/清洗异常内容）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createFileIdentityStore, createMemoryIdentityStore } from '../src/main/chat/identityStore.ts'

test('身份绑定存储：内存与文件后端（0600）', () => {
  const mem = createMemoryIdentityStore({ a1: { userId: 'u1', conversationId: 'main' } })
  assert.equal(mem.get('a1')?.userId, 'u1')
  mem.set('a2', { userId: 'u2', conversationId: 'side-1' })
  assert.equal(mem.get('a2')?.conversationId, 'side-1')
  mem.clear('a1')
  assert.equal(mem.get('a1'), null)

  const dir = mkdtempSync(join(tmpdir(), 'muse-identity-'))
  const file = join(dir, 'lightweight-identities.json')
  const store = createFileIdentityStore(file)
  assert.equal(store.get('a1'), null)
  store.set('a1', { userId: 'owner-a1', conversationId: 'main' })
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(onDisk.a1.userId, 'owner-a1')
  assert.equal(typeof onDisk.a1.confirmedAt, 'number')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  store.set('a2', { userId: 'owner-a2', conversationId: 'side-2' })
  assert.equal(store.get('a1')?.userId, 'owner-a1')
  assert.equal(store.get('a2')?.conversationId, 'side-2')
  store.clear('a1')
  assert.equal(store.get('a1'), null)
  assert.equal(store.get('a2')?.userId, 'owner-a2')
  rmSync(dir, { recursive: true, force: true })
})
