import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { stringify } from 'yaml'
import { www } from '../src/commands/www.js'
import { BLOCKED_EVENT } from '../src/blocked-events.js'
import { makeContextRepo } from './helpers.js'

test('hosted portfolio delivers paged, resumable P1 blocker events and rechecks grants on every read', async t => {
  const root = makeContextRepo()
  const previousHome = process.env.LORE_HOME
  process.env.LORE_HOME = root
  t.after(() => { if (previousHome === undefined) delete process.env.LORE_HOME; else process.env.LORE_HOME = previousHome })
  const repos = join(root, 'repos')
  mkdirSync(repos)
  const grants = join(root, 'agents.json')
  const allow = (names: string[]) => writeFileSync(grants, JSON.stringify({ ops: { contexts: names } }))
  const tracker = 'context/work/lore/ACM.yaml'
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  const src = makeContextRepo({ [tracker]: '[]' }, { project: 'acme', sources: {} })
  git(src, 'init', '-b', 'main')
  const push = () => {
    git(src, 'add', '.')
    git(src, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-m', 'tickets')
    git(src, 'push', join(repos, 'acme.git'), 'main')
  }
  for (const name of ['acme', 'beta']) git(root, 'init', '--bare', '-b', 'main', join(repos, name + '.git'))
  push()
  git(src, 'push', join(repos, 'beta.git'), 'main')
  allow(['acme', 'beta'])
  const start = () => www({ repos, agents: grants, board: { secret: 'fixture' }, port: 0, host: '127.0.0.1' })
  let host = start()
  let url = 'http://127.0.0.1:' + await host.ready + '/mcp/-/portfolio'
  const invoke = async (method: string, params: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) => {
    const version = '2026-07-28'
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-exedev-source-vm': 'ops',
      'mcp-protocol-version': version, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}), ...extraHeaders }
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } } } }) })
    return res.json()
  }
  const rpc = async (method: string, params?: Record<string, unknown>) => {
    const r = await invoke(method, params)
    assert.ok(r.result, JSON.stringify(r))
    return r.result
  }
  const poll = (cursor?: string, opts = {}) => rpc('events/poll', { name: BLOCKED_EVENT, cursor, ...opts })
  try {
    const discovery = await rpc('server/discover')
    assert.deepEqual(discovery.capabilities.extensions['io.modelcontextprotocol/events'], {})
    const catalog = await rpc('events/list')
    assert.deepEqual(catalog.events.map((e: any) => [e.name, e.delivery]), [[BLOCKED_EVENT, ['poll']]])
    const mismatch = await invoke('events/poll', { name: BLOCKED_EVENT }, { 'mcp-name': 'other' })
    assert.equal(mismatch.error.code, -32020)
    const portfolioUrl = url
    url = new URL('/mcp/acme/events', portfolioUrl).href
    const projectCatalog = await rpc('events/list')
    assert.deepEqual(projectCatalog.events, catalog.events)
    const projectStart = await poll()
    assert.equal((await rpc('tools/list')).tools[0].name, 'lore_project_work')
    assert.equal((await invoke('events/poll', { name: BLOCKED_EVENT, arguments: { context: 'beta' } })).error.code, -32024)
    url = portfolioUrl
    const initial = await poll()
    assert.equal((await invoke('events/poll', { name: BLOCKED_EVENT, cursor: projectStart.cursor })).error.code, -32602)
    assert.deepEqual(initial.events, [])
    // Simulate a sync that lands already-dated history between polls.
    const at = new Date(Date.now() - 86_400_000).toISOString()
    const h = (change: object) => ({ at, via: 'sync', by: 'sync', reason: 'tracker', change })
    const tickets = [
      { key: 'A-1', title: 'first', priority: 'P1', status: 'done', history: [h({ created: true }), h({ status: ['todo', 'blocked'] }), h({ status: ['blocked', 'done'] })] },
      { key: 'A-2', title: 'second', priority: 'P1', status: 'blocked', history: [h({ created: true }), h({ priority: ['P2', 'P1'] })] },
      { key: 'A-3', title: 'third', priority: 'P2', status: 'blocked', history: [h({ created: true })] },
    ]
    writeFileSync(join(src, tracker), stringify(tickets))
    push()
    const first = await poll(initial.cursor, { maxEvents: 1 })
    assert.equal(first.events.length, 1)
    assert.equal(first.hasMore, true)
    assert.deepEqual((await poll(initial.cursor, { maxEvents: 1 })).events, first.events)
    await host.close()
    host = start()
    url = 'http://127.0.0.1:' + await host.ready + '/mcp/-/portfolio'
    const second = await poll(first.cursor)
    assert.equal(second.hasMore, false)
    assert.deepEqual([...first.events, ...second.events].map(e => e.data.key).sort(), ['A-1', 'A-2'])
    assert.deepEqual((await poll(second.cursor)).events, [])
    const bounded = await poll(initial.cursor, { maxAgeMs: 1000 })
    assert.equal(bounded.truncated, true)
    assert.deepEqual(bounded.events, [])
    const result = await rpc('tools/call', { name: 'lore_portfolio_work', arguments: { priority: 'P1' } })
    assert.deepEqual(JSON.parse(result.content[0].text).tickets.map((t: any) => t.key), ['A-2'])
    const done = await rpc('tools/call', { name: 'lore_portfolio_done', arguments: {} })
    assert.match(done.content[0].text, /1 ticket done, 0 PRs merged across 1 project\n\n\*\*acme\*\* — 1 ticket done\n- first \(A-1\)\n\nNothing recorded: acme\.$/)
    assert.equal((await rpc('tools/call', { name: 'lore_portfolio_done', arguments: { from: '2026-02-01', to: '2026-01-01' } })).isError, true)
    git(src, 'push', join(repos, 'beta.git'), 'main')
    const query = async (offset: number) => {
      const response = await rpc('tools/call', { name: 'lore_portfolio_work', arguments: { priority: 'P1', limit: 1, offset } })
      return JSON.parse(response.content[0].text)
    }
    const page = await query(0)
    assert.deepEqual(page.projects.map((p: any) => p.matches), [1, 1])
    assert.equal(page.total, 2)
    assert.equal(page.tickets[0].context, 'acme')
    assert.equal((await query(page.nextOffset)).tickets[0].context, 'beta')
    const betaChanges = await poll(second.cursor)
    assert.deepEqual(betaChanges.events.map((e: any) => e.data.context), ['beta', 'beta'])
    assert.equal(new Set([...first.events, ...second.events, ...betaChanges.events].map(e => e.eventId)).size, 4)
    const changedScope = await invoke('events/poll', { name: BLOCKED_EVENT, arguments: { context: 'acme' }, cursor: initial.cursor })
    assert.equal(changedScope.error.code, -32602)
    const livePortfolioUrl = url
    url = new URL('/mcp/acme/events', url).href
    const projectChanges = await poll(projectStart.cursor)
    assert.deepEqual(projectChanges.events.map((e: any) => e.data.context), ['acme', 'acme'])
    const work = await rpc('tools/call', { name: 'lore_project_work', arguments: { status: 'all', key: 'A-1' } })
    assert.deepEqual(JSON.parse(work.content[0].text).tickets.map((t: any) => [t.context, t.status]), [['acme', 'done']])
    allow(['beta'])
    assert.ok((await invoke('events/list')).error)
    url = livePortfolioUrl
    assert.deepEqual((await poll(betaChanges.cursor)).events, [])
    assert.deepEqual((await poll(initial.cursor)).events.map((e: any) => e.data.context), ['beta', 'beta'])
    assert.equal((await invoke('events/poll', { name: BLOCKED_EVENT, arguments: { context: 'acme' } })).error.code, -32024)
    allow([])
    assert.ok((await invoke('events/list')).error)
  } finally { await host.close() }
})
