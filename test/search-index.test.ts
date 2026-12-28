import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheDbPath } from '../src/cache-db.js'
import { grepContext } from '../src/search.js'
import { openSearchIndex, requiredText } from '../src/search-index.js'
import { readWorkItems, writeWorkItems, type LoreWorkItem } from '../src/work.js'
import { makeContextRepo } from './helpers.js'

const FILES: Record<string, string> = {
  'context/streams/slack/#acme/2026-07-01.md': '# day\n\n**Priya** 09:00\nCan we add Apple Pay before Black Friday?\n\n**Cory** 09:05\nNeeds the merchant ID. Tracked as ACM-3.\n',
  'context/streams/slack/#acme/2026-07-02.md': '**Priya** 10:00\nThe checkout copy says "Pay now" — should be "Place order".\nPrice is $1,200.50 (CAD)\n',
  'context/streams/slack/#team/2026-07-02.md': '**Cory** 11:00\nÉtienne décide: le café est prêt. STRIPE keys rotate Friday.\nnul\u0000after the nul: zebra crossing\n',
  'context/streams/granola/standup/2026-07-03.md': 'Decision: ship the stripe webhook retry.\nab\nxy\n',
  'context/derived/decisions.yaml': '- id: dec-0001\n  decision: Use Stripe Checkout, not Elements\n  date: 2026-07-01\n',
  'context/derived/notes.txt': 'stripe in a file search does not read\n',
}

function project(): string {
  const root = makeContextRepo(FILES)
  const ticket = (key: string, over: Partial<LoreWorkItem>): LoreWorkItem => ({ key, title: key, status: 'todo', state: 'open', labels: [], sources: [], created: '2026-07-01', updated: '2026-07-01', history: [], ...over })
  writeWorkItems(root, 'ACM', [
    ticket('ACM-3', { title: 'Apple Pay', description: 'Add the button.\nNeeds the merchant ID from Priya.', history: [{ at: '2026-07-01T09:10:00.000Z', by: 'cory', via: 'cli', change: { status: ['todo', 'blocked'] }, reason: 'waiting on the Stripe sandbox keys' }] }),
    ticket('ACM-4', { title: 'Checkout copy', labels: ['checkout'] }),
  ])
  return root
}

const PATTERNS = ['stripe', 'Stripe', 'merchant id', 'ACM-3', 'Pay now', 'ACM-\\d+', 'apple pay|place order', 'chec?kout', 'str.pe', 'sandbox keys$', '^Decision', '\\$1,200\\.50', '(CAD)', 'caf[eé]', 'café', 'ÉTIENNE', 'zebra', 'ab', 'xy|ab', 'a', '[', 'copy says "Pay', 'pri+ya', 'wait{1,2}ing', 'key{s}', 'no such text anywhere', 'Stripe.*keys', 'keys\\b', '\\bID\\b', 'Black Friday\\?']

test('search index: a search finds exactly what reading every file finds', () => {
  const root = project()
  for (const pattern of PATTERNS) {
    for (const ignoreCase of [false, true]) {
      for (const path of [undefined, 'slack', 'ACM']) {
        const opts = { ignoreCase, ...(path ? { path } : {}) }
        assert.deepEqual(grepContext(root, pattern, opts), grepContext(root, pattern, { ...opts, index: false }), `${pattern} ${JSON.stringify(opts)}`)
      }
    }
  }
  assert.ok(existsSync(cacheDbPath(root)), 'the index is in the project cache')
  assert.equal(grepContext(root, 'stripe', { ignoreCase: true }).length, 4)
  assert.deepEqual(grepContext(root, 'zebra').map((m) => m.text), ['nul\u0000after the nul: zebra crossing'], 'text after a NUL is still found')
  assert.deepEqual(grepContext(root, 'stripe', { limit: 2 }), grepContext(root, 'stripe', { limit: 2, index: false }))
})

test('search index: follows files as they change, appear and go', () => {
  const root = project()
  const day = join(root, 'context/streams/slack/#acme/2026-07-02.md')
  assert.equal(grepContext(root, 'quokka').length, 0)
  writeFileSync(day, FILES['context/streams/slack/#acme/2026-07-02.md'] + '**Priya** 12:00\nThe quokka launch moved.\n')
  assert.deepEqual(grepContext(root, 'quokka').map((m) => [m.file, m.line]), [['context/streams/slack/#acme/2026-07-02.md', 5]])
  // Same size, and a time that reads as unchanged to the second: the change is still seen.
  const before = new Date('2026-07-02T00:00:00Z')
  utimesSync(day, before, before)
  grepContext(root, 'quokka')
  writeFileSync(day, FILES['context/streams/slack/#acme/2026-07-02.md'] + '**Priya** 12:00\nThe wombat launch moved.\n')
  utimesSync(day, before, before)
  assert.equal(grepContext(root, 'quokka').length, 0)
  assert.equal(grepContext(root, 'wombat').length, 1)
  mkdirSync(join(root, 'context/streams/docs/brief'), { recursive: true })
  writeFileSync(join(root, 'context/streams/docs/brief/2026-07-04.md'), 'A wombat brief.\n')
  assert.deepEqual(grepContext(root, 'wombat').map((m) => m.file), ['context/streams/docs/brief/2026-07-04.md', 'context/streams/slack/#acme/2026-07-02.md'])
  rmSync(day)
  assert.deepEqual(grepContext(root, 'wombat').map((m) => m.file), ['context/streams/docs/brief/2026-07-04.md'])
  assert.equal(grepContext(root, 'Place order').length, 0)
  // A new ticket is found, and the index can be thrown away.
  writeWorkItems(root, 'ACM', [...readWorkItems(root, 'ACM'), { key: 'ACM-9', title: 'Narwhal export', status: 'todo', state: 'open', labels: [], sources: [], created: '2026-07-05', updated: '2026-07-05', history: [] }])
  assert.deepEqual(grepContext(root, 'narwhal', { ignoreCase: true }).map((m) => m.text), ['ACM-9 [todo] Narwhal export'])
  rmSync(cacheDbPath(root))
  assert.deepEqual(grepContext(root, 'wombat'), grepContext(root, 'wombat', { index: false }))
})

test('search index: only files that can match are read', () => {
  const root = project()
  grepContext(root, 'stripe')
  const index = openSearchIndex(root)!
  try {
    const files = (alternatives: string[][]) => new Set(index.candidates(alternatives)?.keys())
    assert.deepEqual(files([['merchant id']]), new Set(['context/streams/slack/#acme/2026-07-01.md', 'context/work/lore/ACM.tickets/ACM-3.json']))
    assert.deepEqual(files([['zebra'], ['Elements']]), new Set(['context/streams/slack/#team/2026-07-02.md', 'context/derived/decisions.yaml']))
    assert.deepEqual(files([['sandbox', 'keys']]), new Set(['context/work/lore/ACM.history/2026-07/01/09.jsonl']))
    assert.equal(files([['café']]).has('context/streams/slack/#team/2026-07-02.md'), true)
    assert.equal(index.candidates([['éé']]), undefined, 'nothing to ask the index for: read everything')
    assert.equal(index.candidates([]), undefined)
    assert.equal(index.refresh([], () => []), 0, 'nothing to read when the files are gone')
    assert.deepEqual(files([['stripe']]), new Set())
  } finally {
    index.close()
  }
})

test('search index: the fixed text a pattern requires', () => {
  const cases: [string, string[][] | undefined][] = [
    ['stripe', [['stripe']]],
    ['apple pay|place order', [['apple pay'], ['place order']]],
    ['ACM-\\d+', [['ACM-']]],
    ['chec?kout', [['che', 'kout']]],
    ['colou*r', [['colo']]],
    ['pri+ya', [['pri']]],
    ['wait{1,2}ing', [['wai', 'ing']]],
    ['key{s}', [['key{s}']]],
    ['Stripe.*keys$', [['Stripe', 'keys']]],
    ['\\$1,200\\.50', [['$1,200.50']]],
    ['caf[eé] latte', [['caf', ' latte']]],
    ['^Decision: \\w+ the', [['Decision: ', ' the']]],
    ['a|stripe', undefined],
    ['ab', undefined],
    ['(stripe|paypal) keys', undefined],
    ['\\(CAD\\) price', [['(CAD) price']]],
    ['\\x41pple', undefined],
    ['\\u00e9tienne', undefined],
    ['open [bracket', undefined],
    ['trailing\\', undefined],
    ['', undefined],
  ]
  for (const [pattern, expected] of cases) assert.deepEqual(requiredText(pattern), expected, pattern)
})

test('search index: a large file is read a piece at a time, and lines keep their numbers', () => {
  const lines = Array.from({ length: 6000 }, (_, n) => (n === 4321 ? 'the pangolin crossed here — très bien' : n % 500 === 0 ? `marker ${n} pangolin\r` : `line ${n} of filler text with nothing of note in it`))
  const root = makeContextRepo({ 'context/streams/github/acme_web/2026-07-01.md': lines.join('\n'), 'context/streams/github/acme_web/2026-07-02.md': lines.slice(0, 50).join('\n') + '\n' })
  const found = grepContext(root, 'pangolin', { limit: 1000 })
  assert.deepEqual(found, grepContext(root, 'pangolin', { limit: 1000, index: false }))
  assert.equal(found.length, 14)
  assert.deepEqual(found.find((m) => m.text.includes('crossed')), { file: 'context/streams/github/acme_web/2026-07-01.md', line: 4322, text: 'the pangolin crossed here — très bien' })
  assert.deepEqual(grepContext(root, 'line 5999 of', {}), [{ file: 'context/streams/github/acme_web/2026-07-01.md', line: 6000, text: lines[5999] }], 'a last line without a newline')
  const index = openSearchIndex(root)!
  try {
    const pieces = index.candidates([['crossed here']])!.get('context/streams/github/acme_web/2026-07-01.md')!
    assert.equal(pieces.length, 1)
    assert.ok(pieces[0].end - pieces[0].start < 10_000 && pieces[0].line > 4000, 'one piece of the file, not the file')
  } finally {
    index.close()
  }
})
