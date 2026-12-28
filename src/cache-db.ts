import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A project's cache: one SQLite file per project, in its folder but outside its git history.
 *
 * Some of what lore computes is worth keeping but is not memory: an answer
 * that cost a model call and can be asked again. Kept in the repository,
 * such a cache is committed, pushed and cloned with everything else —
 * the pull-request match cache reached 20 MB and was committed 230 times in
 * a week on one project (Marble, 2026-12-27). Here it costs a row.
 *
 * Nothing in this file is a record. Deleting it loses no ticket, decision or
 * message; the next run recomputes what it needs. That is the rule for what
 * may be stored here, and why a project's database is never the only place
 * anything lives.
 *
 * SQLite ships with Node from 22.5. On an older Node there is no cache
 * database and callers keep whatever they did before.
 */
export interface ProjectCache {
  /** The stored values for `keys` in `space`; a key with nothing stored is absent. */
  getMany(space: string, keys: string[]): Map<string, string>
  setMany(space: string, entries: Iterable<[string, string]>): void
  /** Drop every key in `space` that is not in `keep`. */
  prune(space: string, keep: Set<string>): void
  count(space: string): number
  close(): void
}

export interface Statement {
  run(...args: unknown[]): unknown
  get(...args: unknown[]): unknown
  all(...args: unknown[]): unknown[]
}
export interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
  close(): void
}

let sqlite: { DatabaseSync: new (path: string) => Database } | null | undefined

/** Node's own SQLite, or null where this Node has none. Loading it prints an "experimental" warning on Node 22; that one line is held back. */
function loadSqlite() {
  if (sqlite !== undefined) return sqlite
  const emit = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(typeof warning === 'string' ? warning : warning.message).includes('SQLite')) return
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    sqlite = (process.getBuiltinModule?.('node:sqlite') as unknown as typeof sqlite) ?? null
  } catch {
    sqlite = null
  } finally {
    process.emitWarning = emit
  }
  return sqlite
}

/**
 * `.lore/cache.sqlite` inside the project. `.lore/` is the place the layout
 * reserves for local, derived files, and `lore init` already keeps it out of
 * git; the folder also ignores itself, so a project set up some other way
 * never sees it as a change to commit.
 */
export function cacheDbPath(root: string): string {
  return join(root, '.lore', 'cache.sqlite')
}

/**
 * Open the project's cache, or undefined when this Node has no SQLite or the
 * file cannot be opened: a cache that is unavailable must never stop the work
 * it would have sped up.
 */
export function openProjectCache(root: string): ProjectCache | undefined {
  const db = openCacheDatabase(root)
  return db && projectCache(db)
}

/** The project's cache database itself, for a cache that needs tables of its own (the search index). Undefined as `openProjectCache` is. */
export function openCacheDatabase(root: string): Database | undefined {
  const lib = loadSqlite()
  if (!lib) return undefined
  let db: Database | undefined
  try {
    const dir = join(root, '.lore')
    mkdirSync(dir, { recursive: true })
    if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n')
    db = new lib.DatabaseSync(cacheDbPath(root))
    // The sync timer, the web server and a person's command may all have it open.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000')
    db.exec('CREATE TABLE IF NOT EXISTS cache (space TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY (space, key)) WITHOUT ROWID')
    return db
  } catch {
    try {
      db?.close()
    } catch { /* never opened */ }
    return undefined
  }
}

function projectCache(db: Database): ProjectCache {
  const transaction = (fn: () => void) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return {
    getMany(space, keys) {
      const found = new Map<string, string>()
      const wanted = new Set(keys)
      // A project asks for most of a space at once, so one scan beats thousands of lookups.
      if (wanted.size > 500) {
        for (const row of db.prepare('SELECT key, value FROM cache WHERE space = ?').all(space) as { key: string; value: string }[]) if (wanted.has(row.key)) found.set(row.key, row.value)
        return found
      }
      const one = db.prepare('SELECT value FROM cache WHERE space = ? AND key = ?')
      for (const key of wanted) {
        const row = one.get(space, key) as { value: string } | undefined
        if (row) found.set(key, row.value)
      }
      return found
    },
    setMany(space, entries) {
      const put = db.prepare('INSERT INTO cache (space, key, value, updated) VALUES (?, ?, ?, ?) ON CONFLICT (space, key) DO UPDATE SET value = excluded.value, updated = excluded.updated')
      const now = new Date().toISOString()
      transaction(() => { for (const [key, value] of entries) put.run(space, key, value, now) })
    },
    prune(space, keep) {
      const stale = (db.prepare('SELECT key FROM cache WHERE space = ?').all(space) as { key: string }[]).filter((row) => !keep.has(row.key))
      if (!stale.length) return
      const drop = db.prepare('DELETE FROM cache WHERE space = ? AND key = ?')
      transaction(() => { for (const { key } of stale) drop.run(space, key) })
    },
    count(space) {
      return (db.prepare('SELECT COUNT(*) AS n FROM cache WHERE space = ?').get(space) as { n: number }).n
    },
    close() {
      try {
        db.close()
      } catch { /* already closed */ }
    },
  }
}
