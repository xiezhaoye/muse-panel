// node --test tests/pagePolicy.test.mjs  (Node 22.18+)
import test from 'node:test'
import assert from 'node:assert/strict'
import { planPages, protectedPage } from '../src/renderer/src/pagePolicy.ts'

const plan = (mode, warmPoolSize, elapsed, hidden = false, pressure = false) =>
  planPages({memoryMode: mode, warmPoolSize, hibernateAfterMin: 10},
    ['a','b','c'], new Set(['a','b']), new Set(['pinned']),
    new Set(['a','b','c','d','pinned']), 'b', new Map([['a',1],['b',1],['c',1],['d',0]]),
    elapsed, hidden ? 0 : null, pressure)

test('只保留视口内的页面，轻量模式仅打开选中的列', () => {
  assert.deepEqual(plan(0,-1,1), { wanted:['a','b'], drop:['c','d'] })
  assert.deepEqual(plan(3,-1,1), { wanted:['b'], drop:['a','c','d'] })
})
test('均衡模式的切组、滚动宽限期和旧版不限配置', () => {
  assert.deepEqual(plan(1,-1,9999).drop, [])
  assert.deepEqual(plan(1,-1,10000).drop, ['d'])
  assert.deepEqual(plan(1,-1,15001).drop, ['c','d'])
  assert.deepEqual(plan(1,1,15001).drop, ['d'])
  assert.deepEqual(plan(1,0,15001).drop, [])
  assert.deepEqual(plan(1,0,600001).drop, ['c','d'])
})
test('最小化和内存预算保护固定页面', () => {
  assert.deepEqual(plan(0,-1,29999,true).drop, [])
  assert.deepEqual(plan(0,-1,30000,true).drop, ['a','b','c','d'])
  assert.deepEqual(plan(1,1,59999,true).drop, [])
  assert.deepEqual(plan(1,1,60000,true).drop, ['a','b','c','d'])
  assert.deepEqual(plan(2,3,60000,true).drop, [])
  assert.deepEqual(plan(1,0,1,false,true).drop, ['c','d'])
})
test('网页状态保护', () => {
  const idle = {loggedIn:true, busy:false, draft:false, uploading:false}
  assert.equal(protectedPage(idle), false)
  for (const state of [null, {loggedIn:false}, {loggedIn:null}, {busy:true}, {draft:true}, {uploading:true}]) {
    assert.equal(protectedPage(state && {...idle,...state}), true)
  }
})
