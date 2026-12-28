import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { openSearchIndex, requiredText, type Piece, type SearchIndex } from './search-index.js'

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
  /** false reads every file instead of asking the project's search index which can match. The result is the same either way. */
  index?: boolean
}

/**
 * Search every text file under context/. Pattern is a JS regex; if it
 * doesn't compile, it's treated as a literal string. Every line of a file is
 * tested; the project's search index only says which files cannot hold a
 * match, so they are not read.
 */
export function grepContext(root: string, pattern: string, opts: GrepOptions = {}): Match[] {
  const flags = opts.ignoreCase ? 'i' : ''
  let re: RegExp
  let required: string[][] | undefined
  try {
    re = new RegExp(pattern, flags)
    required = requiredText(pattern)
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
    required = pattern.length >= 3 && !pattern.includes('\n') ? [[pattern]] : undefined
  }

  const limit = opts.limit ?? 100
  const matches: Match[] = []
  const files = [...walk(join(root, 'context'))].map(({ path, signature }) => ({ path, rel: relative(root, path), signature }))
  const possible = required && opts.index !== false ? indexed(root, files, required) : undefined
  for (const { path: file, rel } of files) {
    const pieces = possible?.get(rel)
    if (possible && !pieces) continue
    if (opts.path && !rel.toLowerCase().includes(opts.path.toLowerCase())) continue
    for (const { line, text } of pieces && pieces[0].line > 0 ? pieceLines(file, pieces) : searchLines(rel, readFileSync(file, 'utf8'))) {
      if (!re.test(text)) continue
      matches.push({ file: rel, line, text: text.trim() })
      if (matches.length >= limit) return matches
    }
  }
  return matches
}

/** The pieces the index says can match, once it describes the files as they are now; undefined when there is no index to ask. */
function indexed(root: string, files: { path: string; rel: string; signature: string }[], required: string[][]): Map<string, Piece[]> | undefined {
  let index: SearchIndex | undefined
  try {
    index = openSearchIndex(root)
    if (!index) return undefined
    const paths = new Map(files.map((f) => [f.rel, f.path]))
    index.refresh(files, (rel) => pieces(rel, readFileSync(paths.get(rel)!)))
    return index.candidates(required)
  } catch {
    // A cache that cannot be read or written (another process holds it, a full disk) must not fail the search.
    return undefined
  } finally {
    index?.close()
  }
}

const PIECE_BYTES = 8 * 1024

/**
 * A file cut into runs of whole lines for the index. A file whose lines are
 * not what a search reports (a ticket, a history log) is one piece, read
 * whole and rendered as `searchLines` does.
 */
function pieces(rel: string, data: Buffer): (Piece & { text: string })[] {
  if (TICKET_FILE.test(rel) || HISTORY_LOG.test(rel) || TRACKER_TABLE.test(rel)) {
    return [{ line: 0, start: 0, end: data.length, text: searchLines(rel, data.toString('utf8')).map((l) => l.text).join('\n') }]
  }
  const out: (Piece & { text: string })[] = []
  let line = 1
  for (let start = 0; start < data.length; ) {
    const newline = start + PIECE_BYTES >= data.length ? -1 : data.indexOf(10, start + PIECE_BYTES)
    const end = newline === -1 ? data.length : newline + 1
    const text = data.toString('utf8', start, end)
    out.push({ line, start, end, text })
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) line++
    start = end
  }
  return out
}

/** The lines of those pieces of a file, numbered as in the file. */
function pieceLines(path: string, wanted: Piece[]): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = []
  const fd = openSync(path, 'r')
  try {
    for (const piece of wanted) {
      const data = Buffer.allocUnsafe(piece.end - piece.start)
      const got = readSync(fd, data, 0, data.length, piece.start)
      const lines = data.toString('utf8', 0, got).split('\n')
      // A piece ends after a newline: what follows it is the next piece's first line.
      if (lines.at(-1) === '') lines.pop()
      lines.forEach((text, n) => out.push({ line: piece.line + n, text }))
    }
  } finally {
    closeSync(fd)
  }
  return out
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

function* walk(dir: string): Generator<{ path: string; signature: string }> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries.sort()) {
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) yield* walk(path)
    else if (/\.(md|ya?ml)$/.test(entry) || (entry.endsWith('.jsonl') && /\.history(\/\d{4}-\d\d(\/\d\d)?)?$/.test(dir)) || (entry.endsWith('.json') && dir.endsWith('.tickets'))) yield { path, signature: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` }
  }
}
