// 轻量通道附件/生成物元数据与资源引用（只在主进程使用）。
// - 从 delta.presentation / resources / presentations / 文件卡片中提取公开元数据与内部资源引用；
// - 不把远端路径/URL 直接暴露给渲染层（只给不透明 resourceId + host）；
// - 生成物文件通过网关 /fs/raw/<workspace 相对路径> 取回（真实站点已实测）。
import type { AttachmentInfo, AttachmentLink } from '../../../shared/chat.ts'

export const RESOURCE_LIMITS = {
  /** 图片预览/下载上限 */
  imageBytes: 12 * 1024 * 1024,
  /** 其他文件下载上限 */
  fileBytes: 25 * 1024 * 1024,
  /** 文本预览（Markdown/文本文件）上限 */
  textPreviewBytes: 1024 * 1024,
  /** 每个账号连接内保留的资源引用数（不是文件内容） */
  maxResourcesPerAccount: 500
} as const

export interface ResourceRef {
  id: string
  kind: 'daemon' | 'http' | 'data'
  /** 归一化后的 workspace 相对路径（如 workspace/proactivity/a.md） */
  rel?: string
  /** http(s) 回退地址（仅可信域；优先使用 daemon 路径） */
  url?: string
  /** 内联 base64（data: URL 或 data_base64 字段） */
  dataBase64?: string
  mime?: string
  name?: string
  sizeBytes?: number
}

export interface ExtractedAttachment {
  info: AttachmentInfo
  ref?: ResourceRef
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
const rawField = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.replace(/\r\n/g, '\n') : undefined

function parseJsonLoose(v: unknown): Record<string, unknown> | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (!t.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(t) as unknown
    return obj(parsed)
  } catch {
    return undefined
  }
}

function fnv(input: string, seed: number): string {
  let h = seed >>> 0
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

function resourceId(key: string): string {
  return `res_${fnv(key, 0x811c9dc5)}${fnv(key, 0x9e3779b1)}`
}

/** 可信媒体域（站点自身与云端 VM 媒体域）。 */
export function isTrustedMediaHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase()
  return h === 'muse.ai' || h.endsWith('.muse.ai') || h === 'metaaivm.com' || h.endsWith('.metaaivm.com')
}

/**
 * 把 sandbox://workspace/..、/fs/raw/workspace/..、/home/hatch/workspace/..、
 * https://<vm>.metaaivm.com/media/raw/workspace/.. 归一为 workspace 相对路径。
 * 只允许 workspace 子树，拒绝 ..、控制字符与超长路径。
 */
export function normalizeDaemonPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (!s || s.length > 2048) return null
  if (/[\u0000-\u001f\u007f\\]/.test(s)) return null
  if (/^https?:\/\//i.test(s)) {
    let u: URL
    try {
      u = new URL(s)
    } catch {
      return null
    }
    if (!isTrustedMediaHost(u.hostname)) return null
    let p = u.pathname
    let matched = false
    for (const marker of ['/media/raw/', '/fs/raw/']) {
      const idx = p.indexOf(marker)
      if (idx >= 0) {
        p = p.slice(idx + marker.length)
        matched = true
        break
      }
    }
    if (!matched) return null
    s = p
  } else if (s.startsWith('sandbox://')) {
    s = s.slice('sandbox://'.length)
  } else if (s.startsWith('/fs/raw/')) {
    s = s.slice('/fs/raw/'.length)
  } else if (s.startsWith('/media/raw/')) {
    s = s.slice('/media/raw/'.length)
  } else if (s.startsWith('/home/hatch/')) {
    s = s.slice('/home/hatch/'.length)
  }
  s = s.split(/[?#]/)[0]
  try {
    s = decodeURIComponent(s)
  } catch {
    return null
  }
  s = s.replace(/^\/+/, '')
  const segs = s.split('/').filter((x) => x.length > 0)
  if (!segs.length || segs[0] !== 'workspace' || segs.length < 2) return null
  if (segs.some((x) => x === '.' || x === '..' || x.length > 240)) return null
  const rel = segs.join('/')
  if (rel.length > 512 || /[\u0000-\u001f]/.test(rel)) return null
  return rel
}

export function encodeDaemonPath(rel: string): string {
  return rel
    .split('/')
    .filter((s) => s.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ts: 'text/typescript',
  js: 'text/javascript',
  py: 'text/x-python'
}

export function inferMimeFromName(name?: string): string | undefined {
  if (!name) return undefined
  const clean = name.split(/[?#]/)[0]
  const base = clean.split('/').pop() ?? clean
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return MIME_BY_EXT[base.slice(dot + 1).toLowerCase()]
}

export function extensionForMime(mime?: string): string {
  if (!mime) return ''
  const m = mime.split(';')[0].trim().toLowerCase()
  for (const [ext, value] of Object.entries(MIME_BY_EXT)) {
    if (value === m) return ext === 'jpeg' ? '.jpg' : `.${ext}`
  }
  if (m === 'application/octet-stream') return ''
  return ''
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false
  for (let i = 0; i < sig.length; i++) if (bytes[offset + i] !== sig[i]) return false
  return true
}

export function detectMimeFromBytes(bytes: Uint8Array, nameHint?: string): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return 'application/pdf'
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return 'application/zip'
  if (startsWith(bytes, [0x1f, 0x8b])) return 'application/gzip'
  if (startsWith(bytes, [0x49, 0x44, 0x33]) || startsWith(bytes, [0xff, 0xfb])) return 'audio/mpeg'
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg'
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm'
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return 'video/mp4'
  // 文本类：无 NUL 且前 4KB 可解码
  const n = Math.min(bytes.length, 4096)
  let hasNul = false
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) {
      hasNul = true
      break
    }
  }
  if (!hasNul) {
    let text: string | null = null
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n))
    } catch {}
    if (text != null) {
      const hinted = inferMimeFromName(nameHint)
      if (hinted) return hinted
      const t = text.trimStart()
      if (t.startsWith('{') || t.startsWith('[')) return 'application/json'
      return 'text/plain'
    }
  }
  return inferMimeFromName(nameHint)
}

export function resolveMime(opts: { header?: string; hint?: string; name?: string; bytes?: Uint8Array }): string {
  const header = opts.header?.split(';')[0].trim().toLowerCase()
  if (header && header !== 'application/octet-stream' && header !== 'binary/octet-stream') return header
  const hint = opts.hint?.split(';')[0].trim().toLowerCase()
  if (hint && hint !== 'application/octet-stream') return hint
  if (opts.bytes && opts.bytes.length) {
    const detected = detectMimeFromBytes(opts.bytes, opts.name)
    if (detected) return detected
  }
  return inferMimeFromName(opts.name) ?? 'application/octet-stream'
}

export function sanitizeFileName(name: string | undefined, mime?: string): string {
  let base = (name ?? '').split(/[\\/]/).pop() ?? ''
  base = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  if (base.length > 120) {
    const dot = base.lastIndexOf('.')
    const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : ''
    base = base.slice(0, 120 - ext.length) + ext
  }
  if (!base) base = 'download'
  if (!/\.[A-Za-z0-9]{1,8}$/.test(base)) {
    const ext = extensionForMime(mime)
    if (ext) base += ext
  }
  return base
}

function basenameOf(rel?: string): string | undefined {
  if (!rel) return undefined
  const b = rel.split('/').filter(Boolean).pop()
  if (!b) return undefined
  try {
    return decodeURIComponent(b)
  } catch {
    return b
  }
}

function parseAttachmentOptions(o: Record<string, unknown>): AttachmentInfo['options'] {
  const keys = ['options', 'choices', 'buttons', 'actions', 'suggestions', 'items']
  for (const key of keys) {
    const arr = o[key]
    if (!Array.isArray(arr)) continue
    const out: Array<{ label: string; description?: string }> = []
    const seen = new Set<string>()
    for (const raw of arr) {
      if (typeof raw === 'string') {
        const label = raw.trim().slice(0, 120)
        if (label && !seen.has(label)) {
          seen.add(label)
          out.push({ label })
        }
      } else {
        const item = obj(raw)
        if (!item) continue
        const label = (
          str(item.label) ??
          str(item.title) ??
          str(item.text) ??
          str(item.name) ??
          str(item.button_label) ??
          str(item.value) ??
          str(item.caption)
        )?.slice(0, 160)
        if (!label || seen.has(label)) continue
        seen.add(label)
        const description = (str(item.description) ?? str(item.subtitle) ?? str(item.summary))?.slice(0, 240)
        out.push({ label, ...(description ? { description } : {}) })
      }
      if (out.length >= 8) break
    }
    if (out.length) return out
  }
  return undefined
}

function normalizeAttachmentExt(raw: unknown, fallbackType?: string): ExtractedAttachment | null {
  const top = obj(raw)
  if (!top) return null
  // 真实 file 卡片：{ kind:'file', data:{ file:{ label, mime, path, byte_len, variants } } }
  // attachmentsFrom 会把 data.file 作为对象传进来；这里再兜底解一层常见的嵌套 file 字段。
  const base: Record<string, unknown> = { ...top }
  const fileObj = obj(top.file)
  if (fileObj) {
    for (const [k, v] of Object.entries(fileObj)) if (v !== undefined && v !== null) base[k] = v
  }

  const nestedData = obj(top.data) ?? obj(base.data)
  const nestedData2 = nestedData ? obj(nestedData.data) : undefined
  for (const src of [nestedData2, nestedData]) {
    if (!src) continue
    for (const key of ['title', 'subtitle', 'description', 'label', 'caption', 'url', 'href', 'mime', 'mime_type', 'missing']) {
      if ((base[key] === undefined || base[key] === null || base[key] === '') && src[key] !== undefined && src[key] !== null) {
        base[key] = src[key]
      }
    }
  }
  const rawType =
    str(top.type) ??
    str(top.kind) ??
    str(top.content_type) ??
    str(top.contentType) ??
    str(top.mime_type) ??
    str(top.mimeType) ??
    fallbackType
  const explicitMime = str(base.mime_type) ?? str(base.mimeType) ?? str(base.content_type) ?? str(base.contentType) ?? str(base.mime)
  const t = (rawType ?? '').toLowerCase()

  // 收集候选来源（路径 / URL / data URL / 内联 base64）
  const pathCandidates: string[] = []
  const urlCandidates: string[] = []
  const dataCandidates: string[] = []
  const pushSource = (v: unknown): void => {
    if (typeof v === 'string') {
      const s = v.trim()
      if (!s) return
      if (/^data:/i.test(s)) dataCandidates.push(s)
      else if (/^https?:\/\//i.test(s)) urlCandidates.push(s)
      else pathCandidates.push(s)
      return
    }
    const o = obj(v)
    if (o) {
      const u = str(o.url) ?? str(o.uri)
      if (u) pushSource(u)
    }
  }
  pushSource(base.path)
  pushSource(base.uri)
  pushSource(base.file_path)
  pushSource(base.filePath)
  pushSource(base.media_path)
  pushSource(base.mediaPath)
  pushSource(base.src)
  const variants = obj(base.variants)
  if (variants) for (const key of ['original', 'download', 'preview', 'thumbnail']) pushSource(variants[key])
  pushSource(base.url)
  pushSource(base.download_url)
  pushSource(base.downloadUrl)
  pushSource(base.preview_url)
  pushSource(base.previewUrl)
  pushSource(base.image_url)
  pushSource(base.imageUrl)
  pushSource(base.thumbnail_url)
  pushSource(base.thumbnailUrl)
  // metadata 里可能嵌套 JSON 字符串（如 {"media":{"path":"workspace/..","variants":{...}}}）
  const metaRaw = base.metadata
  const meta = obj(metaRaw) ?? parseJsonLoose(metaRaw)
  if (meta) {
    pushSource(meta.path)
    pushSource(meta.uri)
    pushSource(meta.url)
    pushSource(meta.image_url)
    pushSource(meta.imageUrl)
    const media = obj(meta.media) ?? parseJsonLoose(meta.media)
    if (media) {
      pushSource(media.path)
      pushSource(media.uri)
      pushSource(media.url)
      pushSource(media.image_url)
      const mv = obj(media.variants)
      if (mv) for (const key of ['original', 'download', 'preview', 'thumbnail']) pushSource(mv[key])
    }
    const tv = obj(meta.variants)
    if (tv) for (const key of ['original', 'download', 'preview', 'thumbnail']) pushSource(tv[key])
  }
  const inlineB64 = str(base.data_base64) ?? str(base.content_base64)
  if (inlineB64) dataCandidates.push(`data:${explicitMime ?? 'application/octet-stream'};base64,${inlineB64}`)

  // 归一化候选路径
  let rel: string | undefined
  let fallbackUrl: string | undefined
  let dataBase64: string | undefined
  let dataMime: string | undefined
  for (const cand of pathCandidates) {
    const n = normalizeDaemonPath(cand)
    if (n) {
      rel = rel ?? n
      break
    }
  }
  if (!rel) {
    for (const cand of urlCandidates) {
      const n = normalizeDaemonPath(cand)
      if (n) {
        rel = n
        fallbackUrl = fallbackUrl ?? cand
        break
      }
    }
  }
  let host: string | undefined
  for (const cand of urlCandidates) {
    try {
      const u = new URL(cand)
      if (isTrustedMediaHost(u.hostname)) {
        fallbackUrl = fallbackUrl ?? cand
        if (!host) host = u.host
        break
      }
      if (!host) host = u.host
    } catch {}
  }
  if (!host) {
    for (const cand of [...pathCandidates, ...urlCandidates]) {
      try {
        const u = new URL(cand)
        host = host ?? u.host
      } catch {}
    }
  }
  for (const cand of dataCandidates) {
    const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(cand)
    if (!m) continue
    const b64 = (m[3] ?? '').replace(/\s+/g, '')
    if (!b64 || !m[2]) continue
    const decodedLen = Math.floor((b64.length * 3) / 4)
    if (decodedLen > RESOURCE_LIMITS.imageBytes) continue
    dataBase64 = b64
    dataMime = str(m[1]) ?? undefined
    break
  }

  const nameHint = basenameOf(rel) ?? str(base.filename) ?? str(base.file_name) ?? str(base.name) ?? str(base.title)
  const mime = explicitMime ?? dataMime ?? inferMimeFromName(nameHint)
  const m = (mime ?? '').toLowerCase()
  const extMime = (inferMimeFromName(nameHint) ?? '').toLowerCase()

  let kind: AttachmentInfo['kind'] = 'card'
  if (t.includes('markdown') || m === 'text/markdown' || m === 'text/x-markdown' || extMime === 'text/markdown') kind = 'markdown'
  else if (m.startsWith('image/') || extMime.startsWith('image/') || t.includes('image') || t === 'photo' || t === 'picture') kind = 'image'
  else if (
    m.startsWith('audio/') ||
    m.startsWith('video/') ||
    m === 'application/pdf' ||
    extMime.startsWith('audio/') ||
    extMime.startsWith('video/') ||
    extMime === 'application/pdf' ||
    t.includes('file') ||
    t.includes('pdf') ||
    t.includes('document') ||
    t.includes('audio') ||
    t.includes('video') ||
    t.includes('archive')
  )
    kind = 'file'
  else if (
    t.includes('card') ||
    t.includes('presentation') ||
    t.includes('widget') ||
    t.includes('artifact') ||
    t.includes('link') ||
    t === 'option' ||
    t === 'connector' ||
    t === 'citation'
  )
    kind = 'card'
  else if (!rawType && !mime && !str(base.title) && !str(base.name)) return null

  const options = (() => {
    const direct = parseAttachmentOptions(base)
    if (direct?.length) return direct
    const nestedData = obj(base.data)
    return nestedData ? parseAttachmentOptions(nestedData) : undefined
  })()

  const mdText =
    kind === 'markdown'
      ? rawField(base.text) ?? rawField(base.markdown) ?? rawField(base.content) ?? rawField(base.body) ?? rawField(base.data)
      : undefined
  const missing = base.missing === true
  const sizeBytes =
    num(base.size_bytes) ?? num(base.sizeBytes) ?? num(base.size) ?? num(base.byte_len) ?? num(base.byteLen) ?? num(base.bytes)
  const fallbackTitle = str(base.fallback_text) ?? str(base.display_text)
  const shortFallback = fallbackTitle ? fallbackTitle.replace(/\s+/g, ' ').trim().slice(0, 80) : undefined
  const title =
    str(base.title) ??
    str(base.name) ??
    str(base.filename) ??
    str(base.file_name) ??
    str(base.label) ??
    str(base.alt) ??
    str(base.caption) ??
    str(base.description) ??
    (str(base.reply_to_text) ? str(base.reply_to_text)!.slice(0, 120) : undefined) ??
    nameHint ??
    basenameOf(rel) ??
    (kind === 'image' ? '图片' : kind === 'markdown' ? 'Markdown' : kind === 'file' ? '文件' : options?.length ? '请选择' : shortFallback || '互动卡片')
  const subtitle = (str(base.subtitle) ?? str(nestedData?.subtitle))?.replace(/\s+/g, ' ').trim().slice(0, 240)
  const widgetType = str(base.widget_type) ?? str(nestedData?.widget_type) ?? str(nestedData2?.widget_type)
  const complex =
    /experience|widget_element/.test((rawType ?? '').toLowerCase()) ||
    /experience|widget_element/.test((widgetType ?? '').toLowerCase())
  let link: string | undefined
  if (kind === 'card') {
    for (const cand of [...urlCandidates, ...pathCandidates]) {
      try {
        const u = new URL(cand)
        if (u.protocol === 'https:' || u.protocol === 'http:') {
          link = u.toString().slice(0, 2000)
          break
        }
      } catch {}
    }
  }
  const links: AttachmentLink[] = []
  if (kind === 'card') {
    const seenLinks = new Set<string>()
    const linkKeys = ['items', 'results', 'sources', 'links', 'citations', 'entries', 'references', 'related_links']
    for (const holder of [top, nestedData, nestedData2]) {
      if (!holder) continue
      for (const key of linkKeys) {
        const arr = holder[key]
        if (!Array.isArray(arr)) continue
        for (const rawItem of arr) {
          if (links.length >= 8) break
          const item = obj(rawItem)
          if (!item) continue
          const rawUrl = str(item.url) ?? str(item.uri) ?? str(item.href) ?? str(item.link)
          if (!rawUrl) continue
          let cleanUrl: string
          let host: string | undefined
          try {
            const u = new URL(rawUrl)
            if (u.protocol !== 'https:' && u.protocol !== 'http:') continue
            cleanUrl = u.toString().slice(0, 2000)
            host = u.host
          } catch {
            continue
          }
          if (seenLinks.has(cleanUrl)) continue
          seenLinks.add(cleanUrl)
          const label = (
            str(item.title) ??
            str(item.label) ??
            str(item.name) ??
            str(item.caption) ??
            str(item.site_name) ??
            host ??
            cleanUrl
          ).slice(0, 160)
          links.push({ label, url: cleanUrl, ...(host ? { host } : {}) })
        }
      }
    }
  }

  // 只对可预览/下载的生成物创建资源引用（card / citation 不取文件）
  let ref: ResourceRef | undefined
  if (!missing && (kind === 'image' || kind === 'file' || kind === 'markdown')) {
    if (rel) {
      const id = resourceId(`daemon|${rel}`)
      ref = {
        id,
        kind: 'daemon',
        rel,
        ...(fallbackUrl ? { url: fallbackUrl } : {}),
        ...(mime ? { mime } : {}),
        name: sanitizeFileName(title || basenameOf(rel), mime),
        ...(sizeBytes != null ? { sizeBytes } : {})
      }
    } else if (fallbackUrl) {
      try {
        const u = new URL(fallbackUrl)
        if (isTrustedMediaHost(u.hostname)) {
          const id = resourceId(`http|${fallbackUrl}`)
          ref = {
            id,
            kind: 'http',
            url: fallbackUrl,
            ...(mime ? { mime } : {}),
            name: sanitizeFileName(title || basenameOf(u.pathname) || 'download', mime),
            ...(sizeBytes != null ? { sizeBytes } : {})
          }
        }
      } catch {}
    } else if (dataBase64) {
      const id = resourceId(`data|${mime ?? ''}|${dataBase64.slice(0, 64)}|${dataBase64.length}`)
      ref = {
        id,
        kind: 'data',
        dataBase64,
        ...(mime ? { mime } : {}),
        name: sanitizeFileName(title, mime),
        ...(sizeBytes != null ? { sizeBytes } : {})
      }
    }
  } else if (!missing && (kind === 'image' || kind === 'file' || kind === 'markdown') && dataBase64) {
    const id = resourceId(`data|${mime ?? ''}|${dataBase64.slice(0, 64)}|${dataBase64.length}`)
    ref = {
      id,
      kind: 'data',
      dataBase64,
      ...(mime ? { mime } : {}),
      name: sanitizeFileName(title, mime),
      ...(sizeBytes != null ? { sizeBytes } : {})
    }
  }

  const info: AttachmentInfo = {
    kind,
    title,
    ...(mime ? { mime } : {}),
    ...(sizeBytes != null ? { sizeBytes } : {}),
    ...(host ? { host } : {}),
    ...(mdText ? { text: mdText } : {}),
    ...(options?.length ? { options } : {}),
    ...(subtitle && subtitle !== title ? { subtitle } : {}),
    ...(link ? { link } : {}),
    ...(links.length ? { links } : {}),
    ...(complex ? { complex: true } : {}),
    ...(ref ? { resourceId: ref.id } : {}),
    ...(missing ? { missing: true } : {})
  }
  return { info, ...(ref ? { ref } : {}) }
}

export function normalizeAttachment(raw: unknown, fallbackType?: string): AttachmentInfo | null {
  return normalizeAttachmentExt(raw, fallbackType)?.info ?? null
}

const COLLECTION_KEYS = ['resources', 'presentations', 'attachments', 'widgets', 'file', 'files'] as const

export function attachmentsFrom(
  records: Array<Record<string, unknown> | undefined>,
  fallbackType?: string,
  refs?: ResourceRef[]
): AttachmentInfo[] {
  const out: AttachmentInfo[] = []
  const seen = new Set<string>()
  const add = (raw: unknown, fb?: string): void => {
    const ext = normalizeAttachmentExt(raw, fb)
    if (!ext) return
    const key = `${ext.info.kind}|${ext.info.title}|${ext.info.mime ?? ''}|${ext.info.resourceId ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(ext.info)
    if (ext.ref) refs?.push(ext.ref)
  }
  for (const r of records) {
    if (!r) continue
    for (const key of COLLECTION_KEYS) {
      const v = r[key]
      if (Array.isArray(v)) for (const item of v) add(item, fallbackType)
      else if (obj(v)) add(v, fallbackType)
    }
  }
  return out.slice(0, 8)
}

export interface PresentationExtraction {
  attachments: AttachmentInfo[]
  refs: ResourceRef[]
}

export function extractPresentation(payload: Record<string, unknown>): PresentationExtraction {
  const refs: ResourceRef[] = []
  const data = obj(payload.data) ?? obj(payload.presentation)
  const fb = str(payload.kind) ?? str(payload.type)
  const dedupe = (list: AttachmentInfo[]): AttachmentInfo[] => {
    const out: AttachmentInfo[] = []
    const seen = new Set<string>()
    for (const a of list) {
      const key = `${a.kind}|${a.title}|${a.mime ?? ''}|${a.resourceId ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(a)
    }
    return out.slice(0, 8)
  }
  if (data) {
    const nested = attachmentsFrom([data], fb, refs)
    if (nested.length) return { attachments: dedupe(nested), refs }
    const one = normalizeAttachmentExt(data, fb)
    if (one) {
      if (one.ref) refs.push(one.ref)
      return { attachments: [one.info], refs }
    }
  }
  if (fb && !['start_call', 'end_call'].includes(fb)) {
    const nested = attachmentsFrom([payload], fb, refs)
    if (nested.length) return { attachments: dedupe(nested), refs }
    const one = normalizeAttachmentExt(payload, fb)
    if (one) {
      if (one.ref) refs.push(one.ref)
      return { attachments: [one.info], refs }
    }
  }
  return { attachments: [], refs }
}

