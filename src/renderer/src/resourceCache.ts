// 渲染层文件预览缓存：文本按字节、图片按压缩字节与解码像素分别限额，按账号+登录身份隔离。
// 资源请求合并：同一 key 的并发读取只发一次 IPC；解析/图片尺寸记录用于验证预算。
export const RESOURCE_CACHE_BUDGET = {
  textMaxEntries: 40,
  textMaxBytes: 4 * 1024 * 1024,
  imageMaxEntries: 24,
  imageMaxEncodedBytes: 32 * 1024 * 1024,
  imageMaxDecodedBytes: 64 * 1024 * 1024
} as const

export interface ResourceCacheStats {
  textEntries: number
  textBytes: number
  imageEntries: number
  imageEncodedBytes: number
  imageDecodedBytes: number
  textPending: number
  imagePending: number
  lastImageDims: Array<{ width: number; height: number }>
}

const textCache = new Map<string, { text: string; bytes: number }>()
const imageCache = new Map<string, { dataUrl: string; encodedBytes: number; width: number; height: number }>()
type TextLoadResult = { ok: true; text: string } | { ok: false; error: string }
type ImageLoadResult = { ok: true; dataUrl: string } | { ok: false; error: string }
const pendingText = new Map<string, Promise<TextLoadResult>>()
const pendingImage = new Map<string, Promise<ImageLoadResult>>()

export function resourceCacheKey(accountId: string, identity: string | undefined, resourceId: string): string {
  return `${accountId}:${identity ?? 'unknown'}:${resourceId}`
}

export function getCachedText(key: string): string | null {
  const hit = textCache.get(key)
  if (!hit) return null
  // 触碰 LRU
  textCache.delete(key)
  textCache.set(key, hit)
  return hit.text
}

function textBytes(text: string): number {
  return new TextEncoder().encode(text).length
}

export function setCachedText(key: string, text: string): void {
  const bytes = textBytes(text)
  if (bytes > RESOURCE_CACHE_BUDGET.textMaxBytes) return
  textCache.delete(key)
  textCache.set(key, { text, bytes })
  let total = 0
  for (const v of textCache.values()) total += v.bytes
  while (
    textCache.size > RESOURCE_CACHE_BUDGET.textMaxEntries ||
    (total > RESOURCE_CACHE_BUDGET.textMaxBytes && textCache.size > 1)
  ) {
    const first = textCache.keys().next().value
    if (first == null) break
    total -= textCache.get(first)?.bytes ?? 0
    textCache.delete(first)
  }
}

/** 从常见图片 data URL 的头部读宽高（PNG/JPEG/GIF/WEBP），失败返回 0x0。 */
export function imageDimensionsFromDataUrl(dataUrl: string): { width: number; height: number } {
  try {
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return { width: 0, height: 0 }
    const raw = atob(dataUrl.slice(comma + 1).slice(0, Math.min(65536, Math.ceil((dataUrl.length - comma - 1) / 4) * 4)))
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    const u16be = (o: number): number => (bytes[o]! << 8) | bytes[o + 1]!
    const u16le = (o: number): number => bytes[o]! | (bytes[o + 1]! << 8)
    const u32be = (o: number): number => ((bytes[o]! << 24) >>> 0) + (bytes[o + 1]! << 16) + (bytes[o + 2]! << 8) + bytes[o + 3]!
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return { width: u32be(16), height: u32be(20) }
    }
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return { width: u16le(6), height: u16le(8) }
    }
    if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      const chunk = raw.slice(12, 16)
      if (chunk === 'VP8X') return { width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)), height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) }
      if (chunk === 'VP8L' && bytes.length >= 25) {
        const b0 = bytes[21]!, b1 = bytes[22]!, b2 = bytes[23]!, b3 = bytes[24]!
        const w = 1 + (((b1 & 0x3f) << 8) | b0)
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
        return { width: w, height: h }
      }
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let o = 2
      while (o + 9 < bytes.length) {
        if (bytes[o] !== 0xff) { o++; continue }
        const marker = bytes[o + 1]!
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: u16be(o + 7), height: u16be(o + 5) }
        }
        const len = u16be(o + 2)
        if (len < 2) break
        o += 2 + len
      }
    }
  } catch {}
  return { width: 0, height: 0 }
}

export function getCachedImage(key: string): string | null {
  const hit = imageCache.get(key)
  if (!hit) return null
  imageCache.delete(key)
  imageCache.set(key, hit)
  return hit.dataUrl
}

export function setCachedImage(key: string, dataUrl: string): void {
  const encodedBytes = new TextEncoder().encode(dataUrl).length
  if (encodedBytes > RESOURCE_CACHE_BUDGET.imageMaxEncodedBytes) return
  const { width, height } = imageDimensionsFromDataUrl(dataUrl)
  const decodedBytes = width > 0 && height > 0 ? width * height * 4 : 0
  imageCache.delete(key)
  imageCache.set(key, { dataUrl, encodedBytes, width, height })
  while (imageCache.size > 0) {
    let totalEnc = 0
    let totalDec = 0
    for (const v of imageCache.values()) {
      totalEnc += v.encodedBytes
      totalDec += v.width * v.height * 4
    }
    if (
      imageCache.size <= RESOURCE_CACHE_BUDGET.imageMaxEntries &&
      totalEnc <= RESOURCE_CACHE_BUDGET.imageMaxEncodedBytes &&
      totalDec <= RESOURCE_CACHE_BUDGET.imageMaxDecodedBytes
    ) break
    if (imageCache.size <= 1) break
    const first = imageCache.keys().next().value
    if (first == null) break
    imageCache.delete(first)
  }
}

export function clearAccountResourceCache(accountId: string): void {
  const prefix = `${accountId}:`
  for (const k of [...textCache.keys()]) if (k.startsWith(prefix)) textCache.delete(k)
  for (const k of [...imageCache.keys()]) if (k.startsWith(prefix)) imageCache.delete(k)
}

export function loadResourceText(accountId: string, resourceId: string, key: string): Promise<TextLoadResult> {
  const cached = getCachedText(key)
  if (cached != null) return Promise.resolve({ ok: true, text: cached })
  const existing = pendingText.get(key)
  if (existing) return existing
  const p = window.panel.chat
    .resourceText(accountId, resourceId)
    .then((r): TextLoadResult => {
      if (r.ok && typeof r.text === 'string') {
        setCachedText(key, r.text)
        return { ok: true, text: r.text }
      }
      return { ok: false, error: r.error || '读取失败' }
    })
    .catch((e: unknown): TextLoadResult => ({ ok: false, error: String((e as Error)?.message || e) }))
    .finally(() => { pendingText.delete(key) })
  pendingText.set(key, p)
  return p
}

export function loadResourceImage(accountId: string, resourceId: string, key: string): Promise<ImageLoadResult> {
  const cached = getCachedImage(key)
  if (cached != null) return Promise.resolve({ ok: true, dataUrl: cached })
  const existing = pendingImage.get(key)
  if (existing) return existing
  const p = window.panel.chat
    .resourceData(accountId, resourceId)
    .then((r): ImageLoadResult => {
      if (r.ok && r.dataUrl) {
        setCachedImage(key, r.dataUrl)
        return { ok: true, dataUrl: r.dataUrl }
      }
      return { ok: false, error: r.error || '读取失败' }
    })
    .catch((e: unknown): ImageLoadResult => ({ ok: false, error: String((e as Error)?.message || e) }))
    .finally(() => { pendingImage.delete(key) })
  pendingImage.set(key, p)
  return p
}

export function resourceCacheStats(): ResourceCacheStats {
  let textBytes = 0
  for (const v of textCache.values()) textBytes += v.bytes
  let imageEncodedBytes = 0
  let imageDecodedBytes = 0
  const lastImageDims: Array<{ width: number; height: number }> = []
  for (const v of imageCache.values()) {
    imageEncodedBytes += v.encodedBytes
    imageDecodedBytes += v.width * v.height * 4
    lastImageDims.push({ width: v.width, height: v.height })
  }
  return {
    textEntries: textCache.size,
    textBytes,
    imageEntries: imageCache.size,
    imageEncodedBytes,
    imageDecodedBytes,
    textPending: pendingText.size,
    imagePending: pendingImage.size,
    lastImageDims: lastImageDims.slice(-8)
  }
}

if (typeof window !== 'undefined') {
  ;(window as unknown as { __museResourceCacheStats?: () => ResourceCacheStats }).__museResourceCacheStats = resourceCacheStats
}
