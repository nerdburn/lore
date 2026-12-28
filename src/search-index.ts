import { openCacheDatabase, type Database } from './cache-db.js'

/**
 * Which files a search needs to read.
 *
 * A search reads every file under context/ and tests every line: 0.75 s for
 * Merrin's 1,100 files on the host (2026-12-27), paid by each `lore_grep` an
 * agent makes, and agents make several per question. Most searches are for a
 * word or a phrase that few places contain. So the project's cache database
 * keeps, for each piece of each file, the three-letter sequences its text
 * holds, and a search for "merchant id" reads only the pieces that hold all
 * of "mer", "erc", "rch"… — then tests their lines exactly as before. The
 * index only ever narrows what is read: what matches, and what is reported,
 * is decided by the same line-by-line test.
 *
 * A piece is a run of whole lines, about 8 KB. Whole files were tried first
 * and saved little: a day of GitHub or delivery activity is one file of up
 * to a megabyte that holds nearly every common sequence, so most of the text
 * was still read (Merrin, 2026-12-28).
 *
 * It is a cache like the rest of that database: built on the first search,
 * brought up to date at the start of each one from the files' sizes and
 * times, and safe to delete. Without SQLite, or for a pattern with no fixed
 * text in it, every file is read as before.
 */

/** Bump when what is indexed for a file changes (see `searchLines`), so every file is indexed again. */
const VERSION = 2

export interface IndexedFile {
  /** Path relative to the project root. */
  rel: string
  /** Size and times: a file whose signature is unchanged is not read again. */
  signature: string
}

/** A run of whole lines of a file: the bytes `start` up to `end`, the first of them line `line`. Line 0 means the file is read whole. */
export interface Piece {
  line: number
  start: number
  end: number
}

export interface SearchIndex {
  /**
   * Make the index describe exactly `files`, reading (through `pieces`) only
   * those that are new or changed. Returns how many were read.
   */
  refresh(files: IndexedFile[], pieces: (rel: string) => (Piece & { text: string })[]): number
  /**
   * The pieces, by file, that can contain a line matching a pattern whose
   * every match holds all the strings of at least one of `alternatives`.
   * Undefined when the index cannot narrow it: read everything.
   */
  candidates(alternatives: string[][]): Map<string, Piece[]> | undefined
  close(): void
}

/** The three-character sequences of `text` that the index can be asked for: plain ASCII, lower case. */
function trigrams(text: string): string[] {
  const lower = text.toLowerCase()
  const out = new Set<string>()
  for (let i = 0; i + 3 <= lower.length; i++) {
    const t = lower.slice(i, i + 3)
    // Letter case outside ASCII folds differently in SQLite and in a JavaScript regex; such a sequence is left out, which only widens the answer.
    if (/^[\x20-\x7e]{3}$/.test(t)) out.add(t)
  }
  return [...out]
}

export function openSearchIndex(root: string): SearchIndex | undefined {
  const db = openCacheDatabase(root)
  if (!db) return undefined
  try {
    db.exec('CREATE TABLE IF NOT EXISTS search_file (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, signature TEXT NOT NULL)')
    db.exec('CREATE TABLE IF NOT EXISTS search_piece (id INTEGER PRIMARY KEY, file INTEGER NOT NULL, line INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL)')
    db.exec('CREATE INDEX IF NOT EXISTS search_piece_file ON search_piece (file)')
    // Only which pieces hold a sequence is kept, not where in them or the text itself, which would be several times the size of the files.
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_text USING fts5(body, content='', contentless_delete=1, tokenize='trigram', detail=none)")
  } catch {
    db.close()
    return undefined
  }
  return searchIndex(db)
}

function searchIndex(db: Database): SearchIndex {
  return {
    refresh(files, pieces) {
      const known = new Map((db.prepare('SELECT id, path, signature FROM search_file').all() as { id: number; path: string; signature: string }[]).map((row) => [row.path, row]))
      const current = new Map(files.map((f) => [f.rel, `${VERSION}:${f.signature}`]))
      const stale = [...known.values()].filter((row) => current.get(row.path) !== row.signature)
      const fresh = files.filter((f) => known.get(f.rel)?.signature !== current.get(f.rel))
      if (!stale.length && !fresh.length) return 0
      // Read before taking the write lock, so another process searching meanwhile waits for the inserts, not for the files to be read.
      const read = fresh.map((f) => ({ rel: f.rel, signature: current.get(f.rel)!, pieces: pieces(f.rel) }))
      db.exec('BEGIN IMMEDIATE')
      try {
        const piecesOf = db.prepare('SELECT id FROM search_piece WHERE file = ?')
        const dropText = db.prepare('DELETE FROM search_text WHERE rowid = ?')
        const dropPieces = db.prepare('DELETE FROM search_piece WHERE file = ?')
        const dropFile = db.prepare('DELETE FROM search_file WHERE id = ?')
        const forget = (file: number) => {
          for (const { id } of piecesOf.all(file) as { id: number }[]) dropText.run(id)
          dropPieces.run(file)
        }
        for (const row of stale) {
          forget(row.id)
          dropFile.run(row.id)
        }
        const addFile = db.prepare('INSERT INTO search_file (path, signature) VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET signature = excluded.signature RETURNING id')
        const addPiece = db.prepare('INSERT INTO search_piece (file, line, start, end) VALUES (?, ?, ?, ?) RETURNING id')
        const addText = db.prepare('INSERT INTO search_text (rowid, body) VALUES (?, ?)')
        for (const file of read) {
          const { id } = addFile.get(file.rel, file.signature) as { id: number }
          // Two processes may index the same new file; the second replaces what the first stored.
          forget(id)
          for (const piece of file.pieces) {
            const row = addPiece.get(id, piece.line, piece.start, piece.end) as { id: number }
            // The tokenizer stops at a NUL, so one inside a file must not hide the text after it.
            addText.run(row.id, piece.text.replaceAll('\0', '\n'))
          }
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return read.length
    },
    candidates(alternatives) {
      if (!alternatives.length) return undefined
      const groups: string[] = []
      for (const strings of alternatives) {
        const wanted = [...new Set(strings.flatMap(trigrams))]
        if (!wanted.length) return undefined
        groups.push(`(${wanted.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ')})`)
      }
      const rows = db.prepare('SELECT f.path AS path, p.line AS line, p.start AS start, p.end AS end FROM search_text JOIN search_piece p ON p.id = search_text.rowid JOIN search_file f ON f.id = p.file WHERE search_text MATCH ? ORDER BY p.file, p.start')
        .all(groups.join(' OR ')) as (Piece & { path: string })[]
      const byFile = new Map<string, Piece[]>()
      for (const { path, line, start, end } of rows) {
        const list = byFile.get(path)
        if (list) list.push({ line, start, end })
        else byFile.set(path, [{ line, start, end }])
      }
      return byFile
    },
    close() {
      try {
        db.close()
      } catch { /* already closed */ }
    },
  }
}

/**
 * The fixed text every match of a regular expression must contain: for each
 * top-level alternative, its runs of literal characters. Undefined when some
 * alternative has none of three characters or more, or the pattern uses a
 * construct this does not read (a group, a lookaround): then nothing can be
 * ruled out. It errs only that way — a string is listed only if no match can
 * lack it.
 */
export function requiredText(pattern: string): string[][] | undefined {
  if (/[()]/.test(pattern.replace(/\\./g, ''))) return undefined
  const alternatives: string[][] = []
  let runs: string[] = []
  let run = ''
  const endRun = () => {
    if (run.length >= 3) runs.push(run)
    run = ''
  }
  const endAlternative = () => {
    endRun()
    alternatives.push(runs)
    runs = []
  }
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\') {
      const next = pattern[++i]
      if (next === undefined) return undefined
      // An escaped letter or digit is a class, a boundary, a control character or a reference; anything else is that character.
      if (/[A-Za-z0-9]/.test(next)) {
        endRun()
        if (/[xuckpP]/.test(next)) return undefined
      } else run += next
    } else if (c === '|') endAlternative()
    else if (c === '[') {
      endRun()
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++
      if (i >= pattern.length) return undefined
    } else if (c === '.' || c === '^' || c === '$') endRun()
    else if (c === '*' || c === '?') {
      // The character before it may be absent.
      run = run.slice(0, -1)
      endRun()
    } else if (c === '+') endRun()
    else if (c === '{') {
      const quantifier = /^\{\d+(,\d*)?\}/.exec(pattern.slice(i))
      if (quantifier) {
        run = run.slice(0, -1)
        endRun()
        i += quantifier[0].length - 1
      } else run += c
    } else run += c
  }
  endAlternative()
  return alternatives.every((a) => a.length > 0) ? alternatives : undefined
}
