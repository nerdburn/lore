import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as yamlParse, stringify as yamlStringify } from 'yaml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { readAudit } from '../src/audit.js'
import { createServer } from '../src/commands/mcp.js'
import { sync } from '../src/commands/sync.js'
import { workAdd, workLabel, workList, workMove, workPromote, workRank, workSet, workShow } from '../src/commands/work.js'
import { resolveContext } from '../src/context.js'
import { recallData } from '../src/recall.js'
import {
  applyFoldChanges,
  applyFoldCreations,
  deriveWorkPrefix,
  mergeTrackerLabels,
  mergeWorkItems,
  mirrorExternal,
  parseWorkItems,
  requestTickets,
  readExternalIssues,
  readWorkItems,
  summarizeForRecall,
  titleSimilarity,
  workPrefix,
  writeWorkItems,
  type LoreWorkItem,
} from '../src/work.js'
import { ACME, captureConsole, FIXTURE_REQUESTS, makeContextRepo } from './helpers.js'

const MIRROR_CONFIG = { ...ACME, sources: { jira: { projects: ['ACM'] } } }

const AT = '2026-09-15T10:00:00.000Z'
const me = userInfo().username
const opts = (root: string, at = AT) => ({ context: root, at })

const GITHUB_TABLE = `# Source-owned by GitHub (acme/web)
- number: 42
  type: pr
  title: Black Friday landing page
  state: open
  merged: false
  labels: [launch]
  assignees: [shawn]
  author: shawn
  created_at: 2026-08-20T18:30:00Z
  updated_at: 2026-08-20T18:30:00Z
  url: https://github.com/acme/web/pull/42
- number: 40
  type: issue
  title: Checkout shows USD to Canadian visitors
  state: open
  labels: [bug, P1]
  assignees: [mara]
  author: priya
  created_at: 2026-08-04T09:00:00Z
  updated_at: 2026-08-20T19:12:00Z
  url: https://github.com/acme/web/issues/40
- number: 39
  type: issue
  title: Old closed thing
  state: closed
  labels: []
  assignees: []
  author: priya
  created_at: 2026-07-04T09:00:00Z
  updated_at: 2026-07-20T19:12:00Z
  closed_at: 2026-07-20T19:12:00Z
  url: https://github.com/acme/web/issues/39
`

const jiraTable = (status: string, category: string) => `# Source-owned by Jira (ACM)
- key: ACM-7
  type: Story
  title: Agreement builder v2
  status: ${status}
  category: ${category}
  state: ${category === 'Done' ? 'closed' : 'open'}
  priority: High
  assignee: Cory
  labels: []
  fix_versions: []
  created: 2026-09-01T09:00:00Z
  updated: 2026-09-10T09:00:00Z
  url: https://acme.atlassian.net/browse/ACM-7
`

test('work: malformed tracker records fail closed instead of becoming an empty or partial table', () => {
  assert.deepEqual(parseWorkItems(''), [], 'a missing historical table is empty')
  assert.deepEqual(parseWorkItems('[]\n'), [], 'an explicitly empty table is valid')
  for (const text of ['- key: [broken', 'tickets: []', '# truncated file\n', '- key: ACM-1\n  title: valid\n- key: ACM-2\n', '- key: ACM-1\n  title: one\n- key: ACM-1\n  title: duplicate\n']) {
    assert.throws(() => parseWorkItems(text), /Invalid work tracker/)
  }
  const text = '- key: [broken'
  const root = makeContextRepo({ 'context/work/lore/ACM.yaml': text })
  assert.throws(() => mirrorExternal(root, MIRROR_CONFIG), /Invalid work tracker/)
  assert.equal(readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8'), text, 'sync must leave the unreadable record intact')
})

test('work: writes cannot drop existing tickets or reuse a key within the table', () => {
  const root = makeContextRepo({ 'context/work/lore/ACM.yaml': '- key: ACM-1\n  title: Keep my history\n  status: done\n' })
  const path = join(root, 'context/work/lore/ACM.yaml')
  const before = readFileSync(path, 'utf8')
  assert.throws(() => writeWorkItems(root, 'ACM', []), /Refusing to remove 1 ticket/)
  const items = readWorkItems(root, 'ACM')
  assert.throws(() => writeWorkItems(root, 'ACM', [items[0], items[0]]), /duplicate ticket keys/)
  assert.equal(readFileSync(path, 'utf8'), before)
  items[0].status = 'archived'
  writeWorkItems(root, 'ACM', items)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'archived', 'archiving retains the record')
})

test('work: prefix derives from the client name, or the project, unless configured', () => {
  assert.equal(deriveWorkPrefix('CareMobi'), 'CAR')
  assert.equal(deriveWorkPrefix('Coffee Contracts'), 'CC')
  assert.equal(deriveWorkPrefix('Jointly'), 'JOI')
  assert.equal(deriveWorkPrefix('x'), 'XL')
  assert.equal(deriveWorkPrefix('3rd Wave Coffee'), 'WC')
  assert.equal(workPrefix({ project: 'acme' }), 'ACM')
  assert.equal(workPrefix({ project: 'acme', client: { name: 'Acme Widgets', domains: [], contacts: [] } }), 'AW')
  assert.equal(workPrefix({ project: 'acme', client: { name: 'Acme Widgets', domains: [], contacts: [] }, work: { prefix: 'ACME' } }), 'ACME')
})

test('work add: keys count up per prefix, history records who and why, audit line written, keys never reused', async () => {
  const root = makeContextRepo()
  const { result: a, out } = await captureConsole(() =>
    workAdd(root, { title: 'Onboarding email sequence', priority: 'P2', labels: ['email', ' '], sources: ['https://slack.com/archives/C1/p1'] }, opts(root)),
  )
  assert.equal(a.key, 'ACM-1')
  assert.equal(a.status, 'todo')
  assert.equal(a.state, 'open')
  assert.deepEqual(a.labels, ['email'])
  assert.ok(a.history[0].id)
  assert.ok(a.history[0].operation_id)
  assert.deepEqual(a.history.map(({ id, operation_id, ...h }) => h), [{ at: AT, by: me, via: 'cli', change: { created: true }, reason: 'added', sources: ['https://slack.com/archives/C1/p1'] }])
  assert.match(out, /add ACM-1: Onboarding email sequence/)

  const b = await captureConsole(() => workAdd(root, { title: 'Second', reason: 'client asked in the call' }, opts(root)))
  assert.equal(b.result.key, 'ACM-2')
  assert.equal(b.result.history[0].reason, 'client asked in the call')

  const text = readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')
  assert.match(text, /^# Lore work tracker \(ACM\)/)
  assert.deepEqual(yamlParse(text), ['ACM-1', 'ACM-2'], 'the rank: one key per line')
  const first = JSON.parse(readFileSync(join(root, 'context/work/lore/ACM.tickets/ACM-1.json'), 'utf8'))
  assert.deepEqual([first.key, first.title, first.status, first.priority, first.history], ['ACM-1', 'Onboarding email sequence', 'todo', 'P2', undefined], 'a ticket is its own file, without its history')

  await captureConsole(() => workMove(root, 'ACM-2', 'archived', { reason: 'duplicate' }, opts(root)))
  const c = await captureConsole(() => workAdd(root, { title: 'Third' }, opts(root)))
  assert.equal(c.result.key, 'ACM-3', 'an archived key is not reused')

  const audit = readAudit(root)
  assert.equal(audit.length, 4)
  assert.deepEqual(audit[0], { at: AT, action: 'work', actor: me, via: 'cli', id: 'ACM-1', source: 'https://slack.com/archives/C1/p1' })
  assert.equal(audit[2].id, 'ACM-2')
})

test('work promote: a derived request becomes a ticket with its evidence; promoting twice is refused', async () => {
  const root = makeContextRepo({ 'context/derived/requests.yaml': FIXTURE_REQUESTS })
  const { result } = await captureConsole(() => workPromote(root, 'req-0001', { priority: 'P1' }, opts(root)))
  assert.equal(result.key, 'ACM-1')
  assert.equal(result.title, 'Black Friday landing page live before Nov 20')
  assert.equal(result.request, 'req-0001')
  assert.equal(result.priority, 'P1')
  assert.deepEqual(result.sources, ['https://slack.com/archives/C0ACME/p1754229720000100'])
  assert.match(result.history[0].reason, /promoted from req-0001 \(asked by Priya, 2026-08-03\)/)
  await assert.rejects(
    captureConsole(() => workPromote(root, 'req-0001', {}, opts(root))),
    /already tracked as ACM-1/,
  )
  await assert.rejects(captureConsole(() => workPromote(root, 'req-0099', {}, opts(root))), /no derived request req-0099/)
})

test('work move / set / rank: every change needs a reason and lands in history; state follows status; rank is file order', async () => {
  const root = makeContextRepo()
  await captureConsole(() => workAdd(root, { title: 'A' }, opts(root)))
  await captureConsole(() => workAdd(root, { title: 'B' }, opts(root)))
  await captureConsole(() => workAdd(root, { title: 'C' }, opts(root)))

  await assert.rejects(captureConsole(() => workMove(root, 'ACM-1', 'done', { reason: '  ' }, opts(root))), /--reason is required/)
  await assert.rejects(captureConsole(() => workMove(root, 'ACM-1', 'finished', { reason: 'x' }, opts(root))), /status must be one of/)
  await assert.rejects(captureConsole(() => workMove(root, 'ACM-9', 'done', { reason: 'x' }, opts(root))), /no item ACM-9/)

  const later = '2026-09-16T09:00:00.000Z'
  const { result: moved, out } = await captureConsole(() =>
    workMove(root, 'acm-1', 'in_progress', { reason: 'Cory started on it', sources: ['https://slack.com/archives/C1/p2'] }, { ...opts(root, later), by: 'shawn' }),
  )
  assert.equal(moved.status, 'in_progress')
  assert.equal(moved.updated, '2026-09-16')
  const { id, operation_id, ...moveHistory } = moved.history[1]
  assert.ok(id)
  assert.ok(operation_id)
  assert.notEqual(id, moved.history[0].id)
  assert.deepEqual(moveHistory, { at: later, by: 'shawn', via: 'cli', change: { status: ['todo', 'in_progress'] }, reason: 'Cory started on it', sources: ['https://slack.com/archives/C1/p2'] })
  assert.deepEqual(moved.sources, ['https://slack.com/archives/C1/p2'], 'evidence given with a move is kept on the item')
  assert.match(out, /move ACM-1 todo → in_progress \(Cory started on it\)/)
  await assert.rejects(captureConsole(() => workMove(root, 'ACM-1', 'in_progress', { reason: 'again' }, opts(root))), /already in_progress/)

  const done = await captureConsole(() => workMove(root, 'ACM-3', 'done', { reason: 'shipped' }, opts(root)))
  assert.equal(done.result.state, 'closed')

  const set = await captureConsole(() =>
    workSet(root, 'ACM-2', { priority: 'p1', assignee: 'cory', labels: ['builder'], external: 'jira:acm-7' }, { reason: 'Priya called it urgent' }, opts(root)),
  )
  assert.equal(set.result.priority, 'P1')
  assert.equal(set.result.assignee, 'cory')
  assert.deepEqual(set.result.external, { system: 'jira', id: 'jira:ACM-7', key: 'ACM-7', url: '', status: 'unknown', category: 'unknown' })
  assert.deepEqual(set.result.history[1].change, { external: [null, 'jira:ACM-7'], priority: [null, 'P1'], assignee: [null, 'cory'], labels: [[], ['builder']] })
  await assert.rejects(captureConsole(() => workSet(root, 'ACM-2', { priority: 'P1' }, { reason: 'same' }, opts(root))), /nothing changed/)
  const evidence = await captureConsole(() =>
    workSet(root, 'ACM-2', { sources: ['https://notion.so/transfer-checklist', 'https://notion.so/transfer-checklist'] }, { reason: 'the checklist Priya sent' }, opts(root)),
  )
  assert.deepEqual(evidence.result.sources, ['https://notion.so/transfer-checklist'], 'a source on its own is a change: it lands on the item')
  assert.deepEqual(evidence.result.history.at(-1)!.change, { sources: [[], ['https://notion.so/transfer-checklist']] })
  assert.deepEqual(evidence.result.history.at(-1)!.sources, ['https://notion.so/transfer-checklist'])
  assert.match(evidence.out, /set ACM-2 sources \(the checklist Priya sent\)/)
  await assert.rejects(
    captureConsole(() => workSet(root, 'ACM-2', { sources: ['https://notion.so/transfer-checklist'] }, { reason: 'again' }, opts(root))),
    /nothing changed/,
    'an already-attached source is not a change',
  )
  await assert.rejects(captureConsole(() => workSet(root, 'ACM-1', { external: 'jira:ACM-7' }, { reason: 'dup' }, opts(root))), /already linked to ACM-2/)

  const ranked = await captureConsole(() => workRank(root, 'ACM-3', { top: true }, { reason: 'ship first' }, opts(root)))
  assert.deepEqual(ranked.result.history.at(-1)!.change, { rank: [3, 1] })
  assert.deepEqual(readWorkItems(root, 'ACM').map((i) => i.key), ['ACM-3', 'ACM-1', 'ACM-2'])
  await captureConsole(() => workRank(root, 'ACM-2', { above: 'ACM-1' }, { reason: 'urgent' }, opts(root)))
  assert.deepEqual(readWorkItems(root, 'ACM').map((i) => i.key), ['ACM-3', 'ACM-2', 'ACM-1'])
  await assert.rejects(captureConsole(() => workRank(root, 'ACM-3', { top: true }, { reason: 'x' }, opts(root))), /already there/)
  await assert.rejects(captureConsole(() => workRank(root, 'ACM-3', {}, { reason: 'x' }, opts(root))), /--above/)

  const { out: list } = await captureConsole(() => workList(root, { context: root }))
  assert.match(list, /^ACM-2\s+todo\s+P1\s+B\s+@cory\s+#builder\s+\[jira ACM-7: unknown\]$/m)
  assert.doesNotMatch(list, /ACM-3/, 'done items are hidden without --all')
  const { out: all } = await captureConsole(() => workList(root, { context: root, all: true }))
  assert.match(all, /ACM-3\s+done/)
  const { out: show } = await captureConsole(() => workShow(root, 'ACM-1', { context: root }))
  assert.match(show, /status: \['todo', 'in_progress'\]|status: todo → in_progress/)
  assert.match(show, /Cory started on it\s+\[cli: shawn\]/)
})

test('work: writes are refused on archived clients and by write.allow', async () => {
  const archived = makeContextRepo({}, { project: 'acme', lifecycle: 'archived', archived_at: '2026-09-01T00:00:00Z', sources: {}, extract: [] })
  await assert.rejects(captureConsole(() => workAdd(archived, { title: 'x' }, opts(archived))), /archived/)
  const gated = makeContextRepo({}, { project: 'acme', sources: {}, extract: [], write: { allow: ['someone-else'] } })
  await assert.rejects(captureConsole(() => workAdd(gated, { title: 'x' }, opts(gated))), /not in lore.json write.allow — work item change refused/)
})

test('work mirror: open Jira/GitHub issues become lore items; PRs and never-tracked closed issues do not', () => {
  const root = makeContextRepo({
    'context/work/github/acme__web.yaml': GITHUB_TABLE,
    'context/work/jira/ACM.yaml': jiraTable('In Review', 'In Progress'),
  })
  const m = mirrorExternal(root, MIRROR_CONFIG, AT)
  assert.equal(m.created, 2)
  assert.equal(m.updated, 0)
  assert.equal(m.file, 'context/work/lore/ACM.yaml')
  const items = readWorkItems(root, 'ACM')
  assert.deepEqual(items.map((i) => i.key), ['ACM-1', 'ACM-2'])
  const gh = items[0]
  assert.equal(gh.title, 'Checkout shows USD to Canadian visitors')
  assert.equal(gh.status, 'todo')
  assert.equal(gh.priority, 'P1', 'a P1 label maps to priority')
  assert.equal(gh.assignee, 'mara')
  assert.deepEqual(gh.external, { system: 'github', id: 'github:acme/web#40', key: '#40', url: 'https://github.com/acme/web/issues/40', status: 'open', category: 'open', labels: ['bug', 'P1'] })
  assert.deepEqual(gh.history, [{ at: AT, by: 'lore-sync', via: 'sync', change: { created: true }, reason: 'mirrored from GitHub #40 (open)', sources: ['https://github.com/acme/web/issues/40'] }])
  const jira = items[1]
  assert.equal(jira.status, 'in_progress')
  assert.equal(jira.priority, 'P1')
  assert.equal(jira.assignee, 'Cory')
  assert.equal(jira.external?.id, 'jira:ACM-7')

  // Same tables again: nothing to do, table untouched.
  const before = readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')
  const again = mirrorExternal(root, MIRROR_CONFIG, '2026-09-15T11:00:00.000Z')
  assert.deepEqual([again.created, again.updated], [0, 0])
  assert.equal(readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8'), before)
})

test('work mirror: Jira epics and higher planning containers stay source-only; child tasks still mirror', async () => {
  for (const type of ['Epic', ' epic ', 'Initiative']) {
    const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('In Progress', 'In Progress') })
    mirrorExternal(root, MIRROR_CONFIG, AT)
    await captureConsole(() => workMove(root, 'ACM-1', 'done', { reason: 'removed planning container' }, opts(root)))
    const before = readWorkItems(root, 'ACM')[0]
    const group = jiraTable('To Do', 'To Do').replace('type: Story', `type: "${type}"${type === 'Initiative' ? '\n  hierarchy_level: 2' : ''}`)
    const child = jiraTable('To Do', 'To Do').replaceAll('ACM-7', 'ACM-8').replace('type: Story', 'type: Sub-task\n  hierarchy_level: -1\n  parent: ACM-7')
    writeFileSync(join(root, 'context/work/jira/ACM.yaml'), group + child)
    const result = mirrorExternal(root, MIRROR_CONFIG, AT)
    assert.equal(result.created, 1)
    assert.equal(result.updated, 0)
    assert.deepEqual(readWorkItems(root, 'ACM')[0], before, 'existing completed epic is never reopened')
    const fresh = makeContextRepo({ 'context/work/jira/ACM.yaml': group + child })
    assert.equal(mirrorExternal(fresh, MIRROR_CONFIG, AT).created, 1)
    assert.equal(readWorkItems(fresh, 'ACM')[0].external?.key, 'ACM-8')
    assert.match(readFileSync(join(fresh, 'context/work/jira/ACM.yaml'), 'utf8'), /ACM-7/, 'epic evidence remains available')
  }
})

test('work fold: cannot recreate archived work or turn a planning container into a task', () => {
  const items: LoreWorkItem[] = [{ key: 'ACM-1', title: 'Transactional Emails', status: 'archived', state: 'closed', labels: [], sources: [], created: '2026-09-01', updated: '2026-09-01', history: [] }]
  const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('To Do', 'To Do').replace('type: Story', 'type: Epic') })
  const ok = { reason: 'committed', sources: ['https://slack.com/x'], confidence: 'high', evidence_date: '2026-09-15' }
  const result = applyFoldCreations(items, 'ACM', [{ title: 'Transactional Emails', ...ok }, { title: 'Agreement builder v2', ...ok }, { title: 'Fix the welcome email subject', ...ok }], AT, readExternalIssues(root).filter(i => i.grouping))
  assert.equal(result.skipped.length, 2)
  assert.match(result.skipped[1], /planning container ACM-7/)
  assert.equal(result.created.length, 1, 'concrete child work is still allowed')
})

test('work mirror: a tracker move is one history event that moves lore once; fold and human decisions stand until the tracker itself moves', async () => {
  const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('In Review', 'In Progress') })
  mirrorExternal(root, MIRROR_CONFIG, AT)

  // The fold decides it shipped before Jira caught up.
  const items = readWorkItems(root, 'ACM')
  const fold = applyFoldChanges(items, [{ key: 'ACM-1', status: 'done', reason: 'Cory posted the merged build', sources: ['https://slack.com/x'], confidence: 'high', evidence_date: '2026-09-15' }], '2026-09-15T12:00:00.000Z')
  assert.equal(fold.applied.length, 1)
  writeWorkItems(root, 'ACM', items)
  assert.equal(summarizeForRecall(items[0]).drift, true, 'lore says done, Jira says In Progress')

  // Jira unchanged → lore's done stands.
  const same = mirrorExternal(root, MIRROR_CONFIG, '2026-09-15T13:00:00.000Z')
  assert.equal(same.updated, 0)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'done')

  // A human renames it in lore, then Jira renames + moves it: the human title survives, the tracker move is recorded and followed.
  await captureConsole(() => workSet(root, 'ACM-1', { title: 'Agreement builder v2 (clause library)' }, { reason: 'clearer' }, opts(root, '2026-09-16T09:00:00.000Z')))
  writeFileSync(join(root, 'context/work/jira/ACM.yaml'), jiraTable('Selected for Development', 'To Do').replace('Agreement builder v2', 'Renamed in Jira'))
  const moved = mirrorExternal(root, MIRROR_CONFIG, '2026-09-16T10:00:00.000Z')
  assert.equal(moved.updated, 1)
  const item = readWorkItems(root, 'ACM')[0]
  assert.equal(item.title, 'Agreement builder v2 (clause library)')
  assert.equal(item.status, 'todo', 'Jira reopened it → lore follows the newer evidence')
  assert.equal(item.external?.status, 'Selected for Development')
  const last = item.history.at(-1)!
  assert.equal(last.via, 'sync')
  assert.deepEqual(last.change, { external_status: ['In Review', 'Selected for Development'], status: ['done', 'todo'] })
  assert.equal(last.reason, 'Jira ACM-7 moved In Review → Selected for Development')
  assert.equal(summarizeForRecall(item).drift, undefined)

  // Archived in lore: a tracker move is recorded but never un-archives.
  await captureConsole(() => workMove(root, 'ACM-1', 'archived', { reason: 'out of scope' }, opts(root, '2026-09-17T09:00:00.000Z')))
  writeFileSync(join(root, 'context/work/jira/ACM.yaml'), jiraTable('Done', 'Done'))
  mirrorExternal(root, MIRROR_CONFIG, '2026-09-17T10:00:00.000Z')
  const archived = readWorkItems(root, 'ACM')[0]
  assert.equal(archived.status, 'archived')
  assert.deepEqual(archived.history.at(-1)!.change, { external_status: ['Selected for Development', 'Done'] })
})

test('work mirror: a status named Blocked maps to blocked; a ticket only sync has touched follows a corrected mapping without a tracker move', () => {
  const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('Blocked', 'In Progress') })
  mirrorExternal(root, MIRROR_CONFIG, AT)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'blocked')
  // Simulate a ticket mirrored by an older build that recorded in_progress: same tracker state, no human/fold history.
  const items = readWorkItems(root, 'ACM')
  items[0].status = 'in_progress'
  writeWorkItems(root, 'ACM', items)
  const m = mirrorExternal(root, MIRROR_CONFIG, '2026-09-15T11:00:00.000Z')
  assert.equal(m.updated, 1)
  const fixed = readWorkItems(root, 'ACM')[0]
  assert.equal(fixed.status, 'blocked')
  assert.deepEqual(fixed.history.at(-1)!.change, { status: ['in_progress', 'blocked'] })
  assert.equal(fixed.history.at(-1)!.reason, 'Jira ACM-7 updated')
  // Once a person has weighed in, the tracker no longer overrides without a move.
  items.length = 0
  const again = readWorkItems(root, 'ACM')
  again[0].status = 'in_progress'
  again[0].history.push({ at: '2026-09-15T12:00:00.000Z', by: 'shawn', via: 'cli', change: { status: ['blocked', 'in_progress'] }, reason: 'unblocked in the call' })
  writeWorkItems(root, 'ACM', again)
  assert.equal(mirrorExternal(root, MIRROR_CONFIG, '2026-09-15T13:00:00.000Z').updated, 0)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'in_progress')
})

test('work fold: guardrails — high confidence with a source only, never archived, never over a newer human call', () => {
  const base = (): LoreWorkItem[] => [
    { key: 'ACM-1', title: 'a', status: 'todo', state: 'open', labels: [], sources: [], created: '2026-09-01', updated: '2026-09-01', history: [] },
    { key: 'ACM-2', title: 'b', status: 'in_progress', state: 'open', priority: 'P2', labels: [], sources: [], created: '2026-09-01', updated: '2026-09-01', history: [
      { at: '2026-09-14T10:00:00.000Z', by: 'shawn', via: 'cli', change: { status: ['todo', 'in_progress'] }, reason: 'Shawn: keep going' },
    ] },
    { key: 'ACM-3', title: 'c', status: 'archived', state: 'closed', labels: [], sources: [], created: '2026-09-01', updated: '2026-09-01', history: [] },
  ]
  const ok = { reason: 'r', sources: ['s'], confidence: 'high', evidence_date: '2026-09-15' }
  const items = base()
  const r = applyFoldChanges(items, [
    { key: 'ACM-1', status: 'done', ...ok },
    { key: 'ACM-1', status: 'done', ...ok }, // second time: no change
    { key: 'ACM-9', status: 'done', ...ok },
    { key: 'ACM-1', priority: 'P1', ...ok, confidence: 'medium' },
    { key: 'ACM-1', priority: 'P1', ...ok, sources: [] },
    { key: 'ACM-1', status: 'archived', ...ok },
    { key: 'ACM-3', status: 'todo', ...ok },
    { key: 'ACM-1', status: 'wontfix', ...ok },
    { key: 'ACM-2', status: 'todo', priority: 'P1', ...ok, evidence_date: '2026-09-13' },
    { key: 'ACM-2', status: 'blocked', ...ok, evidence_date: '2026-09-15' },
  ], '2026-09-15T12:00:00.000Z')
  assert.deepEqual(r.applied, [
    'ACM-1: status → ["todo","done"] — r',
    'ACM-2: priority → ["P2","P1"] — r',
    'ACM-2: status → ["in_progress","blocked"] — r',
  ])
  assert.deepEqual(r.skipped, [
    'ACM-1: no change',
    'ACM-9: unknown item',
    'ACM-1: confidence medium — only high applies',
    'ACM-1: no source cited',
    'ACM-1: archiving is a human decision',
    'ACM-3: archiving is a human decision',
    'ACM-1: unknown status wontfix',
    'ACM-2: status set by a person after 2026-09-13 — kept',
  ])
  assert.equal(items[0].status, 'done')
  assert.equal(items[0].state, 'closed')
  assert.deepEqual(items[0].history, [{ at: '2026-09-15T12:00:00.000Z', by: 'lore-extract', via: 'fold', change: { status: ['todo', 'done'] }, reason: 'r', sources: ['s'], confidence: 'high', evidence_date: '2026-09-15' }])
  assert.equal(items[1].status, 'blocked')
  assert.equal(items[1].priority, 'P1')

  // Rank: above another key, recorded as a rank change.
  const ranked = base()
  const rr = applyFoldChanges(ranked, [{ key: 'ACM-2', rank_above: 'ACM-1', ...ok }], '2026-09-15T12:00:00.000Z')
  assert.deepEqual(rr.applied, ['ACM-2: rank → [2,1] — r'])
  assert.deepEqual(ranked.map((i) => i.key), ['ACM-2', 'ACM-1', 'ACM-3'])
})

test('work recall: the lore table comes first, items carry `last` and no history, counts follow state', async () => {
  const root = makeContextRepo({ 'context/work/github/acme__web.yaml': GITHUB_TABLE })
  mirrorExternal(root, MIRROR_CONFIG, AT)
  await captureConsole(() => workAdd(root, { title: 'Manual', reason: 'Priya asked' }, opts(root, '2026-09-15T11:00:00.000Z')))
  await captureConsole(() => workMove(root, 'ACM-2', 'done', { reason: 'shipped' }, opts(root, '2026-09-15T12:00:00.000Z')))
  const r = recallData(root, ACME)
  assert.deepEqual(Object.keys(r.work), ['lore/ACM', 'github/acme__web'])
  const lore = r.work['lore/ACM']
  assert.deepEqual(lore.counts, { open: 1, closed: 1, merged: 0 })
  const open = lore.open[0] as Record<string, unknown>
  assert.equal(open.key, 'ACM-1')
  assert.equal('history' in open, false)
  assert.deepEqual(open.last, { at: AT, by: 'lore-sync', via: 'sync', reason: 'mirrored from GitHub #40 (open)' })
  assert.equal(open.drift, undefined)
  const only = recallData(root, ACME, 'work')
  assert.deepEqual(Object.keys(only.work), ['lore/ACM', 'github/acme__web'])
  assert.deepEqual(only.pins, [])
})

test('work sync: mirroring runs after the connectors and reports what it did', async () => {
  const root = makeContextRepo({ 'context/work/github/acme__web.yaml': GITHUB_TABLE }, { project: 'acme', sources: {}, backfill: { months: 1 } })
  const { result, out } = await captureConsole(() => sync(root, {}))
  assert.equal(result.ok, true)
  assert.match(out, /work: 1 mirrored, 0 updated → context\/work\/lore\/ACM\.yaml/)
  assert.equal(readWorkItems(root, 'ACM').length, 1)
})

test('work mcp: the four tools write with via mcp and never take an actor; a move needs a reason', async () => {
  const root = makeContextRepo({ 'context/derived/requests.yaml': FIXTURE_REQUESTS })
  const ctx = resolveContext(root, { context: root })
  const server = createServer(ctx, { cwd: root, opts: { context: root } })
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  await server.connect(serverT)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientT)
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args })
    return { isError: res.isError === true, text: (res.content as { text: string }[])[0]?.text ?? '' }
  }

  const added = await call('lore_work_add', { title: 'From Slack', reason: 'Priya asked in #acme', sources: ['https://slack.com/archives/C0ACME/p1'], priority: 'P2' })
  assert.equal(added.isError, false, added.text)
  assert.match(added.text, /added ACM-1: From Slack \[todo\]/)
  const promoted = await call('lore_work_promote', { request_id: 'req-0001' })
  assert.match(promoted.text, /promoted req-0001 → ACM-2/)

  const noReason = await call('lore_work_move', { key: 'ACM-1', status: 'done' })
  assert.equal(noReason.isError, true)
  const emptyReason = await call('lore_work_move', { key: 'ACM-1', status: 'done', reason: '' })
  assert.equal(emptyReason.isError, true)
  const moved = await call('lore_work_move', { key: 'ACM-1', status: 'in_progress', reason: 'Cory said he started', sources: ['https://slack.com/archives/C0ACME/p2'] })
  assert.equal(moved.isError, false, moved.text)
  const set = await call('lore_work_set', { key: 'ACM-2', assignee: 'cory', rank_above: 'top', reason: 'launch first' })
  assert.equal(set.isError, false, set.text)
  assert.match(set.text, /updated ACM-2; ranked ACM-2 top/)
  const nothing = await call('lore_work_set', { key: 'ACM-2', reason: 'x' })
  assert.equal(nothing.isError, true)

  // A label the project has never used is flagged back to the agent; reusing one, in any capitalisation, is not.
  const coined = await call('lore_work_label', { keys: ['ACM-1'], add: ['onboarding'], reason: 'theme' })
  assert.doesNotMatch(coined.text, /new label/, 'the first label has nothing to reuse')
  const reused = await call('lore_work_label', { keys: ['ACM-2'], add: ['Onboarding'], reason: 'same theme' })
  assert.doesNotMatch(reused.text, /new label/)
  const another = await call('lore_work_set', { key: 'ACM-2', labels: ['onboarding', 'signup flow'], reason: 'retheme' })
  assert.match(another.text, /created a new label \(signup flow\)\. The project already uses: onboarding\./)

  const items = readWorkItems(root, 'ACM')
  assert.deepEqual(items.map((i) => i.key), ['ACM-2', 'ACM-1'])
  const one = items.find((i) => i.key === 'ACM-1')!
  assert.equal(one.history[1].via, 'mcp')
  assert.equal(one.history[1].by, me)
  assert.equal(one.history[1].reason, 'Cory said he started')
  assert.ok(readAudit(root).every((a) => a.action === 'work' && a.via === 'mcp' && a.actor === me))
  await Promise.all([client.close(), server.close()])
})

test('work fold: creates tickets for committed work — high confidence, cited, never done, never a duplicate of a request or a similar title', () => {
  const items: LoreWorkItem[] = [
    { key: 'ACM-1', title: 'Start 10DLC carrier registration', status: 'todo', state: 'open', labels: [], request: 'req-0021', sources: [], created: '2026-09-01', updated: '2026-09-01', history: [] },
    { key: 'ACM-2', title: 'Family portal login', status: 'in_progress', state: 'open', labels: [], external: { system: 'jira', id: 'jira:INPT-5', key: 'INPT-5', url: '', status: 'In Progress', category: 'In Progress' }, sources: [], created: '2026-09-01', updated: '2026-09-01', history: [] },
  ]
  const ok = { reason: 'Shawn agreed in the 09-14 kickoff', sources: ['https://slack.com/x'], confidence: 'high', evidence_date: '2026-09-14' }
  const r = applyFoldCreations(items, 'ACM', [
    { title: 'Run a 10–20 parent friends-and-family alpha', request: 'req-0024', priority: 'P1', ...ok },
    { title: 'Register with the 10DLC carriers', request: 'req-0021', ...ok }, // request already tracked
    { title: 'Login for the family portal', ...ok }, // reads like ACM-2 (mirrored from Jira)
    { title: 'Ship the SMS opening flow', status: 'done', ...ok },
    { title: 'Cost the trial model', ...ok, confidence: 'medium' },
    { title: 'Clinical sign-off before launch', ...ok, sources: [] },
    { title: '  ', ...ok },
    { title: 'Instrument product metrics from day one', status: 'in_progress', assignee: 'Cory', priority: 'P9', ...ok },
  ], '2026-09-15T12:00:00.000Z')
  assert.deepEqual(r.created, [
    'ACM-3: "Run a 10–20 parent friends-and-family alpha" (req-0024) [todo] — Shawn agreed in the 09-14 kickoff',
    'ACM-4: "Instrument product metrics from day one" [in_progress] — Shawn agreed in the 09-14 kickoff',
  ])
  assert.deepEqual(r.skipped, [
    '"Register with the 10DLC carriers": req-0021 is already ACM-1',
    '"Login for the family portal": reads like ACM-2 "Family portal login"',
    '"Ship the SMS opening flow": a ticket is not created as done',
    '"Cost the trial model": confidence medium — only high applies',
    '"Clinical sign-off before launch": no source cited',
    '(untitled): no title',
  ])
  const alpha = items.find((i) => i.key === 'ACM-3')!
  assert.equal(alpha.request, 'req-0024')
  assert.equal(alpha.priority, 'P1')
  assert.deepEqual(alpha.history, [{ at: '2026-09-15T12:00:00.000Z', by: 'lore-extract', via: 'fold', change: { created: true }, reason: 'Shawn agreed in the 09-14 kickoff', sources: ['https://slack.com/x'], confidence: 'high', evidence_date: '2026-09-14' }])
  const metrics = items.find((i) => i.key === 'ACM-4')!
  assert.equal(metrics.assignee, 'Cory')
  assert.equal(metrics.priority, undefined, 'an unknown priority is dropped, not invented')
  assert.equal(metrics.state, 'open')
  assert.ok(titleSimilarity('Family portal login', 'Login for the family portal') >= 0.7)
  assert.ok(titleSimilarity('Family portal login', 'Run a parent alpha') < 0.3)
})

test('work label: one change labels several tickets, reuses the project spelling, removes, and refuses unknown keys wholesale', async () => {
  const root = makeContextRepo()
  for (const title of ['Stripe checkout', 'Stripe webhooks', 'Welcome email']) await captureConsole(() => workAdd(root, { title }, opts(root)))
  await captureConsole(() => workSet(root, 'ACM-3', { labels: ['Onboarding'] }, { reason: 'x' }, opts(root)))

  const r = await captureConsole(() => workLabel(root, ['acm-1', 'ACM-2'], { add: ['stripe  integration'] }, { reason: 'Shawn grouped the Stripe work' }, opts(root)))
  assert.deepEqual(r.result.labeled.map((l) => [l.key, l.labels]), [['ACM-1', ['stripe integration']], ['ACM-2', ['stripe integration']]])
  const items = readWorkItems(root, 'ACM')
  assert.deepEqual(items[0].history.at(-1)?.change, { labels: [[], ['stripe integration']] })
  assert.equal(items[0].history.at(-1)?.reason, 'Shawn grouped the Stripe work')
  assert.equal(readAudit(root).filter((a) => a.id === 'ACM-1' || a.id === 'ACM-2').length, 4, 'one audit line per ticket per write')

  const again = await captureConsole(() => workLabel(root, ['ACM-1', 'ACM-3'], { add: ['Stripe Integration', 'onboarding'] }, { reason: 'y' }, opts(root)))
  assert.deepEqual(again.result.labeled.map((l) => [l.key, l.labels]), [['ACM-1', ['stripe integration', 'Onboarding']], ['ACM-3', ['Onboarding', 'stripe integration']]], 'existing spelling wins')

  const off = await captureConsole(() => workLabel(root, ['ACM-3', 'ACM-2'], { remove: ['STRIPE integration'] }, { reason: 'not stripe' }, opts(root)))
  assert.deepEqual(off.result.labeled.map((l) => [l.key, l.labels]), [['ACM-3', ['Onboarding']], ['ACM-2', []]])

  const before = readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')
  await assert.rejects(captureConsole(() => workLabel(root, ['ACM-1', 'ACM-9'], { add: ['x'] }, { reason: 'z' }, opts(root))), /no item ACM-9 — nothing labeled/)
  await assert.rejects(captureConsole(() => workLabel(root, ['ACM-1'], {}, { reason: 'z' }, opts(root))), /a label to add or remove/)
  await assert.rejects(captureConsole(() => workLabel(root, ['ACM-1'], { add: ['x'] }, { reason: '' }, opts(root))), /--reason is required/)
  assert.equal(readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8'), before)

  const { out } = await captureConsole(() => workList(root, { context: root, label: 'stripe integration' }))
  assert.match(out, /^ACM-1 .*#stripe integration #Onboarding$/m)
  assert.doesNotMatch(out, /ACM-2|ACM-3/)
})

test('work label recall: labels are counted on the lore table; a label filter returns that theme open and closed', async () => {
  const root = makeContextRepo()
  for (const title of ['Stripe checkout', 'Stripe webhooks', 'Welcome email']) await captureConsole(() => workAdd(root, { title }, opts(root)))
  await captureConsole(() => workLabel(root, ['ACM-1', 'ACM-2'], { add: ['stripe integration'] }, { reason: 'x' }, opts(root)))
  await captureConsole(() => workMove(root, 'ACM-2', 'done', { reason: 'shipped' }, opts(root)))

  const all = recallData(root, ACME)
  assert.deepEqual(all.work['lore/ACM'].labels, { 'stripe integration': { open: 1, closed: 1 } })
  const stripe = recallData(root, ACME, 'work', { label: 'Stripe Integration' })
  const t = stripe.work['lore/ACM']
  assert.deepEqual(t.counts, { open: 1, closed: 1, merged: 0 })
  assert.deepEqual((t.open as { key: string }[]).map((i) => i.key), ['ACM-1'])
  assert.deepEqual((t.closed as { key: string }[]).map((i) => i.key), ['ACM-2'])
  assert.deepEqual(recallData(root, ACME, 'work', { label: 'nope' }).work, {})
})

test('work label mcp: lore_work_label labels a batch via mcp; lore_recall { label } reads the theme back', async () => {
  const root = makeContextRepo()
  for (const title of ['Stripe checkout', 'Stripe webhooks', 'Welcome email']) await captureConsole(() => workAdd(root, { title }, opts(root)))
  const ctx = resolveContext(root, { context: root })
  const server = createServer(ctx, { cwd: root, opts: { context: root } })
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  await server.connect(serverT)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientT)
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args })
    return { isError: res.isError === true, text: (res.content as { text: string }[])[0]?.text ?? '' }
  }
  const labeled = await call('lore_work_label', { keys: ['ACM-1', 'ACM-2'], add: ['stripe integration'], reason: 'asked to label the Stripe tickets' })
  assert.equal(labeled.isError, false, labeled.text)
  assert.match(labeled.text, /^ACM-1: Stripe checkout — labels: stripe integration\nACM-2: Stripe webhooks — labels: stripe integration$/)
  assert.equal(readWorkItems(root, 'ACM')[0].history.at(-1)?.via, 'mcp')
  const unknown = await call('lore_work_label', { keys: ['ACM-7'], add: ['x'], reason: 'r' })
  assert.equal(unknown.isError, true)
  const recalled = JSON.parse((await call('lore_recall', { label: 'stripe integration' })).text)
  assert.deepEqual(Object.keys(recalled.work), ['lore/ACM'])
  assert.deepEqual(recalled.work['lore/ACM'].open.map((i: { key: string }) => i.key), ['ACM-1', 'ACM-2'])
  assert.deepEqual(recalled.pins, [], 'a label filter is a work question')
  await Promise.all([client.close(), server.close()])
})

test('work batch mcp: several ticket writes in one call, each recorded as its own change; it stops at the first failure', async () => {
  const root = makeContextRepo()
  await captureConsole(() => workAdd(root, { title: 'Existing ticket' }, opts(root)))
  const ctx = resolveContext(root, { context: root })
  let queued = 0
  const server = createServer(ctx, { cwd: root, opts: { context: root } }, { serialize: async (fn) => { queued++; return fn() } })
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  await server.connect(serverT)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientT)
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args })
    return { isError: res.isError === true, text: (res.content as { text: string }[])[0]?.text ?? '' }
  }
  const done = await call('lore_work_batch', { operations: [
    { tool: 'lore_work_add', input: { title: 'Search alerts', reason: 'asked to track the media plan' } },
    { tool: 'lore_work_add', input: { title: 'Discard log', priority: 'P1', reason: 'asked to track the media plan' } },
    { tool: 'lore_work_claim', input: { key: 'ACM-1', holder: 'pat', ref: 'run-1' } },
    { tool: 'lore_work_set', input: { key: 'ACM-1', assignee: 'pat', reason: 'pat is building it' } },
  ] })
  assert.equal(done.isError, false, done.text)
  assert.deepEqual(done.text.split('\n').map(l => l.replace(/:.*/, '')), ['1. lore_work_add', '2. lore_work_add', '3. lore_work_claim', '4. lore_work_set'])
  assert.match(done.text, /added ACM-2: Search alerts[\s\S]*added ACM-3: Discard log[\s\S]*claimed ACM-1[\s\S]*updated ACM-1/)
  assert.equal(queued, 1, 'the batch takes the write queue once, not once per operation')
  const items = readWorkItems(root, 'ACM')
  assert.deepEqual(items.map(i => [i.key, i.title, i.priority]), [['ACM-1', 'Existing ticket', undefined], ['ACM-2', 'Search alerts', undefined], ['ACM-3', 'Discard log', 'P1']])
  assert.equal(items[0].claim?.holder, 'pat')
  assert.equal(items[0].assignee, 'pat')
  assert.ok(items.every(i => i.history.every(h => h.reason)), 'every change keeps its own reason')
  assert.deepEqual(items[1].history.map(h => h.via), ['mcp'])

  const partial = await call('lore_work_batch', { operations: [
    { tool: 'lore_work_move', input: { key: 'ACM-2', status: 'in_progress', reason: 'started' } },
    { tool: 'lore_work_move', input: { key: 'ACM-9', status: 'done', reason: 'no such ticket' } },
    { tool: 'lore_work_move', input: { key: 'ACM-3', status: 'done', reason: 'must not run' } },
  ] })
  assert.match(partial.text, /^1\. lore_work_move: moved ACM-2 → in_progress[^\n]*\n2\. lore_work_move: FAILED — work: no item ACM-9\nStopped here: 1 of 3 ran before this one, 1 after it did not run\./)
  assert.deepEqual(readWorkItems(root, 'ACM').map(i => i.status), ['todo', 'in_progress', 'todo'])

  const held = await call('lore_work_batch', { operations: [
    { tool: 'lore_work_claim', input: { key: 'ACM-1', holder: 'sam', ref: 'run-2' } },
    { tool: 'lore_work_move', input: { key: 'ACM-3', status: 'done', reason: 'must not run' } },
  ] })
  assert.match(held.text, /^1\. lore_work_claim: REFUSED — [^\n]*\nStopped here: 0 of 2 ran/)
  const bad = await call('lore_work_batch', { operations: [{ tool: 'lore_work_move', input: { key: 'ACM-3', status: 'done' } }] })
  assert.match(bad.text, /^1\. lore_work_move: FAILED — reason: /, 'an operation is checked against its own tool\'s arguments')
  assert.equal((await call('lore_work_batch', { operations: [{ tool: 'lore_work_push', input: {} }] })).isError, true, 'only ticket tools can be batched')
  assert.equal(readWorkItems(root, 'ACM')[2].status, 'todo')
  await Promise.all([client.close(), server.close()])
})

test('work mirror: project labels added in lore survive every sync; the tracker still owns its own labels', async () => {
  const root = makeContextRepo({ 'context/work/github/acme__web.yaml': GITHUB_TABLE })
  mirrorExternal(root, MIRROR_CONFIG, AT)
  await captureConsole(() => workLabel(root, ['ACM-1'], { add: ['stripe integration'] }, { reason: 'theme' }, opts(root)))
  assert.deepEqual(readWorkItems(root, 'ACM')[0].labels, ['bug', 'P1', 'stripe integration'])

  // The tracker drops "bug" and adds "checkout": lore follows, and keeps its own label.
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), GITHUB_TABLE.replace('labels: [bug, P1]', 'labels: [P1, checkout]'))
  mirrorExternal(root, MIRROR_CONFIG, '2026-09-15T12:00:00.000Z')
  const item = readWorkItems(root, 'ACM')[0]
  assert.deepEqual(item.labels, ['P1', 'checkout', 'stripe integration'])
  assert.deepEqual(item.external?.labels, ['P1', 'checkout'])

  // Items mirrored before external.labels was recorded.
  const legacy = { labels: ['bug', 'mine'], history: [], external: undefined }
  assert.deepEqual(mergeTrackerLabels(legacy, ['bug']), ['bug'], 'sync-only item: every label was the tracker\'s')
  const touched = { labels: ['bug', 'mine'], history: [{ at: AT, by: 'me', via: 'cli' as const, change: { labels: [[], ['bug', 'mine']] }, reason: 'x' }], external: undefined }
  assert.deepEqual(mergeTrackerLabels(touched, ['bug']), ['bug', 'mine'], 'a person labeled it: keep theirs')
})

const ticket = (key: string, title: string, extra: Partial<LoreWorkItem> = {}): LoreWorkItem => ({
  key,
  title,
  status: 'todo',
  state: 'open',
  labels: [],
  sources: [],
  created: '2026-10-01',
  updated: '2026-10-01',
  history: [{ at: AT, by: 'me', via: 'mcp', change: { created: true }, reason: 'x' }],
  ...extra,
})

test('work merge: a key both sides created stays upstream\'s; ours moves to the next free key', () => {
  const base = [ticket('MOM-1', 'Existing')]
  const ours = [...base, ticket('MOM-2', 'Fold: 720p rendition', { history: [{ at: AT, by: 'lore-extract', via: 'fold', change: { created: true }, reason: 'fold' }] })]
  const theirs = [...base, ticket('MOM-2', 'Composer behind keyboard'), ticket('MOM-3', 'Admin: set postpartum level')]
  const { items, rekeyed } = mergeWorkItems(base, ours, theirs, 'MOM')
  assert.deepEqual(rekeyed, { 'MOM-2': 'MOM-4' })
  assert.deepEqual(items.map((i) => `${i.key} ${i.title}`), ['MOM-1 Existing', 'MOM-2 Composer behind keyboard', 'MOM-3 Admin: set postpartum level', 'MOM-4 Fold: 720p rendition'])
})

test('work merge: an item both sides edited merges field by field, upstream winning a shared field, histories unioned', () => {
  const b = ticket('MOM-1', 'Existing')
  const moved = { at: '2026-10-01T11:00:00.000Z', by: 'cory', via: 'web' as const, change: { status: ['todo', 'done'] }, reason: 'moved' }
  const ranked = { at: '2026-10-01T10:30:00.000Z', by: 'lore-extract', via: 'fold' as const, change: { priority: [null, 'P1'], title: ['Existing', 'Fold title'] }, reason: 'fold' }
  const o = { ...b, priority: 'P1' as const, title: 'Fold title', history: [...b.history, ranked] }
  const t = { ...b, status: 'done' as const, state: 'closed' as const, title: 'Person title', history: [...b.history, moved] }
  const [m] = mergeWorkItems([b], [o], [t], 'MOM').items
  assert.equal(m.status, 'done', 'upstream move kept')
  assert.equal(m.priority, 'P1', 'our priority kept')
  assert.equal(m.title, 'Person title', 'both changed the title: upstream wins')
  assert.deepEqual(m.history.map((h) => h.by), ['me', 'lore-extract', 'cory'])
})

test('work merge: sources and labels both sides changed merge as sets — additions from each, our removals honoured', () => {
  const b = ticket('MOM-1', 'Existing', { labels: ['bug', 'stale'], sources: ['https://x/pull/57'] })
  const o = { ...b, labels: ['bug', 'security'], sources: [...b.sources, 'https://x/pull/61'] }
  const t = { ...b, labels: [...b.labels, 'backend'], sources: [...b.sources, 'https://x/pull/60'] }
  const [m] = mergeWorkItems([b], [o], [t], 'MOM').items
  assert.deepEqual(m.sources, ['https://x/pull/57', 'https://x/pull/60', 'https://x/pull/61'])
  assert.deepEqual(m.labels, ['bug', 'backend', 'security'], 'ours dropped "stale"; theirs added "backend"')
})

test('work merge: one-sided edits pass through, and upstream re-ranking wins over our order', () => {
  const base = [ticket('MOM-1', 'A'), ticket('MOM-2', 'B')]
  const ours = [base[0], { ...base[1], priority: 'P2' as const }, ticket('MOM-3', 'New')]
  const theirs = [base[1], base[0]]
  const { items, rekeyed } = mergeWorkItems(base, ours, theirs, 'MOM')
  assert.deepEqual(rekeyed, {})
  assert.deepEqual(items.map((i) => i.key), ['MOM-2', 'MOM-1', 'MOM-3'])
  assert.equal(items[0].priority, 'P2')
})

test('Jira mirror ignores removed or disabled scopes, even if their snapshots are newer', () => {
  const root = makeContextRepo({
    'context/work/jira/ACM.yaml': jiraTable('To Do', 'To Do'),
    'context/work/jira/board-20.yaml': jiraTable('In Review', 'In Progress').replace('2026-09-10T09:00:00Z', '2026-09-12T09:00:00Z'),
  })
  mirrorExternal(root, MIRROR_CONFIG, AT)
  assert.equal(readWorkItems(root, 'ACM')[0].external!.status, 'To Do')
  const before = readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')
  for (const cfg of [MIRROR_CONFIG, { ...ACME, sources: {} }, { ...ACME, sources: { jira: { projects: ['ACM'], disabled: true } } }]) {
    assert.equal(mirrorExternal(root, cfg, AT).updated, 0)
    assert.equal(readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8'), before)
  }
})

test('overlapping active Jira scopes apply the newest issue revision once and replay without history churn', () => {
  for (const newer of ['ACM', 'board-20']) {
    const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('To Do', 'To Do') })
    const cfg = { ...ACME, sources: { jira: { projects: ['ACM'], boards: [20] } } }
    mirrorExternal(root, cfg, AT)
    for (const scope of ['ACM', 'board-20']) writeFileSync(join(root, `context/work/jira/${scope}.yaml`), scope === newer
      ? jiraTable('Done', 'Done').replace('2026-09-10T09:00:00Z', '2026-09-12T09:00:00Z') : jiraTable('To Do', 'To Do'))
    assert.equal(mirrorExternal(root, cfg, AT).updated, 1)
    const item = readWorkItems(root, 'ACM')[0]
    assert.equal(item.status, 'done')
    assert.equal(item.history.length, 2)
    for (let n = 0; n < 3; n++) assert.equal(mirrorExternal(root, cfg, AT).updated, 0)
    assert.deepEqual(readWorkItems(root, 'ACM')[0], item)
  }
})

test('Jira mirror closes legacy epic tickets but never imports or reopens planning containers', () => {
  const root = makeContextRepo({ 'context/work/jira/ACM.yaml': jiraTable('In Progress', 'In Progress') })
  mirrorExternal(root, MIRROR_CONFIG, AT)
  writeFileSync(join(root, 'context/work/jira/ACM.yaml'), jiraTable('Done', 'Done').replace('type: Story', 'type: Epic'))
  assert.equal(mirrorExternal(root, MIRROR_CONFIG, AT).updated, 1)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'done')
  assert.equal(mirrorExternal(root, MIRROR_CONFIG, AT).updated, 0)
  writeFileSync(join(root, 'context/work/jira/ACM.yaml'), jiraTable('In Progress', 'In Progress').replace('type: Story', 'type: Epic'))
  assert.equal(mirrorExternal(root, MIRROR_CONFIG, AT).updated, 0)
  assert.equal(readWorkItems(root, 'ACM')[0].status, 'done')
})

test('infer a request link only from a unique originating message or external issue', () => {
  const message = 'https://slack.com/archives/C123/p1700000000000000'
  const issue = 'https://acme.atlassian.net/browse/ACM-71'
  const work = parseWorkItems(JSON.stringify([
    { key: 'A-1', title: 'First', sources: [message] },
    { key: 'A-2', title: 'Second', external: { url: issue } },
  ]))
  const requests = [{ id: 'r1', request: 'one', source: message }, { id: 'r2', request: 'two', source: issue }]
  assert.deepEqual([...requestTickets(requests, work)], [['r1', 'A-1'], ['r2', 'A-2']])
  assert.equal(requestTickets([...requests, { ...requests[0], id: 'r3' }], work).has('r1'), false)
  work[1].sources = [message]
  assert.equal(requestTickets(requests, work).has('r1'), false)
  work[1].linked_requests = ['r1']
  assert.equal(requestTickets(requests, work).get('r1'), 'A-2')
})

// ---- one ticket at a time ----

const plainTicket = (key: string, extra: Record<string, unknown> = {}) => ({
  key, title: `Ticket ${key}`, description: 'First line.\n\n- a bullet at the start of a line\n- another: with a colon\n', status: 'todo', state: 'open',
  labels: ['a label'], sources: ['https://example.com/1'], created: '2026-08-01', updated: '2026-08-01',
  history: [{ at: '2026-08-01T00:00:00.000Z', by: 'pat', via: 'cli', change: { created: true }, reason: 'because:\n- reasons' }], ...extra,
})

test('work: a write stores only the tickets that changed, and a rank move stores only the rank', () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-work-inc-'))
  const rank = join(root, 'context/work/lore/ACM.yaml')
  const dir = join(root, 'context/work/lore/ACM.tickets')
  const stamps = () => Object.fromEntries([rank, ...readdirSync(dir).sort().map((f) => join(dir, f))].map((f) => [f.slice(root.length + 1), `${statSync(f).ino}:${statSync(f).mtimeMs}`]))
  const changed = (before: Record<string, string>, after: Record<string, string>) => Object.keys(after).filter((f) => after[f] !== before[f])
  writeWorkItems(root, 'ACM', Array.from({ length: 5 }, (_, n) => plainTicket(`ACM-${n + 1}`)) as never)
  assert.deepEqual(readdirSync(dir).sort(), ['ACM-1.json', 'ACM-2.json', 'ACM-3.json', 'ACM-4.json', 'ACM-5.json'])
  assert.deepEqual(yamlParse(readFileSync(rank, 'utf8')), ['ACM-1', 'ACM-2', 'ACM-3', 'ACM-4', 'ACM-5'])
  const items = readWorkItems(root, 'ACM')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ACM-3.json'), 'utf8')), (({ history: _h, ...row }) => row)(items[2]))
  let before = stamps()
  writeWorkItems(root, 'ACM', items)
  assert.deepEqual(changed(before, stamps()), [], 'writing what was read touches nothing')
  items[2].title = 'Changed'
  writeWorkItems(root, 'ACM', items)
  assert.deepEqual(changed(before, stamps()), ['context/work/lore/ACM.tickets/ACM-3.json'])
  assert.deepEqual(readWorkItems(root, 'ACM').map(i => i.title), ['Ticket ACM-1', 'Ticket ACM-2', 'Changed', 'Ticket ACM-4', 'Ticket ACM-5'])
  // Rank is the order of the keys: moving a ticket rewrites that list and no ticket.
  before = stamps()
  const moved = readWorkItems(root, 'ACM')
  moved.unshift(moved.pop()!)
  writeWorkItems(root, 'ACM', moved)
  assert.deepEqual(changed(before, stamps()), ['context/work/lore/ACM.yaml'])
  assert.deepEqual(readWorkItems(root, 'ACM').map(i => i.key), ['ACM-5', 'ACM-1', 'ACM-2', 'ACM-3', 'ACM-4'])
})

test('work: a rank that names a ticket with no file stops the read; a ticket file the rank does not list is still a ticket', () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-work-inc-'))
  writeWorkItems(root, 'ACM', [plainTicket('ACM-1'), plainTicket('ACM-2')] as never)
  const rank = join(root, 'context/work/lore/ACM.yaml')
  // Two clones each added a ticket and Git kept both files but one side's rank.
  writeFileSync(join(root, 'context/work/lore/ACM.tickets/ACM-10.json'), JSON.stringify({ key: 'ACM-10', title: 'Late', status: 'todo' }))
  writeFileSync(join(root, 'context/work/lore/ACM.tickets/ACM-3.json'), JSON.stringify({ key: 'ACM-3', title: 'Other', status: 'done' }))
  assert.deepEqual(readWorkItems(root, 'ACM').map(i => [i.key, i.state]), [['ACM-1', 'open'], ['ACM-2', 'open'], ['ACM-3', 'closed'], ['ACM-10', 'open']])
  writeWorkItems(root, 'ACM', readWorkItems(root, 'ACM'))
  assert.deepEqual(yamlParse(readFileSync(rank, 'utf8')), ['ACM-1', 'ACM-2', 'ACM-3', 'ACM-10'])
  writeFileSync(rank, readFileSync(rank, 'utf8') + '- ACM-99\n')
  assert.throws(() => readWorkItems(root, 'ACM'), /ACM-99 is ranked but has no ticket file; refusing to discard/)
  writeFileSync(rank, '# header only: a cut-off file\n')
  assert.throws(() => readWorkItems(root, 'ACM'), /Invalid work tracker/)
  // A lore from before ticket files reads the rank as a table with no tickets in it, and stops.
  writeWorkItems(mkdtempSync(join(tmpdir(), 'lore-work-inc-')), 'ACM', [plainTicket('ACM-1')] as never)
  const rows = yamlParse('- ACM-1\n- ACM-2\n') as unknown[]
  assert.ok(rows.every((row) => typeof row === 'string'), 'which its check for a key and title rejects')
  // A file named for one ticket that holds another is not trusted.
  writeFileSync(rank, '- ACM-1\n- ACM-2\n- ACM-3\n- ACM-10\n')
  writeFileSync(join(root, 'context/work/lore/ACM.tickets/ACM-2.json'), JSON.stringify({ key: 'ACM-1', title: 'Copy', status: 'todo' }))
  assert.throws(() => readWorkItems(root, 'ACM'), /ACM-2\.json: it holds ACM-1/)
})

test('work: a table in any other valid layout still reads, and is stored entry by entry on the next write', () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-work-inc-'))
  mkdirSync(join(root, 'context/work/lore'), { recursive: true })
  const file = join(root, 'context/work/lore/ACM.yaml')
  const shared = ['https://example.com/shared']
  const rows = [plainTicket('ACM-1', { sources: shared }), plainTicket('ACM-2', { sources: shared })]
  for (const text of [JSON.stringify(rows), yamlStringify(rows), `# header\n${yamlStringify(rows).replace('- key: ACM-2', '# a note someone left\n- key: ACM-2')}`]) {
    writeFileSync(file, text)
    const read = readWorkItems(root, 'ACM')
    assert.deepEqual(read.map(i => [i.key, i.sources]), [['ACM-1', shared], ['ACM-2', shared]])
    writeWorkItems(root, 'ACM', read)
    assert.ok(!/[&*]a1/.test(readFileSync(file, 'utf8')), 'one ticket never refers to another ticket\'s text')
    assert.deepEqual(readWorkItems(root, 'ACM'), read)
  }
  const empty = mkdtempSync(join(tmpdir(), 'lore-work-inc-'))
  writeWorkItems(empty, 'ACM', [])
  assert.deepEqual(readWorkItems(empty, 'ACM'), [])
})

test('work: an invalid entry anywhere fails the whole table, not just that entry', () => {
  const good = yamlStringify([plainTicket('ACM-1')])
  assert.throws(() => parseWorkItems(good + '- title: no key\n'), /every ticket must have a key and title/)
  assert.throws(() => parseWorkItems(good + good), /duplicate key ACM-1/)
  assert.throws(() => parseWorkItems(good + '- key: ACM-2\n  title: "unterminated\n'), /Invalid work tracker YAML/)
  assert.throws(() => parseWorkItems('key: ACM-1\ntitle: a map, not a list\n'), /expected a list of tickets/)
})
