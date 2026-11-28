import { createHash } from 'node:crypto'
import type { LoreWorkItem } from './work.js'

export const BLOCKED_EVENT = 'ticket.high_priority_blocked'

export interface BlockedChange {
  id: string
  key: string
  at: string
}

/** Rewind the history so priority is evaluated at the time of each change. */
export function blockedChanges(items: LoreWorkItem[]): BlockedChange[] {
  const changes: BlockedChange[] = []
  for (const item of items) {
    let status: unknown = item.status
    let priority: unknown = item.priority
    const ticketChanges: BlockedChange[] = []
    const duplicates = new Map<string, number>()
    for (const h of [...item.history].reverse()) {
      const delta = h.change
      if (!delta) continue
      const fromStatus = Array.isArray(delta.status) ? delta.status[0] : status
      const fromPriority = Array.isArray(delta.priority) ? delta.priority[0] : priority
      if (status === 'blocked' && priority === 'P1' && (delta.created || fromStatus !== status || fromPriority !== priority)
          && Number.isFinite(Date.parse(h.at))) {
        const id = h.id ?? createHash('sha256').update(JSON.stringify([h.at, h.by, h.via, delta, h.reason])).digest('hex')
        ticketChanges.push({ id, at: new Date(h.at).toISOString(), key: item.key })
      }
      status = fromStatus
      priority = fromPriority
    }
    for (const change of ticketChanges.reverse()) {
      const occurrence = duplicates.get(change.id) ?? 0
      duplicates.set(change.id, occurrence + 1)
      changes.push({ ...change, id: JSON.stringify([item.key, change.id, occurrence]) })
    }
  }
  return changes.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
}
