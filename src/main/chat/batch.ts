import type { ChatEvent } from './model.ts'

// 输入是已归并的不可变快照。慢消费者只积压一个普通快照，每个终态单独排队。
// value 可传惰性构造器：普通文本流事件只在真正发布时构建一次快照，合并窗口内不重复 build。
export function batchSnapshots<T>(
  publish: (snapshot: T) => Promise<void> | void,
  onError: (error: unknown) => void,
  onBuilt?: () => void
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: { value: T | (() => T) } | undefined
  const ready: Array<T | (() => T)> = []
  let busy = false
  const materialize = (value: T | (() => T)): T => {
    if (typeof value === 'function') {
      onBuilt?.()
      return (value as () => T)()
    }
    return value
  }
  async function drain() {
    if (busy) return
    busy = true
    try {
      while (ready.length || (latest && !timer)) {
        let next: T
        if (ready.length) next = materialize(ready.shift()!)
        else {
          next = materialize(latest!.value)
          latest = undefined
        }
        try { await publish(next) } catch (error) { onError(error) }
      }
    } finally { busy = false }
  }
  return {
    push(e: ChatEvent, value: T | (() => T)) {
      latest = { value }
      if (e.event === 'text.append' || e.event === 'text.replace') {
        timer ??= setTimeout(() => {
          timer = undefined
          void drain()
        }, 60)
        return
      }
      clearTimeout(timer)
      timer = undefined
      latest = undefined
      ready.push(value)
      void drain()
    },
    close() {
      clearTimeout(timer)
      timer = undefined
      void drain()
    }
  }
}
