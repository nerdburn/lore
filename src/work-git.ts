import { execFileSync } from 'node:child_process'
import { historyDir, parseHistorySegment, parseTicketFile, parseWorkItems, ticketsDir, WORK_DIR, workFile, type HistorySegment, type LoreWorkItem, type TicketFile } from './work.js'

/**
 * Reading the tracker out of Git rather than a working tree: the board and
 * the hosted MCP serve from bare repositories, and a push that lost a race
 * compares three commits. A tracker is a rank file, a file per ticket and a
 * history log, so the thing that names one exact state of it is the Git tree
 * of the directory holding them.
 */

const MAX = 256 * 1024 * 1024
const run = (repo: string, args: string[], input?: string) =>
  execFileSync('git', ['-C', repo, ...args], { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: MAX, ...(input === undefined ? {} : { input }) })

/** The Git id of the tracker's state at `rev`, or null when that commit has no table for `prefix`. */
export function trackerOid(repo: string, prefix: string, rev = 'HEAD'): string | null {
  if (!run(repo, ['ls-tree', rev, '--', workFile(prefix)]).toString()) return null
  return run(repo, ['rev-parse', '--verify', `${rev}:${WORK_DIR}`]).toString().trim()
}

// Parsed ticket and log files by Git id. A move changes one ticket's file and adds to
// one day's log, so a tracker read after it parses those two files and nothing else.
const SEGMENTS = new Map<string, { segment?: HistorySegment; ticket?: TicketFile; bytes: number }>()
const SEGMENTS_MAX_BYTES = 96 * 1024 * 1024
let segmentBytes = 0

/**
 * The table text and parsed history behind an id from `trackerOid`. An id
 * may also be the table's own blob, which is what named a tracker before
 * history had its own files; cursors handed out then still resolve.
 */
function trackerParts(repo: string, oid: string, prefix: string): { table: string; history: HistorySegment[]; tickets: TicketFile[] } | null {
  if (run(repo, ['cat-file', '-t', oid]).toString().trim() === 'blob') return { table: run(repo, ['cat-file', 'blob', oid]).toString(), history: [], tickets: [] }
  const table = workFile(prefix).slice(WORK_DIR.length + 1)
  const log = historyDir(prefix).slice(WORK_DIR.length + 1) + '/'
  const files = ticketsDir(prefix).slice(WORK_DIR.length + 1) + '/'
  const isLog = (path: string) => path.startsWith(log) && path.endsWith('.jsonl')
  const isTicket = (path: string) => path.startsWith(files) && path.endsWith('.json')
  const entries = run(repo, ['ls-tree', '-rz', oid]).toString().split('\0').filter(Boolean)
    .map((line) => { const [meta, path] = line.split('\t'); const [, type, id] = meta.split(' '); return { type, id, path } })
    .filter((e) => e.type === 'blob' && (e.path === table || isLog(e.path) || isTicket(e.path)))
    .sort((a, b) => a.path.localeCompare(b.path))
  if (!entries.some((e) => e.path === table)) return null
  const wanted = entries.filter((e) => e.path === table || !SEGMENTS.has(e.id))
  const output = run(repo, ['cat-file', '--batch'], wanted.map((e) => e.id).join('\n') + '\n')
  let offset = 0
  let tableText = ''
  for (const e of wanted) {
    const end = output.indexOf(10, offset)
    const [id, type, size] = output.subarray(offset, end).toString().split(' ')
    const length = Number(size)
    if (id !== e.id || type !== 'blob' || !Number.isSafeInteger(length)) throw new Error('git returned an unreadable object while reading the tracker')
    const text = output.subarray(end + 1, end + 1 + length).toString()
    if (e.path === table) tableText = text
    else {
      SEGMENTS.set(e.id, isLog(e.path) ? { segment: parseHistorySegment(text, e.path), bytes: length } : { ticket: parseTicketFile(text, e.path), bytes: length })
      segmentBytes += length
    }
    offset = end + length + 2
  }
  const history = entries.filter((e) => isLog(e.path)).map((e) => SEGMENTS.get(e.id)!.segment!)
  const tickets = entries.filter((e) => isTicket(e.path)).map((e) => SEGMENTS.get(e.id)!.ticket!)
  while (segmentBytes > SEGMENTS_MAX_BYTES) {
    const oldest = SEGMENTS.keys().next().value!
    segmentBytes -= SEGMENTS.get(oldest)!.bytes
    SEGMENTS.delete(oldest)
  }
  return { table: tableText, history, tickets }
}

export function trackerItems(repo: string, oid: string, prefix: string): LoreWorkItem[] {
  const parts = trackerParts(repo, oid, prefix)
  return parts ? parseWorkItems(parts.table, parts.history, parts.tickets) : []
}

/** The tracker as committed at `rev`; no table there is no tickets. */
export function committedWorkItems(repo: string, prefix: string, rev = 'HEAD'): LoreWorkItem[] {
  const oid = trackerOid(repo, prefix, rev)
  return oid ? trackerItems(repo, oid, prefix) : []
}
