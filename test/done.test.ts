import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectDone, doneRange, renderDone, renderPortfolio, splitShared, summarizeDone, type DoneFacts } from '../src/done.js'
import type { LoreWorkItem } from '../src/work.js'

const range = { from: '2026-03-02', to: '2026-03-09', tz: 'UTC' }
const h = (at: string, change: Record<string, unknown>) => ({ at, by: 't', via: 'cli' as const, change, reason: 'r' })
const ticket = (key: string, status: LoreWorkItem['status'], history: ReturnType<typeof h>[], extra: Partial<LoreWorkItem> = {}): LoreWorkItem => ({
  key, title: `Title ${key}`, status, state: status === 'done' || status === 'archived' ? 'closed' : 'open', labels: [], sources: [],
  created: '2026-01-01', updated: '2026-03-05', history, ...extra,
})
const pr = (number: number, title: string, merged_at?: string) => ({
  number, type: 'pr' as const, title, state: 'closed' as const, labels: [], assignees: [], author: 'dev', created_at: '2026-03-01T00:00:00Z',
  updated_at: merged_at ?? '2026-03-03T00:00:00Z', url: `https://github.com/acme/web/pull/${number}`, repo: 'acme/web', merged: !!merged_at, ...(merged_at ? { merged_at } : {}),
})

test('done: the period defaults to the last seven days, today included, in the given timezone', () => {
  const now = new Date('2026-03-09T03:00:00Z')
  assert.deepEqual(doneRange({}, now), { from: '2026-03-03', to: '2026-03-10', tz: 'UTC' })
  // Still the evening of the 8th in Edmonton.
  assert.deepEqual(doneRange({ tz: 'America/Edmonton' }, now), { from: '2026-03-02', to: '2026-03-09', tz: 'America/Edmonton' })
  assert.deepEqual(doneRange({ from: '2026-03-01', days: 14 }, now), { from: '2026-03-01', to: '2026-03-15', tz: 'UTC' })
  assert.deepEqual(doneRange({ to: '2026-03-01', days: 2 }, now), { from: '2026-02-27', to: '2026-03-01', tz: 'UTC' })
  assert.throws(() => doneRange({ from: '2026-03-02', to: '2026-03-02' }), /from earlier than to/)
  assert.throws(() => doneRange({ tz: 'Mars/Olympus' }), /unknown timezone/)
})

test('done: a ticket counts when its last status change was to done in the period; its merged PRs count under it', () => {
  const items = [
    ticket('A-1', 'done', [h('2026-03-03T10:00:00Z', { status: ['in_progress', 'done'] })], { priority: 'P2', related_prs: [{ url: 'https://github.com/acme/web/pull/1' } as never] }),
    ticket('A-2', 'in_progress', [h('2026-03-03T10:00:00Z', { status: ['todo', 'done'] }), h('2026-03-04T10:00:00Z', { status: ['done', 'in_progress'] })]),
    ticket('A-3', 'archived', [h('2026-03-04T10:00:00Z', { status: ['todo', 'done'] }), h('2026-03-20T10:00:00Z', { status: ['done', 'archived'] })], { priority: 'P1' }),
    ticket('A-4', 'done', [h('2026-02-20T10:00:00Z', { status: ['todo', 'done'] }), h('2026-03-05T10:00:00Z', { title: ['a', 'b'] })]),
    ticket('A-5', 'done', [h('2026-03-05T10:00:00Z', { created: true })]),
    ticket('A-6', 'todo', [h('2026-01-05T10:00:00Z', { created: true })]),
  ]
  const facts = collectDone(items, [
    pr(1, 'Build the thing', '2026-03-03T09:00:00Z'), pr(2, 'A-1: follow-up', '2026-03-04T09:00:00Z'), pr(3, 'Unrelated fix', '2026-03-05T09:00:00Z'),
    pr(4, 'A-6: first part', '2026-03-06T09:00:00Z'), pr(5, 'Merged before', '2026-03-01T23:59:00Z'), pr(6, 'Never merged'),
  ], range)
  assert.deepEqual(facts.tickets.map(t => [t.key, t.prs]), [['A-3', []], ['A-1', ['web#1', 'web#2']]])
  assert.deepEqual(facts.prs.map(p => [p.ref, p.tied ?? false]), [['web#4', true], ['web#3', false]])
  assert.equal(facts.claimed.length, 2)
  // The same instant is the day before in Edmonton, outside a period starting on the 3rd.
  assert.equal(collectDone([ticket('B-1', 'done', [h('2026-03-03T02:00:00Z', { status: ['todo', 'done'] })])], [], { from: '2026-03-03', to: '2026-03-04', tz: 'America/Edmonton' }).tickets.length, 0)
})

const many = (n: number): DoneFacts => ({
  tickets: [{ key: 'A-1', title: 'Checkout works', at: '2026-03-03T10:00:00Z', prs: ['web#1'] }],
  prs: Array.from({ length: n }, (_, i) => ({ ref: `web#${i + 10}`, url: `u${i}`, repo: 'acme/web', title: `Change ${i}`, at: '2026-03-04T10:00:00Z' })),
  claimed: [],
})

test('done: a few items are listed without a model; many are condensed and every bullet must stand on the record', async t => {
  const previous = process.env.LORE_HOME
  process.env.LORE_HOME = mkdtempSync(join(tmpdir(), 'lore-done-'))
  t.after(() => { if (previous === undefined) delete process.env.LORE_HOME; else process.env.LORE_HOME = previous })
  const never = async () => { throw new Error('model called') }
  assert.deepEqual(await summarizeDone('Acme', range, { tickets: [], prs: [], claimed: [] }, never), { bullets: [], method: 'none' })
  const few = await summarizeDone('Acme', range, { ...many(3), prs: [...many(2).prs, { ref: 'web#99', url: 'r', repo: 'acme/web', title: 'Release v1.2.0', at: '2026-03-05T10:00:00Z' }] }, never)
  assert.equal(few.method, 'listed')
  assert.deepEqual(few.bullets.map(b => b.refs[0]), ['A-1', 'web#10', 'web#11'])

  let calls = 0
  const complete = async (_system: string, user: string) => {
    calls++
    assert.match(user, /A-1 Checkout works \(merged: web#1\)/)
    return { value: { bullets: [
      { text: 'Checkout now works.', refs: ['a-1', 'WEB#1', 'A-999'] },
      { text: 'Invented outcome', refs: ['web#4040'] },
      { text: 'Ten changes landed', refs: ['web#10', 'web#10'] },
    ] } }
  }
  const condensed = await summarizeDone('Acme', range, many(10), complete)
  assert.deepEqual(condensed, { method: 'condensed', bullets: [{ text: 'Checkout now works', refs: ['A-1', 'web#1'] }, { text: 'Ten changes landed', refs: ['web#10'] }] })
  assert.deepEqual(await summarizeDone('Acme', range, many(10), never), condensed, 'the same facts are read from disk')
  assert.equal(calls, 1)

  const failed = await summarizeDone('Acme', range, many(11), async () => { throw new Error('hit your weekly limit') })
  assert.equal(failed.method, 'fallback')
  assert.equal(failed.bullets.length, 12)
  assert.match(failed.note!, /Not condensed \(hit your weekly limit\)/)
  const text = renderDone({ name: 'Acme', facts: many(11), summary: failed }, range, 3)
  assert.match(text, /^\*\*Acme\*\* — done 2 Mar – 8 Mar 2026: 1 ticket done, 12 PRs merged\n- Checkout works \(A-1\)\n- Change 0 \(web#10\)\n- Change 1 \(web#11\)\n- …and 9 more\n_Not condensed/)
  assert.equal(renderDone({ name: 'Acme', facts: { tickets: [], prs: [], claimed: [] }, summary: { bullets: [], method: 'none' } }, range), '**Acme** — done 2 Mar – 8 Mar 2026: no tickets completed and no PRs merged.')
})

test('done: a PR in a repo several projects share is reported once, with the project whose ticket it belongs to', () => {
  const shared = (n: number, tied?: true) => ({ ref: `web#${n}`, url: `https://x/${n}`, repo: 'two/web', title: `PR ${n}`, at: '2026-03-04T10:00:00Z', ...(tied ? { tied } : {}) })
  const units = splitShared([
    { name: 'Gym', facts: { tickets: [{ key: 'G-1', title: 'Gym thing', at: '2026-03-04T10:00:00Z', prs: ['web#1'] }], prs: [shared(2), shared(3, true), shared(4)], claimed: ['https://x/1'] } },
    { name: 'Vault', facts: { tickets: [], prs: [shared(1), shared(2), shared(3), { ...shared(5), url: 'https://y/5' }], claimed: [] } },
  ])
  assert.deepEqual(units.map(u => [u.name, u.facts.prs.map(p => p.ref)]), [['Gym', ['web#3', 'web#4']], ['Vault', ['web#5']], ['Shared by Gym, Vault', ['web#2']]])
  const sections = units.map(u => ({ ...u, summary: { bullets: [...u.facts.tickets.map(t => ({ text: t.title, refs: [t.key] })), ...u.facts.prs.map(p => ({ text: p.title, refs: [p.ref] }))], method: 'listed' as const } }))
  const text = renderPortfolio([...sections, { name: 'Quiet', facts: { tickets: [], prs: [], claimed: [] }, summary: { bullets: [], method: 'none' } }], range)
  assert.match(text, /^# Done 2 Mar – 8 Mar 2026: 1 ticket done, 5 PRs merged across 2 projects\n\n\*\*Gym\*\* — 1 ticket done, 3 PRs merged\n- Gym thing \(G-1\)/)
  assert.match(text, /\*\*Shared by Gym, Vault\*\* — 1 PR merged\n- PR 2 \(web#2\)\n\n\*\*Vault\*\* — 1 PR merged\n- PR 5 \(web#5\)\n\nNothing recorded: Quiet\.$/)
})
