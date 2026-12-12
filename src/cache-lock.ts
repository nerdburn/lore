import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * One writer at a time per working copy, across processes. Git refuses a
 * second command while another holds index.lock ("Unable to create
 * index.lock: File exists"), and an agent machine routinely runs several lore
 * commands against one cache clone at the same moment (two dispatch jobs on
 * one project, a dispatch and a task hook). They wait here instead of failing.
 *
 * The lock is a directory under .git (mkdir is atomic). It is re-entrant
 * within a process, and a lock whose holder has died or that is older than
 * STALE_MS is taken over.
 */
const STALE_MS = 10 * 60_000
const POLL_MS = 100
const held = new Map<string, number>()

const waitMs = () => Number(process.env.LORE_LOCK_WAIT_MS ?? 120_000)

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function stale(dir: string): boolean {
  try {
    const owner = JSON.parse(readFileSync(join(dir, 'owner'), 'utf8')) as { pid?: number }
    if (typeof owner.pid === 'number' && !alive(owner.pid)) return true
  } catch {
    /* no owner file yet: the holder is between mkdir and write, or it died there — age decides */
  }
  try {
    return Date.now() - statSync(dir).mtimeMs > STALE_MS
  } catch {
    return false // gone: the next mkdir settles it
  }
}

/** Take the lock on a working copy; the returned function releases it. No-op outside a git working copy. */
export function lockCache(root: string): () => void {
  const gitDir = join(root, '.git')
  if (!existsSync(gitDir)) return () => {}
  const depth = held.get(root) ?? 0
  if (depth > 0) {
    held.set(root, depth + 1)
    return () => release(root)
  }
  const dir = join(gitDir, 'lore-write.lock')
  const deadline = Date.now() + waitMs()
  for (;;) {
    try {
      mkdirSync(dir)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      if (stale(dir)) {
        rmSync(dir, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) throw new Error(`another lore command is still writing to ${root} (waited ${Math.round(waitMs() / 1000)}s)`)
      sleep(POLL_MS)
    }
  }
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
  held.set(root, 1)
  return () => release(root)
}

function release(root: string): void {
  const depth = held.get(root) ?? 0
  if (depth > 1) {
    held.set(root, depth - 1)
    return
  }
  held.delete(root)
  rmSync(join(root, '.git', 'lore-write.lock'), { recursive: true, force: true })
}

export function withCacheLock<T>(root: string, fn: () => T): T {
  const unlock = lockCache(root)
  try {
    return fn()
  } finally {
    unlock()
  }
}

// A command that exits mid-write must not leave the lock for the next one to wait out.
process.on('exit', () => {
  for (const root of [...held.keys()]) rmSync(join(root, '.git', 'lore-write.lock'), { recursive: true, force: true })
})
