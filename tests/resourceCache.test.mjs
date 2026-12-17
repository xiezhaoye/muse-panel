// 渲染层资源缓存预算/尺寸解析/按账号清理（纯函数，不启动 Electron）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RESOURCE_CACHE_BUDGET,
  resourceCacheKey,
  getCachedText,
  setCachedText,
  getCachedImage,
  setCachedImage,
  clearAccountResourceCache,
  imageDimensionsFromDataUrl,
  resourceCacheStats
} from '../src/renderer/src/resourceCache.ts'

// 1x1 透明 PNG
const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
function pngHeaderDataUrl(width, height) {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
  const dv = new DataView(bytes.buffer)
  dv.setUint32(16, width, false)
  dv.setUint32(20, height, false)
  return 'data:image/png;base64,' + Buffer.from(bytes).toString('base64')
}

test('图片缓存解析宽高并按压缩字节+解码像素预算淘汰，文本缓存按字节限额', () => {
  clearAccountResourceCache('accA')
  clearAccountResourceCache('accB')
  assert.deepEqual(imageDimensionsFromDataUrl(PNG1), { width: 1, height: 1 })
  assert.deepEqual(imageDimensionsFromDataUrl(pngHeaderDataUrl(100, 50)), { width: 100, height: 50 })
  const keyA = resourceCacheKey('accA', 'id1', 'res1')
  setCachedImage(keyA, pngHeaderDataUrl(100, 50))
  assert.equal(getCachedImage(keyA), pngHeaderDataUrl(100, 50))
  // 超解码像素预算：每张 100x50=2,000,000 解码字节；预算 64MiB，加多张后应淘汰旧项
  const perDecoded = 100 * 50 * 4
  const maxItems = Math.floor(RESOURCE_CACHE_BUDGET.imageMaxDecodedBytes / perDecoded) + 2
  for (let i = 0; i < maxItems; i++) setCachedImage(resourceCacheKey('accA', 'id1', `res${i + 2}`), pngHeaderDataUrl(100, 50))
  let stats = resourceCacheStats()
  assert.ok(stats.imageDecodedBytes <= RESOURCE_CACHE_BUDGET.imageMaxDecodedBytes, '解码像素预算应生效')
  assert.ok(stats.imageEntries <= maxItems)
  assert.ok(stats.lastImageDims.some((d) => d.width === 100 && d.height === 50))
  // 文本字节预算
  clearAccountResourceCache('accB')
  for (let i = 0; i < 20; i++) setCachedText(resourceCacheKey('accB', 'id1', `t${i}`), 'x'.repeat(512 * 1024))
  stats = resourceCacheStats()
  assert.ok(stats.textBytes <= RESOURCE_CACHE_BUDGET.textMaxBytes, '文本字节预算应生效')
  assert.ok(stats.textEntries <= RESOURCE_CACHE_BUDGET.textMaxEntries)
  // 按账号清理
  clearAccountResourceCache('accA')
  stats = resourceCacheStats()
  assert.equal(stats.imageEntries, 0)
  assert.ok(stats.textEntries > 0, '其他账号缓存不受影响')
  clearAccountResourceCache('accB')
})
