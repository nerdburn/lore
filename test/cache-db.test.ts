import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheDbPath, openProjectCache } from '../src/cache-db.js'

test('project cache: values are kept by space and key in one file per project, which git never sees', () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-cache-'))
  const g = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  g('init', '--quiet', '-b', 'main')
  writeFileSync(join(root, 'lore.json'), '{}')
  const db = openProjectCache(root)!
  assert.equal(cacheDbPath(root), join(root, '.lore/cache.sqlite'))
  db.setMany('a', [['k1', 'one'], ['k2', 'two']])
  db.setMany('b', [['k1', 'other']])
  db.setMany('a', [['k1', 'uno']])
  assert.deepEqual([...db.getMany('a', ['k1', 'k2', 'missing'])], [['k1', 'uno'], ['k2', 'two']])
  assert.deepEqual([...db.getMany('b', ['k1'])], [['k1', 'other']])
  db.close()
  assert.ok(existsSync(cacheDbPath(root)))
  assert.equal(g('status', '--porcelain'), '?? lore.json', 'the cache folder ignores itself')

  // Another process opens the same file and sees what was stored; pruning keeps only what is still wanted.
  const again = openProjectCache(root)!
  const many = Array.from({ length: 1200 }, (_, n) => [`n${n}`, String(n)] as [string, string])
  again.setMany('a', many)
  assert.equal(again.getMany('a', many.map(([k]) => k)).size, 1200)
  again.prune('a', new Set(['k1', 'n7']))
  assert.equal(again.count('a'), 2)
  assert.equal(again.count('b'), 1, 'other spaces are untouched')
  again.close()
})

test('project cache: a folder that cannot hold a database gives no cache rather than an error', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'lore-cache-')), 'not-a-folder')
  writeFileSync(file, '')
  assert.equal(openProjectCache(file), undefined)
})
