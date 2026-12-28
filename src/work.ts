import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { parse, stringify } from 'yaml'
import type { LoreConfig } from './config.js'
import { rankByOverlap, relevantCount } from './relevance.js'
import { slackMessageRef } from './connectors/slack.js'
import { readWorkTable as readGithubTable, type WorkItem as GithubItem } from './connectors/github.js'
import { readWorkTable as readJiraTable, type JiraWorkItem } from './connectors/jira.js'
import { readWorkTable as readLinearTable, type LinearWorkItem } from './connectors/linear.js'

/**
 * The lore work tracker, under `context/work/lore/`: `<PREFIX>.yaml` is the
 * rank (one ticket key per line), `<PREFIX>.tickets/<KEY>.json` is each
 * ticket, and `<PREFIX>.history/` is the log of every move.
 *
 * Lore is the tracker of record for every project. Jira and GitHub Issues
 * are inputs: `lore sync` mirrors their open issues into this table
 * (`mirrorExternal`) and records each later tracker change as evidence; the
 * fold then reviews items against the whole conversation and may move,
 * reprioritise or re-rank them when the evidence is unambiguous
 * (`applyFoldChanges`); people and agents write through `lore work` and the
 * MCP tools. Whoever moves an item, the move lands in its `history` with
 * who, when, through which surface, why, and the evidence — the paper trail
 * that makes an inferred status trustworthy and, later, lets `lore push`
 * write lore's state back to the external tracker.
 *
 * The order of the keys in `<PREFIX>.yaml` is rank. `state` is derived from `status` so recall's counts
 * (open vs closed) work on this table exactly as on the external ones.
 * Deliberately absent: estimates and SOW weeks — tickets are delivery
 * tracking, not capacity burn.
 */

export const WORK_DIR = 'context/work/lore'

export type WorkStatus = 'todo' | 'in_progress' | 'blocked' | 'review' | 'done' | 'archived'
export const WORK_STATUSES: WorkStatus[] = ['todo', 'in_progress', 'blocked', 'review', 'done', 'archived']
export type WorkPriority = 'P1' | 'P2' | 'P3'
export const WORK_PRIORITIES: WorkPriority[] = ['P1', 'P2', 'P3']
/** The surface a change came through. `web` = the board (`lore www`); `slack` = a team member's 👍/✅ reaction; `sync` = mirrored from a tracker; `fold` = the LLM's inference. */
export type WorkVia = 'cli' | 'mcp' | 'web' | 'slack' | 'sync' | 'fold'
export type WorkState = 'open' | 'closed'

export interface ExternalRef {
  system: 'jira' | 'github' | 'linear'
  /** Stable identity for matching: "jira:INPT-123", "github:owner/repo#42". */
  id: string
  /** The tracker's own key: "INPT-123", "#42". */
  key: string
  url: string
  /** The tracker's status name as last seen ("In Review", "open"). */
  status: string
  /** The tracker's coarse state: Jira status category, GitHub open/closed. */
  category: string
  /** The tracker's own labels as last mirrored — so sync can tell them from labels added in lore. */
  labels?: string[]
}

export interface WorkHistoryEntry {
  /** Immutable identity for new mutations; legacy history has no ID. */
  id?: string
  /** Groups status/rank mutations from the same user action. */
  operation_id?: string
  /** ISO 8601. */
  at: string
  /** OS user / --by; "lore-sync" for mirroring; "lore-extract" for the fold. */
  by: string
  via: WorkVia
  /** What changed: `{created: true}` or `{field: [from, to]}` per field; `related_prs` holds a `RelatedPrDelta`. */
  change: Record<string, unknown>
  reason: string
  sources?: string[]
  confidence?: 'high'
  /** For fold changes: the date of the evidence, so a later human decision is not overridden. */
  evidence_date?: string
}

export interface ProjectItemRef {
  kind: 'github-project-item'
  ref: string
  project: string
  url: string
  last_sync: { status?: WorkStatus; title?: string; body_hash?: string }
}

/**
 * Who is working a ticket right now. A ticket has at most one claim, and a
 * claim never lapses on its own: a silent holder is reported as stale, and
 * only an explicit release or forced takeover frees the ticket — an
 * automatic timeout would let two runs work the same ticket at once.
 */
export interface WorkClaim {
  /** The runner or agent holding it, e.g. "enso:athena". */
  holder: string
  /** The holder's own id for this run, e.g. an enso task "WEB-12". */
  ref?: string
  /** Where the run is in the holder's workflow: "build", "review", "qa"… */
  stage?: string
  url?: string
  /** ISO 8601: when the claim was taken, and when the holder last confirmed it. */
  since: string
  renewed: string
  /** ISO 8601: when a stale-claim alert went out, so it is sent once per silence. */
  stale_notified?: string
}

/** Hours without a renewal before a claim is reported as stale. */
export const CLAIM_STALE_HOURS = 6

export function describeClaim(claim: Pick<WorkClaim, 'holder' | 'ref' | 'stage'> | undefined): string | null {
  if (!claim) return null
  return `${claim.holder}${claim.ref ? ` ${claim.ref}` : ''}${claim.stage ? ` @${claim.stage}` : ''}`
}

export function claimIsStale(claim: Pick<WorkClaim, 'renewed'>, now = Date.now(), hours = CLAIM_STALE_HOURS): boolean {
  const renewed = Date.parse(claim.renewed)
  return Number.isFinite(renewed) && now - renewed > hours * 3_600_000
}

/**
 * Open tickets whose run has gone quiet. Only a claim that names a run
 * (`ref`) is expected to keep confirming itself: a runner heartbeats, a
 * person or a chat session that claimed a ticket does not, and their silence
 * says nothing.
 */
export function staleClaims(items: LoreWorkItem[], now = Date.now(), hours = CLAIM_STALE_HOURS): LoreWorkItem[] {
  return items.filter((i) => i.claim?.ref && i.state === 'open' && claimIsStale(i.claim, now, hours))
}

export interface LoreWorkItem {
  key: string
  title: string
  /** Optional markdown body — what the ticket is, for people reading it on the board. */
  description?: string
  status: WorkStatus
  state: WorkState
  priority?: WorkPriority
  assignee?: string
  labels: string[]
  /** The derived request this was promoted from. */
  request?: string
  /** Other client asks explicitly linked to this ticket. */
  linked_requests?: string[]
  external?: ExternalRef
  /** The run working this ticket now, if any. */
  claim?: WorkClaim
  /** Project links are additive: legacy external issue links keep their shape. */
  project_items?: ProjectItemRef[]
  /** Delivery evidence, separate from the human/tracker-owned description. */
  related_prs?: RelatedPullRequest[]
  sources: string[]
  /** ISO dates. */
  created: string
  updated: string
  history: WorkHistoryEntry[]
}

export interface RelatedPullRequest {
  url: string
  repo: string
  number: number
  title: string
  status: 'draft' | 'open' | 'closed' | 'merged'
  updated_at: string
  merged_at?: string
  matched_by: 'reference' | 'jev'
  reason: string
  /** Relevance and whole-task coverage are separate judgments. */
  relevance?: number
  coverage?: number
  /** Fingerprint of the ticket requirements and PR evidence last considered. */
  evidence_hash?: string
}

/**
 * What one delivery update did to a ticket's related PRs. History records
 * the difference, never the lists: a ticket with thirty linked PRs is
 * re-evaluated whenever one of them moves, and a before-and-after copy of
 * every link on each of those entries grew one tracker file to 15 MB, 90% of
 * it these copies (Marble, 2026-12-01), which every ticket write then had to
 * parse and rewrite. The delta loses nothing: replaying a ticket's deltas in
 * order rebuilds each list.
 */
export interface RelatedPrDelta {
  added?: RelatedPullRequest[]
  removed?: RelatedPullRequest[]
  /** By PR URL: `{field: [from, to]}`, null where the field was absent. */
  changed?: Record<string, Record<string, [unknown, unknown]>>
}

export function relatedPrDelta(before: RelatedPullRequest[] = [], after: RelatedPullRequest[] = []): RelatedPrDelta {
  const was = new Map(before.map((p) => [p.url, p]))
  const now = new Map(after.map((p) => [p.url, p]))
  const added = after.filter((p) => !was.has(p.url))
  const removed = before.filter((p) => !now.has(p.url))
  const changed: Record<string, Record<string, [unknown, unknown]>> = {}
  for (const link of after) {
    const old = was.get(link.url) as unknown as Record<string, unknown> | undefined
    if (!old) continue
    const cur = link as unknown as Record<string, unknown>
    const fields: Record<string, [unknown, unknown]> = {}
    for (const f of new Set([...Object.keys(old), ...Object.keys(cur)])) {
      if (JSON.stringify(old[f] ?? null) !== JSON.stringify(cur[f] ?? null)) fields[f] = [old[f] ?? null, cur[f] ?? null]
    }
    if (Object.keys(fields).length) changed[link.url] = fields
  }
  return { ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}), ...(Object.keys(changed).length ? { changed } : {}) }
}

/** Entries written before the delta form hold `[before, after]`; every reader sees the delta, and the next write stores it. */
function compactLegacyDelivery(history: WorkHistoryEntry[]): void {
  for (const h of history) {
    const v = h.change?.related_prs
    if (Array.isArray(v) && v.length === 2 && v.every((side) => side === null || Array.isArray(side))) {
      h.change.related_prs = relatedPrDelta(v[0] ?? [], v[1] ?? [])
    }
  }
}

/** Recall's compact view: no history, just who last touched it and why. */
export interface WorkItemSummary extends Omit<LoreWorkItem, 'history'> {
  last?: { at: string; by: string; via: WorkVia; reason: string }
  /** Lore and the external tracker disagree on done-ness — what a write-back would act on. */
  drift?: boolean
}

export const HUMAN_VIAS: WorkVia[] = ['cli', 'mcp', 'web', 'slack']

// ---- prefix / file ----

/** "CareMobi" → "CAR", "Coffee Contracts" → "CC", "Jointly" → "JOI". */
export function deriveWorkPrefix(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  let p = (words.length >= 2 ? words.map((w) => w[0]).join('').slice(0, 6) : (words[0] ?? '').slice(0, 3)).toUpperCase()
  p = p.replace(/^[^A-Z]+/, '')
  while (p.length < 2) p += 'L'
  return p.slice(0, 6)
}

export function workPrefix(config: Pick<LoreConfig, 'project' | 'client' | 'work'>): string {
  return config.work?.prefix ?? deriveWorkPrefix(config.client?.name ?? config.project)
}

export function workFile(prefix: string): string {
  return `${WORK_DIR}/${prefix}.yaml`
}

export function stateFor(status: WorkStatus): WorkState {
  return status === 'done' || status === 'archived' ? 'closed' : 'open'
}

/** Where a table's history is kept: one append-only file per day, in a folder per month. */
export function historyDir(prefix: string): string {
  return `${WORK_DIR}/${prefix}.history`
}

/** Where a tracker's tickets are kept: one file per ticket. */
export function ticketsDir(prefix: string): string {
  return `${WORK_DIR}/${prefix}.tickets`
}

export function readWorkItems(root: string, prefix: string): LoreWorkItem[] {
  const path = join(root, workFile(prefix))
  if (!existsSync(path)) return []
  const log = diskLog(root, prefix)
  return assemble(readFileSync(path, 'utf8'), diskTickets(root, prefix).map((f) => f.file)).map((entry) => handOut(entry, log.byKey.get(entry.item.key), log))
}

/**
 * What says whether the tracker on disk is still the one a caller read: the
 * rank file's text and each ticket file's size and time.
 */
export function workStamp(root: string, prefix: string): string {
  const path = join(root, workFile(prefix))
  if (!existsSync(path)) return ''
  return createHash('sha1').update(readFileSync(path)).update(diskTickets(root, prefix).map((f) => f.signature).join('|')).digest('hex')
}

/**
 * History is the record of every move, and it only grows: Merrin's 374
 * tickets carried 7,890 entries, 8 MB of YAML that every ticket read parsed
 * and every ticket write rewrote and committed (2026-12-27). So it is kept
 * apart from the table, as JSON lines that are only ever appended to — one
 * file per hour (`2026-12/27/14.jsonl`), so a write touches a small file and
 * earlier hours never change again. A month in one file was tried first: on
 * Merrin that file reached 3.5 MB, and each of some 580 writes a day would
 * have committed a new copy of it. A day in one file was next, and by evening
 * that was 145–220 KB stored again by every move, most of what a move added
 * to the repository once tickets had their own files (2026-12-28). Each line
 * is a history entry plus the ticket's `key` and its position in that
 * ticket's history (`seq`).
 *
 * A table may still carry history inside its tickets: that is how it was
 * stored before, and how a client on an older lore writes it. Readers take
 * both, and the next write moves those entries to the log.
 */
interface LogLine {
  key: string
  seq: number
  entry: WorkHistoryEntry
}

function parseLogLines(text: string, where: string): LogLine[] {
  const lines: LogLine[] = []
  let start = 0
  while (start < text.length) {
    let end = text.indexOf('\n', start)
    if (end === -1) end = text.length
    if (end > start) {
      let row: unknown
      try {
        row = JSON.parse(text.slice(start, end))
      } catch (cause) {
        throw new Error(`Invalid work history in ${where}; refusing to discard ticket records`, { cause })
      }
      const { key, seq, ...entry } = row as { key?: unknown; seq?: unknown } & WorkHistoryEntry
      if (typeof key !== 'string' || typeof entry.at !== 'string') throw new Error(`Invalid work history in ${where}: every line needs a ticket key and a time`)
      lines.push({ key, seq: typeof seq === 'number' ? seq : Number.MAX_SAFE_INTEGER, entry: { ...entry, change: entry.change ?? {} } })
    }
    start = end + 1
  }
  return lines
}

/** Each ticket's entries in the order they were recorded. Two clones may record the same entry; it is kept once. */
function groupLog(lines: LogLine[]): Map<string, WorkHistoryEntry[]> {
  const rows = new Map<string, LogLine[]>()
  for (const line of lines) {
    const list = rows.get(line.key)
    if (list) list.push(line)
    else rows.set(line.key, [line])
  }
  const byKey = new Map<string, WorkHistoryEntry[]>()
  for (const [key, list] of rows) {
    const ordered = list.map((line, n) => ({ line, n })).sort((a, b) => a.line.seq - b.line.seq || a.line.entry.at.localeCompare(b.line.entry.at) || a.n - b.n)
    const ids = new Set<string>()
    const entries: WorkHistoryEntry[] = []
    for (const { line } of ordered) {
      if (line.entry.id) {
        if (ids.has(line.entry.id)) continue
        ids.add(line.entry.id)
      }
      entries.push(line.entry)
    }
    byKey.set(key, entries)
  }
  return byKey
}

/** A history log's text (the month files one after another) → each ticket's entries. */
export function parseHistoryLog(text: string): Map<string, WorkHistoryEntry[]> {
  return groupLog(parseLogLines(text, 'the history log'))
}

/** One file of the log, parsed. Opaque to callers, who keep it by the file's Git id and hand a list of them to `parseWorkItems`. */
export type HistorySegment = LogLine[]
export function parseHistorySegment(text: string, where: string): HistorySegment {
  return parseLogLines(text, where)
}

/** The log's files under `dir`: `YYYY-MM/DD/HH.jsonl`, `YYYY-MM/DD.jsonl` from when a day was one file, and any at the top (entries without a date). */
function logFiles(dir: string, under = ''): string[] {
  if (!existsSync(dir)) return []
  const files: string[] = []
  for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...logFiles(dir, `${under}${entry.name}/`))
    else if (entry.name.endsWith('.jsonl')) files.push(under + entry.name)
  }
  return files.sort()
}

interface DiskLog {
  /** Which files it was read from and how large each was: a changed log is a different object. */
  signature: string
  byKey: Map<string, WorkHistoryEntry[]>
}
const SEGMENTS = new Map<string, { signature: string; lines: LogLine[]; bytes: number }>()
const SEGMENTS_MAX_BYTES = 64 * 1024 * 1024
let segmentBytes = 0
const DISK_LOGS = new Map<string, DiskLog>()

/** The log as it is on disk now. The same object comes back until a file in it changes. */
function diskLog(root: string, prefix: string): DiskLog {
  const dir = join(root, historyDir(prefix))
  const names = logFiles(dir)
  const parts = names.map((name) => {
    const path = join(dir, name)
    const stat = statSync(path)
    return { path, signature: `${name}:${stat.size}:${stat.mtimeMs}`, bytes: stat.size }
  })
  const signature = parts.map((p) => p.signature).join('|')
  const previous = DISK_LOGS.get(dir)
  if (previous?.signature === signature) return previous
  const lines: LogLine[] = []
  for (const part of parts) {
    let segment = SEGMENTS.get(part.path)
    if (segment?.signature !== part.signature) {
      if (segment) segmentBytes -= segment.bytes
      segment = { signature: part.signature, lines: parseLogLines(readFileSync(part.path, 'utf8'), part.path), bytes: part.bytes }
      SEGMENTS.set(part.path, segment)
      segmentBytes += part.bytes
    }
    for (const line of segment.lines) lines.push(line)
  }
  if (segmentBytes > SEGMENTS_MAX_BYTES) {
    SEGMENTS.clear()
    segmentBytes = 0
  }
  const log = { signature, byKey: groupLog(lines) }
  DISK_LOGS.set(dir, log)
  if (DISK_LOGS.size > 64) DISK_LOGS.delete(DISK_LOGS.keys().next().value!)
  return log
}

/** What a caller's ticket had in the log when it was read, to tell which entries a write has to add. */
const LOGGED = new WeakMap<LoreWorkItem, { known: Set<WorkHistoryEntry>; log?: DiskLog }>()

const entryIdentity = (h: WorkHistoryEntry) => JSON.stringify([h.at, h.by, h.via, h.change])

/** The entries of `history` that `logged` does not already hold. */
function notLogged(history: WorkHistoryEntry[], logged: WorkHistoryEntry[]): WorkHistoryEntry[] {
  if (history.length === 0) return []
  if (logged.length === 0) return history
  const ids = new Set(logged.flatMap((h) => (h.id ? [h.id] : [])))
  const all = new Set(logged.map(entryIdentity))
  const unnamed = new Set(logged.filter((h) => !h.id).map(entryIdentity))
  return history.filter((h) => (h.id ? !ids.has(h.id) && !unnamed.has(entryIdentity(h)) : !all.has(entryIdentity(h))))
}

/** A caller's own copy of a ticket: its logged history first, then anything the table itself still carries. */
function handOut(entry: ParsedTicket, logged: WorkHistoryEntry[] | undefined, log?: DiskLog): LoreWorkItem {
  const item = structuredClone(entry.item)
  const fromLog = logged ? structuredClone(logged) : []
  item.history = [...fromLog, ...notLogged(item.history, fromLog)]
  LOGGED.set(item, { known: new Set(fromLog), log })
  return item
}

const HISTORY_HOUR = /^(\d{4}-\d\d)-(\d\d)(?:T(\d\d))?/

/** Add to the log whatever each ticket's history holds that the log does not. */
function appendHistory(root: string, prefix: string, items: LoreWorkItem[]): void {
  const log = diskLog(root, prefix)
  const files = new Map<string, string>()
  for (const item of items) {
    const logged = log.byKey.get(item.key) ?? []
    const read = LOGGED.get(item)
    const fresh = read && read.log === log ? item.history.filter((h) => !read.known.has(h)) : notLogged(item.history, logged)
    fresh.forEach((entry, n) => {
      const hour = HISTORY_HOUR.exec(entry.at)
      const file = !hour ? 'undated.jsonl' : hour[3] ? `${hour[1]}/${hour[2]}/${hour[3]}.jsonl` : `${hour[1]}/${hour[2]}.jsonl`
      files.set(file, (files.get(file) ?? '') + JSON.stringify({ key: item.key, seq: logged.length + n, ...entry }) + '\n')
    })
  }
  if (files.size) {
    const dir = join(root, historyDir(prefix))
    for (const [file, text] of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      appendFileSync(join(dir, file), text)
    }
  }
  // The caller may write these same tickets again: everything they hold is now logged.
  const after = files.size ? diskLog(root, prefix) : log
  for (const item of items) LOGGED.set(item, { known: new Set(item.history), log: after })
}

/**
 * A ticket write costs what it takes to parse and re-serialize the table, and
 * YAML is slow at both (about half a second per megabyte on the host), so a
 * 4 MB table made every write a two-second pause for the whole server. The
 * file stays one table, but it is read and written a ticket at a time: the
 * text is cut at each top-level entry, each entry is parsed once and
 * remembered by its content, and a write re-serializes only the tickets the
 * caller changed, reusing the stored text of the rest. Keyed on content, so
 * a file changed by anyone is never served stale.
 *
 * That left the first read in a process, which parsed every ticket: 0.45 s
 * for Merrin's 1.3 MB table even with history out of it (2026-12-28), paid
 * by every CLI call, sync run and board snapshot. So a ticket is now stored
 * as one line of JSON after its `- `. JSON is YAML, so the file is the same
 * table to any YAML reader, including a client on an older lore, and this
 * one reads such a line a hundred times faster. Entries in block YAML (the
 * earlier form, and what an older client writes) read as before and are
 * stored as a line on the next write.
 */
interface ParsedTicket {
  item: LoreWorkItem
  /** The item as parsed, without its history, to tell whether a caller's copy still matches it. */
  json: string
  /** The entry's text in a table; absent for a ticket file, and when the table could not be cut into entries. */
  chunk?: string
}
const TICKETS = new Map<string, ParsedTicket>()
const TICKETS_MAX_BYTES = 32 * 1024 * 1024
let ticketBytes = 0

/** The text of each top-level entry, or undefined when the table is not laid out one entry after another. */
function splitTable(body: string): string[] | undefined {
  if (body.trim() === '[]') return []
  if (!body.startsWith('- ')) return undefined
  const chunks: string[] = []
  let start = 0
  for (let line = body.indexOf('\n') + 1; line > 0 && line < body.length; line = body.indexOf('\n', line) + 1) {
    const c = body[line]
    if (c === '-' && body[line + 1] === ' ') {
      chunks.push(body.slice(start, line))
      start = line
    } else if (c !== ' ' && c !== '\n') return undefined
  }
  chunks.push(body.slice(start))
  return chunks
}

function validTicket(item: unknown): item is Partial<LoreWorkItem> & { key: string; title: string } {
  const i = item as { key?: unknown; title?: unknown } | null
  return typeof i?.key === 'string' && typeof i.title === 'string'
}

function normalizeTicket(i: Partial<LoreWorkItem> & { key: string; title: string }): LoreWorkItem {
  const status = (WORK_STATUSES as string[]).includes(String(i.status)) ? (i.status as WorkStatus) : 'todo'
  const item = {
    ...i,
    key: i.key,
    title: i.title,
    status,
    state: stateFor(status),
    labels: Array.isArray(i.labels) ? i.labels.map(String) : [],
    sources: Array.isArray(i.sources) ? i.sources.map(String) : [],
    history: Array.isArray(i.history) ? (i.history as WorkHistoryEntry[]) : [],
    created: String(i.created ?? ''),
    updated: String(i.updated ?? ''),
  }
  compactLegacyDelivery(item.history)
  return item
}

/** A ticket as the table stores it: everything but its history. */
function tableRow(item: LoreWorkItem): Omit<LoreWorkItem, 'history'> {
  const { history: _history, ...row } = item
  return row
}
const tableJson = (item: LoreWorkItem) => JSON.stringify(tableRow(item))

/** A table that holds its tickets. Shared, never handed out: callers get copies from `parseWorkItems`. */
function parseTickets(text: string): ParsedTicket[] {
  if (text === '') return []
  const body = text.replace(/^(#.*\n)+/, '')
  const chunks = splitTable(body)
  const entries: ParsedTicket[] = []
  if (chunks) {
    for (const chunk of chunks) {
      const digest = createHash('sha1').update(chunk).digest('hex')
      let entry = TICKETS.get(digest)
      if (entry) {
        TICKETS.delete(digest)
        TICKETS.set(digest, entry)
      } else {
        let parsed: unknown
        try {
          parsed = chunk.startsWith('- {') ? [JSON.parse(chunk.slice(2))] : parse(chunk)
        } catch {
          try {
            parsed = parse(chunk)
          } catch {
            parsed = undefined
          }
        }
        // Anything unexpected is judged on the whole table below, which says what is wrong.
        if (!Array.isArray(parsed) || parsed.length !== 1 || !validTicket(parsed[0])) return parseWholeTable(body)
        const item = normalizeTicket(parsed[0])
        entry = { item, json: tableJson(item), chunk }
        TICKETS.set(digest, entry)
        ticketBytes += chunk.length
        while (ticketBytes > TICKETS_MAX_BYTES) {
          const oldest = TICKETS.keys().next().value!
          ticketBytes -= TICKETS.get(oldest)!.chunk!.length
          TICKETS.delete(oldest)
        }
      }
      entries.push(entry)
    }
  } else entries.push(...parseWholeTable(body))
  const keys = new Set<string>()
  for (const { item } of entries) {
    if (keys.has(item.key)) throw new Error(`Invalid work tracker: duplicate key ${item.key}`)
    keys.add(item.key)
  }
  return entries
}

function parseWholeTable(body: string): ParsedTicket[] {
  let parsed: unknown
  try {
    parsed = parse(body)
  } catch (cause) {
    throw new Error('Invalid work tracker YAML; refusing to discard ticket records', { cause })
  }
  if (!Array.isArray(parsed)) throw new Error('Invalid work tracker: expected a list of tickets')
  const keys = new Set<string>()
  for (const item of parsed) {
    if (!validTicket(item)) throw new Error('Invalid work tracker: every ticket must have a key and title')
    if (keys.has(item.key)) throw new Error(`Invalid work tracker: duplicate key ${item.key}`)
    keys.add(item.key)
  }
  return parsed.map((raw) => {
    const item = normalizeTicket(raw)
    return { item, json: tableJson(item) }
  })
}

/**
 * A table held every ticket, so each ticket write stored a new copy of all
 * of them: about 400 KB added to Merrin's repository per move even as one
 * line per ticket, some 580 times a day (2026-12-28). So a ticket is its own
 * file, `<PREFIX>.tickets/<KEY>.json`, and a move stores that one file. What
 * is left of the table is the rank: `<PREFIX>.yaml` lists the keys in order.
 *
 * A lore from before this reads that list as a table without tickets in it
 * and stops ("every ticket must have a key and title") rather than treating
 * the project as empty and numbering new tickets from 1. A table that still
 * holds its tickets reads as before, and the next write gives each its file.
 */
const TICKET_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** One ticket file, parsed. Opaque to callers, who keep it by the file's Git id and hand a list of them to `parseWorkItems`. */
export interface TicketFile {
  entry: ParsedTicket
}

export function parseTicketFile(text: string, where: string): TicketFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`Invalid ticket file ${where}; refusing to discard ticket records`, { cause })
  }
  if (!validTicket(parsed)) throw new Error(`Invalid ticket file ${where}: a ticket must have a key and title`)
  const item = normalizeTicket(parsed)
  return { entry: { item, json: tableJson(item) } }
}

/** A ticket's file: readable, and a change to one field is a change to one line. */
const ticketText = (item: LoreWorkItem) => JSON.stringify(tableRow(item), null, 2) + '\n'

/** The keys a rank file lists, or undefined when the text is a table holding the tickets themselves. */
function parseRank(body: string): string[] | undefined {
  if (body.trim() === '[]') return []
  // Nothing at all after the header is a cut-off file, which the table reader refuses.
  if (body.trim() === '') return undefined
  const keys: string[] = []
  for (const line of body.split('\n')) {
    if (line === '') continue
    if (!line.startsWith('- ') || !TICKET_KEY.test(line.slice(2))) return undefined
    keys.push(line.slice(2))
  }
  return keys
}

const keyNumber = (key: string) => Number(/(\d+)$/.exec(key)?.[1] ?? Number.MAX_SAFE_INTEGER)

/** The tracker's tickets in rank order, from its rank file (or older table) and its ticket files. */
function assemble(text: string, files: TicketFile[] | undefined): ParsedTicket[] {
  const rank = parseRank(text.replace(/^(#.*\n)+/, ''))
  if (!rank) return parseTickets(text)
  const byKey = new Map<string, ParsedTicket>()
  for (const { entry } of files ?? []) {
    if (byKey.has(entry.item.key)) throw new Error(`Invalid work tracker: duplicate key ${entry.item.key}`)
    byKey.set(entry.item.key, entry)
  }
  const entries: ParsedTicket[] = []
  const ranked = new Set<string>()
  for (const key of rank) {
    if (ranked.has(key)) throw new Error(`Invalid work tracker: duplicate key ${key}`)
    ranked.add(key)
    const entry = byKey.get(key)
    if (!entry) throw new Error(`Invalid work tracker: ${key} is ranked but has no ticket file; refusing to discard ticket records`)
    entries.push(entry)
  }
  // A ticket with a file is a ticket: one the rank does not list yet (two clones each added one) goes last.
  const unranked = [...byKey.keys()].filter((key) => !ranked.has(key)).sort((a, b) => keyNumber(a) - keyNumber(b) || a.localeCompare(b))
  for (const key of unranked) entries.push(byKey.get(key)!)
  return entries
}

interface DiskTicket {
  signature: string
  text: string
  file: TicketFile
}
const DISK_TICKETS = new Map<string, DiskTicket>()
const DISK_TICKETS_MAX = 50_000

/** The ticket files on disk now, each parsed once per version of the file. */
function diskTickets(root: string, prefix: string): DiskTicket[] {
  const dir = join(root, ticketsDir(prefix))
  if (!existsSync(dir)) return []
  const out: DiskTicket[] = []
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue
    const path = join(dir, name)
    const stat = statSync(path)
    const signature = `${name}:${stat.size}:${stat.mtimeMs}`
    let ticket = DISK_TICKETS.get(path)
    if (ticket?.signature !== signature) {
      const text = readFileSync(path, 'utf8')
      const file = parseTicketFile(text, `${ticketsDir(prefix)}/${name}`)
      if (`${file.entry.item.key}.json` !== name) throw new Error(`Invalid ticket file ${ticketsDir(prefix)}/${name}: it holds ${file.entry.item.key}`)
      ticket = { signature, text, file }
      DISK_TICKETS.set(path, ticket)
      if (DISK_TICKETS.size > DISK_TICKETS_MAX) DISK_TICKETS.delete(DISK_TICKETS.keys().next().value!)
    }
    out.push(ticket)
  }
  return out
}

function replaceFile(path: string, text: string): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text)
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

/**
 * A tracker's rank file (or older table) → items, with their history from
 * `history` (the log's text) and from the table itself where it still
 * carries any, and the tickets from `tickets` where the text is a rank.
 * Missing historical files use ''; invalid records must fail closed.
 */
export function parseWorkItems(text: string, history?: string | HistorySegment[], tickets?: TicketFile[]): LoreWorkItem[] {
  const log = typeof history === 'string' ? (history ? parseHistoryLog(history) : undefined) : history?.length ? groupLog(history.flat()) : undefined
  return assemble(text, tickets).map((entry) => handOut(entry, log?.get(entry.item.key)))
}

export function writeWorkItems(root: string, prefix: string, items: LoreWorkItem[]): string {
  const rel = workFile(prefix)
  const path = join(root, rel)
  const keys = new Set(items.map(i => i.key))
  const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  const onDisk = new Map(diskTickets(root, prefix).map((t) => [t.file.entry.item.key, t]))
  const missing = (before === undefined ? [] : assemble(before, [...onDisk.values()].map((t) => t.file))).filter(e => !keys.has(e.item.key))
  if (missing.length) throw new Error(`Refusing to remove ${missing.length} ticket records from ${rel}; archive tickets instead`)
  if (keys.size !== items.length) throw new Error(`Refusing duplicate ticket keys in ${rel}`)
  for (const i of items) {
    if (!validTicket(i)) throw new Error(`Invalid work tracker: every ticket must have a key and title`)
    if (!TICKET_KEY.test(i.key)) throw new Error(`Invalid ticket key ${JSON.stringify(i.key)}: letters, digits, dot, dash and underscore only`)
    i.state = stateFor(i.status)
  }
  const text = `# Lore work tracker (${prefix}) — the tracker of record. Written by \`lore work\`, by \`lore sync\` (mirroring Jira/GitHub) and by the fold.\n` +
      `# Never hand-edit: every change goes through a command so it lands in the item's history (${prefix}.history/).\n` +
      `# This file is the rank, highest first. Each ticket is a file in ${prefix}.tickets/. Reading them needs lore 0.5.18 or later.\n` +
      (items.length ? items.map((i) => `- ${i.key}\n`).join('') : stringify([]))
  // History first: a ticket that says it moved must never lack the entry saying why.
  appendHistory(root, prefix, items)
  // Then the tickets, then the rank that names them: a reader in between sees the
  // tracker as it was (an older table still holds its tickets until it is replaced).
  let made = false
  for (const item of items) {
    const next = ticketText(item)
    if (onDisk.get(item.key)?.text === next) continue
    if (!made) {
      mkdirSync(join(root, ticketsDir(prefix)), { recursive: true })
      made = true
    }
    replaceFile(join(root, ticketsDir(prefix), `${item.key}.json`), next)
  }
  if (before !== text) {
    mkdirSync(join(root, WORK_DIR), { recursive: true })
    replaceFile(path, text)
  }
  return rel
}

/** CAR-1, CAR-2… continuing from the highest existing key; a deleted or archived key is never reused. */
export function nextKey(items: LoreWorkItem[], prefix: string): string {
  let max = 0
  for (const i of items) {
    const n = Number(new RegExp(`^${prefix}-(\\d+)$`).exec(i.key)?.[1])
    if (n > max) max = n
  }
  return `${prefix}-${max + 1}`
}

export interface WorkMergeResult {
  items: LoreWorkItem[]
  /** Our new items whose key the other side had already taken: old key → new key. */
  rekeyed: Record<string, string>
}

/**
 * Three-way merge of one tracker table, item by item, so neither side's edits
 * are dropped wholesale. When both sides created the same key, `theirs` keeps
 * it and ours moves to the next free key — `theirs` is what people have
 * already seen and cited.
 */
export function mergeWorkItems(base: LoreWorkItem[], ours: LoreWorkItem[], theirs: LoreWorkItem[], prefix: string): WorkMergeResult {
  const byKey = (items: LoreWorkItem[]) => new Map(items.map((i) => [i.key, i]))
  const B = byKey(base)
  const O = byKey(ours)
  const T = byKey(theirs)
  const merged = new Map<string, LoreWorkItem>()
  const collided: LoreWorkItem[] = []

  for (const t of theirs) {
    const o = O.get(t.key)
    const b = B.get(t.key)
    if (o && b) merged.set(t.key, mergeItem(b, o, t))
    else {
      merged.set(t.key, t)
      if (o && !same(o, t)) collided.push(o)
    }
  }
  for (const o of ours) {
    if (T.has(o.key)) continue
    const b = B.get(o.key)
    if (b && same(o, b)) continue
    merged.set(o.key, o)
  }

  const rekeyed: Record<string, string> = {}
  for (const o of collided) {
    const key = nextKey([...merged.values()], prefix)
    rekeyed[o.key] = key
    merged.set(key, { ...o, key })
  }

  const baseOrder = (order: LoreWorkItem[]) => order.map((i) => i.key).filter((k) => B.has(k) && T.has(k)).join()
  const theirsReranked = baseOrder(theirs) !== baseOrder(base)
  const keys = [...(theirsReranked ? theirs : ours), ...theirs, ...ours].map((i) => i.key).concat(Object.values(rekeyed))
  const items = [...new Set(keys)].flatMap((k) => merged.get(k) ?? [])
  return { items, rekeyed }
}

function mergeItem(b: LoreWorkItem, o: LoreWorkItem, t: LoreWorkItem): LoreWorkItem {
  if (same(o, b)) return t
  if (same(t, b)) return o
  const [bb, oo, tt] = [b, o, t] as unknown as Record<string, unknown>[]
  const out: Record<string, unknown> = {}
  for (const f of new Set([...Object.keys(tt), ...Object.keys(oo)])) {
    const v = SET_FIELDS.has(f) && !same(tt[f], bb[f]) && !same(oo[f], bb[f])
      ? mergeSet(bb[f] as string[] | undefined, oo[f] as string[] | undefined, tt[f] as string[] | undefined)
      : same(tt[f], bb[f]) ? oo[f] : tt[f]
    if (v !== undefined) out[f] = v
  }
  const history = new Map<string, WorkHistoryEntry>()
  for (const h of [...t.history, ...o.history]) history.set(h.id ?? JSON.stringify([h.at, h.by, h.via, h.change]), h)
  out.history = [...history.values()].sort((x, y) => x.at.localeCompare(y.at))
  out.updated = [o.updated, t.updated].sort().at(-1)
  return out as unknown as LoreWorkItem
}

/**
 * List fields both sides commonly add to in the same race — a person cites a
 * PR while the fold records another — so they merge as sets: theirs, plus
 * what ours added, minus what ours removed. Any other field: theirs wins.
 */
const SET_FIELDS = new Set(['sources', 'labels', 'linked_requests'])

function mergeSet(base: string[] = [], ours: string[] = [], theirs: string[] = []): string[] {
  const removed = new Set(base.filter((v) => !ours.includes(v)))
  const added = ours.filter((v) => !base.includes(v) && !theirs.includes(v))
  return [...theirs.filter((v) => !removed.has(v)), ...added]
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
  return v
}

export function findItem(items: LoreWorkItem[], key: string): LoreWorkItem | undefined {
  const k = key.trim().toUpperCase()
  return items.find((i) => i.key.toUpperCase() === k)
}

// ---- changes ----

export type WorkFields = Partial<Pick<LoreWorkItem, 'status' | 'priority' | 'title' | 'description' | 'labels'>> & {
  /** null clears it. */
  assignee?: string | null
}

export interface ChangeMeta {
  at: string
  by: string
  via: WorkVia
  reason: string
  sources?: string[]
  confidence?: 'high'
  evidence_date?: string
}

/** Preserve the original promotion ID when another ask is covered by the same ticket. */
export function addRequestLink(item: LoreWorkItem, id: string, meta: ChangeMeta) {
  if (requestIds(item).includes(id)) return
  const previous = item.linked_requests ?? []
  item.linked_requests = [...previous, id]
  applyChange(item, {}, meta, { linked_requests: [previous, item.linked_requests] })
}

/**
 * Apply field changes and record them as one history entry. Returns the
 * `{field: [from, to]}` record actually applied — empty when nothing
 * differed, in which case no history is written.
 */
export function applyChange(item: LoreWorkItem, fields: WorkFields, meta: ChangeMeta, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const change: Record<string, unknown> = { ...extra }
  for (const [field, to] of Object.entries(fields) as [keyof WorkFields, unknown][]) {
    if (to === undefined) continue
    const from = item[field]
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) continue
    change[field] = [from ?? null, to]
    if (to === null) delete (item as unknown as Record<string, unknown>)[field]
    else (item as unknown as Record<string, unknown>)[field] = to
  }
  if (Object.keys(change).length === 0) return change
  if (fields.status) item.state = stateFor(fields.status)
  for (const s of meta.sources ?? []) if (!item.sources.includes(s)) item.sources.push(s)
  item.updated = meta.at.slice(0, 10)
  item.history.push({
    at: meta.at,
    by: meta.by,
    via: meta.via,
    change,
    reason: meta.reason,
    ...(meta.sources?.length ? { sources: meta.sources } : {}),
    ...(meta.confidence ? { confidence: meta.confidence } : {}),
    ...(meta.evidence_date ? { evidence_date: meta.evidence_date } : {}),
  })
  return change
}

export interface RankTarget {
  above?: string
  top?: boolean
  bottom?: boolean
}

/** Move `key` in the rank (file order); records `{rank: [from, to]}` (1-based). */
export function rankItem(items: LoreWorkItem[], key: string, target: RankTarget, meta: ChangeMeta): Record<string, unknown> {
  const from = items.findIndex((i) => i.key.toUpperCase() === key.trim().toUpperCase())
  if (from < 0) throw new Error(`work: no item ${key}`)
  const [item] = items.splice(from, 1)
  let to: number
  if (target.top) to = 0
  else if (target.bottom) to = items.length
  else if (target.above) {
    to = items.findIndex((i) => i.key.toUpperCase() === target.above!.trim().toUpperCase())
    if (to < 0) {
      items.splice(from, 0, item)
      throw new Error(`work: no item ${target.above} to rank above`)
    }
  } else {
    items.splice(from, 0, item)
    throw new Error('work: give --above <key>, --top, or --bottom')
  }
  items.splice(to, 0, item)
  if (to === from) return {}
  return applyChange(item, {}, meta, { rank: [from + 1, to + 1] })
}

/** When a person (CLI/MCP) last changed `field` on this item, if ever. */
export function lastHumanChange(item: LoreWorkItem, field: string): string | undefined {
  let at: string | undefined
  for (const h of item.history) {
    if (!HUMAN_VIAS.includes(h.via)) continue
    if (!(field in h.change) && !h.change.created) continue
    if (!at || h.at > at) at = h.at
  }
  return at
}

/** One entry of `context/derived/requests.yaml`: something the client asked for, as the fold recorded it. */
export interface DerivedRequest {
  id: string
  request: string
  goal_ids?: string[]
  requested_by?: string
  date?: string
  status?: string
  source?: string
}

export function parseRequests(text: string): DerivedRequest[] {
  if (!text.trim()) return []
  const parsed = parse(text.replace(/^(#.*\n)+/, '')) as unknown
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && typeof (r as Record<string, unknown>).id === 'string')
    .filter((r) => r.status !== 'deleted')
    .map((r) => ({
      id: String(r.id),
      request: String(r.request ?? r.id).replace(/\s+/g, ' ').trim(),
      ...(Array.isArray(r.goal_ids) ? { goal_ids: r.goal_ids.filter((id): id is string => typeof id === 'string') } : {}),
      ...(r.requested_by ? { requested_by: String(r.requested_by) } : {}),
      ...(r.date ? { date: String(r.date).slice(0, 10) } : {}),
      ...(r.status ? { status: String(r.status) } : {}),
      ...(typeof r.source === 'string' ? { source: r.source } : {}),
    }))
}

/** A request with the ticket that tracks it, or the open ticket that reads like it. */
export interface RequestRow extends DerivedRequest {
  /** The ticket promoted from this request. */
  ticket?: string
  /** An open ticket whose title reads like this request — probably the same work under other words. */
  similar?: string
}

export function requestIds(item: Pick<LoreWorkItem, 'request' | 'linked_requests'>): string[] {
  return [...(item.request ? [item.request] : []), ...(Array.isArray(item.linked_requests) ? item.linked_requests : [])]
}

type RequestTicket = Pick<LoreWorkItem, 'key' | 'request' | 'linked_requests' | 'sources' | 'external'>

// A meeting or thread can contain several different asks. Only infer a link
// from a unique originating Slack message or a ticket's own external URL.
export function requestTickets(requests: DerivedRequest[], items: RequestTicket[]) {
  const links = new Map<string, string>()
  const origins = new Map<string, string | null>()
  const add = (source: string | undefined, key: string) => {
    if (source) origins.set(source, origins.has(source) && origins.get(source) !== key ? null : key)
  }
  for (const item of items) {
    for (const id of requestIds(item)) links.set(id, item.key)
    if (item.sources[0]) add(slackMessageRef(item.sources[0]), item.key)
    add(item.external?.url, item.key)
  }
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const r of requests) {
    if (!r.source) continue
    const source = slackMessageRef(r.source) ?? r.source
    if (seen.has(source)) ambiguous.add(source)
    seen.add(source)
  }
  for (const r of requests) {
    if (!r.source || links.has(r.id)) continue
    const source = slackMessageRef(r.source) ?? r.source
    const key = origins.get(source)
    if (key && !ambiguous.has(source)) links.set(r.id, key)
  }
  return links
}

export function inRequestIntake(r: { ticket?: string; status?: string }): boolean {
  return !r.ticket && (!r.status || r.status === 'open')
}

export function requestRows(requests: DerivedRequest[], items: (RequestTicket & Pick<LoreWorkItem, 'title' | 'state'>)[], intakeOnly = false): RequestRow[] {
  const byRequest = requestTickets(requests, items)
  const visible = intakeOnly ? requests.filter(r => inRequestIntake({ status: r.status, ticket: byRequest.get(r.id) })) : requests
  return visible.map((r) => {
    const ticket = byRequest.get(r.id)
    const similar = ticket ? undefined : items.find((i) => i.state === 'open' && titleSimilarity(i.title, shortTitle(r.request)) >= 0.7)?.key
    return { ...r, ...(ticket ? { ticket } : {}), ...(similar ? { similar } : {}) }
  })
}

/** A ticket title from a longer ask: the whole text when short, else its first sentence, else a cut at a word. */
export function shortTitle(text: string, max = 90): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const sentence = /^(.{20,}?[.!?])\s/.exec(clean)?.[1]
  if (sentence && sentence.length <= max) return sentence.replace(/[.!?]$/, '')
  const cut = clean.slice(0, max - 1)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 40)).replace(/[\s,;:(–—-]+$/, '')}…`
}

/** A queued claim already occupies its runner, even before the first stage transition. */
export function inFlight(item: Pick<LoreWorkItem, 'claim' | 'status'>): boolean {
  return !!item.claim || ['in_progress', 'review', 'blocked'].includes(item.status)
}

export function summarizeForRecall(item: LoreWorkItem): WorkItemSummary {
  const { history: hist, ...rest } = item
  const history = Array.isArray(hist) ? hist : []
  const last = history[history.length - 1]
  const drift = item.external ? externalDone(item.external) !== (item.status === 'done') && item.status !== 'archived' : false
  return {
    ...rest,
    ...(last ? { last: { at: last.at, by: last.by, via: last.via, reason: last.reason } } : {}),
    ...(drift ? { drift: true } : {}),
  }
}

// ---- mirroring external trackers ----

export const SYSTEM_NAME: Record<ExternalRef['system'], string> = { jira: 'Jira', github: 'GitHub', linear: 'Linear' }

function externalDone(ext: Pick<ExternalRef, 'system' | 'category'>): boolean {
  if (ext.system === 'github') return ext.category === 'closed'
  if (ext.system === 'linear') return ext.category === 'completed' || ext.category === 'canceled'
  return /^done$/i.test(ext.category)
}

/** Tracker state → lore status. A status named "Blocked" or a "blocked" label wins while the item is open. */
export function mapExternalStatus(ext: Pick<ExternalRef, 'system' | 'category' | 'status'>, labels: string[]): WorkStatus {
  if (externalDone(ext)) return 'done'
  if (/block/i.test(ext.status) || labels.some((l) => /^blocked$/i.test(l))) return 'blocked'
  if (ext.system === 'jira' && /in progress/i.test(ext.category)) return 'in_progress'
  if (ext.system === 'linear' && ext.category === 'started') return 'in_progress'
  return 'todo'
}

export function mapPriority(raw: string | undefined, labels: string[] = []): WorkPriority | undefined {
  const label = labels.find((l) => /^p[123]$/i.test(l))
  if (label) return label.toUpperCase() as WorkPriority
  if (!raw) return undefined
  if (/^(highest|high|urgent|critical|blocker)$/i.test(raw)) return 'P1'
  // Linear's "No priority" is no priority.
  if (/^(medium|normal)$/i.test(raw)) return 'P2'
  if (/^(low|lowest|minor|trivial)$/i.test(raw)) return 'P3'
  return undefined
}

interface ExternalIssue {
  ref: ExternalRef
  title: string
  description?: string
  labels: string[]
  assignee?: string
  priority?: WorkPriority
  /** Planning containers remain evidence, never automatically mirrored tasks. */
  grouping?: boolean
}

/** Every issue the external tables currently hold (GitHub issues, not PRs; every Jira issue). */
export function readExternalIssues(root: string, config?: Pick<LoreConfig, 'sources'>): ExternalIssue[] {
  const out: ExternalIssue[] = []
  const ghDir = join(root, 'context/work/github')
  if (existsSync(ghDir)) {
    for (const entry of readdirSync(ghDir).sort()) {
      if (!/\.ya?ml$/.test(entry)) continue
      const repo = entry.replace(/\.ya?ml$/, '').replace('__', '/')
      for (const i of readGithubTable(readFileSync(join(ghDir, entry), 'utf8')) as GithubItem[]) {
        if (i.type !== 'issue') continue
        out.push({
          ref: { system: 'github', id: `github:${repo}#${i.number}`, key: `#${i.number}`, url: i.url, status: i.state, category: i.state },
          title: i.title,
          description: i.body,
          labels: i.labels ?? [],
          assignee: i.assignees?.[0],
          priority: mapPriority(undefined, i.labels ?? []),
        })
      }
    }
  }
  const jiraDir = join(root, 'context/work/jira')
  const jira = config?.sources.jira
  const jiraScopes = config ? new Set(jira && !jira.disabled
    ? [...((jira.projects ?? []) as string[]), ...((jira.boards ?? []) as number[]).map(id => `board-${id}`)] : []) : undefined
  if (existsSync(jiraDir)) {
    const latest = new Map<string, JiraWorkItem>()
    for (const entry of readdirSync(jiraDir).sort()) {
      if (!/\.ya?ml$/.test(entry)) continue
      if (jiraScopes && !jiraScopes.has(entry.replace(/\.ya?ml$/, ''))) continue
      for (const i of readJiraTable(readFileSync(join(jiraDir, entry), 'utf8')) as JiraWorkItem[]) {
        // Project and board scopes can overlap. Apply each issue once, using
        // its newest Jira revision, never directory order or table sync time.
        const old = latest.get(i.key)
        const time = (value: string) => Number.isFinite(Date.parse(value)) ? Date.parse(value) : -Infinity
        if (!old || time(i.updated) > time(old.updated)) latest.set(i.key, i)
      }
    }
    for (const i of latest.values()) {
      out.push({
        ref: { system: 'jira', id: `jira:${i.key}`, key: i.key, url: i.url, status: i.status, category: i.category },
        grouping: (i.hierarchy_level ?? 0) > 0 || i.type?.trim().toLowerCase() === 'epic',
        title: i.title,
        labels: i.labels ?? [],
        assignee: i.assignee,
        priority: mapPriority(i.priority, i.labels ?? []),
      })
    }
  }
  const linearDir = join(root, 'context/work/linear')
  // A Linear source that was removed or disabled leaves its tables behind as
  // history; they must stop driving tickets, or stale labels and statuses
  // would be written back over every later change.
  const linear = config?.sources.linear as { disabled?: boolean } | undefined
  const linearLive = !config || (linear !== undefined && !linear.disabled)
  if (linearLive && existsSync(linearDir)) {
    for (const entry of readdirSync(linearDir).sort()) {
      if (!/\.ya?ml$/.test(entry)) continue
      for (const i of readLinearTable(readFileSync(join(linearDir, entry), 'utf8')) as LinearWorkItem[]) {
        out.push({
          ref: { system: 'linear', id: `linear:${i.key}`, key: i.key, url: i.url, status: i.status, category: i.category },
          title: i.title,
          labels: i.labels ?? [],
          assignee: i.assignee,
          priority: mapPriority(i.priority, i.labels ?? []),
        })
      }
    }
  }
  return out
}

export interface MirrorResult {
  prefix: string
  file?: string
  created: number
  updated: number
}

/**
 * Mirror the external trackers into the lore table. New open issues become
 * lore items (status mapped from the tracker); closed issues lore never
 * tracked are skipped — no import of years of history. For a known item,
 * a change in the tracker's status is a new event: lore's status follows
 * it (a fold or human decision stands until the tracker itself moves, and
 * a later tracker move is newer evidence). Title, assignee and labels follow
 * the tracker unless a person set them in lore.
 */
export function mirrorExternal(root: string, config: Pick<LoreConfig, 'project' | 'client' | 'work'> & Partial<Pick<LoreConfig, 'sources'>>, at = new Date().toISOString()): MirrorResult {
  const prefix = workPrefix(config)
  const issues = readExternalIssues(root, config.sources ? { sources: config.sources } : undefined)
  const items = readWorkItems(root, prefix)
  if (issues.length === 0 && items.length === 0) return { prefix, created: 0, updated: 0 }
  const byExternal = new Map(items.filter((i) => i.external).map((i) => [i.external!.id, i]))
  let created = 0
  let updated = 0
  for (const issue of issues) {
    const label = `${SYSTEM_NAME[issue.ref.system]} ${issue.ref.key}`
    const known = byExternal.get(issue.ref.id)
    // Never import or reopen planning containers. Legacy mirrored epics must
    // still follow a closure in Jira so they cannot remain open indefinitely.
    if (issue.grouping && (!known || !externalDone(issue.ref) || known.status === 'archived')) continue
    if (!known) {
      if (externalDone(issue.ref)) continue
      const status = mapExternalStatus(issue.ref, issue.labels)
      const item: LoreWorkItem = {
        key: nextKey(items, prefix),
        title: issue.title,
        ...(issue.description ? { description: issue.description } : {}),
        status,
        state: stateFor(status),
        ...(issue.priority ? { priority: issue.priority } : {}),
        ...(issue.assignee ? { assignee: issue.assignee } : {}),
        labels: issue.labels,
        external: { ...issue.ref, labels: issue.labels },
        sources: [issue.ref.url],
        created: at.slice(0, 10),
        updated: at.slice(0, 10),
        history: [{ at, by: 'lore-sync', via: 'sync', change: { created: true }, reason: `mirrored from ${label} (${issue.ref.status})`, sources: [issue.ref.url] }],
      }
      items.push(item)
      byExternal.set(issue.ref.id, item)
      created++
      continue
    }
    const fields: WorkFields = {}
    const extra: Record<string, unknown> = {}
    const ext = known.external!
    const moved = ext.status !== issue.ref.status || ext.category !== issue.ref.category
    const mapped = mapExternalStatus(issue.ref, issue.labels)
    if (moved) {
      extra.external_status = [ext.status, issue.ref.status]
      if (mapped !== known.status && known.status !== 'archived') fields.status = mapped
    } else if (mapped !== known.status && known.history.every((h) => h.via === 'sync')) {
      // Lore has never formed its own opinion on this ticket (only sync has
      // touched it), so it simply follows the tracker — this is how a
      // mapping fix reaches tickets mirrored before it.
      fields.status = mapped
    }
    if (issue.title !== known.title && !lastHumanChange(known, 'title')) fields.title = issue.title
    if (issue.description !== undefined && issue.description !== known.description && !lastHumanChange(known, 'description') && !known.project_items?.length) fields.description = issue.description
    // Project-linked rows reconcile title/status through the three-way ledger.
    // A stale issue mirror must never undo a project edit or a local conflict.
    if (known.project_items?.length) { delete fields.status; delete fields.title }
    if ((issue.assignee ?? undefined) !== (known.assignee ?? undefined) && !lastHumanChange(known, 'assignee')) fields.assignee = issue.assignee
    const labels = mergeTrackerLabels(known, issue.labels)
    if (JSON.stringify(labels) !== JSON.stringify(known.labels)) fields.labels = labels
    if (issue.priority && issue.priority !== known.priority && !lastHumanChange(known, 'priority')) fields.priority = issue.priority
    known.external = { ...ext, ...issue.ref, labels: issue.labels }
    const reason = moved ? `${label} moved ${ext.status} → ${issue.ref.status}` : `${label} updated`
    const change = applyChange(known, fields, { at, by: 'lore-sync', via: 'sync', reason, sources: [issue.ref.url] }, extra)
    if (Object.keys(change).length > 0) updated++
  }
  if (created === 0 && updated === 0 && existsSync(join(root, workFile(prefix)))) return { prefix, file: workFile(prefix), created, updated }
  return { prefix, file: writeWorkItems(root, prefix, items), created, updated }
}

/**
 * The tracker's labels plus the ones lore added (project labels like
 * "stripe integration" that Jira/GitHub never had). The tracker owns its own
 * labels — one it drops goes — and lore's survive every sync. Items mirrored
 * before `external.labels` was recorded: with no human label change every
 * label came from the tracker; with one, keep them all rather than guess.
 */
export function mergeTrackerLabels(item: Pick<LoreWorkItem, 'labels' | 'history' | 'external'>, tracker: string[]): string[] {
  const before = item.external?.labels ?? (lastHumanChange(item as LoreWorkItem, 'labels') ? [] : item.labels)
  const own = item.labels.filter((l) => !hasLabel(before, l) && !hasLabel(tracker, l))
  return [...tracker, ...own]
}

/** Labels compare case- and space-insensitively: "Stripe Integration" is "stripe  integration". */
export function labelKey(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function hasLabel(labels: string[], label: string): boolean {
  const k = labelKey(label)
  return labels.some((l) => labelKey(l) === k)
}

/** A label as the project already spells it, or cleaned up if it is new. */
export function canonicalLabel(items: (Pick<LoreWorkItem, 'labels'> & Partial<Pick<LoreWorkItem, 'status'>>)[], label: string): string {
  const k = labelKey(label)
  // Live tickets set the spelling; an archived ticket's only counts when nothing live uses the label.
  for (const live of [true, false])
    for (const i of items) if ((i.status !== 'archived') === live) for (const l of i.labels) if (labelKey(l) === k) return l
  return label.trim().replace(/\s+/g, ' ')
}

/** The labels on tickets that are not archived, most used first — the project's working vocabulary. */
export function liveLabels(items: Pick<LoreWorkItem, 'labels' | 'status'>[]): string[] {
  const count = new Map<string, { label: string; n: number }>()
  for (const i of items) {
    if (i.status === 'archived') continue
    for (const l of i.labels) {
      const c = count.get(labelKey(l)) ?? { label: l, n: 0 }
      c.n++
      count.set(labelKey(l), c)
    }
  }
  return [...count.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label)).map((c) => c.label)
}

/** Every label in the table with how many open and closed items carry it — the project's themes at a glance. */
export function labelCounts(items: Pick<LoreWorkItem, 'labels' | 'state'>[]): Record<string, { open: number; closed: number }> {
  const out: Record<string, { open: number; closed: number }> = {}
  for (const i of items)
    for (const l of i.labels) {
      const c = (out[l] ??= { open: 0, closed: 0 })
      if (i.state === 'open') c.open++
      else c.closed++
    }
  return out
}

// ---- fold inference ----

export interface WorkChangeProposal {
  key: string
  status?: string
  priority?: string
  rank_above?: string
  reason: string
  sources: string[]
  confidence: string
  evidence_date: string
}

export interface FoldWorkResult {
  applied: string[]
  skipped: string[]
}

/**
 * Apply the fold's proposed changes under the guardrails: only status,
 * priority and rank; high confidence with at least one source; never
 * `archived`; and never over a person's more recent call on the same field
 * (a human change newer than the evidence stands). Returns one line per
 * applied and per skipped proposal for the log.
 */
export function applyFoldChanges(items: LoreWorkItem[], proposals: WorkChangeProposal[] | undefined, at = new Date().toISOString()): FoldWorkResult {
  const applied: string[] = []
  const skipped: string[] = []
  for (const p of proposals ?? []) {
    const item = p.key ? findItem(items, p.key) : undefined
    if (!item) {
      skipped.push(`${p.key ?? '?'}: unknown item`)
      continue
    }
    if (p.confidence !== 'high') {
      skipped.push(`${item.key}: confidence ${p.confidence ?? 'unset'} — only high applies`)
      continue
    }
    if (!Array.isArray(p.sources) || p.sources.length === 0) {
      skipped.push(`${item.key}: no source cited`)
      continue
    }
    if (p.status === 'archived' || item.status === 'archived') {
      skipped.push(`${item.key}: archiving is a human decision`)
      continue
    }
    if (item.claim) {
      skipped.push(`${item.key}: held by ${describeClaim(item.claim)} — its holder moves it`)
      continue
    }
    if (p.status !== undefined && !(WORK_STATUSES as string[]).includes(p.status)) {
      skipped.push(`${item.key}: unknown status ${p.status}`)
      continue
    }
    if (p.priority !== undefined && !(WORK_PRIORITIES as string[]).includes(p.priority)) {
      skipped.push(`${item.key}: unknown priority ${p.priority}`)
      continue
    }
    const evidence = /^\d{4}-\d{2}-\d{2}$/.test(p.evidence_date ?? '') ? p.evidence_date : at.slice(0, 10)
    const fields: WorkFields = {}
    const overruled: string[] = []
    for (const field of ['status', 'priority'] as const) {
      if (p[field] === undefined) continue
      const human = lastHumanChange(item, field)
      if (human && human.slice(0, 10) > evidence) overruled.push(field)
      else (fields as Record<string, unknown>)[field] = p[field]
    }
    const meta: ChangeMeta = { at, by: 'lore-extract', via: 'fold', reason: p.reason || 'fold', sources: p.sources, confidence: 'high', evidence_date: evidence }
    const change = applyChange(item, fields, meta)
    let ranked: Record<string, unknown> = {}
    if (p.rank_above) {
      const human = lastHumanChange(item, 'rank')
      if (human && human.slice(0, 10) > evidence) overruled.push('rank')
      else if (findItem(items, p.rank_above) && p.rank_above.toUpperCase() !== item.key.toUpperCase()) ranked = rankItem(items, item.key, { above: p.rank_above }, meta)
    }
    const changed = [...Object.keys(change), ...Object.keys(ranked)]
    if (changed.length > 0) applied.push(`${item.key}: ${changed.map((f) => `${f} → ${JSON.stringify((change[f] ?? ranked[f]) as unknown)}`).join(', ')} — ${p.reason}`)
    if (overruled.length > 0) skipped.push(`${item.key}: ${overruled.join(', ')} set by a person after ${evidence} — kept`)
    if (changed.length === 0 && overruled.length === 0) skipped.push(`${item.key}: no change`)
  }
  return { applied, skipped }
}

export interface WorkCreateProposal {
  title: string
  /** The derived request this tracks, when there is one (req-0007). */
  request?: string
  status?: string
  priority?: string
  assignee?: string
  /** Themes from the project's existing labels; ones the project does not already use are dropped. */
  labels?: string[]
  reason: string
  sources: string[]
  confidence: string
  evidence_date: string
}

export interface FoldCreateResult {
  created: string[]
  skipped: string[]
}

/** Word-set overlap, for "is this already tracked under other words". */
export function titleSimilarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))
  const A = words(a)
  const B = words(b)
  if (A.size === 0 || B.size === 0) return 0
  let both = 0
  for (const w of A) if (B.has(w)) both++
  return both / Math.max(A.size, B.size)
}
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were', 'has', 'have', 'not', 'but', 'its', 'our', 'their', 'before', 'after', 'about'])

/**
 * The fold may open tickets for work the material shows is committed —
 * someone on the team agreed to do it, it is scheduled, or it is planned
 * roadmap — under the same guardrails as a move (high confidence, a cited
 * source) plus two of its own: a request that already has a ticket, or a
 * title that is essentially an existing ticket's, is not tracked twice; and
 * a ticket is never born done or archived — finished work is a request
 * marked done, not a ticket.
 */
export function applyFoldCreations(items: LoreWorkItem[], prefix: string, proposals: WorkCreateProposal[] | undefined, at = new Date().toISOString(), groups: Pick<ExternalIssue, 'title' | 'ref'>[] = []): FoldCreateResult {
  const created: string[] = []
  const skipped: string[] = []
  for (const p of proposals ?? []) {
    const title = p.title?.trim()
    if (!title) {
      skipped.push('(untitled): no title')
      continue
    }
    if (p.confidence !== 'high') {
      skipped.push(`"${title}": confidence ${p.confidence ?? 'unset'} — only high applies`)
      continue
    }
    if (!Array.isArray(p.sources) || p.sources.length === 0) {
      skipped.push(`"${title}": no source cited`)
      continue
    }
    const status = p.status ?? 'todo'
    if (!(['todo', 'in_progress', 'blocked'] as string[]).includes(status)) {
      skipped.push(`"${title}": a ticket is not created as ${status}`)
      continue
    }
    const request = p.request?.trim()
    const byRequest = request ? items.find((i) => requestIds(i).includes(request)) : undefined
    if (byRequest) {
      skipped.push(`"${title}": ${request} is already ${byRequest.key}`)
      continue
    }
    const group = groups.find((i) => titleSimilarity(i.title, title) >= 0.7)
    if (group) {
      skipped.push(`"${title}": reads like planning container ${group.ref.key} "${group.title}"`)
      continue
    }
    const similar = items.find((i) => titleSimilarity(i.title, title) >= 0.7)
    if (similar) {
      skipped.push(`"${title}": reads like ${similar.key} "${similar.title}"`)
      continue
    }
    const evidence = /^\d{4}-\d{2}-\d{2}$/.test(p.evidence_date ?? '') ? p.evidence_date : at.slice(0, 10)
    const priority = (WORK_PRIORITIES as string[]).includes(String(p.priority)) ? (p.priority as WorkPriority) : undefined
    const sources = p.sources.map(String).filter(Boolean)
    // The fold runs unattended, so it may reuse a label but never coin one:
    // nobody is there to ask, and near-duplicate labels are how a list rots.
    const labels: string[] = []
    for (const l of Array.isArray(p.labels) ? p.labels.map(String) : []) {
      const known = liveLabels(items).find((k) => labelKey(k) === labelKey(l))
      if (known && !hasLabel(labels, known)) labels.push(known)
    }
    const item: LoreWorkItem = {
      key: nextKey(items, prefix),
      title,
      status: status as WorkStatus,
      state: stateFor(status as WorkStatus),
      ...(priority ? { priority } : {}),
      ...(p.assignee?.trim() ? { assignee: p.assignee.trim() } : {}),
      labels,
      ...(request ? { request } : {}),
      sources,
      created: at.slice(0, 10),
      updated: at.slice(0, 10),
      history: [{ at, by: 'lore-extract', via: 'fold', change: { created: true }, reason: p.reason || 'fold', sources, confidence: 'high', evidence_date: evidence }],
    }
    items.push(item)
    created.push(`${item.key}: "${title}"${request ? ` (${request})` : ''} [${status}] — ${p.reason}`)
  }
  return { created, skipped }
}

/** The tracker as the fold and the report see it: open items plus anything touched in the last two weeks. */
/** How much of a ticket's description the fold reads when the new material does not name the ticket. */
const BRIEF_DESCRIPTION_CHARS = 300

/** Tickets whose key appears in `material` — the ones a fold needs in full. */
export function namedIn(material: string): (item: Pick<LoreWorkItem, 'key'>) => boolean {
  const keys = new Set((material.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? []))
  return (item) => keys.has(item.key.toUpperCase())
}

/**
 * The tracker as a prompt reads it. With `inFull`, only the tickets it picks
 * carry their whole description and each related pull request; the others
 * get the start of the description and a count of their PRs — enough to
 * recognise the work and move its status — and with `material`, only the
 * tickets sharing words with it get even that; the rest are a title line
 * (Marble, 2026-12-27: 162k chars of description starts for 758 tickets).
 * Every ticket in full was the
 * larger half of a fold's input on a busy project (Merrin, 2026-12-27:
 * 752k chars of tickets beside 81k of new material).
 */
export function describeWorkForPrompt(items: LoreWorkItem[], today: string, inFull?: (item: LoreWorkItem) => boolean, material?: string): string {
  // With the new material to compare against, only tickets sharing words with it show a description at all.
  const related = material === undefined ? undefined : new Set(rankByOverlap(items.map((i) => ({ id: i.key, text: `${i.title} ${i.description ?? ''}` })), material).slice(0, relevantCount(material.length) * 2).map((r) => r.id))
  const cutoff = new Date(new Date(today).getTime() - 14 * 86_400_000).toISOString().slice(0, 10)
  const brief = (i: LoreWorkItem) => {
    if (related && !related.has(i.key)) return ''
    const text = (i.description ?? '').replace(/\s+/g, ' ').trim()
    const description = text ? `\n  Description (start): ${text.length > BRIEF_DESCRIPTION_CHARS ? `${text.slice(0, BRIEF_DESCRIPTION_CHARS)}…` : text}` : ''
    const prs = i.related_prs ?? []
    const counts = ['merged', 'open', 'draft', 'closed'].map(s => [prs.filter(p => p.status === s).length, s] as const).filter(([n]) => n > 0).map(([n, s]) => `${n} ${s}`)
    return `${description}${prs.length ? `\n  Related PRs: ${counts.join(', ')}` : ''}`
  }
  return items
    .map((i, idx) => ({ i, idx }))
    .filter(({ i }) => i.state === 'open' || i.updated >= cutoff)
    .map(
      ({ i, idx }) => inFull && !inFull(i)
        ? `${i.key} | rank ${idx + 1} | ${i.status}${i.priority ? ` | ${i.priority}` : ''}${i.assignee ? ` | ${i.assignee}` : ''}${i.labels.length ? ` | #${i.labels.join(' #')}` : ''} | ${i.title}${
          i.external ? ` | ${i.external.system} ${i.external.key}: ${i.external.status}` : ''
        }${requestIds(i).length ? ` | requests ${requestIds(i).join(', ')}` : ''}${brief(i)}`
        : `${i.key} | rank ${idx + 1} | ${i.status}${i.priority ? ` | ${i.priority}` : ''}${i.assignee ? ` | ${i.assignee}` : ''}${i.labels.length ? ` | #${i.labels.join(' #')}` : ''} | ${i.title}${
          i.external ? ` | ${i.external.system} ${i.external.key}: ${i.external.status}` : ''
        }${requestIds(i).length ? ` | requests ${requestIds(i).join(', ')}` : ''}${i.description ? `\n  Description: ${i.description.slice(0, 6000)}` : ''}${describeDelivery(i) ? `\n${describeDelivery(i)}` : ''}`,
    )
    .join('\n')
}

export function describeDelivery(item: Pick<LoreWorkItem, 'related_prs'>): string {
  return (item.related_prs ?? []).map(p =>
    `  Related PR ${p.repo}#${p.number}: ${p.title} | ${p.status} | updated ${p.updated_at}${p.merged_at ? ` | merged ${p.merged_at}` : ''} | ${p.url}\n    ${p.reason}${p.relevance !== undefined ? ` Relevance probability: ${p.relevance.toFixed(2)}.` : ''}${p.coverage !== undefined ? ` Whole-task coverage probability: ${p.coverage.toFixed(2)} (an inference, not proof of completion).` : ' Whole-task coverage has not been established.'}`,
  ).join('\n')
}

/** History entries since `since` (ISO date) — what moved this week, for the report. */
export function describeWorkHistory(items: LoreWorkItem[], since: string): string {
  const lines: string[] = []
  for (const i of items) {
    for (const h of i.history) {
      if (h.at.slice(0, 10) < since) continue
      const what = Object.entries(h.change)
        .map(([f, v]) => (f === 'created' ? 'created' : f === 'related_prs' ? 'related PR evidence updated' : `${f} ${Array.isArray(v) ? `${v[0] ?? '—'} → ${v[1]}` : String(v)}`))
        .join(', ')
      lines.push(`${h.at.slice(0, 10)} ${i.key} (${i.title}): ${what} — ${h.reason} [${h.via}${h.by ? `: ${h.by}` : ''}]`)
    }
  }
  return lines.join('\n')
}
