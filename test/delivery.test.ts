import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openProjectCache } from '../src/cache-db.js'
import { stringify } from 'yaml'
import { loadConfig } from '../src/config.js'
import { explicitPrReference, reconcileDelivery } from '../src/delivery.js'
import { createHash } from 'node:crypto'
import { JEV_MODEL, type Fetch } from '../src/jev.js'
import { describeWorkForPrompt, mirrorExternal, parseWorkItems, readWorkItems, relatedPrDelta, writeWorkItems, type LoreWorkItem, type RelatedPullRequest } from '../src/work.js'
import { recallData } from '../src/recall.js'
import { extract, streamFiles } from '../src/commands/extract.js'
import { captureConsole, makeContextRepo } from './helpers.js'

const AT = '2026-10-01T12:00:00.000Z'
const ticket = (key = 'ACM-1', extra: Partial<LoreWorkItem> = {}): LoreWorkItem => ({
  key, title: 'Allow customers to recover their account', description: 'Reset endpoint, email and reset screen.',
  status: 'todo', state: 'open', labels: [], sources: [], created: '2026-08-01', updated: '2026-08-01', history: [], ...extra,
})
const pr = (number = 42, extra = {}) => ({
  repo: 'acme/web', number, type: 'pr' as const, title: 'Password reset endpoint', body: 'Implements ACM-1 backend. UI and email remain.',
  state: 'open' as const, draft: true, merged: false, labels: [], assignees: [], author: 'developer',
  created_at: '2026-09-28T10:00:00Z', updated_at: '2026-09-29T10:00:00Z', url: `https://github.com/acme/web/pull/${number}`, ...extra,
})
function fixture(items = [ticket()], prs = [pr()]) {
  const root = makeContextRepo({ 'context/work/github/acme__web.yaml': stringify(prs) }, {
    project: 'acme', work: { prefix: 'ACM' }, extract: ['requests', 'decisions', 'roadmap'], sources: { github: { repos: ['acme/web'], api_base: 'https://api.github.com' } },
  })
  writeWorkItems(root, 'ACM', items)
  return { root, config: loadConfig(root) }
}
const rows = (root: string) => readWorkItems(root, 'ACM')
/** Answers both questions lore asks: the screen (one ticket, many PRs) and the full judgment. `calls` counts full judgments only. */
function fakeJev(related = 0.95, coverage = 0.2, onCall?: () => void, screen = 0.9) {
  let calls = 0
  let screens = 0
  const screened: number[] = []
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    if (!Array.isArray(input.state)) {
      screens++
      assert.ok(input.state.ticket.title)
      for (const q of Object.values(input.questions) as { instructions: { pull_request: { number: number } } }[]) screened.push(q.instructions.pull_request.number)
      return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: screen }])) }))
    }
    calls++
    onCall?.()
    assert.ok(input.state[0].ticket.description)
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(input.questions).map(key =>
      [key, { noul: key.startsWith('related') ? related : coverage }])) }))
  }) as Fetch
  return { fetch, screened, get calls() { return calls }, get screens() { return screens } }
}

test('delivery: references are bounded and issue numbers are repository-scoped', () => {
  assert.ok(explicitPrReference(ticket(), pr()))
  assert.equal(explicitPrReference(ticket(), pr(42, { body: 'ACM-10 and NOT-ACM-1' })), undefined)
  const linked = ticket('ACM-2', { external: { system: 'github', id: 'github:acme/api#12', key: '#12', url: 'https://github.com/acme/api/issues/12', status: 'open', category: 'open' } })
  assert.equal(explicitPrReference(linked, pr(42, { body: 'Fixes #12' })), undefined)
  assert.ok(explicitPrReference(linked, pr(42, { body: 'Fixes acme/api#12' })))
  assert.equal(explicitPrReference(linked, pr(42, { body: 'Fixes acme/api#123' })), undefined)
  assert.equal(explicitPrReference(linked, pr(42, { body: 'Fixes https://github.com/acme/api/issues/123' })), undefined)
  assert.ok(explicitPrReference(linked, pr(42, { repo: 'acme/api', body: 'Fixes #12' })))
})

test('delivery: explicit relationships refresh without Jev, preserve descriptions/status, and are idempotent', async () => {
  const { root, config } = fixture()
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 1)
  const first = rows(root)[0]
  assert.equal(first.related_prs?.[0].status, 'draft')
  assert.equal(first.related_prs?.[0].matched_by, 'reference')
  assert.equal(first.status, 'todo')
  assert.equal(first.description, ticket().description)
  assert.equal(first.history.length, 1)
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
  assert.equal(rows(root)[0].history.length, 1)
  const streams = streamFiles(root)
  assert.equal(streams.length, 1)
  assert.match(streams[0].path, /^context\/streams\/delivery\//)
  assert.match(streams[0].text, /UI and email remain/)
  assert.match(describeWorkForPrompt(rows(root), '2026-10-01'), /Description: Reset endpoint/)
  const recalled = recallData(root, config, 'work').work['lore/ACM'].open[0] as LoreWorkItem
  assert.equal(recalled.related_prs?.[0].url, pr().url)

  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { state: 'closed', merged: true, merged_at: AT, updated_at: AT })]))
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 1)
  assert.equal(rows(root)[0].related_prs?.[0].status, 'merged')
  assert.equal(rows(root)[0].status, 'todo', 'a partial merge is evidence for the fold, not automatic completion')
  assert.equal(rows(root)[0].history.length, 2)
})

test('delivery: Jev matches different wording, assesses coverage separately and caches positive/negative results', async () => {
  const { root, config } = fixture([ticket()], [pr(42, { body: 'Adds a password reset endpoint. UI and email remain.' })])
  const jev = fakeJev()
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  const linked = rows(root)[0]
  assert.equal(linked.related_prs?.[0].matched_by, 'jev')
  assert.equal(linked.related_prs?.[0].coverage, 0.2)
  assert.equal(linked.status, 'todo')
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 1)
  await reconcileDelivery(root, config, { at: AT })
  assert.equal(rows(root)[0].history.length, 1, 'sync preserves cached judgments without rewriting links')
  assert.equal(rows(root)[0].related_prs?.[0].matched_by, 'jev', 'an inferred source URL must not become an explicit reference')

  const other = fixture([ticket()], [pr(42, { body: 'Changes unrelated account analytics.' })])
  const negative = fakeJev(0.1, 0.01)
  await reconcileDelivery(other.root, other.config, { at: AT, apiKey: 'test', fetch: negative.fetch })
  await reconcileDelivery(other.root, other.config, { at: AT, apiKey: 'test', fetch: negative.fetch })
  assert.equal(negative.calls, 1)
  assert.equal(rows(other.root)[0].related_prs, undefined)
})

test('delivery: a PR touched without a change to what the model reads is not assessed again', async () => {
  const unrelated = { body: 'Changes unrelated account analytics.' }
  const { root, config } = fixture([ticket()], [pr(42, unrelated)])
  const jev = fakeJev(0.1, 0.01)
  const file = join(root, 'context/work/github/acme__web.yaml')
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  writeFileSync(file, stringify([pr(42, { ...unrelated, updated_at: '2026-09-30T18:00:00Z' })]))
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 1, 'a comment, label or bulk edit only moves updated_at')
  writeFileSync(file, stringify([pr(42, { body: 'Now also resets passwords.', updated_at: '2026-09-30T19:00:00Z' })]))
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 2, 'a new description is new evidence')
})

test('delivery: a linked PR that was only touched writes no history and no delivery event', async () => {
  const { root, config } = fixture()
  await reconcileDelivery(root, config, { at: AT })
  const before = rows(root)[0]
  const events = streamFiles(root).filter(f => f.path.includes('/delivery/')).map(f => f.text.length)
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { updated_at: '2026-09-30T18:00:00Z' })]))
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
  assert.deepEqual(rows(root)[0], before)
  assert.deepEqual(streamFiles(root).filter(f => f.path.includes('/delivery/')).map(f => f.text.length), events)
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { draft: false, updated_at: '2026-09-30T19:00:00Z' })]))
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 1, 'leaving draft is a real change')
})

test('delivery: judgments cached before updated_at left the key are carried over, not asked again', async () => {
  const body = 'Changes unrelated account analytics.'
  const { root, config } = fixture([ticket()], [pr(42, { body })])
  const t = ticket(), p = pr(42, { body })
  const legacy = createHash('sha256').update(JSON.stringify([1, JEV_MODEL, { key: t.key, title: t.title, description: t.description, external: undefined },
    p.repo, p.number, p.title, p.body, p.state, p.draft, p.merged, p.updated_at])).digest('hex')
  const cachePath = join(root, 'context/delivery/matches.json')
  mkdirSync(join(root, 'context/delivery'), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ [legacy]: { related: 0.1, coverage: 0.01 } }))
  const jev = fakeJev()
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 0)
  // The judgments now live in the project's cache database, under the new key; the file in the repository is gone.
  assert.ok(!existsSync(cachePath), 'the committed cache file is removed once carried over')
  const db = openProjectCache(root)!
  assert.equal(db.count('pr-match'), 1)
  assert.equal(db.getMany('pr-match', [legacy]).size, 0, 'stored under the new key from here on')
  db.close()
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 0, 'and answers the next run from there')
  assert.equal(rows(root)[0].related_prs, undefined)
})

test('delivery: requirement edits invalidate cached coverage and trigger reassessment', async () => {
  const { root, config } = fixture()
  const jev = fakeJev(0.99, 0.99)
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  const items = rows(root)
  items[0].description = 'Also implement two-factor recovery.'
  writeWorkItems(root, 'ACM', items)
  await reconcileDelivery(root, config, { at: AT })
  assert.equal(rows(root)[0].related_prs?.[0].coverage, undefined, 'outdated coverage must not survive a scope change')
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(jev.calls, 2)
})

test('delivery: concurrent ticket edits are kept and stale Jev judgments are discarded', async () => {
  const { root, config } = fixture()
  const jev = fakeJev(0.99, 0.99, () => {
    const items = rows(root)
    items[0].description = 'A different scope, edited while Jev was running.'
    items[0].priority = 'P1'
    writeWorkItems(root, 'ACM', items)
  })
  const result = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(result.changed, 0)
  assert.equal(rows(root)[0].priority, 'P1')
  assert.equal(rows(root)[0].related_prs, undefined)
})

test('delivery: concurrent GitHub updates cannot be overwritten by an older snapshot', async () => {
  const { root, config } = fixture()
  const jev = fakeJev(0.99, 0.99, () => {
    writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { state: 'closed', merged: true, updated_at: AT })]))
  })
  assert.equal((await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })).changed, 0)
  await reconcileDelivery(root, config, { at: AT })
  assert.equal(rows(root)[0].related_prs?.[0].status, 'merged')
})

test('delivery: Jev failures and invalid probabilities retry, while explicit references still work', async () => {
  const { root, config } = fixture()
  const logs: string[] = []
  const bad = fakeJev(2, 0.5)
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: bad.fetch, log: s => logs.push(s) })
  assert.equal(rows(root)[0].related_prs?.[0].matched_by, 'reference')
  assert.equal(rows(root)[0].related_prs?.[0].coverage, undefined)
  assert.ok(logs.some(line => line.includes('retrying next extract')))
  const good = fakeJev()
  assert.equal((await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: good.fetch })).evaluated, 1)
})

test('delivery: multiple PRs and tickets stay separate; closed-unmerged never becomes merged', async () => {
  const { root, config } = fixture([ticket(), ticket('ACM-2')], [pr(42, { body: 'ACM-1 and ACM-2' }), pr(43, { state: 'closed' })])
  await reconcileDelivery(root, config, { at: AT })
  assert.equal(rows(root)[0].related_prs?.length, 2)
  assert.equal(rows(root)[1].related_prs?.length, 1)
  assert.equal(rows(root)[0].related_prs?.[1].status, 'closed')
  assert.ok(rows(root).every(item => item.status === 'todo'))
})

test('delivery: archived tickets and disabled/unconfigured repositories are excluded', async () => {
  const { root, config } = fixture([ticket('ACM-1', { status: 'archived' })])
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
  writeWorkItems(root, 'ACM', [ticket()])
  config.sources.github.disabled = true
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
  config.sources.github.disabled = false
  config.sources.github.repos = ['acme/other']
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
})

test('delivery: a failed GitHub source is deferred, and a successful sync immediately recovers', async () => {
  const { root, config } = fixture()
  writeFileSync(join(root, 'state.json'), JSON.stringify({ cursors: {}, sources: { github: { lastAttempt: AT, lastError: { at: AT, message: 'offline' } } } }))
  assert.equal((await reconcileDelivery(root, config, { at: AT })).changed, 0)
  assert.equal((await reconcileDelivery(root, config, { at: AT, freshSync: true })).changed, 1)
})

test('delivery: mirrored GitHub descriptions inform matching and preserve human edits', () => {
  const { root, config } = fixture([], [pr(7, { type: 'issue', title: 'Account recovery', body: 'Endpoint, email and UI.' })])
  mirrorExternal(root, config, AT)
  assert.equal(rows(root)[0].description, 'Endpoint, email and UI.')
  const items = rows(root)
  items[0].description = 'Human clarified acceptance requirements.'
  items[0].history.push({ at: AT, by: 'person', via: 'web', reason: 'clarified scope', change: { description: ['Endpoint, email and UI.', items[0].description] } })
  writeWorkItems(root, 'ACM', items)
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(7, { type: 'issue', body: 'Upstream description edit.' })]))
  mirrorExternal(root, config, AT)
  assert.equal(rows(root)[0].description, 'Human clarified acceptance requirements.')
})

test('delivery: catches historical matches without new streams, including explicit older PRs', async () => {
  const { root, config } = fixture([ticket()], [pr(42, { state: 'closed', merged: true, updated_at: '2025-01-01T00:00:00Z' })])
  assert.equal(streamFiles(root).length, 0)
  await reconcileDelivery(root, config, { at: AT })
  assert.equal(rows(root)[0].related_prs?.[0].status, 'merged')
  assert.equal(streamFiles(root).length, 1)
  assert.match(streamFiles(root)[0].text, /2025-01-01/)
})

test('delivery: bounded catch-up continues automatically without repeating evaluated pairs', async () => {
  const { root, config } = fixture(Array.from({ length: 241 }, (_, n) => ticket(`ACM-${n + 1}`)), [pr(42, { body: 'Different wording' })])
  const jev = fakeJev(0.01, 0.01)
  const first = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(first.evaluated, 240)
  assert.equal(first.pending, 1)
  const second = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(second.evaluated, 1)
  assert.equal(second.pending, 0)
})

test('extract: historical delivery evidence reaches the fold with PR matching disabled and request coverage runs independently', async () => {
  const { root } = fixture([ticket()], [pr(42, { state: 'closed', merged: true, draft: false })])
  writeFileSync(join(root, 'context/derived/requests.yaml'), '- id: req-0001\n  request: Account recovery\n  status: open\n')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const promptFile = join(root, 'fold-prompt.txt')
  // A local fake Claude executable validates plumbing, never calls a model.
  writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const at = process.argv.indexOf('--system-prompt');
const prompt = (at > 0 ? process.argv[at + 1] + '\\n\\n' : '') + fs.readFileSync(0, 'utf8');
if (prompt.includes('# New material')) {
  fs.writeFileSync(${JSON.stringify(promptFile)}, prompt);
  console.log(JSON.stringify({result: JSON.stringify({requests: [], decisions: [], roadmap: [], contradictions: [], work_new: [], work_changes: [{key: 'ACM-1', status: 'in_progress', reason: 'Backend merged, UI and email remain', sources: ['https://github.com/acme/web/pull/42'], confidence: 'high', evidence_date: '2026-09-29'}]})}));
} else console.log(JSON.stringify({result: 'Backend merged; UI and email remain.'}));
`, { mode: 0o755 })
  const names = ['PATH', 'LORE_LLM', 'TYPESAFE_API_KEY', 'LORE_PR_MATCHING'] as const
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]))
  const realFetch = globalThis.fetch
  let classificationCalls = 0
  try {
    process.env.PATH = `${bin}:${process.env.PATH}`
    process.env.LORE_LLM = 'cli'
    process.env.TYPESAFE_API_KEY = 'test'
    process.env.LORE_PR_MATCHING = 'off'
    const sent: unknown[] = []
    globalThis.fetch = (async (_, init) => {
      classificationCalls++
      const { state, questions } = JSON.parse(String(init?.body))
      sent.push([state.request, Object.keys(questions)])
      return Response.json({ answers: { ticket_0: { noul: 0.94 } } })
    }) as Fetch
    await captureConsole(() => extract(root))
    assert.equal(classificationCalls, 1)
    assert.deepEqual(sent, [['Account recovery', ['ticket_0']]], 'only request coverage calls Jev')
    const prompt = readFileSync(promptFile, 'utf8')
    assert.match(prompt, /Related PR acme\/web#42/)
    assert.match(prompt, /Reset endpoint, email and reset screen/)
    assert.match(prompt, /UI and email remain/)
    assert.match(prompt, /Jev's relevance\/coverage/)
    assert.equal(rows(root)[0].status, 'in_progress')
    assert.equal(rows(root)[0].related_prs?.[0].status, 'merged')
    assert.equal(rows(root)[0].history.at(-1)?.via, 'fold')
  } finally {
    globalThis.fetch = realFetch
    for (const name of names) {
      if (old[name] === undefined) delete process.env[name]
      else process.env[name] = old[name]
    }
  }
})

test('delivery: a PR description enters the stream once, when the PR is first linked, not on every later change', async () => {
  const body = 'Closes ACM-1. Adds the reset endpoint, email and screen.'
  const { root, config } = fixture([ticket()], [pr(42, { body })])
  await reconcileDelivery(root, config, { at: AT })
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { body, state: 'closed', draft: false, merged: true, merged_at: '2026-10-02T10:00:00Z', updated_at: '2026-10-02T10:00:00Z' })]))
  await reconcileDelivery(root, config, { at: '2026-10-02T12:00:00.000Z' })
  const stream = streamFiles(root).filter(f => f.path.startsWith('context/streams/delivery/')).map(f => f.text).join('\n')
  const entries = stream.split(/^### /m).slice(1)
  assert.equal(entries.length, 2)
  assert.match(entries[0], /PR descriptions \(newly linked\):\nhttps:\/\/github.com\/acme\/web\/pull\/42\nCloses ACM-1/)
  assert.match(entries[1], /merged/)
  assert.doesNotMatch(entries[1], /Adds the reset endpoint/)
  assert.match(entries[1], /No newly linked PRs/)
})

test('delivery: history records what changed about the related PRs, not a copy of every link', async () => {
  const { root, config } = fixture([ticket()], [pr(), pr(43, { body: 'More of ACM-1.' })])
  await reconcileDelivery(root, config, { at: AT })
  const created = rows(root)[0].history.at(-1)!.change.related_prs as { added: RelatedPullRequest[] }
  assert.deepEqual(created.added.map(p => p.number), [42, 43])
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { state: 'closed', merged: true, draft: false, updated_at: '2026-09-30T10:00:00Z', merged_at: '2026-09-30T10:00:00Z' }), pr(43, { body: 'More of ACM-1.' })]))
  await reconcileDelivery(root, config, { at: '2026-10-02T12:00:00.000Z' })
  const moved = rows(root)[0].history.at(-1)!.change.related_prs as { added?: unknown; changed: Record<string, Record<string, unknown[]>> }
  assert.equal(moved.added, undefined)
  assert.deepEqual(Object.keys(moved.changed), [pr().url], 'the untouched PR is not repeated')
  assert.deepEqual(moved.changed[pr().url].status, ['draft', 'merged'])
  assert.deepEqual(moved.changed[pr().url].merged_at, [null, '2026-09-30T10:00:00Z'])
})

test('delivery: entries stored as before-and-after lists read as the same change, and the next write stores it that way', () => {
  const link = (number: number, status: RelatedPullRequest['status']): RelatedPullRequest => ({
    url: pr(number).url, repo: 'acme/web', number, title: 'Password reset endpoint', status, updated_at: '2026-09-29T10:00:00Z', matched_by: 'reference', reason: 'References ACM-1.',
  })
  const before = [link(42, 'draft'), link(43, 'open')]
  const after = [link(42, 'merged'), link(44, 'open')]
  const legacy = ticket('ACM-1', { related_prs: after, history: [
    { at: AT, by: 'lore-delivery', via: 'sync', change: { related_prs: [before, after] }, reason: 'Updated related pull request evidence' },
    { at: AT, by: 'pat', via: 'cli', change: { status: ['todo', 'in_progress'] }, reason: 'started' },
  ] })
  const { root } = fixture([ticket()])
  writeFileSync(join(root, 'context/work/lore/ACM.yaml'), stringify([legacy]))
  const read = rows(root)[0]
  assert.deepEqual(read.history[0].change.related_prs, relatedPrDelta(before, after))
  assert.deepEqual(read.history[0].change.related_prs, {
    added: [link(44, 'open')], removed: [link(43, 'open')], changed: { [pr(42).url]: { status: ['draft', 'merged'] } },
  })
  assert.deepEqual(read.history[1].change, { status: ['todo', 'in_progress'] }, 'other history is untouched')
  assert.deepEqual(read.related_prs, after, 'the current links are untouched')
  writeWorkItems(root, 'ACM', [read])
  const stored = readFileSync(join(root, `context/work/lore/ACM.history/${AT.slice(0, 7)}/${AT.slice(8, 10)}/${AT.slice(11, 13)}.jsonl`), 'utf8')
  assert.ok(stored.includes('"removed":') && !stored.includes('"related_prs":[['), 'the stored form is the delta')
  assert.ok(!/^\s+history:/m.test(readFileSync(join(root, 'context/work/lore/ACM.yaml'), 'utf8')), 'and the table no longer carries history')
  assert.deepEqual(rows(root), [read])
})

test('work: a table read twice gives independent copies', () => {
  const text = stringify([ticket()])
  const first = parseWorkItems(text)
  first[0].title = 'changed by one caller'
  first[0].history.push({ at: AT, by: 'pat', via: 'cli', change: {}, reason: 'x' })
  const second = parseWorkItems(text)
  assert.equal(second[0].title, ticket().title)
  assert.equal(second[0].history.length, 0)
})

test('delivery: a closed PR is dated by when it was merged or closed, not by a later label or comment', async () => {
  const stale = pr(42, { body: 'Different wording', state: 'closed', merged: true, draft: false, merged_at: '2026-05-01T10:00:00Z', closed_at: '2026-05-01T10:00:00Z', updated_at: '2026-09-30T10:00:00Z' })
  const recent = pr(43, { body: 'Different wording', state: 'closed', merged: true, draft: false, merged_at: '2026-09-20T10:00:00Z', closed_at: '2026-09-20T10:00:00Z', updated_at: '2026-09-20T10:00:00Z' })
  const { root, config } = fixture([ticket()], [stale, recent])
  const jev = fakeJev(0.01, 0.01)
  const r = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(r.evaluated, 1, 'only the PR worked on inside the window is assessed')
  assert.equal(r.pending, 0)
  const referenced = fixture([ticket()], [{ ...stale, body: 'Implements ACM-1.' }])
  await reconcileDelivery(referenced.root, referenced.config, { at: AT })
  assert.equal(rows(referenced.root)[0].related_prs?.[0].number, 42, 'an explicit reference still links an old PR')
})

test('delivery: the queue takes the most recent work first', async () => {
  const day = (n: number) => `2026-09-${String(n).padStart(2, '0')}T10:00:00Z`
  const prs = Array.from({ length: 61 }, (_, n) => pr(100 + n, { body: 'Different wording', state: 'closed', merged: true, draft: false, merged_at: day(1 + (n % 28)), updated_at: day(28) }))
  prs[7] = pr(107, { body: 'Different wording', state: 'closed', merged: true, draft: false, merged_at: '2026-08-01T10:00:00Z', updated_at: day(28) })
  const { root, config } = fixture([ticket('ACM-1'), ticket('ACM-2'), ticket('ACM-3'), ticket('ACM-4')], prs)
  const seen: number[] = []
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    if (Array.isArray(input.state)) for (const s of input.state) seen.push(s.pr.number)
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: Array.isArray(input.state) ? 0.01 : 0.9 }])) }))
  }) as Fetch
  const first = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch })
  assert.equal(first.evaluated, 240)
  assert.equal(first.pending, 4)
  assert.ok(!seen.includes(107), 'the oldest PR waits for every ticket, whatever its rank')
  seen.length = 0
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch })
  assert.deepEqual(seen, [107, 107, 107, 107])
})

test('delivery: a pair the screen rules out is never given the full judgment, and is not screened again', async () => {
  const prs = [pr(42, { body: 'Different wording' }), pr(43, { title: 'Rotate the logging keys', body: 'Infrastructure only.' })]
  const { root, config } = fixture([ticket()], prs)
  const jev = fakeJev(0.95, 0.2, undefined, 0.02)
  const first = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([first.screened, first.evaluated, first.pending], [2, 0, 0])
  assert.equal(jev.screens, 1, 'one request holds every PR for the ticket')
  assert.equal(rows(root)[0].related_prs, undefined)
  const second = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([second.screened, second.evaluated, jev.screens, jev.calls], [0, 0, 1, 0])

  // A merge changes what the full judgment reads, not what the screen reads.
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([{ ...prs[0], state: 'closed', merged: true, draft: false, merged_at: '2026-09-30T10:00:00Z' }, prs[1]]))
  const merged = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([merged.screened, merged.evaluated, jev.screens], [0, 0, 1])

  // A new title is new evidence for the screen.
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([prs[0], { ...prs[1], title: 'Account recovery emails' }]))
  const retitled = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.equal(retitled.screened, 1)
  assert.deepEqual(jev.screened.slice(-1), [43])
})

test('delivery: only pairs the screen leaves plausible reach the full judgment', async () => {
  const { root, config } = fixture([ticket()], [pr(42, { body: 'Different wording' }), pr(43, { title: 'Rotate the logging keys', body: 'Infrastructure only.' })])
  const judged: number[] = []
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    if (Array.isArray(input.state)) {
      for (const s of input.state) judged.push(s.pr.number)
      return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: key.startsWith('related') ? 0.95 : 0.2 }])) }))
    }
    const numbers = (Object.values(input.questions) as { instructions: { pull_request: { number: number; description_start: string } } }[]).map(q => q.instructions.pull_request.number)
    return new Response(JSON.stringify({ answers: Object.fromEntries(numbers.map((n, i) => [`screen_${i}`, { noul: n === 42 ? 0.6 : 0.03 }])) }))
  }) as Fetch
  const result = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch })
  assert.deepEqual([result.screened, result.evaluated, result.pending], [2, 1, 0])
  assert.deepEqual(judged, [42])
  assert.deepEqual(rows(root)[0].related_prs?.map(p => p.number), [42])
})

test('delivery: a PR that names the ticket, or is already linked, skips the screen', async () => {
  const { root, config } = fixture([ticket()], [pr(42), pr(43, { body: 'Different wording' })])
  const jev = fakeJev(0.95, 0.2, undefined, 0.02)
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual(jev.screened, [43], 'the PR that references ACM-1 is not screened')
  assert.equal(jev.calls, 1, 'and is judged in full')
  assert.deepEqual(rows(root)[0].related_prs?.map(p => p.number), [42])

  // The linked PR changes: it is judged again without a screen, though the screen would have ruled it out.
  writeFileSync(join(root, 'context/work/github/acme__web.yaml'), stringify([pr(42, { body: 'Implements ACM-1 backend and the email.' }), pr(43, { body: 'Different wording' })]))
  await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([jev.calls, jev.screens], [2, 1])
})

test('delivery: the screen is bounded in a run and carries on in the next; a failed request caches nothing', async () => {
  const { root, config } = fixture(Array.from({ length: 301 }, (_, n) => ticket(`ACM-${n + 1}`)), [pr(42, { body: 'Different wording' })])
  const jev = fakeJev(0.01, 0.01, undefined, 0.02)
  const first = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([first.screened, first.evaluated, first.pending], [300, 0, 1])
  const second = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch: jev.fetch })
  assert.deepEqual([second.screened, second.pending], [1, 0])

  const other = fixture([ticket()], [pr(42, { body: 'Different wording' })])
  const lines: string[] = []
  const down = (async () => new Response('unavailable', { status: 529 })) as Fetch
  const failed = await reconcileDelivery(other.root, other.config, { at: AT, apiKey: 'test', fetch: down, log: line => lines.push(line) })
  assert.deepEqual([failed.screened, failed.evaluated, failed.pending], [0, 0, 1])
  assert.equal(lines.filter(line => /Jev unavailable/.test(line)).length, 1, 'one failure is reported once, and the full judgment is not attempted')
  const up = fakeJev()
  const recovered = await reconcileDelivery(other.root, other.config, { at: AT, apiKey: 'test', fetch: up.fetch })
  assert.deepEqual([recovered.screened, recovered.evaluated], [1, 1])
})

test('delivery: the screen asks about forty PRs a request, each ticket on its own', async () => {
  const prs = Array.from({ length: 45 }, (_, n) => pr(100 + n, { body: 'Different wording' }))
  const { root, config } = fixture([ticket('ACM-1'), ticket('ACM-2')], prs)
  const sizes: [string, number][] = []
  const fetch = (async (_url: unknown, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    sizes.push([input.state.ticket.key, Object.keys(input.questions).length])
    return new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(input.questions).map(key => [key, { noul: 0.01 }])) }))
  }) as Fetch
  const result = await reconcileDelivery(root, config, { at: AT, apiKey: 'test', fetch })
  assert.equal(result.screened, 90)
  assert.deepEqual(sizes.sort(), [['ACM-1', 40], ['ACM-1', 5], ['ACM-2', 40], ['ACM-2', 5]].sort())
})
