import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extract, foldHold, foldView, keepBriefText, nextId, reidOmitted } from '../src/commands/extract.js'
import { quietFoldInterval } from '../src/commands/run-all.js'
import { rankByOverlap, relevantCount } from '../src/relevance.js'
import { hostCommands } from '../src/commands/refresh.js'
import { foldInterval } from '../src/commands/run-all.js'
import { loadState } from '../src/state.js'
import { describeWorkForPrompt, namedIn, type LoreWorkItem } from '../src/work.js'
import { writeDocs } from '../src/streams.js'
import { readUsage, recordUsage, summarizeUsage, usageScope } from '../src/usage.js'
import { captureConsole, makeContextRepo } from './helpers.js'

const TODAY = '2026-12-27'
const long = 'Rebuild the onboarding flow. '.repeat(20)
const requests = [
  { id: 'req-0001', request: long, requested_by: 'Aimee', date: '2026-08-01', status: 'done', source: 'https://x/1' },
  { id: 'req-0002', request: 'Old but still open', requested_by: 'Aimee', date: '2026-08-02', status: 'open', source: 'https://x/2' },
  { id: 'req-0003', request: 'Closed last week', requested_by: 'Kaity', date: '2026-12-20', status: 'done', source: 'https://x/3' },
  { id: 'req-0004', request: 'Went stale', requested_by: 'Kaity', date: '2026-09-01', status: 'stale', source: 'https://x/4' },
]

test('fold view: closed requests older than 14 days go as one line; open and recent ones go whole', () => {
  const view = foldView('requests', requests, TODAY)
  assert.deepEqual([...view.brief].sort(), ['req-0001', 'req-0004'])
  assert.match(view.text, /request: Old but still open/)
  assert.match(view.text, /request: Closed last week/)
  assert.match(view.text, /### Other requests/)
  assert.match(view.text, /\nreq-0001 \| done \| 2026-08-01 \| Aimee \| Rebuild the onboarding flow\..*…\n/)
  assert.doesNotMatch(view.text, /https:\/\/x\/1/, 'a one-line item carries no source or full text')
  assert.ok(view.text.length < long.length + 700, 'the closed request is cut to its first line')
})

test('fold view: decisions older than 14 days go as one line; the roadmap always goes whole', () => {
  const decisions = [
    { id: 'dec-0001', decision: 'Use Brevo for email', decided_by: 'Zeeshan', date: '2026-08-19', source: 'https://x/d1' },
    { id: 'dec-0002', decision: 'Launch in January', decided_by: 'Aimee', date: '2026-12-15', source: 'https://x/d2' },
  ]
  const view = foldView('decisions', decisions, TODAY)
  assert.deepEqual([...view.brief], ['dec-0001'])
  assert.match(view.text, /dec-0001 \| 2026-08-19 \| Zeeshan \| Use Brevo for email/)
  assert.match(view.text, /decision: Launch in January/)
  const roadmap = foldView('roadmap', [{ id: 'goal-1', item: 'Grow', date: '2026-01-01' }], TODAY)
  assert.equal(roadmap.brief.size, 0)
  assert.match(roadmap.text, /item: Grow/)
  assert.equal(foldView('requests', [], TODAY).text, '## requests\n[]\n')
})

test('fold view: a one-line item keeps its stored text; only a request\'s status can change', () => {
  const brief = new Set(['req-0001', 'req-0004'])
  const proposed = [
    { id: 'req-0001', request: 'Rebuild the onboarding flow.…', requested_by: 'Aimee', date: '2026-08-01', status: 'open', source: '' },
    { id: 'req-0004', request: 'Rewritten from one line', requested_by: 'Kaity', date: '2026-09-01', status: 'stale', source: '' },
    { id: 'req-0002', request: 'Old but still open — now with detail', requested_by: 'Aimee', date: '2026-08-02', status: 'in_progress', source: 'https://x/2' },
    { id: 'req-0005', request: 'New ask', requested_by: 'Aimee', date: '2026-12-27', status: 'open', source: 'https://x/5' },
  ]
  const kept = keepBriefText('requests', requests, proposed, brief) as typeof requests
  assert.deepEqual(kept.map((r) => r.id), ['req-0001', 'req-0002', 'req-0005'])
  assert.deepEqual(kept[0], { ...requests[0], status: 'open' }, 'reopened, with the stored text and source')
  assert.equal(kept[1].request, 'Old but still open — now with detail', 'an item sent whole is the model\'s to update')
  const decisions = [{ id: 'dec-0001', decision: 'Use Brevo', decided_by: 'Z', date: '2026-08-19', source: 's' }]
  assert.deepEqual(keepBriefText('decisions', decisions, [{ ...decisions[0], decision: 'Use Resend' }], new Set(['dec-0001'])), [])
})

test('fold hold: material waits until the interval has passed, unless a pull request merged', () => {
  const now = Date.parse('2026-12-27T12:00:00Z')
  const chat = [{ path: 'context/streams/slack/#acme/2026-12-27.md', text: 'hello' }]
  assert.equal(foldHold(undefined, chat, 60, now), undefined, 'never folded: fold')
  assert.match(foldHold('2026-12-27T11:40:00Z', chat, 60, now) ?? '', /last fold 20 min ago; folds run at most every 60 min/)
  assert.equal(foldHold('2026-12-27T10:59:00Z', chat, 60, now), undefined, 'interval passed')
  assert.equal(foldHold('2026-12-27T11:40:00Z', chat, 0, now), undefined, 'no interval set')
  assert.equal(foldHold('2026-12-27T11:40:00Z', chat, undefined, now), undefined)
  const merged = [{ path: 'context/streams/delivery/ACM/2026-12-27.md', text: '  Related PR acme/web#42: Reset | merged | updated 2026-12-27' }]
  assert.equal(foldHold('2026-12-27T11:40:00Z', [...chat, ...merged], 60, now), undefined, 'a merge folds at once')
  const draft = [{ path: 'context/streams/delivery/ACM/2026-12-27.md', text: '  Related PR acme/web#42: Reset | draft | updated 2026-12-27' }]
  assert.ok(foldHold('2026-12-27T11:40:00Z', draft, 60, now))
})

test('fold interval: the option, then LORE_FOLD_INTERVAL_MIN, then an hour; a requested fold leaves the marker', () => {
  assert.equal(foldInterval({}, {}), 60)
  assert.equal(foldInterval({}, { LORE_FOLD_INTERVAL_MIN: '120' }), 120)
  assert.equal(foldInterval({}, { LORE_FOLD_INTERVAL_MIN: '0' }), 0)
  assert.equal(foldInterval({ foldInterval: 15 }, { LORE_FOLD_INTERVAL_MIN: '120' }), 15)
  assert.equal(foldInterval({}, { LORE_FOLD_INTERVAL_MIN: 'soon' }), 60)
  assert.match(hostCommands(true).start, /touch "\$\{LORE_HOME:-\$HOME\/\.lore\}\/fold-now"; sudo systemctl start \$U/)
  assert.doesNotMatch(hostCommands(false).start, /fold-now/)
})

test('usage: each call is recorded against its project and kind, and totals group by either', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lore-usage-'))
  const old = process.env.LORE_USAGE_DIR
  process.env.LORE_USAGE_DIR = dir
  try {
    usageScope('acme', () => recordUsage('fold', 'cli', 'claude-sonnet-5', { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }, 0.01))
    usageScope('acme', () => recordUsage('summary', 'cli', 'claude-sonnet-5', { input_tokens: 20, output_tokens: 2 }, 0.002))
    recordUsage('fold', 'sdk', 'claude-sonnet-5', { input_tokens: 7, output_tokens: 1 })
    assert.equal(recordUsage('fold', 'cli', 'm', undefined), undefined)
    const entries = readUsage('2000-01-01')
    assert.equal(entries.length, 3)
    assert.deepEqual(summarizeUsage(entries).map((r) => [r.key, r.calls, r.input, r.output]), [['acme', 2, 120, 7], ['-', 1, 7, 1]])
    assert.deepEqual(summarizeUsage(entries, 'kind').map((r) => [r.key, r.calls]), [['fold', 2], ['summary', 1]])
    assert.equal(readUsage('2999-01-01').length, 0)
  } finally {
    if (old === undefined) delete process.env.LORE_USAGE_DIR
    else process.env.LORE_USAGE_DIR = old
  }
})

test('timer fold: held material stays pending and is folded together later; the CLI runs as a plain completion', async () => {
  const root = makeContextRepo({}, { project: 'acme', sources: {}, extract: ['requests'] })
  const bin = mkdtempSync(join(tmpdir(), 'lore-fake-claude-'))
  const log = join(bin, 'calls.log')
  const result = JSON.stringify({ result: JSON.stringify({ requests: [], decisions: [], roadmap: [], contradictions: [], work_changes: [], work_new: [] }), usage: { input_tokens: 1200, output_tokens: 30 }, total_cost_usd: 0.003 })
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n{ printf 'ARGS %s\\n' "$*"; cat; printf '\\n<<END>>\\n'; } >> "${log}"\nprintf '%s' '${result}'\n`)
  chmodSync(join(bin, 'claude'), 0o755)
  const names = ['PATH', 'LORE_LLM', 'LORE_PR_MATCHING', 'LORE_USAGE_DIR'] as const
  const env = Object.fromEntries(names.map((n) => [n, process.env[n]]))
  process.env.PATH = `${bin}:${process.env.PATH}`
  process.env.LORE_LLM = 'cli'
  process.env.LORE_PR_MATCHING = 'off'
  process.env.LORE_USAGE_DIR = bin
  const calls = () => readFileSync(log, 'utf8').split('\n<<END>>\n').filter(Boolean)
  const message = (id: string, timestamp: string, text: string) => ({ source: 'slack', channel: '#acme', id, author: 'Customer', timestamp, text })
  const path = 'context/streams/slack/#acme/2026-10-22.md'
  try {
    writeDocs(root, [message('slack-1', '2026-10-22T09:00:00Z', 'Morning: can we move the launch?')])
    const first = await captureConsole(() => extract(root, { minFoldMinutes: 60 }))
    assert.equal(calls().length, 1, 'nothing folded yet, so the first material folds')
    assert.match(first.out, /\[1,200 tokens in, 30 out\]/)
    const folded = loadState(root).extracted?.[path]
    assert.ok(loadState(root).lastFold)

    writeDocs(root, [message('slack-2', '2026-10-22T15:00:00Z', 'Afternoon: launch moves to Friday.')])
    const held = await captureConsole(() => extract(root, { minFoldMinutes: 60 }))
    assert.equal(calls().length, 1, 'no model call while held')
    assert.match(held.out, /fold held: 1 stream file\(s\), [\d,]+ new chars waiting \(last fold 0 min ago; folds run at most every 60 min/)
    assert.equal(loadState(root).extracted?.[path], folded, 'the new message is still pending')
    assert.ok(loadState(root).foldHeldSince)

    writeDocs(root, [message('slack-3', '2026-10-22T16:00:00Z', 'Evening: Friday confirmed.')])
    await captureConsole(() => extract(root))
    const [, second] = calls()
    assert.match(second, /launch moves to Friday/)
    assert.match(second, /Friday confirmed/)
    assert.equal(loadState(root).foldHeldSince, undefined)

    const [args, ...stdin] = second.split('\n')
    assert.match(args, /--tools  --strict-mcp-config --setting-sources  --no-session-persistence --system-prompt You maintain the derived-artifact layer/)
    assert.doesNotMatch(stdin.join('\n'), /You maintain the derived-artifact layer/, 'the system prompt is not repeated in the material')
    const used = readUsage('2000-01-01')
    assert.deepEqual(used.map((u) => [u.project, u.kind, u.backend, u.inputTokens, u.costUsd]), [['acme', 'fold', 'cli', 1200, 0.003], ['acme', 'fold', 'cli', 1200, 0.003]])
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('tracked work: only tickets the material names are listed in full; the rest get the start and a PR count', () => {
  const item = (key: string, description: string): LoreWorkItem => ({
    key, title: `Title of ${key}`, description, status: 'todo', state: 'open', labels: [], sources: [], created: '2026-12-01', updated: '2026-12-01', history: [],
    related_prs: [
      { url: 'https://github.com/acme/web/pull/1', repo: 'acme/web', number: 1, title: 'First', status: 'merged', updated_at: '2026-12-02T00:00:00Z', matched_by: 'reference', reason: 'References it.' },
      { url: 'https://github.com/acme/web/pull/2', repo: 'acme/web', number: 2, title: 'Second', status: 'open', updated_at: '2026-12-03T00:00:00Z', matched_by: 'reference', reason: 'References it.' },
    ],
  })
  const long = 'Scope line. '.repeat(100)
  const items = [item('ACM-1', long), item('ACM-12', long)]
  const text = describeWorkForPrompt(items, '2026-12-27', namedIn('Customer: acm-12 is broken again (not ACM-120).'))
  const [first, second] = text.split('\nACM-12 | ')
  assert.match(first, /ACM-1 \| rank 1 \| todo \| Title of ACM-1\n  Description \(start\): Scope line\..*…\n  Related PRs: 1 merged, 1 open$/)
  assert.ok(first.length < 500)
  assert.ok(second.includes(long.trim()), 'the named ticket keeps its whole description')
  assert.match(second, /Related PR acme\/web#2: Second/)
  assert.equal(describeWorkForPrompt(items, '2026-12-27').split('Related PR acme/web#').length - 1, 4, 'without a filter every ticket is in full')
  assert.equal(namedIn('nothing here')(items[0]), false)
})

test('fold hold: ticket and pull-request activity alone waits for a message, a merge or the quiet interval', () => {
  const now = Date.parse('2026-12-27T12:00:00Z')
  const twoHoursAgo = '2026-12-27T10:00:00Z'
  const board = [{ path: 'context/streams/board/ACM-3/2026-12-27.md', text: 'moved to review' }]
  const github = [{ path: 'context/streams/github/acme_web/2026-12-27.md', text: 'PR #42 pushed' }]
  const chat = [{ path: 'context/streams/slack/#acme/2026-12-27.md', text: 'hello' }]
  assert.match(foldHold(twoHoursAgo, [...board, ...github], 60, now, 360) ?? '', /last fold 120 min ago; only ticket and pull-request activity.*after 360 min/)
  assert.equal(foldHold(twoHoursAgo, [...board, ...chat], 60, now, 360), undefined, 'a message folds it all')
  assert.equal(foldHold('2026-12-27T05:59:00Z', board, 60, now, 360), undefined, 'the quiet interval passed')
  assert.equal(foldHold(twoHoursAgo, board, 60, now, 0), undefined, 'quiet hold off')
  assert.equal(foldHold(twoHoursAgo, board, 60, now), undefined, 'quiet hold unset')
  assert.equal(foldHold(twoHoursAgo, board, 0, now, 360), undefined, 'a requested fold is never held')
  const merged = [{ path: 'context/streams/delivery/ACM/2026-12-27.md', text: '  Related PR acme/web#42: Reset | merged | updated 2026-12-27' }]
  assert.equal(foldHold(twoHoursAgo, [...board, ...merged], 60, now, 360), undefined, 'a merge folds at once')
  assert.equal(quietFoldInterval({}), 360)
  assert.equal(quietFoldInterval({ LORE_FOLD_QUIET_INTERVAL_MIN: '0' }), 0)
  assert.equal(quietFoldInterval({ LORE_FOLD_QUIET_INTERVAL_MIN: 'soon' }), 360)
})

test('relevance: items rank by the rarer words they share with the material; one shared word is not enough', () => {
  const items = [
    { id: 'a', text: 'Add Stripe checkout to the pricing page' },
    { id: 'b', text: 'Fix the login redirect on the pricing page' },
    { id: 'c', text: 'Write the onboarding email sequence' },
    { id: 'd', text: 'Checkout' },
  ]
  const ranked = rankByOverlap(items, 'Kaity: the Stripe checkout is failing for annual plans').map((r) => r.id)
  assert.deepEqual(ranked, ['a'], 'b shares nothing rare, d shares one word')
  assert.deepEqual(rankByOverlap(items, ''), [])
  assert.equal(relevantCount(9_000), 40)
  assert.equal(relevantCount(150_000), 200)
  assert.equal(relevantCount(900_000), 400)
})

test('fold view with material: related and named items whole, live and recent ones a line, the rest left out', () => {
  const many = [
    { id: 'req-0001', request: 'Add Stripe checkout for annual plans', requested_by: 'Kaity', date: '2026-08-01', status: 'done', source: 'https://x/1' },
    { id: 'req-0002', request: 'Translate the help centre into French', requested_by: 'Aimee', date: '2026-08-02', status: 'open', goal_ids: ['goal-2'], source: 'https://x/2' },
    { id: 'req-0003', request: 'Rotate the staging database password', requested_by: 'Kaity', date: '2026-09-01', status: 'done', source: 'https://x/3' },
    { id: 'req-0004', request: 'Archive the 2025 invoices', requested_by: 'Aimee', date: '2026-12-26', status: 'done', source: 'https://x/4' },
    { id: 'req-0005', request: 'Export members as a spreadsheet', requested_by: 'Aimee', date: '2026-09-03', status: 'in_progress', source: 'https://x/5' },
    { id: 'req-0006', request: 'Retire the legacy importer', requested_by: 'Aimee', date: '2026-09-04', status: 'stale', source: 'https://x/6' },
  ]
  const material = 'Kaity: Stripe checkout fails on annual plans again. Also see ACM-9.'
  const view = foldView('requests', many, TODAY, material, new Set(['req-0005']))
  assert.match(view.text, /request: Add Stripe checkout for annual plans/, 'shares words with the material')
  assert.match(view.text, /request: Archive the 2025 invoices/, 'from the last three days')
  assert.match(view.text, /request: Export members as a spreadsheet/, 'its ticket is named in the material')
  assert.deepEqual([...view.brief], ['req-0002'], 'an unrelated open request stays listed so it can be closed')
  assert.match(view.text, /req-0002 \| open \| 2026-08-02 \| Aimee \| goals goal-2 \| Translate the help centre/)
  assert.deepEqual([...view.omitted].sort(), ['req-0003', 'req-0006'])
  assert.doesNotMatch(view.text, /staging database|legacy importer/)
  assert.match(view.text, /2 older closed requests unrelated to the new material are not listed\. Ids are in use up to the one before req-0007: a new request takes req-0007/)
  assert.match(foldView('requests', many, TODAY, 'unrelated chatter, see req-0003').text, /request: Rotate the staging database password/, 'an id in the material brings the item in whole')
  assert.equal(foldView('requests', many, TODAY).omitted.size, 0, 'without material nothing is left out')
})

test('fold view: a proposal reusing an unseen id becomes a new item; a one-line request may change status or goals only', () => {
  const stored = [
    { id: 'req-0001', request: 'Old closed ask', requested_by: 'A', date: '2026-08-01', status: 'done', goal_ids: [], source: 's1' },
    { id: 'req-0002', request: 'Open ask', requested_by: 'A', date: '2026-08-02', status: 'open', goal_ids: [], source: 's2' },
  ]
  const fresh = { id: 'req-0001', request: 'A brand new ask', requested_by: 'B', date: '2026-12-27', status: 'open', goal_ids: [], source: 's9' }
  const out = reidOmitted(stored, [fresh, { ...fresh, request: 'And another' }], new Set(['req-0001'])) as typeof stored
  assert.deepEqual(out.map((r) => r.id), ['req-0003', 'req-0004'])
  assert.equal(out[0].request, 'A brand new ask')
  assert.equal(nextId(stored), 'req-0003')
  assert.equal(nextId([]), undefined)
  const kept = keepBriefText('requests', stored, [
    { ...stored[1], request: 'rewritten', goal_ids: ['goal-1'] },
    { ...stored[0], request: 'rewritten, nothing else' },
  ], new Set(['req-0001', 'req-0002']))
  assert.deepEqual(kept, [{ ...stored[1], goal_ids: ['goal-1'] }])
})

test('tracked work with material: only tickets sharing words with it show a description', () => {
  const base = { rank: 0, status: 'todo', state: 'open', labels: [], history: [], created: '2026-12-01', updated: '2026-12-01' }
  const items = [
    { ...base, key: 'ACM-1', title: 'Stripe checkout for annual plans', description: 'Annual plans fail at the Stripe checkout step.' },
    { ...base, key: 'ACM-2', title: 'French help centre', description: 'Translate every help article.' },
  ] as unknown as LoreWorkItem[]
  const material = 'Kaity: Stripe checkout fails on annual plans again.'
  const text = describeWorkForPrompt(items, TODAY, namedIn(material), material)
  assert.match(text, /ACM-1 .*\n  Description \(start\): Annual plans fail/)
  assert.match(text, /ACM-2 \| rank 2 \| todo \| French help centre$/)
})
