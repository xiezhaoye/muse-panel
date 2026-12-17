import type { AccountStatus, Rules } from '../../shared/types'

export function protectedPage(s: AccountStatus | null): boolean {
  return !s || s.loggedIn !== true || s.busy || s.draft || s.uploading
}

export function planPages(
  perf: Rules['perf'], active: string[], visible: Set<string>, pinned: Set<string>,
  mounted: Set<string>, selected: string | undefined, lastSeen: Map<string, number>,
  now: number, hiddenSince: number | null, pressure: boolean
): { wanted: string[]; drop: string[] } {
  const mode = perf.memoryMode
  const onscreen = active.filter(id => visible.has(id))
  const focus = onscreen.find(id => id === selected) ?? onscreen[0]
  const wanted = hiddenSince !== null ? [] : active.filter(id =>
    pinned.has(id) || (mode === 3 ? id === focus : mode === 2 || visible.has(id)))
  const keep = new Set(wanted)
  const background = [...mounted].filter(id => !keep.has(id) && !pinned.has(id))
  const age = (id: string): number => now - (lastSeen.get(id) ?? now)
  background.sort((a, b) => age(a) - age(b))
  const drop = background.filter((id, rank) => {
    if (pressure) return true
    if (hiddenSince !== null) {
      return mode !== 2 && now - hiddenSince >= (mode === 1 ? 60000 : 30000)
    }
    const offscreen = active.includes(id)
    if (mode === 3 && offscreen) return true
    const grace = mode === 1 ? (offscreen ? 15000 : 10000) : 0
    if (age(id) < grace) return false
    const ttl = mode === 2 ? 300000 : perf.hibernateAfterMin * 60000
    return (ttl > 0 && age(id) >= ttl) || (perf.warmPoolSize !== 0 && rank >= perf.warmPoolSize)
  })
  return { wanted, drop }
}
