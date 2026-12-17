// 生成物资源路径/文件名/MIME 纯函数测试（不联网、不读写真实文件）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeDaemonPath,
  encodeDaemonPath,
  sanitizeFileName,
  resolveMime,
  detectMimeFromBytes,
  extractPresentation,
  attachmentsFrom,
  RESOURCE_LIMITS
} from '../src/main/chat/lightweight/media.ts'

test('normalizeDaemonPath：支持 sandbox/fs/raw/media/raw/home/hatch 与可信域 URL，只允许 workspace', () => {
  assert.equal(normalizeDaemonPath('sandbox://workspace/a/b.md'), 'workspace/a/b.md')
  assert.equal(normalizeDaemonPath('sandbox://workspace/a/b.md?x=1#y'), 'workspace/a/b.md')
  assert.equal(normalizeDaemonPath('/fs/raw/workspace/pic.png'), 'workspace/pic.png')
  assert.equal(normalizeDaemonPath('/home/hatch/workspace/img.webp'), 'workspace/img.webp')
  assert.equal(normalizeDaemonPath('/workspace/rel.txt'), 'workspace/rel.txt')
  assert.equal(
    normalizeDaemonPath('https://e3a1decc-2713-4555-8654-71745d57b564.metaaivm.com/media/raw/workspace/rain.png?media_grant=x'),
    'workspace/rain.png'
  )
  // 拒绝越界、不可信域、编码穿越、控制字符
  assert.equal(normalizeDaemonPath('sandbox://workspace/../etc/passwd'), null)
  assert.equal(normalizeDaemonPath('/fs/raw/etc/passwd'), null)
  assert.equal(normalizeDaemonPath('/home/hatch/secret'), null)
  assert.equal(normalizeDaemonPath('https://evil.example.com/media/raw/workspace/x.png'), null)
  assert.equal(normalizeDaemonPath('sandbox://workspace/%2e%2e/%2e%2e/etc/passwd'), null)
  assert.equal(normalizeDaemonPath('sandbox://workspace/a\nb'), null)
  assert.equal(normalizeDaemonPath('sandbox://workspace'), null)
  assert.equal(normalizeDaemonPath(null), null)
  assert.equal(encodeDaemonPath('workspace/a b/c#d.md'), 'workspace/a%20b/c%23d.md')
})

test('sanitizeFileName：去路径/控制字符、限长、按 MIME 补扩展名', () => {
  assert.equal(sanitizeFileName('报告.pdf', 'application/pdf'), '报告.pdf')
  assert.equal(sanitizeFileName('../../etc/passwd', 'text/plain'), 'passwd.txt')
  assert.equal(sanitizeFileName('a/b:c*d?.png', 'image/png'), 'b_c_d_.png')
  assert.equal(sanitizeFileName('无扩展名', 'text/markdown'), '无扩展名.md')
  assert.equal(sanitizeFileName('', 'image/png'), 'download.png')
  assert.equal(sanitizeFileName('x'.repeat(200) + '.md', 'text/markdown').length <= 120, true)
})

test('resolveMime/detectMimeFromBytes：优先响应头与提示，其次魔数/扩展名', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
  const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d])
  assert.equal(detectMimeFromBytes(png), 'image/png')
  assert.equal(detectMimeFromBytes(pdf), 'application/pdf')
  assert.equal(detectMimeFromBytes(new TextEncoder().encode('# hi'), 'a.md'), 'text/markdown')
  assert.equal(resolveMime({ header: 'image/webp; charset=x', hint: 'image/png', bytes: png }), 'image/webp')
  assert.equal(resolveMime({ header: 'application/octet-stream', hint: 'image/png', bytes: png }), 'image/png')
  assert.equal(resolveMime({ bytes: pdf, name: 'a.bin' }), 'application/pdf')
  assert.equal(resolveMime({ name: 'a.md', bytes: new TextEncoder().encode('# x') }), 'text/markdown')
})

test('extractPresentation：真实 file 卡片提取可下载资源，citation/card 不生成资源引用', () => {
  const filePayload = {
    message_id: 'm1',
    data: {
      file: {
        label: '汇总.md',
        mime: 'text/markdown',
        path: 'sandbox://workspace/proactivity/sum.md',
        byte_len: 123,
        variants: { original: 'https://vm.metaaivm.com/media/raw/workspace/proactivity/sum.md' }
      }
    }
  }
  const a = extractPresentation(filePayload)
  assert.equal(a.attachments.length, 1)
  assert.equal(a.attachments[0].kind, 'markdown')
  assert.equal(a.attachments[0].sizeBytes, 123)
  assert.equal(a.refs.length, 1)
  assert.equal(a.refs[0].rel, 'workspace/proactivity/sum.md')
  assert.equal(a.refs[0].url, 'https://vm.metaaivm.com/media/raw/workspace/proactivity/sum.md')

  const citation = extractPresentation({
    message_id: 'm2',
    data: { kind: 'citation', label: '新闻', uri: 'https://news.example.com/a' }
  })
  assert.equal(citation.attachments[0].kind, 'card')
  assert.equal(citation.attachments[0].resourceId, undefined)
  assert.equal(citation.refs.length, 0)

  // 内联 data URL 且不超过图片上限
  const b64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')
  const inline = extractPresentation({
    message_id: 'm3',
    kind: 'image',
    data: { title: '小图', mime: 'image/png', url: `data:image/png;base64,${b64}` }
  })
  assert.equal(inline.attachments[0].kind, 'image')
  assert.ok(inline.attachments[0].resourceId)
  assert.equal(inline.refs[0].kind, 'data')
  assert.equal(inline.refs[0].dataBase64, b64)

  // 超过上限的内联数据不生成引用
  const huge = 'A'.repeat(Math.ceil(((RESOURCE_LIMITS.imageBytes + 1024) * 4) / 3))
  const over = extractPresentation({
    message_id: 'm4',
    kind: 'image',
    data: { title: '大图', mime: 'image/png', url: `data:image/png;base64,${huge}` }
  })
  assert.equal(over.attachments[0].resourceId, undefined)
})

test('真实选项 widget：widgets 中 kind=option 提取嵌套 data.options 与标题', () => {
  const out = attachmentsFrom([{
    widgets: [
      {
        kind: 'option',
        data: { button_style: 'dotted_lines', options: ['装进 PATH', '先不装'] },
        fallback_text: '请选择',
        reply_to_text: '请选择处理方式',
        state: { data: {}, version: 0 },
        widget_id: 'w1'
      }
    ],
    resources: []
  }])
  assert.equal(out.length, 1)
  assert.equal(out[0].kind, 'card')
  assert.equal(out[0].title, '请选择处理方式')
  assert.deepEqual(out[0].options, [{ label: '装进 PATH' }, { label: '先不装' }])
})

test('真实卡片类型：citation/connector/未知 widget 提取链接、副标题与兜底标题', () => {
  const citation = attachmentsFrom([
    {
      resources: [
        {
          kind: 'citation',
          label: '苹果国行AI正式上线！',
          metadata: '{"site_name":"sina"}',
          mime_type: null,
          uri: 'https://cj.sina.com.cn/articles/view/123'
        }
      ]
    }
  ])
  assert.equal(citation.length, 1)
  assert.equal(citation[0].kind, 'card')
  assert.equal(citation[0].title, '苹果国行AI正式上线！')
  assert.equal(citation[0].host, 'cj.sina.com.cn')
  assert.equal(citation[0].link, 'https://cj.sina.com.cn/articles/view/123')

  const connector = attachmentsFrom([
    {
      widgets: [
        {
          kind: 'internal_link_action_card',
          data: {
            data: { connector_id: 'gmail', url: 'https://agent.meta.ai/connectors/connect/gmail' },
            fallback_text: '连接 Gmail',
            image_url: 'https://example.com/icon.png',
            subtitle: '连接器',
            title: 'Gmail',
            type: 'connector'
          }
        }
      ]
    }
  ])
  assert.equal(connector.length, 1)
  assert.equal(connector[0].kind, 'card')
  assert.equal(connector[0].title, 'Gmail')
  assert.equal(connector[0].subtitle, '连接器')
  assert.equal(connector[0].link, 'https://agent.meta.ai/connectors/connect/gmail')

  const unknownWidget = attachmentsFrom([
    {
      widgets: [
        {
          kind: 'widget_element',
          data: { widget_type: 'map', title: '' },
          fallback_text: '地图组件：查看附近结果',
          reply_to_text: ''
        }
      ]
    }
  ])
  assert.equal(unknownWidget.length, 1)
  assert.equal(unknownWidget[0].kind, 'card')
  assert.equal(unknownWidget[0].title, '地图组件：查看附近结果')
  assert.equal(unknownWidget[0].link, undefined)
})


test('卡片链接列表与复杂 widget 降级标记', () => {
  const cards = attachmentsFrom([
    {
      resources: [
        {
          kind: 'search_results',
          title: '搜索结果',
          results: [
            { title: '结果一', url: 'https://example.com/1' },
            { label: '结果二', uri: 'https://example.com/2' },
            { title: '重复', url: 'https://example.com/1' },
            { title: '不安全', url: 'javascript:alert(1)' },
            { title: '无效', url: 'not a url' },
            { title: '结果三', href: 'http://example.org/3' }
          ]
        }
      ]
    }
  ])
  assert.equal(cards.length, 1)
  assert.equal(cards[0].kind, 'card')
  assert.equal(cards[0].links?.length, 3)
  assert.deepEqual(cards[0].links?.[0], { label: '结果一', url: 'https://example.com/1', host: 'example.com' })
  assert.equal(cards[0].links?.[1].label, '结果二')
  assert.equal(cards[0].links?.[2].label, '结果三')

  const complex = attachmentsFrom([
    {
      widgets: [
        {
          kind: 'widget_element',
          data: { widget_type: 'experience', title: '交互组件' },
          fallback_text: '复杂交互内容'
        }
      ]
    }
  ])
  assert.equal(complex.length, 1)
  assert.equal(complex[0].complex, true)
  assert.equal(complex[0].title, '交互组件')
})
