import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

export interface Match {
  /** Path relative to the context root, e.g. "context/streams/slack/#acme/2026-07-01.md" */
  file: string
  line: number
  text: string
}

export interface GrepOptions {
  ignoreCase?: boolean
  /** Substring filter on the file path (e.g. a channel name). */
  path?: string
  /** Stop after this many matches. */
  limit?: number
}

/**
 * Search every text file under context/. Pattern is a JS regex; if it
 * doesn't compile, it's treated as a literal string. No index — at lore's
 * scale (thousands of small markdown files) a linear scan is instant.
 */
export function grepContext(root: string, pattern: string, opts: GrepOptions = {}): Match[] {
  const flags = opts.ignoreCase ? 'i' : ''
  let re: RegExp
  try {
    re = new RegExp(pattern, flags)
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
  }

  const limit = opts.limit ?? 100
  const matches: Match[] = []
  for (const file of walk(join(root, 'context'))) {
    const rel = relative(root, file)
    if (opts.path && !rel.toLowerCase().includes(opts.path.toLowerCase())) continue
    for (const { line, text } of searchLines(rel, readFileSync(file, 'utf8'))) {
      if (!re.test(text)) continue
      matches.push({ file: rel, line, text: text.trim() })
      if (matches.length >= limit) return matches
    }
  }
  return matches
}

const TRACKER_TABLE = /^context\/work\/lore\/[^/]+\.ya?ml$/
const TICKET_FILE = /^context\/work\/lore\/[^/]+\.tickets\/[^/]+\.json$/

/**
 * A file as the lines a search is run over, each with the line of the file it
 * came from. Most files are their own lines. A ticket is stored as JSON and
 * read as what a person would see; a tracker's rank file only lists keys, so
 * it is never a hit.
 */
export function searchLines(rel: string, content: string): { line: number; text: string }[] {
  if (TICKET_FILE.test(rel)) return ticketLines(content, content).map((text) => ({ line: 1, text }))
  const lines = content.split('\n')
  if (HISTORY_LOG.test(rel)) return lines.map((l, i) => ({ line: i + 1, text: historyLine(l) }))
  if (!TRACKER_TABLE.test(rel)) return lines.map((text, i) => ({ line: i + 1, text }))
  // A table from before tickets had files holds one ticket per line.
  return lines.flatMap((l, i) => (l.startsWith('- {') ? ticketLines(l.slice(2), l) : l.startsWith('- ') && !l.includes(':') ? [] : [l]).map((text) => ({ line: i + 1, text })))
}

/** Whether search reads this file under context/. */
export function searchable(rel: string): boolean {
  return /\.(md|ya?ml)$/.test(rel) || HISTORY_LOG.test(rel) || TICKET_FILE.test(rel)
}

/** A ticket's JSON as the lines a person would read: its heading, then each field and each line of its description. */
function ticketLines(json: string, fallback: string): string[] {
  try {
    const t = JSON.parse(json) as Record<string, unknown> & { key: string; description?: string; related_prs?: { title: string; url: string; status: string }[] }
    const out = [`${t.key} [${t.status}]${t.priority ? ` ${t.priority}` : ''} ${t.title}`]
    for (const l of String(t.description ?? '').split('\n')) if (l.trim()) out.push(`${t.key} description: ${l}`)
    for (const [field, value] of Object.entries(t)) {
      if (['key', 'title', 'status', 'priority', 'description', 'related_prs', 'state'].includes(field) || value == null) continue
      const text = Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ') : typeof value === 'string' ? value : JSON.stringify(value)
      if (text) out.push(`${t.key} ${field}: ${text}`)
    }
    for (const pr of t.related_prs ?? []) out.push(`${t.key} pull request (${pr.status}): ${pr.title} ${pr.url}`)
    return out
  } catch {
    return fallback.split('\n')
  }
}

/** A tracker's history log: one JSON entry per line. */
const HISTORY_LOG = /^context\/work\/lore\/[^/]+\.history\/.+\.jsonl$/

/** A history entry as a line a person can read, the way it read when history sat in the table. */
function historyLine(line: string): string {
  try {
    const h = JSON.parse(line) as { key?: string; at?: string; by?: string; via?: string; reason?: string; change?: unknown; sources?: string[] }
    return `${h.key} ${h.at} ${h.by} via ${h.via}: ${h.reason ?? ''} ${JSON.stringify(h.change ?? {}).slice(0, 300)}${h.sources?.length ? ` ${h.sources.join(' ')}` : ''}`
  } catch {
    return line
  }
}

function* walk(dir: string): Generator<string> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries.sort()) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) yield* walk(path)
    else if (/\.(md|ya?ml)$/.test(entry) || (entry.endsWith('.jsonl') && /\.history(\/\d{4}-\d\d(\/\d\d)?)?$/.test(dir)) || (entry.endsWith('.json') && dir.endsWith('.tickets'))) yield path
  }
}
