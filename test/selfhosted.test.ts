// Self-hosted layout: bare repos on a "remote" (here: a local directory),
// resolved through ~/.lore/config.json `remote`, synced by `run-all`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { mergeRecords, pushWithRebase, runAll } from '../src/commands/run-all.js'
import { buildSources } from '../src/commands/setup.js'
import { workMove } from '../src/commands/work.js'
import { FOLD_UNIT_PRELUDE, hostCommands, refresh, sshTargetFromRemote, START_CMD, STATE_CMD, UNIT_PRELUDE, unitOutcome, WAIT_CMD } from '../src/commands/refresh.js'
import { configSchema } from '../src/config.js'
import { cachePath, isRepoRef, readGlobalConfig, remoteUrl, resolveContext, writeGlobalConfig } from '../src/context.js'
import type { Connector, Doc } from '../src/types.js'
import { captureConsole, makeContextRepo } from './helpers.js'
import { acquireLock, lockHolder, tryLock } from '../src/lock.js'
import { loadState, updateState } from '../src/state.js'
import { appendAudit, readAudit } from '../src/audit.js'
import { applyFoldCreations, readWorkItems, writeWorkItems } from '../src/work.js'
import { rmSync } from 'node:fs'

const home = mkdtempSync(join(tmpdir(), 'lore-home-'))
const repos = mkdtempSync(join(tmpdir(), 'lore-repos-'))
const work = mkdtempSync(join(tmpdir(), 'lore-work-'))
process.env.LORE_HOME = home

const g = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()

/** Scaffold a context repo and push it into <repos>/<name>.git, as `lore setup` would. */
function seedBare(name: string, config: Record<string, unknown>, files: Record<string, string> = {}) {
  const bare = join(repos, `${name}.git`)
  mkdirSync(bare, { recursive: true })
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
  const src = makeContextRepo(files, config)
  g(src, 'init', '--quiet', '-b', 'main')
  g(src, 'config', 'user.email', 't@t')
  g(src, 'config', 'user.name', 't')
  g(src, 'add', '-A')
  g(src, 'commit', '--quiet', '-m', 'scaffold')
  g(src, 'push', '--quiet', bare, 'main')
  return bare
}

before(() => {
  writeGlobalConfig({ remote: repos, proxy: { slack: 'http://slack.int.exe.xyz/api', github: 'http://gh.int.exe.xyz' } })
})

test('config: LORE_HOME redirects the global config, registry and cache', () => {
  assert.equal(readGlobalConfig().remote, repos)
  assert.ok(cachePath('lore-acme').startsWith(home))
})

test('run-all: Load builds and publishes independently of LLM extraction', async () => {
  const bare = seedBare('lore-load-test', { project: 'load-test', sources: {}, extract: [], load: { enabled: true } })
  const separate = mkdtempSync(join(tmpdir(), 'lore-load-repos-'))
  const localWork = mkdtempSync(join(tmpdir(), 'lore-load-work-'))
  try {
    execFileSync('git', ['clone', '--bare', '--quiet', bare, join(separate, 'lore-load-test.git')])
    const { result } = await captureConsole(() => runAll({ repos: separate, work: localWork, extract: false }))
    assert.equal(result.ok, true)
    const target = join(separate, 'lore-load-test.git')
    const snapshot = JSON.parse(g(target, 'show', 'HEAD:context/derived/load.json'))
    assert.equal(snapshot.project, 'load-test')
    assert.ok(snapshot.input_revision)
    assert.deepEqual(snapshot.events, [])
    assert.equal(snapshot.coverage[0].status, 'unavailable')
  } finally {
    rmSync(separate, { recursive: true, force: true })
    rmSync(localWork, { recursive: true, force: true })
  }
})

test('run-all: activity counts are rebuilt after the fold commits, so they include what the fold changed', async () => {
  const bare = seedBare('lore-load-fold', { project: 'load-fold', sources: {}, extract: [], load: { enabled: true } })
  const separate = mkdtempSync(join(tmpdir(), 'lore-load-fold-repos-'))
  const localWork = mkdtempSync(join(tmpdir(), 'lore-load-fold-work-'))
  const matching = process.env.LORE_PR_MATCHING
  process.env.LORE_PR_MATCHING = 'off'
  try {
    execFileSync('git', ['clone', '--bare', '--quiet', bare, join(separate, 'lore-load-fold.git')])
    const { result } = await captureConsole(() => runAll({ repos: separate, work: localWork, extract: true }))
    assert.equal(result.ok, true)
    const target = join(separate, 'lore-load-fold.git')
    // The fold's own commit (lastExtract) lands after the sync-phase counts;
    // the newest commit is a rebuild pinned to it.
    assert.equal(g(target, 'log', '-1', '--format=%s'), 'chore(lore): activity counts')
    const snapshot = JSON.parse(g(target, 'show', 'HEAD:context/derived/load.json'))
    assert.equal(snapshot.input_revision, g(target, 'rev-parse', 'HEAD~1'))
    assert.match(g(target, 'log', '-1', '--format=%s', 'HEAD~1'), /^chore\(lore\): (heartbeat|sync) /)
  } finally {
    if (matching === undefined) delete process.env.LORE_PR_MATCHING
    else process.env.LORE_PR_MATCHING = matching
    rmSync(separate, { recursive: true, force: true })
    rmSync(localWork, { recursive: true, force: true })
  }
})

test('context: bare names are repo refs when a remote is configured; owner/repo stays GitHub', () => {
  assert.ok(isRepoRef('lore-acme'))
  assert.ok(isRepoRef('inputlogic/lore-acme'))
  assert.ok(!isRepoRef('not a ref'))
  assert.equal(remoteUrl('lore-acme'), `${repos}/lore-acme.git`)
  assert.equal(remoteUrl('inputlogic/lore-acme'), 'git@github.com:inputlogic/lore-acme.git')
  assert.equal(remoteUrl('inputlogic/lore-acme', true), 'https://github.com/inputlogic/lore-acme.git')
})

test('context: a pointer to a remote name clones from the remote into the cache and registers the project', () => {
  seedBare('lore-acme', { project: 'acme', sources: { slack: { channels: ['#acme'], api_base: 'http://slack.int.exe.xyz/api' } } })
  const pointer = makeContextRepo({ 'lore.json': JSON.stringify({ context: 'lore-acme' }) })
  const ctx = resolveContext(pointer)
  assert.equal(ctx.mode, 'cache')
  assert.equal(ctx.repo, 'lore-acme')
  assert.equal(ctx.root, cachePath('lore-acme'))
  assert.equal(ctx.config.project, 'acme')
  assert.ok(existsSync(join(ctx.root, '.git')))
  const registry = JSON.parse(readFileSync(join(home, 'registry.json'), 'utf8'))
  assert.equal(registry.acme, 'lore-acme')
  // and by project name from anywhere
  assert.equal(resolveContext(tmpdir(), { project: 'acme', pull: false }).config.project, 'acme')
})

test('config: proxy api_base makes the token optional; without either it is an error', () => {
  const ok = configSchema.parse({
    project: 'x',
    sources: {
      slack: { channels: ['#a'], api_base: 'http://slack.int.exe.xyz/api' },
      github: { repos: ['acme/web'], api_base: 'http://gh.int.exe.xyz' },
      granola: { endpoint: 'http://granola.int.exe.xyz/mcp', folders: ['Acme'] },
    },
  })
  assert.equal(ok.sources.slack.token, undefined)
  assert.throws(() => configSchema.parse({ project: 'x', sources: { slack: { channels: ['#a'] } } }), /token/)
  assert.throws(() => configSchema.parse({ project: 'x', sources: { github: { repos: ['a/b'] } } }), /token/)
  assert.equal(configSchema.parse({ project: 'x', sources: { granola: { folders: ['A'] } } }).sources.granola.token, undefined, 'granola auth comes from a token file by default')
})

test('setup: buildSources writes proxy bases (no tokens) when proxies are configured, env refs otherwise', () => {
  assert.deepEqual(buildSources(['#acme'], ['acme/web'], readGlobalConfig().proxy), {
    slack: { channels: ['#acme'], api_base: 'http://slack.int.exe.xyz/api' },
    github: { repos: ['acme/web'], api_base: 'http://gh.int.exe.xyz' },
  })
  assert.deepEqual(buildSources(['#acme'], [], undefined), { slack: { channels: ['#acme'], token: 'env:SLACK_TOKEN' } })
  assert.deepEqual(buildSources(['#acme'], [], undefined, ['Acme', 'Acme Ops']).granola, { folders: ['Acme', 'Acme Ops'] })
  assert.deepEqual(buildSources([], [], undefined, [], [], [], undefined, [], undefined, ['https://www.figma.com/design/abc12345/App']).figma, { files: ['https://www.figma.com/design/abc12345/App'], token: 'env:FIGMA_TOKEN' })
  assert.deepEqual(buildSources([], [], { figma: 'https://figma.int.exe.xyz/v1' }, [], [], [], undefined, [], undefined, ['abc12345']).figma, { files: ['abc12345'], api_base: 'https://figma.int.exe.xyz/v1' })
  assert.deepEqual(buildSources(['#acme'], [], undefined, [], ['abc']).notion, { roots: ['abc'], token: 'env:NOTION_TOKEN' })
  assert.deepEqual(buildSources(['#acme'], [], { notion: 'https://notion.int.exe.xyz/v1' }, [], ['abc']).notion, { roots: ['abc'], api_base: 'https://notion.int.exe.xyz/v1' })
  assert.deepEqual(buildSources(['#acme'], [], { jira: 'https://jira.int.exe.xyz/rest/api/3' }, [], [], ['ACM'], 'https://acme.atlassian.net').jira, { projects: ['ACM'], api_base: 'https://jira.int.exe.xyz/rest/api/3', site: 'https://acme.atlassian.net' })
  assert.deepEqual(buildSources(['#acme'], [], undefined, [], [], ['ACM']).jira, { projects: ['ACM'], site: 'https://CHANGE-ME.atlassian.net', email: 'env:JIRA_EMAIL', token: 'env:JIRA_TOKEN' })
  assert.equal(buildSources(['#acme'], [], undefined).gmail, undefined, 'no --gmail, no gmail source')
  assert.deepEqual(buildSources(['#acme'], [], undefined, [], [], [], undefined, [], []).gmail, {}, '--gmail with no list: mailboxes come from the team-side contacts')
  assert.deepEqual(buildSources(['#acme'], [], undefined, [], [], [], undefined, [], ['kaity@inputlogic.ca']).gmail, { users: ['kaity@inputlogic.ca'] })
  assert.deepEqual(buildSources(['#acme'], [], undefined, [], [], [], undefined, [], 'all').gmail, { users: 'all' }, '--gmail all: every Workspace mailbox, listed as client.owner')
  assert.deepEqual(buildSources([], [], { slack: 'http://s' }, ['Acme'], [], [], undefined, [], []), { granola: { folders: ['Acme'] }, gmail: {} }, 'a client without Slack gets no slack source')
  assert.deepEqual(buildSources(['#acme'], [], { jira: 'https://jira.int.exe.xyz/rest/api/3' }, [], [], [], 'https://input-logic.atlassian.net', [293]).jira, { boards: [293], api_base: 'https://jira.int.exe.xyz/rest/api/3', site: 'https://input-logic.atlassian.net' })
  assert.deepEqual(buildSources(['#acme'], ['a/b'], { slack: 'http://s' }), {
    slack: { channels: ['#acme'], api_base: 'http://s' },
    github: { repos: ['a/b'], token: 'env:LORE_GITHUB_TOKEN' },
  })
})

const doc = (id: string): Doc => ({ id, source: 'fake', channel: '#c', author: 'a', timestamp: '2026-09-01T10:00:00.000Z', text: 'hello' })

test('run-all: syncs every active bare repo, commits and pushes; archived skipped; failures isolated', async () => {
  seedBare('lore-good', { project: 'good', sources: { fake: {} } })
  seedBare('lore-old', { project: 'old', lifecycle: 'archived', archived_at: '2026-09-01T00:00:00Z', sources: { fake: {} } })
  seedBare('lore-bad', { project: 'bad', sources: { fake: {}, boom: {} } })
  let calls = 0
  const registry: Record<string, Connector> = {
    fake: { name: 'fake', fetch: async () => ({ docs: [doc(`fake-${++calls}`)], nextCursor: { n: calls } }) },
  }

  const { result, out } = await captureConsole(() => runAll({ repos, work }, registry))
  // One broken source does not fail the run: `boom` has no connector, but
  // `fake` synced, so lore-bad is degraded and the whole run still exits 0.
  assert.deepEqual(result.clients['lore-good'], { status: 'synced', committed: true })
  assert.deepEqual(result.clients['lore-old'], { status: 'archived', committed: false })
  assert.equal(result.clients['lore-bad'].status, 'degraded')
  assert.equal(result.clients['lore-bad'].error, undefined)
  assert.match(result.clients['lore-bad'].note!, /sources failed: boom/)
  assert.equal(result.clients['lore-bad'].committed, true, 'the source that worked still reaches the bare repo')
  // lore-acme is left over from the earlier test and its only source has no
  // connector here — nothing synced at all, which is still a failure.
  assert.equal(result.clients['lore-acme'].status, 'failed')
  assert.match(result.clients['lore-acme'].error!, /every source failed/)
  assert.equal(result.ok, false, 'a client with no working source at all fails the run')
  assert.match(out, /=== lore-acme/) // the repo from the earlier test is picked up too — the directory is the registry
  assert.match(out, /run-all summary/)

  // The bare repo received the sync commit; a fresh clone sees the stream file.
  const check = mkdtempSync(join(tmpdir(), 'lore-check-'))
  execFileSync('git', ['clone', '--quiet', join(repos, 'lore-good.git'), check])
  assert.equal(g(check, 'log', '-1', '--format=%s'), 'chore(lore): sync lore-good')
  assert.ok(existsSync(join(check, 'context/streams/fake/#c/2026-09-01.md')))
  assert.ok(existsSync(join(check, 'state.json')))
  assert.equal(g(check, 'log', '--format=%an', '-1'), 'lore')

  // Second run: incremental, still commits (new doc), and a dirty work tree is reset first.
  writeFileSync(join(work, 'lore-good/context/junk.md'), 'leftover')
  const again = await captureConsole(() => runAll({ repos, work }, registry))
  assert.deepEqual(again.result.clients['lore-good'], { status: 'synced', committed: true })
  assert.ok(!existsSync(join(work, 'lore-good/context/junk.md')))
})

test('run-all: a failed source degrades the client without stopping the rest, and catches up on a later run', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'lore-repos3-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lore-work3-'))
  const bare = join(bareDir, 'lore-flaky.git')
  mkdirSync(bare)
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
  const src = makeContextRepo({}, { project: 'flaky', sources: { good: {}, bad: {} } })
  g(src, 'init', '--quiet', '-b', 'main')
  g(src, 'config', 'user.email', 't@t')
  g(src, 'config', 'user.name', 't')
  g(src, 'add', '-A')
  g(src, 'commit', '--quiet', '-m', 'scaffold')
  g(src, 'push', '--quiet', bare, 'main')
  const registry: Record<string, Connector> = {
    good: { name: 'good', fetch: async () => ({ docs: [doc('good-1')], nextCursor: { n: 1 } }) },
    bad: { name: 'bad', fetch: async () => { throw new Error('boom') } },
  }
  const { result } = await captureConsole(() => runAll({ repos: bareDir, work: workDir }, registry))
  assert.equal(result.ok, true, 'one broken source does not fail the host run')
  assert.equal(result.clients['lore-flaky'].status, 'degraded')
  assert.equal(result.clients['lore-flaky'].committed, true, 'the good source\'s docs were committed despite the failure')
  const check = mkdtempSync(join(tmpdir(), 'lore-check3-'))
  execFileSync('git', ['clone', '--quiet', bare, check])
  assert.ok(existsSync(join(check, 'context/streams/fake/#c/2026-09-01.md')))

  // The failure is recorded per source, and `bad` never got a cursor — so it
  // resumes from scratch rather than skipping the window it missed.
  const state = JSON.parse(readFileSync(join(check, 'state.json'), 'utf8'))
  assert.ok(state.sources.good.lastSuccess)
  assert.match(state.sources.bad.lastError.message, /boom/)
  assert.equal(state.sources.bad.lastSuccess, undefined)
  assert.equal(state.cursors.bad, undefined)

  // Next run, the source is healthy: it catches up and the client is clean again.
  registry.bad = { name: 'bad', fetch: async () => ({ docs: [doc('bad-1')], nextCursor: { n: 1 } }) }
  const again = await captureConsole(() => runAll({ repos: bareDir, work: workDir }, registry))
  assert.equal(again.result.clients['lore-flaky'].status, 'synced')
  const after = mkdtempSync(join(tmpdir(), 'lore-check3b-'))
  execFileSync('git', ['clone', '--quiet', bare, after])
  const state2 = JSON.parse(readFileSync(join(after, 'state.json'), 'utf8'))
  assert.ok(state2.sources.bad.lastSuccess)
  assert.equal(state2.sources.bad.lastError, undefined)
})

test('run-all: a partial sync still reaches the fold — a broken source does not hold back the ones that worked', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'lore-repos6-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lore-work6-'))
  const bare = join(bareDir, 'lore-half.git')
  mkdirSync(bare)
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
  const src = makeContextRepo({}, { project: 'half', sources: { good: {}, bad: {} }, backfill: { months: 1 }, extract: ['requests'] })
  g(src, 'init', '--quiet', '-b', 'main')
  g(src, 'config', 'user.email', 't@t')
  g(src, 'config', 'user.name', 't')
  g(src, 'add', '-A')
  g(src, 'commit', '--quiet', '-m', 'scaffold')
  g(src, 'push', '--quiet', bare, 'main')
  const registry: Record<string, Connector> = {
    good: { name: 'good', fetch: async () => ({ docs: [doc('good-1')], nextCursor: { n: 1 } }) },
    bad: { name: 'bad', fetch: async () => { throw new Error('boom') } },
  }

  // Holding the extract lock makes the fold phase announce itself and skip
  // instead of calling a model — so the note proves phase 2 was entered at
  // all, which is what a failed source used to prevent.
  mkdirSync(join(workDir, '.locks'), { recursive: true })
  const foldLock = tryLock(join(workDir, '.locks', 'lore-half.extract'))!
  try {
    const { result, out } = await captureConsole(() => runAll({ repos: bareDir, work: workDir, extract: true }, registry))
    assert.equal(result.ok, true)
    assert.equal(result.clients['lore-half'].status, 'degraded')
    assert.match(result.clients['lore-half'].note!, /sources failed: bad/)
    assert.match(result.clients['lore-half'].note!, /fold skipped/)
    assert.match(out, /fold skipped — another run is already folding/)
  } finally {
    foldLock.release()
  }
})

test('run-all: a commit pushed to the bare repo mid-run is absorbed — sync commit rebased and pushed', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'lore-repos4-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lore-work4-'))
  const bare = join(bareDir, 'lore-race.git')
  mkdirSync(bare)
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
  const src = makeContextRepo({}, { project: 'race', sources: { fake: {} } })
  g(src, 'init', '--quiet', '-b', 'main')
  g(src, 'config', 'user.email', 't@t')
  g(src, 'config', 'user.name', 't')
  g(src, 'add', '-A')
  g(src, 'commit', '--quiet', '-m', 'scaffold')
  g(src, 'push', '--quiet', bare, 'main')
  // A laptop pins a fact while the host's sync is running (from inside fetch).
  const laptop = mkdtempSync(join(tmpdir(), 'lore-laptop-'))
  execFileSync('git', ['clone', '--quiet', bare, laptop])
  const registry: Record<string, Connector> = {
    fake: {
      name: 'fake',
      fetch: async () => {
        writeFileSync(join(laptop, 'context/facts.yaml'), '- id: pin-0001\n  fact: pinned mid-run\n  category: general\n  authorized_by: t\n  date: 2026-09-09\n')
        g(laptop, 'config', 'user.email', 't@t')
        g(laptop, 'config', 'user.name', 't')
        g(laptop, 'add', '-A')
        g(laptop, 'commit', '--quiet', '-m', 'lore: remember pin-0001')
        g(laptop, 'push', '--quiet', 'origin', 'main')
        return { docs: [doc('race-1')], nextCursor: { n: 1 } }
      },
    },
  }
  const { result } = await captureConsole(() => runAll({ repos: bareDir, work: workDir }, registry))
  assert.deepEqual(result.clients['lore-race'], { status: 'synced', committed: true })
  const check = mkdtempSync(join(tmpdir(), 'lore-check4-'))
  execFileSync('git', ['clone', '--quiet', bare, check])
  assert.equal(g(check, 'log', '-1', '--format=%s'), 'chore(lore): sync lore-race', 'sync commit is on top')
  assert.equal(g(check, 'log', '--format=%s', '-3').split('\n').length, 3, 'pin commit preserved underneath')
  assert.match(readFileSync(join(check, 'context/facts.yaml'), 'utf8'), /pinned mid-run/, 'the laptop pin survived')
  assert.ok(existsSync(join(check, 'context/streams/fake/#c/2026-09-01.md')), 'the sync output survived')
})

test('run-all: tickets people create while a fold runs survive its push — the fold\'s colliding ticket takes the next key', async () => {
  const bare = seedBare('lore-tracker', { project: 'tracker', sources: {} })
  const host = mkdtempSync(join(tmpdir(), 'lore-host-'))
  const laptop = mkdtempSync(join(tmpdir(), 'lore-laptop-'))
  for (const dir of [host, laptop]) {
    execFileSync('git', ['clone', '--quiet', bare, dir])
    g(dir, 'config', 'user.email', 't@t')
    g(dir, 'config', 'user.name', 't')
  }
  const at = '2026-10-01T21:17:59.891Z'
  const items = readWorkItems(host, 'MOM')
  applyFoldCreations(items, 'MOM', [{ title: 'Request a 720p static rendition', reason: 'PR #436', sources: ['https://github.com/o/r/pull/436'], confidence: 'high', evidence_date: '2026-09-02' }], at)
  writeWorkItems(host, 'MOM', items)
  appendAudit(host, { at, action: 'work', actor: 'lore-extract', via: 'fold', id: items[0].key })
  g(host, 'add', '-A')
  g(host, 'commit', '--quiet', '-m', 'chore(lore): sync lore-tracker')

  const human = readWorkItems(laptop, 'MOM')
  for (const title of ['Comment composer hidden behind keyboard', 'Admin: set a postpartum level and phase']) {
    const key = `MOM-${human.length + 1}`
    human.push({ key, title, status: 'todo', state: 'open', labels: [], sources: [], created: '2026-10-01', updated: '2026-10-01', history: [{ at, by: 'cory', via: 'mcp', change: { created: true }, reason: 'asked' }] })
    appendAudit(laptop, { at, action: 'work', actor: 'cory', via: 'mcp', id: key })
  }
  writeWorkItems(laptop, 'MOM', human)
  g(laptop, 'add', '-A')
  g(laptop, 'commit', '--quiet', '-m', 'lore: work add')
  g(laptop, 'push', '--quiet', 'origin', 'main')

  const { err } = await captureConsole(() => pushWithRebase(host))
  assert.match(err, /MOM-1 was created upstream while this run held it — ours is now MOM-3/)
  const check = mkdtempSync(join(tmpdir(), 'lore-check-tracker-'))
  execFileSync('git', ['clone', '--quiet', bare, check])
  assert.deepEqual(
    readWorkItems(check, 'MOM').map((i) => `${i.key} ${i.title}`),
    ['MOM-1 Comment composer hidden behind keyboard', 'MOM-2 Admin: set a postpartum level and phase', 'MOM-3 Request a 720p static rendition'],
  )
  assert.deepEqual(readAudit(check).map((e) => `${e.actor} ${e.id}`), ['cory MOM-1', 'cory MOM-2', 'lore-extract MOM-3'])
  assert.equal(g(check, 'log', '-1', '--format=%s'), 'chore(lore): sync lore-tracker')
})

test('work: a ticket move racing a sync of the same ticket merges both history entries and never leaves the cache mid-rebase', () => {
  // OWL-45: a person moved a ticket through MCP in the same second the timer
  // pushed new PR evidence onto it. Both appended to the ticket's history, so
  // a plain `pull --rebase` conflicted and left the cache clone stuck.
  const at = '2026-11-13T22:00:00.000Z'
  const seed = makeContextRepo()
  const path = writeWorkItems(seed, 'RACE', [{
    key: 'RACE-1', title: 'Callers act as someone else', status: 'todo', state: 'open',
    labels: [], sources: [], created: at, updated: at,
    history: [{ at, by: 'cory', via: 'mcp', change: { created: true }, reason: 'found' }],
  }])
  const log = 'context/work/lore/RACE.history/2026-11/13.jsonl'
  const bare = seedBare('lore-race', { project: 'race', work: { prefix: 'RACE' }, sources: {} }, { [path]: readFileSync(join(seed, path), 'utf8'), [log]: readFileSync(join(seed, log), 'utf8') })
  const pointer = makeContextRepo({ 'lore.json': JSON.stringify({ context: 'lore-race' }) })
  const cache = resolveContext(pointer).root

  const host = mkdtempSync(join(tmpdir(), 'lore-race-host-'))
  execFileSync('git', ['clone', '--quiet', bare, host])
  g(host, 'config', 'user.email', 't@t')
  g(host, 'config', 'user.name', 't')
  const synced = readWorkItems(host, 'RACE')
  synced[0].sources.push('https://github.com/o/r/pull/60')
  synced[0].history.push({ at: '2026-11-13T22:41:14.060Z', by: 'lore-delivery', via: 'fold', change: { sources: [[], ['https://github.com/o/r/pull/60']] }, reason: 'Updated related pull request evidence' })
  writeWorkItems(host, 'RACE', synced)
  appendAudit(host, { at: '2026-11-13T22:41:14.060Z', action: 'work', actor: 'lore-delivery', via: 'fold', id: 'RACE-1' })
  g(host, 'add', '-A')
  g(host, 'commit', '--quiet', '-m', 'chore(lore): sync lore-race')
  g(host, 'push', '--quiet', 'origin', 'main')

  // The cache hasn't seen the sync: the move's first push is rejected.
  workMove(pointer, 'RACE-1', 'review', { reason: 'Draft PR #61', sources: ['https://github.com/o/r/pull/61'] }, { pull: false, by: 'jeff' })

  assert.ok(!existsSync(join(cache, '.git', 'rebase-merge')) && !existsSync(join(cache, '.git', 'rebase-apply')), 'cache is not left mid-rebase')
  assert.equal(g(cache, 'status', '--porcelain'), '')
  const check = mkdtempSync(join(tmpdir(), 'lore-race-check-'))
  execFileSync('git', ['clone', '--quiet', bare, check])
  const [item] = readWorkItems(check, 'RACE')
  assert.equal(item.status, 'review')
  assert.deepEqual(item.history.map((h) => h.by), ['cory', 'lore-delivery', 'jeff'])
  assert.ok(item.sources.includes('https://github.com/o/r/pull/60') && item.sources.includes('https://github.com/o/r/pull/61'))
  assert.deepEqual(readAudit(check).map((e) => e.actor), ['lore-delivery', 'jeff'])
  for (const dir of [seed, pointer, host, check]) rmSync(dir, { recursive: true, force: true })
})

test('run-all: a rejected push preserves large tracker and audit files plus concurrent human edits', async () => {
  const root = makeContextRepo()
  const at = '2026-11-09T15:00:00.000Z'
  const description = 'Historical delivery context. '.repeat(45_000)
  const items = [1, 2].map(n => ({
    key: `BIG-${n}`, title: `Ticket ${n}`, status: 'todo' as const, state: 'open' as const,
    labels: [], sources: [], created: at, updated: at, history: [],
    ...(n === 1 ? { description } : {}),
  }))
  const path = writeWorkItems(root, 'BIG', items)
  appendAudit(root, { at, action: 'work', actor: 'person', via: 'web', id: 'BIG-1', source: description })
  const bare = seedBare('lore-large-tracker', { project: 'large-tracker', sources: {} }, {
    [path]: readFileSync(join(root, path), 'utf8'),
    'context/audit.jsonl': readFileSync(join(root, 'context/audit.jsonl'), 'utf8'),
  })
  const host = mkdtempSync(join(tmpdir(), 'lore-large-host-'))
  const laptop = mkdtempSync(join(tmpdir(), 'lore-large-laptop-'))
  const check = mkdtempSync(join(tmpdir(), 'lore-large-check-'))
  try {
    for (const dir of [host, laptop]) {
      execFileSync('git', ['clone', '--quiet', bare, dir])
      g(dir, 'config', 'user.email', 't@t')
      g(dir, 'config', 'user.name', 't')
    }
    const syncItems = readWorkItems(host, 'BIG')
    syncItems[1].title = 'Updated delivery evidence'
    writeWorkItems(host, 'BIG', syncItems)
    appendAudit(host, { at, action: 'work', actor: 'lore-extract', via: 'fold', id: 'BIG-2' })
    g(host, 'add', '-A')
    g(host, 'commit', '--quiet', '-m', 'sync')

    const humanItems = readWorkItems(laptop, 'BIG')
    humanItems[0].status = 'done'
    humanItems[0].history.push({ at, by: 'person', via: 'web', change: { status: ['todo', 'done'] }, reason: 'completed' })
    writeWorkItems(laptop, 'BIG', humanItems)
    appendAudit(laptop, { at, action: 'work', actor: 'person', via: 'web', id: 'BIG-1' })
    g(laptop, 'add', '-A')
    g(laptop, 'commit', '--quiet', '-m', 'human completion')
    g(laptop, 'push', '--quiet', 'origin', 'main')
    assert.ok(readFileSync(join(host, path)).length > 1024 * 1024)
    assert.ok(readFileSync(join(host, 'context/audit.jsonl')).length > 1024 * 1024)

    pushWithRebase(host)
    execFileSync('git', ['clone', '--quiet', bare, check])
    const restored = readWorkItems(check, 'BIG')
    assert.equal(restored.length, 2, 'a failed Git read must never become an empty tracker')
    assert.equal(restored[0].status, 'done')
    assert.deepEqual(restored[0].history, humanItems[0].history)
    assert.equal(restored[0].description, description)
    assert.equal(restored[1].title, 'Updated delivery evidence')
    assert.deepEqual(readAudit(check).map(e => e.actor), ['person', 'person', 'lore-extract'])
  } finally {
    for (const dir of [root, host, laptop, check, bare]) rmSync(dir, { recursive: true, force: true })
  }
})

test('run-all: an unreadable record aborts reconciliation before changing any files or commits', () => {
  const root = makeContextRepo({ 'context/work/lore/BAD.yaml': '[]\n' })
  try {
    g(root, 'init', '--quiet', '-b', 'main')
    g(root, 'config', 'user.email', 't@t')
    g(root, 'config', 'user.name', 't')
    g(root, 'add', '-A')
    g(root, 'commit', '--quiet', '-m', 'base')
    g(root, 'branch', 'upstream')
    const path = 'context/work/lore/BAD.yaml'
    writeFileSync(join(root, path), '- key: BAD-1\n  title: host\n')
    g(root, 'add', path)
    g(root, 'commit', '--quiet', '-m', 'host')
    const oid = g(root, 'rev-parse', `HEAD:${path}`)
    g(root, 'switch', '--quiet', 'upstream')
    writeFileSync(join(root, path), '- key: BAD-2\n  title: upstream\n')
    g(root, 'add', path)
    g(root, 'commit', '--quiet', '-m', 'upstream')
    g(root, 'switch', '--quiet', 'main')
    const head = g(root, 'rev-parse', 'HEAD')
    const before = readFileSync(join(root, path), 'utf8')
    rmSync(join(root, '.git/objects', oid.slice(0, 2), oid.slice(2)))
    assert.throws(() => mergeRecords(root, 'upstream'), /git/)
    assert.equal(g(root, 'rev-parse', 'HEAD'), head)
    assert.equal(readFileSync(join(root, path), 'utf8'), before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('run-all: no-change runs commit a state heartbeat only', async () => {
  const registry: Record<string, Connector> = { fake: { name: 'fake', fetch: async () => ({ docs: [], nextCursor: {} }) } }
  const bareDir = mkdtempSync(join(tmpdir(), 'lore-repos2-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lore-work2-'))
  const bare = join(bareDir, 'lore-quiet.git')
  mkdirSync(bare)
  execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
  const src = makeContextRepo({}, { project: 'quiet', sources: { fake: {} } })
  g(src, 'init', '--quiet', '-b', 'main')
  g(src, 'config', 'user.email', 't@t')
  g(src, 'config', 'user.name', 't')
  g(src, 'add', '-A')
  g(src, 'commit', '--quiet', '-m', 'scaffold')
  g(src, 'push', '--quiet', bare, 'main')

  const first = await captureConsole(() => runAll({ repos: bareDir, work: workDir }, registry))
  assert.deepEqual(first.result.clients['lore-quiet'], { status: 'synced', committed: true }, 'first run writes state.json')
  const second = await captureConsole(() => runAll({ repos: bareDir, work: workDir }, registry))
  assert.equal(second.result.clients['lore-quiet'].committed, true, 'state.json lastSync changes every run')
  assert.equal(g(join(workDir, 'lore-quiet'), 'log', '-1', '--format=%s'), 'chore(lore): heartbeat lore-quiet')
})

test('run-all: missing repos dir is an error', async () => {
  await assert.rejects(runAll({ repos: '/nonexistent/lore-repos', work }), /repos dir not found/)
})

test('refresh: sshTargetFromRemote parses ssh remotes and rejects paths', () => {
  assert.equal(sshTargetFromRemote('exedev@lore-host.exe.xyz:/srv/lore/repos'), 'exedev@lore-host.exe.xyz')
  assert.equal(sshTargetFromRemote('ssh://exedev@lore-host.exe.xyz/srv/lore/repos'), 'exedev@lore-host.exe.xyz')
  assert.equal(sshTargetFromRemote('/srv/lore/repos'), undefined)
  assert.equal(sshTargetFromRemote(undefined), undefined)
})

test('refresh: with a path remote the host trigger is unavailable but the pull still reports freshness', async () => {
  seedBare('lore-fresh', { project: 'fresh' }, { 'state.json': JSON.stringify({ cursors: {}, lastSync: '2026-09-09T10:00:00Z' }) })
  const calls: string[] = []
  const r = await refresh(tmpdir(), { context: 'lore-fresh', trigger: true }, { ssh: (t, c) => { calls.push(`${t} ${c}`); return '' } })
  assert.equal(r.host, 'unavailable')
  assert.deepEqual(calls, [])
  assert.equal(r.after.lastSync, '2026-09-09T10:00:00Z')
})

test('refresh: with an ssh remote it checks the unit state, runs the host service unless the last sync is recent, and reports the outcome', async () => {
  seedBare('lore-ssh', { project: 'ssh' }, { 'state.json': JSON.stringify({ cursors: {}, lastSync: '2026-09-09T10:00:00Z' }) })
  // clone first so the cache exists, then swap the global remote to an ssh form for the trigger check
  resolveContext(tmpdir(), { context: 'lore-ssh' })
  const saved = readGlobalConfig()
  writeGlobalConfig({ ...saved, remote: 'exedev@lore-host.example:/srv/lore/repos' })
  try {
    const calls: string[] = []
    let state = 'inactive'
    let show = 'Result=success\nExecMainStatus=0\n'
    // The cache's origin is still the local bare path, so `git pull` after the trigger keeps working.
    const ssh = (t: string, c: string) => {
      calls.push(`${t} ${c}`)
      if (c === STATE_CMD) return `${state}\n`
      if (c === START_CMD || c === WAIT_CMD) return show
      throw new Error(`unexpected ssh command: ${c}`)
    }
    const target = 'exedev@lore-host.example'
    const recent = await refresh(tmpdir(), { context: 'lore-ssh', trigger: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T10:03:00Z') })
    assert.equal(recent.host, 'skipped-recent')
    assert.equal(recent.outcome, undefined)
    assert.deepEqual(calls, [`${target} ${STATE_CMD}`], 'idle + recent: only the state probe, no start')

    calls.length = 0
    const stale = await refresh(tmpdir(), { context: 'lore-ssh', trigger: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T12:00:00Z') })
    assert.equal(stale.host, 'ran')
    assert.equal(stale.outcome, 'success')
    assert.deepEqual(calls, [`${target} ${STATE_CMD}`, `${target} ${START_CMD}`])
    assert.match(START_CMD, /; sudo systemctl start \$U; systemctl show/, 'start is not the last command, so its exit code never fails the ssh')
    assert.ok(START_CMD.startsWith(UNIT_PRELUDE) && STATE_CMD.startsWith(UNIT_PRELUDE) && WAIT_CMD.startsWith(UNIT_PRELUDE), 'every command resolves the unit first')
    assert.match(UNIT_PRELUDE, /lore-sync-now\.service.*\|\| echo lore-sync\.service/, 'prefers the sync-only unit, falls back to the hourly one on an un-upgraded host')

    calls.length = 0
    const forced = await refresh(tmpdir(), { context: 'lore-ssh', trigger: true, force: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T10:05:00Z') })
    assert.equal(forced.host, 'ran')
    assert.deepEqual(calls, [`${target} ${STATE_CMD}`, `${target} ${START_CMD}`])

    // A run already in flight is waited out, never re-triggered — even when recent/force would otherwise decide.
    calls.length = 0
    state = 'activating'
    const waited = await refresh(tmpdir(), { context: 'lore-ssh', trigger: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T10:05:00Z') })
    assert.equal(waited.host, 'waited')
    assert.equal(waited.outcome, 'success')
    assert.match(waited.note ?? '', /already running/)
    assert.deepEqual(calls, [`${target} ${STATE_CMD}`, `${target} ${WAIT_CMD}`])
    assert.ok(!WAIT_CMD.includes('systemctl start'), 'waiting must not start the unit')

    // A failed host run is an outcome in the result, not a thrown error.
    calls.length = 0
    state = 'failed'
    show = 'Result=exit-code\nExecMainStatus=1\n'
    const failed = await refresh(tmpdir(), { context: 'lore-ssh', trigger: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T12:00:00Z') })
    assert.equal(failed.host, 'ran')
    assert.equal(failed.outcome, 'failed')
    assert.match(failed.note ?? '', /exit-code, exit 1/)
    assert.equal(calls.length, 2)

    calls.length = 0
    const noTrigger = await refresh(tmpdir(), { context: 'lore-ssh', pull: false }, { ssh })
    assert.equal(noTrigger.host, 'not-requested')
    assert.deepEqual(calls, [])
  } finally {
    writeGlobalConfig(saved)
  }
})

test('refresh: waiting on the host does not block the process — the board and other MCP sessions share it', async () => {
  seedBare('lore-wait', { project: 'wait' }, { 'state.json': JSON.stringify({ cursors: {}, lastSync: '2026-09-09T10:00:00Z' }) })
  resolveContext(tmpdir(), { context: 'lore-wait' })
  const saved = readGlobalConfig()
  writeGlobalConfig({ ...saved, remote: 'exedev@lore-host.example:/srv/lore/repos' })
  try {
    let ticks = 0
    const timer = setInterval(() => ticks++, 10)
    const ssh = (_t: string, c: string) => (c === STATE_CMD ? 'active\n' : new Promise<string>((done) => setTimeout(() => done('Result=success\nExecMainStatus=0\n'), 200)))
    const r = await refresh(tmpdir(), { context: 'lore-wait', trigger: true, pull: false }, { ssh })
    clearInterval(timer)
    assert.equal(r.host, 'waited')
    assert.equal(ticks >= 5, true, `other work ran ${ticks} times during the wait`)
  } finally {
    writeGlobalConfig(saved)
  }
})

test('refresh: --fold targets the timer sync+fold unit and rate-limits on the last fold, not the last sync', async () => {
  seedBare('lore-fold', { project: 'fold' }, { 'state.json': JSON.stringify({ cursors: {}, lastSync: '2026-09-09T10:00:00Z', lastExtract: '2026-09-09T09:00:00Z' }) })
  resolveContext(tmpdir(), { context: 'lore-fold' })
  const saved = readGlobalConfig()
  writeGlobalConfig({ ...saved, remote: 'exedev@lore-host.example:/srv/lore/repos' })
  try {
    const fold = hostCommands(true)
    assert.ok(fold.state.startsWith(FOLD_UNIT_PRELUDE) && fold.start.startsWith(FOLD_UNIT_PRELUDE) && fold.wait.startsWith(FOLD_UNIT_PRELUDE))
    assert.equal(FOLD_UNIT_PRELUDE, 'U=lore-sync.service', 'the fold unit is the timer one — no fallback needed')
    assert.notEqual(fold.start, START_CMD)
    const calls: string[] = []
    let state = 'inactive'
    const ssh = (t: string, c: string) => {
      calls.push(c)
      if (c === fold.state) return `${state}\n`
      if (c === fold.start || c === fold.wait) return 'Result=success\nExecMainStatus=0\n'
      throw new Error(`unexpected ssh command: ${c}`)
    }
    // Synced 5 min ago but folded an hour ago: a plain trigger would skip; --fold runs.
    const now = () => Date.parse('2026-09-09T10:05:00Z')
    const ran = await refresh(tmpdir(), { context: 'lore-fold', trigger: true, fold: true, pull: false }, { ssh, now })
    assert.equal(ran.host, 'ran')
    assert.equal(ran.fold, true)
    assert.equal(ran.outcome, 'success')
    assert.deepEqual(calls, [fold.state, fold.start])

    calls.length = 0
    const recent = await refresh(tmpdir(), { context: 'lore-fold', trigger: true, fold: true, pull: false }, { ssh, now: () => Date.parse('2026-09-09T09:03:00Z') })
    assert.equal(recent.host, 'skipped-recent')
    assert.match(recent.note ?? '', /folded 3 min ago/)
    assert.deepEqual(calls, [fold.state])

    calls.length = 0
    state = 'activating'
    const waited = await refresh(tmpdir(), { context: 'lore-fold', trigger: true, fold: true, pull: false }, { ssh, now })
    assert.equal(waited.host, 'waited')
    assert.match(waited.note ?? '', /sync \+ fold was already running/)
    assert.deepEqual(calls, [fold.state, fold.wait])

    const plain = await refresh(tmpdir(), { context: 'lore-fold', pull: false }, { ssh })
    assert.equal(plain.fold, undefined, 'fold is only reported when it was triggered')
  } finally {
    writeGlobalConfig(saved)
  }
})

test('refresh: unitOutcome reads systemd Result/ExecMainStatus', () => {
  assert.deepEqual(unitOutcome('Result=success\nExecMainStatus=0\n'), { outcome: 'success' })
  assert.deepEqual(unitOutcome('Result=success\n', 'waited'), { outcome: 'success', note: 'waited' })
  assert.equal(unitOutcome('Result=exit-code\nExecMainStatus=2\n').outcome, 'failed')
  assert.match(unitOutcome('Result=timeout\nExecMainStatus=0\n').note ?? '', /failed \(timeout\)/)
  assert.match(unitOutcome('').note ?? '', /could not read/)
})

test('lock: tryLock is exclusive, reclaims a lock whose owner died, and acquireLock waits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lore-lock-'))
  const path = join(dir, 'client.sync')
  const a = tryLock(path)
  assert.ok(a)
  assert.equal(tryLock(path), undefined, 'held by us (alive)')
  assert.equal(lockHolder(path), process.pid)
  a!.release()
  assert.equal(lockHolder(path), undefined)

  // A lock left by a dead process is stale: fake one with an impossible pid.
  mkdirSync(path)
  writeFileSync(join(path, 'pid'), '2147483646')
  assert.equal(lockHolder(path), undefined)
  const b = tryLock(path)
  assert.ok(b, 'reclaimed')

  // acquireLock polls until the holder releases.
  let acquired = false
  const waiter = acquireLock(path, 5000, 20).then((l) => { acquired = true; l.release() })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(acquired, false, 'still held')
  b!.release()
  await waiter
  assert.equal(acquired, true)
  await assert.rejects(async () => { const c = tryLock(path)!; try { await acquireLock(path, 30, 10) } finally { c.release() } }, /timed out/)
  rmSync(dir, { recursive: true, force: true })
})

test('state: updateState merges only the caller\'s keys so sync and a fold checkpoint do not clobber each other', () => {
  const root = makeContextRepo({}, { project: 'st' })
  updateState(root, { cursors: { slack: { C1: '1' } }, lastSync: '2026-09-09T10:00:00Z' })
  updateState(root, { extracted: { 'context/streams/a.md': 42 }, lastExtract: '2026-09-09T10:05:00Z' })
  updateState(root, { cursors: { slack: { C1: '2' } }, lastSync: '2026-09-09T11:00:00Z' })
  assert.deepEqual(loadState(root), {
    cursors: { slack: { C1: '2' } },
    lastSync: '2026-09-09T11:00:00Z',
    extracted: { 'context/streams/a.md': 42 },
    lastExtract: '2026-09-09T10:05:00Z',
  })
  assert.ok(!existsSync(join(root, 'state.json.lock')), 'lock released')
  assert.ok(!existsSync(join(root, 'state.json.tmp')), 'atomic rename')
})

test('run-all: clients run concurrently with per-client log prefixes, and a sync-only run overlaps an in-flight fold on the same clone', async () => {
  const bareDir = mkdtempSync(join(tmpdir(), 'lore-repos5-'))
  const workDir = mkdtempSync(join(tmpdir(), 'lore-work5-'))
  for (const name of ['lore-p1', 'lore-p2']) {
    const bare = join(bareDir, `${name}.git`)
    mkdirSync(bare)
    execFileSync('git', ['init', '--bare', '--quiet', '-b', 'main', bare])
    const src = makeContextRepo({}, { project: name, sources: { fake: {} } })
    g(src, 'init', '--quiet', '-b', 'main')
    g(src, 'config', 'user.email', 't@t')
    g(src, 'config', 'user.name', 't')
    g(src, 'add', '-A')
    g(src, 'commit', '--quiet', '-m', 'scaffold')
    g(src, 'push', '--quiet', bare, 'main')
  }
  // Both fetches must be in flight at once for the run to be concurrent.
  let inFlight = 0
  let maxInFlight = 0
  let n = 0
  const registry: Record<string, Connector> = {
    fake: {
      name: 'fake',
      fetch: async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 80))
        inFlight--
        return { docs: [doc(`c-${++n}`)], nextCursor: { n } }
      },
    },
  }
  const { result, out } = await captureConsole(() => runAll({ repos: bareDir, work: workDir, concurrency: 2 }, registry))
  assert.equal(result.ok, true)
  assert.equal(maxInFlight, 2, 'two clients synced at the same time')
  assert.match(out, /\[lore-p1\] fake: 1 new docs/)
  assert.match(out, /\[lore-p2\] fake: 1 new docs/)
  assert.ok(!/\[lore-p\d\] --- run-all summary/.test(out), 'the summary is not attributed to a client')
  assert.equal(typeof console.log, 'function')

  // Simulate the hourly run mid-fold on p1: it holds the extract lock and has
  // an uncommitted derived checkpoint in the clone. A sync-only run must not
  // reset that away, must sync, commit and push, and must leave the fold's
  // half of state.json alone.
  const root = join(workDir, 'lore-p1')
  const foldLock = tryLock(join(workDir, '.locks', 'lore-p1.extract'))!
  mkdirSync(join(root, 'context/derived'), { recursive: true })
  writeFileSync(join(root, 'context/derived/requests.yaml'), '- id: req-0001\n  request: checkpoint\n')
  updateState(root, { extracted: { 'context/streams/fake/#c/2026-09-01.md': 7 } })
  try {
    const again = await captureConsole(() => runAll({ repos: bareDir, work: workDir, concurrency: 1 }, registry))
    assert.equal(again.result.clients['lore-p1'].status, 'synced')
    assert.equal(again.result.clients['lore-p1'].committed, true)
    assert.match(again.result.clients['lore-p1'].note ?? '', /fold in flight/)
    assert.ok(existsSync(join(root, 'context/derived/requests.yaml')), 'the in-flight fold\'s checkpoint survived (no reset)')
    const st = loadState(root)
    assert.deepEqual(st.extracted, { 'context/streams/fake/#c/2026-09-01.md': 7 }, 'fold\'s half of state.json kept')
    assert.deepEqual(st.cursors.fake, { n: 3 }, 'sync\'s half advanced (p1 is synced first in this run, so its doc is the third overall)')
    const check = mkdtempSync(join(tmpdir(), 'lore-check5-'))
    execFileSync('git', ['clone', '--quiet', join(bareDir, 'lore-p1.git'), check])
    assert.equal(g(check, 'log', '-1', '--format=%s'), 'chore(lore): sync lore-p1', 'raw streams pushed without waiting for the fold')

    // And an extracting run arriving while the fold lock is held skips its own fold instead of doubling up.
    const skip = await captureConsole(() => runAll({ repos: bareDir, work: workDir, concurrency: 1, extract: true }, registry))
    assert.equal(skip.result.clients['lore-p1'].status, 'synced')
    assert.match(skip.result.clients['lore-p1'].note ?? '', /fold skipped/)
    assert.match(skip.out, /fold skipped — another run is already folding/)
  } finally {
    foldLock.release()
  }
})
