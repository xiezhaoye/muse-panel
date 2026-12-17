import type { ChatEvent } from './model.ts'

// 输入是已归并的不可变快照。慢消费者只积压一个普通快照，每个终态单独排队。
export function batchSnapshots<T>(publish: (snapshot: T) => Promise<void> | void,
  onError: (error: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: { value: T } | undefined
  const ready: T[] = []
  let busy = false
  async function drain() {
    if (busy) return
    busy = true
    try {
      while (ready.length || (latest && !timer)) {
        let next: T
        if (ready.length) next = ready.shift()!
        else {
          next = latest!.value
          latest = undefined
        }
        try { await publish(next) } catch (error) { onError(error) }
      }
    } finally { busy = false }
  }
  return {
    push(e: ChatEvent, value: T) {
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
