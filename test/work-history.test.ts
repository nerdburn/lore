import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as yamlParse, stringify } from 'yaml'
import { grepContext } from '../src/search.js'
import { applyChange, parseWorkItems, readWorkItems, writeWorkItems, type LoreWorkItem, type WorkHistoryEntry } from '../src/work.js'
import { committedWorkItems, trackerItems, trackerOid } from '../src/work-git.js'

const entry = (at: string, by: string, change: Record<string, unknown>, reason = 'because'): WorkHistoryEntry => ({ at, by, via: 'cli', change, reason })
const ticket = (key: string, history: WorkHistoryEntry[], over: Partial<LoreWorkItem> = {}): LoreWorkItem => ({
  key, title: `Ticket ${key}`, status: 'todo', state: 'open', labels: [], sources: [], created: '2026-08-01', updated: '2026-08-01', history, ...over,
})
const dir = () => mkdtempSync(join(tmpdir(), 'lore-history-'))
const table = (root: string) => readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')
const logFiles = (root: string) => (readdirSync(join(root, 'context/work/lore/ACM.history'), { recursive: true }) as string[]).filter((f) => f.endsWith('.jsonl')).sort()
const logLines = (root: string) => logFiles(root).flatMap((f) => readFileSync(join(root, 'context/work/lore/ACM.history', f), 'utf8').split('\n').filter(Boolean))

test('work history: a write keeps history out of the table, in one append-only file per hour', () => {
  const root = dir()
  const items = [
    ticket('ACM-1', [entry('2026-08-01T10:00:00.000Z', 'pat', { created: true }), entry('2026-09-02T10:00:00.000Z', 'sam', { status: ['todo', 'done'] })]),
    ticket('ACM-2', [entry('2026-09-03T10:00:00.000Z', 'pat', { created: true })]),
  ]
  writeWorkItems(root, 'ACM', items)
  assert.ok(!/^\s+history:/m.test(table(root)), 'no history in the table')
  assert.deepEqual(logFiles(root), ['2026-08/01/10.jsonl', '2026-09/02/10.jsonl', '2026-09/03/10.jsonl'])
  assert.deepEqual(logLines(root).map((l) => { const h = JSON.parse(l); return [h.key, h.seq, h.by] }), [['ACM-1', 0, 'pat'], ['ACM-1', 1, 'sam'], ['ACM-2', 0, 'pat']])
  assert.deepEqual(readWorkItems(root, 'ACM'), items, 'and reads back whole')

  // Writing what was read adds nothing; a new move adds one line and leaves earlier days alone.
  const august = readFileSync(join(root, 'context/work/lore/ACM.history/2026-08/01/10.jsonl'), 'utf8')
  const read = readWorkItems(root, 'ACM')
  writeWorkItems(root, 'ACM', read)
  assert.equal(logLines(root).length, 3)
  applyChange(read[1], { status: 'in_progress' }, { at: '2026-10-05T09:00:00.000Z', by: 'sam', via: 'cli', reason: 'started' })
  writeWorkItems(root, 'ACM', read)
  writeWorkItems(root, 'ACM', read)
  assert.deepEqual(logFiles(root), ['2026-08/01/10.jsonl', '2026-09/02/10.jsonl', '2026-09/03/10.jsonl', '2026-10/05/09.jsonl'])
  assert.equal(logLines(root).length, 4, 'the same tickets written twice record the move once')
  assert.equal(readFileSync(join(root, 'context/work/lore/ACM.history/2026-08/01/10.jsonl'), 'utf8'), august)
  assert.deepEqual(readWorkItems(root, 'ACM')[1].history.map((h) => h.reason), ['because', 'started'])
})

test('work history: a table that still carries history reads the same, and the next write moves it to the log', () => {
  const root = dir()
  mkdirSync(join(root, 'context/work/lore'), { recursive: true })
  const legacy = [
    ticket('ACM-1', [entry('2026-08-01T10:00:00.000Z', 'pat', { created: true }), entry('2026-07-15', 'sam', { priority: [null, 'P1'] }), entry('not a date', 'old', { title: ['a', 'b'] })]),
    ticket('ACM-2', []),
  ]
  writeFileSync(join(root, 'context/work/lore/ACM.yaml'), stringify(legacy))
  const read = readWorkItems(root, 'ACM')
  assert.deepEqual(read, legacy)
  writeWorkItems(root, 'ACM', read)
  assert.ok(!/^\s+history:/m.test(table(root)))
  assert.deepEqual(logFiles(root), ['2026-07/15.jsonl', '2026-08/01/10.jsonl', 'undated.jsonl'])
  assert.deepEqual(readWorkItems(root, 'ACM'), legacy, 'in the order it was recorded, not the order of the files')
})

test('work history: entries a client on an older lore wrote into the table join the log once', () => {
  const root = dir()
  const first = entry('2026-08-01T10:00:00.000Z', 'pat', { created: true })
  writeWorkItems(root, 'ACM', [ticket('ACM-1', [first])])
  // The table as an older client left it: the ticket inside it, moved, with that move's one entry inline.
  const inline = { ...entry('2026-08-09T10:00:00.000Z', 'lee', { status: ['todo', 'review'] }), id: 'e-1' }
  const rows = readWorkItems(root, 'ACM').map((i) => ({ ...i, status: 'review', history: [inline] }))
  writeFileSync(join(root, 'context/work/lore/ACM.yaml'), stringify(rows))
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'review', 'a table that holds its tickets is the tracker, whatever files lie beside it')
  assert.deepEqual(readWorkItems(root, 'ACM')[0].history.map((h) => h.by), ['pat', 'lee'])
  writeWorkItems(root, 'ACM', readWorkItems(root, 'ACM'))
  assert.equal(logLines(root).length, 2)
  // The same entry arriving again (a merge of two clones) is not recorded twice.
  const again = readWorkItems(root, 'ACM')
  writeWorkItems(root, 'ACM', [{ ...again[0], history: [first, inline, inline] }])
  assert.equal(logLines(root).length, 2)
  assert.deepEqual(readWorkItems(root, 'ACM')[0].history.map((h) => h.by), ['pat', 'lee'])
})

test('work history: the tracker reads the same out of git, and its id moves with the table or the log', () => {
  const root = dir()
  const g = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  g('init', '--quiet', '-b', 'main')
  g('config', 'user.email', 't@t')
  g('config', 'user.name', 't')
  assert.equal((() => { writeFileSync(join(root, 'x'), ''); g('add', '-A'); g('commit', '--quiet', '-m', 'empty'); return trackerOid(root, 'ACM') })(), null)
  const items = [ticket('ACM-1', [entry('2026-08-01T10:00:00.000Z', 'pat', { created: true }), entry('2026-09-02T10:00:00.000Z', 'sam', { status: ['todo', 'done'] })], { status: 'done', state: 'closed' })]
  writeWorkItems(root, 'ACM', items)
  g('add', '-A')
  g('commit', '--quiet', '-m', 'tickets')
  const before = trackerOid(root, 'ACM')!
  assert.deepEqual(committedWorkItems(root, 'ACM'), items)
  const read = readWorkItems(root, 'ACM')
  applyChange(read[0], { status: 'archived' }, { at: '2026-09-20T09:00:00.000Z', by: 'sam', via: 'cli', reason: 'tidy' })
  writeWorkItems(root, 'ACM', read)
  g('add', '-A')
  g('commit', '--quiet', '-m', 'archive')
  assert.notEqual(trackerOid(root, 'ACM'), before)
  assert.equal(committedWorkItems(root, 'ACM')[0].history.length, 3)
  assert.equal(trackerItems(root, before, 'ACM')[0].history.length, 2, 'an earlier id still reads the tracker as it was')
  // A table's own blob named the tracker before history had files: it still resolves.
  writeFileSync(join(root, 'old.yaml'), stringify(items))
  assert.deepEqual(trackerItems(root, g('hash-object', '-w', 'old.yaml'), 'ACM'), items)
})

test('work history: a move\'s reason is still found by search', () => {
  const root = dir()
  writeWorkItems(root, 'ACM', [ticket('ACM-7', [entry('2026-08-01T10:00:00.000Z', 'pat', { status: ['todo', 'blocked'] }, 'waiting on the Stripe sandbox keys')])])
  const [hit] = grepContext(root, 'stripe sandbox', { ignoreCase: true })
  assert.equal(hit.file, 'context/work/lore/ACM.history/2026-08/01/10.jsonl')
  assert.match(hit.text, /^ACM-7 2026-08-01T10:00:00.000Z pat via cli: waiting on the Stripe sandbox keys/)
})

test('work history: a damaged log line stops the read rather than dropping records', () => {
  const root = dir()
  writeWorkItems(root, 'ACM', [ticket('ACM-1', [entry('2026-08-01T10:00:00.000Z', 'pat', { created: true })])])
  writeFileSync(join(root, 'context/work/lore/ACM.history/2026-08/01/10.jsonl'), '{"key":"ACM-1","at":"2026-08-01T10:00:00.000Z","by":\n')
  assert.throws(() => readWorkItems(root, 'ACM'), /refusing to discard ticket records/)
})

const ticketFile = (root: string, key: string) => readFileSync(join(root, `context/work/lore/ACM.tickets/${key}.json`), 'utf8')

test('work tickets: a ticket is a file that holds whatever its text holds, and a table from before becomes files', () => {
  const root = dir()
  const nasty = 'Tabs\tand "quotes" and \\ slashes\n# not a comment\n- not: a list\r\nCRLF, emoji 🎉, \u2028 line separator, \u0085 next line, \u0000 nul, \ud83d lone, {braces} [brackets] & *stars* !tags %percent @at `tick` \'single\' : colon'
  const items = [ticket('ACM-1', [], { title: nasty, description: nasty, labels: [nasty, 'yes', 'null', '~', '1e3', '0x1F', '2026-08-01'], assignee: 'true' }), ticket('ACM-2', [])]
  writeWorkItems(root, 'ACM', items)
  const rows = items.map(({ history: _h, ...row }) => row)
  assert.deepEqual(yamlParse(table(root)), ['ACM-1', 'ACM-2'], 'the rank lists the keys')
  assert.deepEqual([JSON.parse(ticketFile(root, 'ACM-1')), JSON.parse(ticketFile(root, 'ACM-2'))], rows)
  assert.ok(ticketFile(root, 'ACM-2').split('\n').length > 8, 'one field per line, so a change to a field is a change to a line')
  assert.deepEqual(readWorkItems(root, 'ACM'), items)
  // A table holding its tickets — block YAML or a line each, as stored before — reads the same and becomes files.
  for (const legacy of [stringify(rows), `# header\n${stringify([rows[0]])}- ${JSON.stringify(rows[1])}\n`]) {
    const old = dir()
    mkdirSync(join(old, 'context/work/lore'), { recursive: true })
    writeFileSync(join(old, 'context/work/lore/ACM.yaml'), legacy)
    assert.deepEqual(readWorkItems(old, 'ACM'), items)
    writeWorkItems(old, 'ACM', readWorkItems(old, 'ACM'))
    assert.equal(readFileSync(join(old, 'context/work/lore/ACM.yaml'), 'utf8'), table(root))
    assert.equal(ticketFile(old, 'ACM-1'), ticketFile(root, 'ACM-1'))
    assert.deepEqual(readWorkItems(old, 'ACM'), items)
  }
})

test('work tickets: search reports the part of a ticket that matched, and never the rank', () => {
  const root = dir()
  writeWorkItems(root, 'ACM', [ticket('ACM-3', [], { title: 'Apple Pay', description: 'Add the button.\nNeeds the merchant ID from Priya.', labels: ['checkout'], priority: 'P1' })])
  assert.deepEqual(grepContext(root, 'merchant id', { ignoreCase: true }).map((m) => [m.file, m.line, m.text]), [['context/work/lore/ACM.tickets/ACM-3.json', 1, 'ACM-3 description: Needs the merchant ID from Priya.']])
  assert.deepEqual(grepContext(root, 'Apple Pay').map((m) => m.text), ['ACM-3 [todo] P1 Apple Pay'])
  assert.deepEqual(grepContext(root, 'checkout').map((m) => m.text), ['ACM-3 labels: checkout'])
  assert.deepEqual([...new Set(grepContext(root, 'ACM-3').map((m) => m.file))], ['context/work/lore/ACM.tickets/ACM-3.json'])
})

test('work history: a day that was one file still reads, beside the hours written since', () => {
  const root = dir()
  mkdirSync(join(root, 'context/work/lore/ACM.history/2026-08'), { recursive: true })
  writeFileSync(join(root, 'context/work/lore/ACM.history/2026-08/01.jsonl'), JSON.stringify({ key: 'ACM-1', seq: 0, ...entry('2026-08-01T10:00:00.000Z', 'pat', { created: true }) }) + '\n')
  writeFileSync(join(root, 'context/work/lore/ACM.yaml'), stringify([{ ...ticket('ACM-1', []), history: undefined }]))
  const read = readWorkItems(root, 'ACM')
  assert.deepEqual(read[0].history.map((h) => h.by), ['pat'])
  applyChange(read[0], { status: 'done' }, { at: '2026-08-01T16:30:00.000Z', by: 'sam', via: 'cli', reason: 'shipped' })
  writeWorkItems(root, 'ACM', read)
  assert.deepEqual(logFiles(root), ['2026-08/01.jsonl', '2026-08/01/16.jsonl'])
  assert.deepEqual(readWorkItems(root, 'ACM')[0].history.map((h) => h.by), ['pat', 'sam'])
  assert.deepEqual(grepContext(root, 'shipped').map((m) => m.file), ['context/work/lore/ACM.history/2026-08/01/16.jsonl'])
})
