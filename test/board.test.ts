import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { after, before, test } from 'node:test'
import { parse } from 'yaml'
import { assigneeResolver, boardRole, principalMatches } from '../src/board/access.js'
import { COVERAGE_FILE, refreshRequestCoverage } from '../src/request-coverage.js'
import { CodeStore, SessionSigner } from '../src/board/auth.js'
import type { MailMessage } from '../src/board/email.js'
import { boardAdd, boardEnable, boardRemove } from '../src/commands/board.js'
import { www } from '../src/commands/www.js'
import { createBlobStore } from '../src/blobs.js'
import { configSchema } from '../src/config.js'
import { writeGlobalConfig } from '../src/context.js'
import { captureConsole, makeContextRepo } from './helpers.js'
import { committedWorkItems } from '../src/work-git.js'

/**
 * The board end to end: a temp LORE_HOME whose remote is a directory of
 * bare repos (the host's layout), `lore www` with the board on, a fake
 * mailer that keeps the codes, and plain fetch as the browser.
 */
const home = mkdtempSync(join(tmpdir(), 'lore-board-'))
const bares = join(home, 'repos')
const webDir = join(home, 'web')
const mail: MailMessage[] = []
let base = ''
/** The board's clock: each sign-in steps it a minute past the per-address throttle. */
let clock = Date.parse('2026-09-23T12:00:00Z')
let host: { close(): Promise<void> }

const TRACKER = `- key: ACM-1
  title: Black Friday landing page
  status: in_progress
  state: open
  priority: P1
  labels: [launch]
  sources: []
  created: 2026-08-04
  updated: 2026-08-20
  history: []
- key: ACM-2
  title: Checkout copy
  status: todo
  state: open
  labels: []
  sources: []
  created: 2026-08-04
  updated: 2026-08-04
  history: []
- key: ACM-3
  title: Old promo
  status: done
  state: closed
  labels: []
  sources: []
  created: 2026-08-01
  updated: 2026-08-02
  history: []
`

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
}

function pushContext(name: string, config: Record<string, unknown>, files: Record<string, string> = {}): string {
  const bare = join(bares, `${name}.git`)
  execFileSync('git', ['init', '--quiet', '--bare', bare])
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  const src = makeContextRepo(files, config)
  execFileSync('git', ['init', '--quiet', '-b', 'main', src])
  git(src, 'add', '-A')
  git(src, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '--quiet', '-m', 'fixture')
  git(src, 'push', '--quiet', bare, 'main')
  return bare
}

const acmeConfig = {
  project: 'acme',
  client: { name: 'Acme', domains: ['acme.com'] },
  sources: {},
  board: { enabled: true, members: ['jane@acme.com'], viewers: ['@viewers.io'] },
}

before(async () => {
  process.env.LORE_HOME = home
  writeGlobalConfig({ remote: bares })
  mkdirSync(bares, { recursive: true })
  mkdirSync(join(webDir, 'assets'), { recursive: true })
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><div id="root"></div>')
  writeFileSync(join(webDir, 'assets', 'app-abc.js'), 'console.log(1)')
  pushContext('lore-acme', acmeConfig, { 'context/work/lore/ACM.yaml': TRACKER })
  pushContext('lore-beta', { project: 'beta', sources: {}, board: { enabled: false, members: ['jane@acme.com'], viewers: [] } })
  const h = www({
    repos: bares,
    port: 0,
    host: '127.0.0.1',
    mcp: false,
    board: { cwd: home, admins: ['boss@inputlogic.ca'], secret: 'test-secret', webDir, now: () => clock, store: createBlobStore({ dir: join(home, 'assets') }), profilesFile: join(home, 'profiles.json'), sendMail: async (m) => void mail.push(m), log: () => {} },
  })
  host = h
  base = `http://127.0.0.1:${await h.ready}`
})

after(async () => {
  await host.close()
  delete process.env.LORE_HOME
  rmSync(home, { recursive: true, force: true })
})

async function api(path: string, init: { method?: string; body?: unknown; cookie?: string; origin?: string } = {}) {
  const res = await fetch(`${base}/api/board${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(init.origin ? { origin: init.origin } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    redirect: 'manual',
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {}, setCookie: res.headers.get('set-cookie') ?? '' }
}

const sessions = new Map<string, string>()
/** A session for this address — fresh sign-in the first time, the same cookie after (the per-address limit is 5 an hour). */
async function session(email: string): Promise<string> {
  if (!sessions.has(email)) {
    clock += 3_600_000 // a new hour: the per-address window has passed
    sessions.set(email, await signIn(email))
  }
  return sessions.get(email)!
}

async function signIn(email: string): Promise<string> {
  clock += 60_000
  const before = mail.length
  assert.equal((await api('/login', { body: { email } })).status, 200)
  const msg = mail.slice(before).find((m) => m.to === email)
  assert.ok(msg, `a code was mailed to ${email}`)
  const code = /\b(\d{6})\b/.exec(msg.subject)![1]
  const res = await api('/verify', { body: { email, code } })
  assert.equal(res.status, 200)
  return res.setCookie.split(';')[0]
}

function headTracker(): Record<string, any>[] {
  return committedWorkItems(join(bares, 'lore-acme.git'), 'ACM')
}

// ---- units ----

test('board: @domain entries match the whole domain only', () => {
  assert.ok(principalMatches('@acme.com', 'jane@acme.com'))
  assert.ok(!principalMatches('@acme.com', 'jane@notacme.com'))
  assert.ok(!principalMatches('@acme.com', 'jane@acme.com.evil.io'))
  assert.ok(principalMatches('Jane@Acme.com', 'jane@acme.com'))
})

test('board: roles — members, viewers, admins; disabled means nobody; archived means read-only', () => {
  const cfg = configSchema.parse(acmeConfig)
  assert.equal(boardRole(cfg, 'jane@acme.com'), 'member')
  assert.equal(boardRole(cfg, 'ann@viewers.io'), 'viewer')
  assert.equal(boardRole(cfg, 'boss@inputlogic.ca', ['boss@inputlogic.ca']), 'member')
  assert.equal(boardRole(cfg, 'rando@else.com'), undefined)
  assert.equal(boardRole({ ...cfg, board: { ...cfg.board!, enabled: false } }, 'boss@inputlogic.ca', ['boss@inputlogic.ca']), undefined)
  assert.equal(boardRole({ ...cfg, lifecycle: 'archived' }, 'jane@acme.com'), 'viewer')
})

test('board: sessions — tampering, expiry and a new epoch all fail', () => {
  const s = new SessionSigner('k', '0')
  const { value } = s.issue('jane@acme.com', 1000)
  assert.equal(s.verify(value, 2000)?.email, 'jane@acme.com')
  const [payload, mac] = value.split('.')
  const forged = Buffer.from(JSON.stringify({ email: 'boss@inputlogic.ca', iat: 1000, exp: 9e15 })).toString('base64url')
  assert.equal(s.verify(`${forged}.${mac}`, 2000), undefined)
  assert.equal(s.verify(`${payload}.${mac}x`, 2000), undefined)
  assert.equal(s.verify(value, 1000 + 91 * 86_400_000), undefined)
  assert.equal(new SessionSigner('k', '1').verify(value, 2000), undefined)
})

test('board: a code works once, and five wrong guesses burn it', () => {
  const codes = new CodeStore('k')
  const code = codes.create('a@b.co', 0)
  assert.equal(codes.check('a@b.co', code, 1), 'ok')
  assert.equal(codes.check('a@b.co', code, 2), 'expired')
  const next = codes.create('a@b.co', 0)
  const wrong = next === '000000' ? '000001' : '000000'
  for (let i = 0; i < 5; i++) assert.equal(codes.check('a@b.co', wrong, 1), 'wrong')
  assert.equal(codes.check('a@b.co', next, 1), 'expired')
  const late = codes.create('a@b.co', 0)
  assert.equal(codes.check('a@b.co', late, 11 * 60_000), 'expired')
})

// ---- over HTTP ----

test('board: an address with no access gets the same answer and no email', async () => {
  const before = mail.length
  const res = await api('/login', { body: { email: 'stranger@nowhere.com' } })
  assert.equal(res.status, 200)
  assert.equal(mail.length, before)
  assert.equal((await api('/login', { body: { email: 'not-an-email' } })).status, 400)
})

test('board: a wrong code is refused; the right one sets a long-lived HttpOnly cookie', async () => {
  clock += 60_000
  await api('/login', { body: { email: 'jane@acme.com' } })
  const code = /\b(\d{6})\b/.exec(mail.at(-1)!.subject)![1]
  assert.equal((await api('/verify', { body: { email: 'jane@acme.com', code: code === '123456' ? '654321' : '123456' } })).status, 401)
  const ok = await api('/verify', { body: { email: 'jane@acme.com', code } })
  assert.equal(ok.status, 200)
  assert.match(ok.setCookie, /lore_board=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000/)
  const me = await api('/me', { cookie: ok.setCookie.split(';')[0] })
  assert.deepEqual(me.body, { email: 'jane@acme.com', admin: false, name: null, avatar: null })
})

test('board: a wrong code reads the same whether or not a code was ever sent', async () => {
  clock += 60_000
  await api('/login', { body: { email: 'jane@acme.com' } })
  const withCode = await api('/verify', { body: { email: 'jane@acme.com', code: '999999' } })
  const noCode = await api('/verify', { body: { email: 'stranger@nowhere.com', code: '999999' } })
  assert.equal(withCode.status, 401)
  assert.deepEqual(withCode.body, noCode.body)
})

test('board: asking for codes too fast is throttled', async () => {
  await signIn('ann@viewers.io')
  assert.equal((await api('/login', { body: { email: 'ann@viewers.io' } })).status, 429)
})

test('board: no session, no data', async () => {
  assert.equal((await api('/projects')).status, 401)
  assert.equal((await api('/p/lore-acme')).status, 401)
})

test('board: projects list only enabled boards the person is on, with their role', async () => {
  const boss = await signIn('boss@inputlogic.ca')
  const res = await api('/projects', { cookie: boss })
  assert.deepEqual(
    res.body.projects.map((p: any) => [p.context, p.role, p.prefix, p.counts.todo]),
    [['lore-acme', 'member', 'ACM', 1]],
  )
  assert.equal((await api('/p/lore-beta', { cookie: boss })).status, 404, 'a disabled board is invisible, even to admins')
})

test('board: a viewer can read the board but not change it', async () => {
  const bob = await signIn('bob@viewers.io')
  const board = await api('/p/lore-acme', { cookie: bob })
  assert.equal(board.status, 200)
  assert.equal(board.body.role, 'viewer')
  assert.deepEqual(board.body.items.map((i: any) => i.key), ['ACM-1', 'ACM-2', 'ACM-3'])
  assert.equal((await api('/p/lore-acme/items/ACM-2/move', { cookie: bob, body: { status: 'done' } })).status, 403)
})

test('board: a member moves, ranks, edits and adds — each change is a web history entry signed with the email, pushed to the host repo', async () => {
  const jane = await signIn('jane@acme.com')
  const moved = await api('/p/lore-acme/items/ACM-2/move', { cookie: jane, body: { status: 'in_progress', above: 'ACM-1' } })
  assert.equal(moved.status, 200, JSON.stringify(moved.body))
  let table = headTracker()
  assert.deepEqual(table.map((i) => i.key), ['ACM-2', 'ACM-1', 'ACM-3'])
  const acm2 = table[0]
  assert.equal(acm2.status, 'in_progress')
  assert.deepEqual(
    acm2.history.map((h: any) => [h.via, h.by, Object.keys(h.change)[0], h.reason]),
    [
      ['web', 'jane@acme.com', 'status', 'moved to in_progress on the board'],
      ['web', 'jane@acme.com', 'rank', 'reordered on the board'],
    ],
  )

  // Dropped at the end of the in_progress column: below ACM-1, i.e. above ACM-3.
  assert.equal((await api('/p/lore-acme/items/ACM-2/rank', { cookie: jane, body: { below: 'ACM-1' } })).status, 200)
  assert.deepEqual(headTracker().map((i) => i.key), ['ACM-1', 'ACM-2', 'ACM-3'])

  const edited = await api('/p/lore-acme/items/ACM-2', { method: 'PATCH', cookie: jane, body: { description: 'Rewrite the **checkout** copy.', priority: 'P2', note: 'agreed on the call' } })
  assert.equal(edited.status, 200, JSON.stringify(edited.body))
  table = headTracker()
  assert.equal(table[1].description, 'Rewrite the **checkout** copy.')
  assert.equal(table[1].history.at(-1).reason, 'agreed on the call')

  const added = await api('/p/lore-acme/items', { cookie: jane, body: { title: 'Gift card banner', labels: ['launch'] } })
  assert.equal(added.status, 201)
  assert.equal(added.body.item.key, 'ACM-4')
  assert.equal(headTracker().at(-1).history[0].by, 'jane@acme.com')

  const audit = git(join(bares, 'lore-acme.git'), 'show', 'HEAD:context/audit.jsonl')
  assert.match(audit, /"via":"web".*"id":"ACM-4"/)
})

test('board: a bad move is a 4xx with the reason, not a crash', async () => {
  const jane = await signIn('jane@acme.com')
  const res = await api('/p/lore-acme/items/ACM-99/move', { cookie: jane, body: { status: 'done' } })
  assert.equal(res.status, 404)
})

test('board: cross-origin writes are refused, and JSON is required', async () => {
  assert.equal((await api('/login', { body: { email: 'jane@acme.com' }, origin: 'https://evil.example' })).status, 403)
  const res = await fetch(`${base}/api/board/login`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"email":"jane@acme.com"}' })
  assert.equal(res.status, 400)
})

test('board: the SPA is served under /board with a fallback to index.html', async () => {
  const deep = await fetch(`${base}/board/p/lore-acme`)
  assert.equal(deep.status, 200)
  assert.match(await deep.text(), /id="root"/)
  const asset = await fetch(`${base}/board/assets/app-abc.js`)
  assert.match(asset.headers.get('cache-control')!, /immutable/)
  const escape = await fetch(`${base}/board/..%2f..%2frepos`)
  assert.match(await escape.text(), /id="root"/)
})

test('board: assets go out precompressed when the browser accepts it', async () => {
  const js = 'console.log("compressed")'.repeat(50)
  writeFileSync(join(webDir, 'assets', 'big-abc.js'), js)
  writeFileSync(join(webDir, 'assets', 'big-abc.js.br'), brotliCompressSync(js))
  writeFileSync(join(webDir, 'assets', 'big-abc.js.gz'), gzipSync(js))
  const url = `${base}/board/assets/big-abc.js`

  const br = await fetch(url, { headers: { 'accept-encoding': 'gzip, deflate, br' } })
  assert.equal(br.headers.get('content-encoding'), 'br')
  assert.equal(br.headers.get('vary'), 'accept-encoding')
  assert.match(br.headers.get('content-type')!, /javascript/)
  assert.equal(await br.text(), js)

  const gz = await fetch(url, { headers: { 'accept-encoding': 'gzip, br;q=0' } })
  assert.equal(gz.headers.get('content-encoding'), 'gzip')
  assert.equal(await gz.text(), js)

  const plain = await fetch(url, { headers: { 'accept-encoding': 'identity' } })
  assert.equal(plain.headers.get('content-encoding'), null)
  assert.equal(plain.headers.get('vary'), 'accept-encoding')
  assert.equal(await plain.text(), js)

  const uncompressed = await fetch(`${base}/board/assets/app-abc.js`, { headers: { 'accept-encoding': 'br' } })
  assert.equal(uncompressed.headers.get('content-encoding'), null, 'no .br on disk: the raw file')
  assert.equal(await uncompressed.text(), 'console.log(1)')
})

test('board: with the board on, the host pages need an admin', async () => {
  const home = await fetch(`${base}/`, { redirect: 'manual' })
  assert.equal(home.status, 302)
  assert.equal(home.headers.get('location'), '/board/')
  assert.equal((await fetch(`${base}/status.json`)).status, 401)
  assert.equal((await fetch(`${base}/healthz`)).status, 200)
  const boss = await signIn('boss@inputlogic.ca')
  assert.equal((await fetch(`${base}/status.json`, { headers: { cookie: boss } })).status, 200)
  const adminHome = await fetch(`${base}/`, { redirect: 'manual', headers: { cookie: boss } })
  assert.equal(adminHome.headers.get('location'), '/board/host', 'admins land on the HeroUI host page')
  const host = await api('/host', { cookie: boss })
  assert.equal(host.status, 200)
  assert.deepEqual(host.body.clients.map((c: any) => c.name), ['lore-acme', 'lore-beta'])
  assert.equal(host.body.playbook, undefined, 'the playbook lives on Help now')
  assert.match((await api('/help', { cookie: boss })).body.playbook, /<h1/)
  assert.equal((await api('/help', { cookie: await session('jane@acme.com') })).body.playbook, null, 'members get the board guide, not the playbook')
  assert.equal((await api('/host', { cookie: await signIn('jane@acme.com') })).status, 403, 'members are not host admins')
})

test('board: `lore board` edits lore.json in the context repo', async () => {
  const opts = { context: 'lore-beta', by: 'shawn' }
  await captureConsole(() => {
    boardEnable(home, true, opts)
    boardAdd(home, ['Priya@Beta.com', '@beta.com'], 'viewer', opts)
    boardAdd(home, ['priya@beta.com'], 'member', opts)
    boardRemove(home, ['@beta.com'], opts)
  })
  const cfg = JSON.parse(git(join(bares, 'lore-beta.git'), 'show', 'HEAD:lore.json'))
  assert.deepEqual(cfg.board, { enabled: true, members: ['jane@acme.com', 'priya@beta.com'], viewers: [] })
  assert.throws(() => boardAdd(home, ['nope'], 'member', opts), /not an email or @domain/)
})

// ---- files and comments ----

async function upload(cookie: string, key: string, name: string, bytes: Buffer, type: string, context = 'lore-acme') {
  const res = await fetch(`${base}/api/board/p/${context}/items/${key}/files`, {
    method: 'POST',
    headers: { cookie, 'content-type': type, 'x-file-name': encodeURIComponent(name) },
    body: bytes,
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

test('board files: a member uploads, the record lands in git, the bytes in the store; anyone on the board can fetch it, with ranges', async () => {
  const jane = await session('jane@acme.com')
  const png = Buffer.from('\x89PNG\r\n\x1a\n fake image bytes '.repeat(50))
  const up = await upload(jane, 'ACM-1', 'hero shot.png', png, 'image/png')
  assert.equal(up.status, 201, JSON.stringify(up.body))
  const sha = up.body.attachment.sha256
  assert.match(sha, /^[a-f0-9]{64}$/)

  const records = parse(git(join(bares, 'lore-acme.git'), 'show', 'HEAD:context/attachments.yaml').replace(/^(#.*\n)+/, ''))
  assert.deepEqual(
    records.map((r: any) => [r.ticket, r.name, r.type, r.size, r.source, r.by]),
    [['ACM-1', 'hero shot.png', 'image/png', png.length, 'board', 'jane@acme.com']],
  )
  assert.equal(headTracker().find((i) => i.key === 'ACM-1')!.history.at(-1).reason, 'attached hero shot.png')
  assert.ok(!git(join(bares, 'lore-acme.git'), 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').some((f) => f.endsWith('.png')), 'no bytes in git')

  // The same file again: recorded once.
  assert.equal((await upload(jane, 'ACM-1', 'again.png', png, 'image/png')).body.attachment.name, 'hero shot.png')

  const bob = await session('bob2@viewers.io')
  const got = await fetch(`${base}/api/board/p/lore-acme/files/${sha}`, { headers: { cookie: bob } })
  assert.equal(got.status, 200)
  assert.equal(got.headers.get('content-type'), 'image/png')
  assert.match(got.headers.get('content-disposition')!, /^inline; filename\*=UTF-8''hero%20shot\.png/)
  assert.match(got.headers.get('content-security-policy')!, /sandbox/)
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png)
  const part = await fetch(`${base}/api/board/p/lore-acme/files/${sha}`, { headers: { cookie: bob, range: 'bytes=0-3' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), `bytes 0-3/${png.length}`)
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), png.subarray(0, 4))

  assert.equal((await upload(bob, 'ACM-1', 'x.png', png, 'image/png')).status, 403, 'viewers cannot upload')
  assert.equal((await fetch(`${base}/api/board/p/lore-acme/files/${sha}`)).status, 401, 'no session, no file')
  assert.equal((await fetch(`${base}/api/board/p/lore-acme/files/${'0'.repeat(64)}`, { headers: { cookie: bob } })).status, 404, 'a hash no record names opens nothing')
})

test('board files: script-capable types download instead of rendering; oversize uploads are refused', async () => {
  const jane = await session('jane@acme.com')
  const svg = await upload(jane, 'ACM-2', 'logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml')
  const res = await fetch(`${base}/api/board/p/lore-acme/files/${svg.body.attachment.sha256}`, { headers: { cookie: jane } })
  assert.match(res.headers.get('content-disposition')!, /^attachment;/)

  const big = await fetch(`${base}/api/board/p/lore-acme/items/ACM-2/files`, {
    method: 'POST',
    headers: { cookie: jane, 'content-type': 'video/mp4', 'x-file-name': 'huge.mp4', 'content-length': String(200 * 1024 * 1024) },
    body: Buffer.alloc(10),
  }).catch((err) => ({ status: 413, err }))
  assert.equal(big.status, 413)
})

test('board comments: a member comments; the thread merges the board comment with the linked Jira issue\'s comments', async () => {
  const jane = await session('jane@acme.com')
  const posted = await api('/p/lore-acme/items/ACM-3/comments', { cookie: jane, body: { body: 'Is the **promo** code still live?' } })
  assert.equal(posted.status, 201, JSON.stringify(posted.body))
  const files = git(join(bares, 'lore-acme.git'), 'ls-tree', '-r', '--name-only', 'HEAD', 'context/streams/board')
  assert.match(files, /^context\/streams\/board\/ACM-3\/\d{4}-\d{2}-\d{2}\.md$/)

  const thread = await api('/p/lore-acme/items/ACM-3/thread', { cookie: jane })
  assert.deepEqual(
    thread.body.comments.map((c: any) => [c.author, c.source, c.body]),
    [['jane@acme.com', 'board', 'Is the **promo** code still live?']],
  )
  assert.deepEqual(thread.body.attachments, [])
  assert.equal((await api('/p/lore-acme/items/ACM-3/comments', { cookie: await session('bob3@viewers.io'), body: { body: 'hi' } })).status, 403)
  assert.equal((await api('/p/lore-acme/items/ACM-3/comments', { cookie: jane, body: { body: '   ' } })).status, 400)
})

test('board assignees: offered from the project, and nothing else is accepted', async () => {
  const jane = await session('jane@acme.com')
  const board = await api('/p/lore-acme', { cookie: jane })
  assert.ok(Array.isArray(board.body.assignees))
  const bad = await api('/p/lore-acme/items/ACM-2', { method: 'PATCH', cookie: jane, body: { assignee: 'Somebody Made Up' } })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /not someone on this project/)
  assert.equal((await api('/p/lore-acme/items', { cookie: jane, body: { title: 'x', assignee: 'Nope' } })).status, 400)
  // Clearing is always allowed.
  const cleared = await api('/p/lore-acme/items/ACM-2', { method: 'PATCH', cookie: jane, body: { assignee: '', priority: 'P3' } })
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  const assigned = await api('/p/lore-acme/items/ACM-2', { method: 'PATCH', cookie: jane, body: { assignee: board.body.assignees[0] } })
  assert.equal(assigned.body.item.assignee, board.body.assignees[0])
  const unassigned = await api('/p/lore-acme/items/ACM-2', { method: 'PATCH', cookie: jane, body: { assignee: '' } })
  assert.equal(unassigned.status, 200, JSON.stringify(unassigned.body))
  assert.equal(unassigned.body.item.assignee, undefined)
})

test('board files: a member removes a file — it leaves the ticket and is no longer served; history says so', async () => {
  const jane = await session('jane@acme.com')
  const bytes = Buffer.from('a file to remove '.repeat(20))
  const up = await upload(jane, 'ACM-2', 'remove-me.txt', bytes, 'text/plain')
  const sha = up.body.attachment.sha256
  assert.equal((await fetch(`${base}/api/board/p/lore-acme/files/${sha}`, { headers: { cookie: jane } })).status, 200)

  assert.equal((await api('/p/lore-acme/items/ACM-2/detach', { cookie: await session('bob4@viewers.io'), body: { sha256: sha } })).status, 403, 'viewers cannot remove')
  const gone = await api('/p/lore-acme/items/ACM-2/detach', { cookie: jane, body: { sha256: sha } })
  assert.equal(gone.status, 200, JSON.stringify(gone.body))
  const thread = await api('/p/lore-acme/items/ACM-2/thread', { cookie: jane })
  assert.ok(!thread.body.attachments.some((a: any) => a.sha256 === sha))
  assert.equal((await fetch(`${base}/api/board/p/lore-acme/files/${sha}`, { headers: { cookie: jane } })).status, 404)
  const item = headTracker().find((i) => i.key === 'ACM-2')!
  assert.deepEqual(item.history.at(-1).change, { detached: ['remove-me.txt', null] })
  assert.equal((await api('/p/lore-acme/items/ACM-2/detach', { cookie: jane, body: { sha256: sha } })).status, 400, 'already removed')

  // Attaching the same file again brings it back.
  const again = await upload(jane, 'ACM-2', 'remove-me.txt', bytes, 'text/plain')
  assert.equal(again.status, 201)
  assert.equal((await fetch(`${base}/api/board/p/lore-acme/files/${sha}`, { headers: { cookie: jane } })).status, 200)
})

test('board profiles: a name and a photo, seen only by people who share a board', async () => {
  const jane = await session('jane@acme.com')
  const named = await api('/profile', { method: 'PATCH', cookie: jane, body: { name: '  Jane   Doe ' } })
  assert.deepEqual(named.body, { name: 'Jane Doe', avatar: null })

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from('fake png body')])
  const up = await fetch(`${base}/api/board/profile/avatar`, { method: 'POST', headers: { cookie: jane, 'content-type': 'image/png' }, body: png })
  assert.equal(up.status, 200)
  const { avatar } = (await up.json()) as { avatar: string }
  assert.match(avatar, /^[a-f0-9]{64}$/)
  const svg = await fetch(`${base}/api/board/profile/avatar`, { method: 'POST', headers: { cookie: jane, 'content-type': 'image/svg+xml' }, body: '<svg/>' })
  assert.equal(svg.status, 415)

  const me = await api('/me', { cookie: jane })
  assert.equal(me.body.name, 'Jane Doe')
  assert.equal(me.body.avatar, avatar)

  // A viewer of the same board sees Jane and her photo; the contacts map names to emails.
  const vic = await session('vic5@viewers.io')
  const people = await api('/people', { cookie: vic })
  assert.deepEqual(people.body.people.find((p: any) => p.email === 'jane@acme.com'), { email: 'jane@acme.com', name: 'Jane Doe', avatar })
  const pic = await fetch(`${base}/api/board/avatars/${avatar}`, { headers: { cookie: vic } })
  assert.equal(pic.status, 200)
  assert.equal(pic.headers.get('content-type'), 'image/png')

  // Host admins see everyone. (Someone on no board can't sign in at all.)
  const boss = await session('boss@inputlogic.ca')
  assert.ok((await api('/people', { cookie: boss })).body.people.some((p: any) => p.email === 'jane@acme.com'), 'admins see everyone')

  await api('/profile/avatar/remove', { cookie: jane, body: {} })
  assert.equal((await fetch(`${base}/api/board/avatars/${avatar}`, { headers: { cookie: vic } })).status, 404, 'a removed photo is not served')
})

test('board assignees: "assign to me" — the signed-in member is offered and accepted as an assignee', async () => {
  const jane = await session('jane@acme.com')
  const board = await api('/p/lore-acme', { cookie: jane })
  assert.ok(board.body.me_assignee, 'the board says who "me" is')
  assert.ok(board.body.assignees.includes(board.body.me_assignee), 'members are assignable')
  const made = await api('/p/lore-acme/items', { cookie: jane, body: { title: 'Mine', assignee: board.body.me_assignee } })
  assert.equal(made.status, 201, JSON.stringify(made.body))
  assert.equal(made.body.item.assignee, board.body.me_assignee)
})


test('board identities: explicit email links, aliases and profile names share one assignee', () => {
  const config = configSchema.parse({ project: 'empty', sources: {} })
  const shared = configSchema.parse({ project: 'known', sources: {}, client: { name: 'Known', contacts: [
    { name: 'Cory Schadt', email: 'cory@inputlogic.ca', aliases: ['CORY@EXAMPLE.COM'], side: 'team' },
  ] } })
  const resolve = assigneeResolver(config, { 'cory@inputlogic.ca': {} }, [shared])
  assert.equal(resolve('cory@inputlogic.ca'), 'Cory Schadt')
  assert.equal(resolve(' Cory@Example.com '), 'Cory Schadt')
  assert.equal(resolve('Cory Schadt'), 'Cory Schadt')
  assert.equal(resolve('cory@unrelated.com'), 'cory@unrelated.com', 'never infer identity from first name')
  const renamed = assigneeResolver(shared, { 'cory@inputlogic.ca': { name: 'Cory' } })
  assert.equal(renamed('Cory'), 'Cory Schadt', 'project contact is the canonical name')
  const profileFallback = assigneeResolver(config, { 'cory@inputlogic.ca': { name: 'Cory' } }, [shared])
  assert.equal(profileFallback('cory@example.com'), profileFallback('cory@inputlogic.ca'))
  const ambiguous = assigneeResolver(config, { 'a@x.com': { name: 'Alex' }, 'b@x.com': { name: 'Alex' } })
  assert.equal(ambiguous('Alex'), 'Alex', 'ambiguous names are left alone')
})

test('board assignees: a photo-only profile reuses a known contact and canonicalizes stale email assignments', async () => {
  const member = 'cory@inputlogic.ca'
  pushContext('lore-identity-directory', { project: 'directory', sources: {}, board: { enabled: true, members: [member], viewers: [] },
    client: { name: 'Known', contacts: [{ name: 'Cory Schadt', email: member, side: 'team' }] } })
  const bare = pushContext('lore-identity-board', { project: 'identity', work: { prefix: 'ID' }, sources: {}, board: { enabled: true, members: [member], viewers: [] } },
    { 'context/work/lore/ID.yaml': TRACKER.replaceAll('ACM-', 'ID-').replace('  title: Black Friday', '  assignee: Cory Schadt\n  title: Black Friday').replace('  title: Checkout', '  assignee: cory@inputlogic.ca\n  title: Checkout') })
  pushContext('lore-identity-private', { project: 'private', sources: {}, board: { enabled: true, members: ['other@x.com'], viewers: [] },
    client: { name: 'Private', contacts: [{ name: 'Private Alias', email: member, side: 'team' }] } })
  const cookie = await session(member)
  const upload = await fetch(`${base}/api/board/profile/avatar`, { method: 'POST', headers: { cookie, 'content-type': 'image/png' }, body: Buffer.from('fake png') })
  assert.equal(upload.status, 200)
  assert.equal((await api('/me', { cookie })).body.name, null)
  const before = await api('/p/lore-identity-board', { cookie })
  assert.equal(before.body.me_assignee, 'Cory Schadt')
  assert.deepEqual(before.body.assignees, ['Cory Schadt'])
  assert.equal(before.body.items.find((i: any) => i.key === 'ID-2').assignee, 'Cory Schadt')
  const patched = await api('/p/lore-identity-board/items/ID-2', { method: 'PATCH', cookie, body: { assignee: member } })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.item.assignee, 'Cory Schadt')
  const stored = parse(git(bare, 'show', 'HEAD:context/work/lore/ID.yaml').replace(/^(#.*\n)+/, ''))
  assert.equal(stored.find((i: any) => i.key === 'ID-2').assignee, 'Cory Schadt')
  const after = await api('/p/lore-identity-board', { cookie })
  assert.deepEqual(after.body.assignees, ['Cory Schadt'])
})

test('board requests: lists what the client asked for with its ticket, and a member turns one into a ticket', async () => {
  const long = 'Add a skip button to the profile step of onboarding so new members who are in a hurry can finish signing up and fill the rest in later from their settings page'
  pushContext(
    'lore-reqs',
    { project: 'reqs', client: { name: 'Reqs', domains: ['acme.com'] }, sources: {}, board: { enabled: true, members: ['jane@acme.com'], viewers: ['@viewers.io'] } },
    {
      'context/work/lore/REQ.yaml': `- key: REQ-1\n  title: Checkout copy\n  status: todo\n  state: open\n  request: req-0001\n  labels: []\n  sources: []\n  created: 2026-08-04\n  updated: 2026-08-04\n  history: []\n- key: REQ-2\n  title: Black Friday landing page\n  status: in_progress\n  state: open\n  labels: []\n  sources: []\n  created: 2026-08-04\n  updated: 2026-08-04\n  history: []\n`,
      'context/derived/roadmap.yaml': '- { id: road-1, kind: goal, item: Increase signup completion, status: planned, timeframe: { period: 2026-Q4, stated_on: 2026-09-01 } }',
      'context/derived/requests.yaml': `# Derived\n- id: req-0001\n  request: New checkout copy\n  requested_by: Priya Patel (client)\n  date: 2026-09-01\n  status: in_progress\n  source: https://slack.com/archives/C1/p1\n- id: req-0002\n  request: ${long}\n  goal_ids: [road-1]\n  requested_by: Priya Patel (client)\n  date: 2026-09-10\n  status: open\n- id: req-0003\n  request: Black Friday landing page\n  date: 2026-09-11\n  status: open\n`,
    },
  )
  const member = await signIn('jane@acme.com')
  const viewer = await signIn('sam@viewers.io')

  const list = await api('/p/lore-reqs/requests', { cookie: viewer })
  assert.equal(list.status, 200)
  assert.deepEqual(
    list.body.requests.map((r: any) => [r.id, r.ticket ?? null, r.similar ?? null]),
    [['req-0001', 'REQ-1', null], ['req-0002', null, null], ['req-0003', null, 'REQ-2']],
    'a request knows its ticket, and one that reads like an open ticket says so',
  )
  assert.equal((await api('/p/lore-reqs/requests', {})).status, 401)
  assert.equal((await api('/p/lore-reqs/requests/req-0002/promote', { cookie: viewer, body: {} })).status, 403)

  const made = await api('/p/lore-reqs/requests/req-0002/promote', { cookie: member, body: {} })
  assert.equal(made.status, 201, JSON.stringify(made.body))
  assert.equal(made.body.item.key, 'REQ-3')
  assert.equal(made.body.item.request, 'req-0002')
  assert.equal(made.body.item.title.length <= 90, true, made.body.item.title)
  assert.match(made.body.item.description, /fill the rest in later from their settings page\n\nAsked by Priya Patel \(client\) on 2026-09-10\.$/)
  assert.equal(made.body.request.ticket, 'REQ-3')
  assert.deepEqual(made.body.request.goals, [{ outcome: 'Increase signup completion', timing: '2026-Q4' }])

  const twice = await api('/p/lore-reqs/requests/req-0002/promote', { cookie: member, body: {} })
  assert.equal(twice.status, 400)
  assert.match(twice.body.error, /already tracked as REQ-3/)
  assert.equal((await api('/p/lore-reqs/requests/req-9999/promote', { cookie: member, body: {} })).status, 400)
})

test('board requests: several at once — make tickets, archive, delete, and put back', async () => {
  const req = (n: number, text: string, status = 'open') => `- id: req-000${n}\n  request: ${text}\n  date: 2026-09-0${n}\n  status: ${status}\n`
  pushContext(
    'lore-bulk',
    { project: 'bulk', client: { name: 'Bulk', domains: ['acme.com'] }, sources: {}, board: { enabled: true, members: ['jane@acme.com'], viewers: ['@viewers.io'] } },
    { 'context/derived/requests.yaml': `# Derived\n${req(1, 'Export members to CSV')}${req(2, 'Dark mode')}${req(3, 'Weekly digest email')}${req(4, 'Referral codes')}${req(5, 'Old idea', 'stale')}` },
  )
  const member = await signIn('jane@acme.com')
  const viewer = await signIn('sam@viewers.io')
  const bulk = (cookie: string, ids: string[], action: string) => api('/p/lore-bulk/requests-bulk', { cookie, body: { ids, action } })
  const state = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.id, r.ticket ?? r.status]))

  assert.equal((await bulk(viewer, ['req-0001'], 'archive')).status, 403)
  assert.equal((await bulk(member, [], 'archive')).status, 400)
  assert.equal((await bulk(member, ['req-0001'], 'explode')).status, 400)
  assert.equal((await bulk(member, ['req-0001', 'req-0099'], 'archive')).status, 400, 'an unknown id changes nothing')

  const tickets = await bulk(member, ['req-0001', 'req-0002'], 'ticket')
  assert.equal(tickets.status, 200, JSON.stringify(tickets.body))
  assert.deepEqual(tickets.body.tickets, ['BUL-1', 'BUL-2'])
  const again = await bulk(member, ['req-0002', 'req-0003'], 'ticket')
  assert.deepEqual([again.body.tickets, again.body.skipped], [['BUL-3'], ['req-0002 is already BUL-2']])

  const archived = await bulk(member, ['req-0004', 'req-0005'], 'archive')
  assert.deepEqual(archived.body.changed, ['req-0004', 'req-0005'])
  assert.deepEqual(state(archived.body.requests), { 'req-0001': 'BUL-1', 'req-0002': 'BUL-2', 'req-0003': 'BUL-3', 'req-0004': 'archived', 'req-0005': 'archived' })

  const deleted = await bulk(member, ['req-0005'], 'delete')
  assert.deepEqual(Object.keys(state(deleted.body.requests)), ['req-0001', 'req-0002', 'req-0003', 'req-0004'], 'a deleted request leaves every list')
  assert.match(git(join(bares, 'lore-bulk.git'), 'show', 'HEAD:context/derived/requests.yaml'), /id: req-0005\n {2}request: Old idea\n {2}date: 2026-09-05\n {2}status: deleted/, 'its record stays, so the id is never reused')

  const back = await bulk(member, ['req-0004', 'req-0005', 'req-0001'], 'restore')
  assert.deepEqual([back.body.changed, back.body.skipped], [['req-0004', 'req-0005'], ['req-0001']])
  assert.equal(state(back.body.requests)['req-0005'], 'open')
})

test('goals page: team edits take ownership, preserve IDs and related requests, and refuse stale or client edits', async () => {
  const config = { ...acmeConfig, client: { ...acmeConfig.client, contacts: [{ name: 'PM', email: 'pm@studio.test', side: 'team' }] },
    board: { ...acmeConfig.board, members: [...acmeConfig.board.members, 'pm@studio.test'] } }
  const bare = pushContext('lore-goals', config, {
    'context/derived/roadmap.yaml': '- {id: road-7, kind: goal, item: Improve checkout, status: planned, work_items: [ACM-1]}\n- {id: road-8, item: Legacy entry, status: planned}',
    'context/derived/requests.yaml': '- {id: req-1, request: Add retry, goal_ids: [road-7], status: open}',
  })
  const route = '/p/lore-goals/goals'
  const pm = await session('pm@studio.test')
  const client = await session('jane@acme.com')
  assert.equal((await api('/p/lore-goals', { cookie: pm })).body.canEditGoals, true)
  assert.equal((await api('/p/lore-goals', { cookie: client })).body.canEditGoals, false)
  const list = await api(route, { cookie: client })
  assert.equal(list.body.canEdit, false)
  assert.equal(list.body.managed, false)
  const original = list.body.goals[0]
  assert.equal(original.requests[0].id, 'req-1')
  const body = { revision: original.revision, item: 'Recover failed checkouts', why: 'Revenue', success: '', priority_reason: '', source: '', priority: 'P1', timing: 'long_term', status: 'in_progress' }
  const edit = (cookie: string, fields: unknown) => api(route + '/road-7', { cookie, method: 'PATCH', body: fields })
  assert.equal((await edit(client, body)).status, 403)
  assert.equal((await edit(pm, body)).status, 200)
  assert.equal((await edit(pm, body)).status, 409)
  assert.equal((await api(route, { cookie: pm, body: { ...body, timing: '2999-Q1', revision: null } })).status, 400)
  const create = await api(route, { cookie: pm, body: { ...body, item: 'Launch subscriptions', revision: null } })
  assert.equal(create.status, 201)
  const saved = await api(route, { cookie: pm })
  assert.equal(saved.body.managed, true)
  assert.equal(saved.body.canEdit, true)
  assert.equal(saved.body.goals.length, 2)
  assert.deepEqual(saved.body.goals[0].work_items, ['ACM-1'])
  assert.equal(saved.body.goals[0].edited_by, 'pm@studio.test')
  assert.match(git(bare, 'show', 'HEAD:context/goals.yaml'), /road-8/)
  assert.match(git(bare, 'show', 'HEAD:context/audit.jsonl'), /"action":"goal"/)
  const requests = await api('/p/lore-goals/requests', { cookie: client })
  assert.equal(requests.body.requests[0].goals[0].outcome, body.item)
})

test('a primed snapshot becomes inaccessible to a signed-in viewer immediately after a config push', async () => {
  const context = 'lore-revoked-viewer'
  const bare = pushContext(context, acmeConfig, { 'context/work/lore/ACM.yaml': TRACKER })
  const cookie = await signIn('revocation@viewers.io')
  const path = '/p/' + context
  assert.equal((await api(path, { cookie })).body.items.length, 3)
  const clone = join(home, 'revoke-access')
  execFileSync('git', ['clone', '--quiet', bare, clone])
  writeFileSync(join(clone, 'lore.json'), JSON.stringify({ ...acmeConfig, board: { ...acmeConfig.board, viewers: [] } }))
  git(clone, 'add', 'lore.json')
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '--quiet', '-m', 'remove viewer')
  git(clone, 'push', '--quiet', 'origin', 'main')
  assert.equal((await api(path, { cookie })).status, 404)
  assert.equal((await api(path + '/requests', { cookie })).status, 404)
  assert.equal((await api('/projects', { cookie })).body.projects.some((p: any) => p.context === context), false)
})

test('automatic Jev links leave intake and remain visible in the original request history', async () => {
  const context = 'lore-covered-work'
  const bare = pushContext(context, acmeConfig, {
    'context/work/lore/ACM.yaml': TRACKER,
    'context/derived/requests.yaml': '- {id: req-1, request: Refresh payment wording, status: open}',
  })
  const clone = join(home, 'covered-work')
  execFileSync('git', ['clone', '--quiet', bare, clone])
  await refreshRequestCoverage(clone, 'ACM', { apiKey: 'fixture', fetch: async (_, init) => {
    const { state } = JSON.parse(String(init?.body))
    return Response.json({ answers: Object.fromEntries(state.tickets.map((t: { title: string }, i: number) =>
      ['ticket_' + i, { noul: t.title === 'Checkout copy' ? 0.98 : 0.01 }])) })
  } })
  git(clone, 'add', COVERAGE_FILE, 'context/work/lore/ACM.yaml', 'context/audit.jsonl')
  git(clone, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '--quiet', '-m', 'save coverage')
  git(clone, 'push', '--quiet', 'origin', 'main')
  const cookie = await signIn('covered@viewers.io')
  const res = await api('/p/' + context + '/requests', { cookie })
  assert.equal(res.status, 200)
  assert.equal(res.body.requests[0].ticket, 'ACM-2')
  const intake = await api('/p/' + context + '/requests?view=intake', { cookie })
  assert.deepEqual(intake.body.requests, [])
})

test('request intake hides handled asks, keeps uncertain matches, and lets members confirm an existing ticket', async () => {
  const context = 'lore-request-intake'
  const slack = 'https://acme.slack.com/archives/C987/p1700000000000000'
  const meeting = 'https://example.com/meeting/123'
  const tracked = parse(TRACKER)
  tracked[0].sources = [slack]
  tracked[1].sources = [meeting]
  tracked[2].request = 'promoted'
  const requests = [
    { id: 'source', request: 'New landing design', source: slack.replace('acme.slack', 'slack') + '?thread_ts=123' },
    { id: 'promoted', request: 'Old promo', status: 'open' },
    { id: 'active', request: 'Work started elsewhere', status: 'in_progress' },
    { id: 'done', request: 'Finished', status: 'done' },
    { id: 'stale', request: 'Obsolete', status: 'stale' },
    { id: 'archived', request: 'Set aside', status: 'archived' },
    { id: 'unlinked', request: 'Checkout copy', source: meeting },
    { id: 'second', request: 'Another request from this meeting', source: meeting },
  ]
  const bare = pushContext(context, acmeConfig, {
    'context/work/lore/ACM.yaml': JSON.stringify(tracked),
    'context/derived/requests.yaml': JSON.stringify(requests),
  })
  const member = await signIn('jane@acme.com')
  const viewer = await signIn('intake@viewers.io')
  const path = '/p/' + context + '/requests'
  const intake = async () => (await api(path + '?view=intake', { cookie: viewer })).body.requests.map((r: { id: string }) => r.id)
  assert.deepEqual(await intake(), ['unlinked', 'second'])
  const stored = () => git(bare, 'show', 'HEAD:context/derived/requests.yaml')
  const original = stored()
  const link = (id: string, cookie: string, key: string) => api(path + '/' + id + '/link', { cookie, body: { key } })
  assert.equal((await link('unlinked', viewer, 'ACM-3')).status, 403)
  assert.equal((await link('unlinked', member, 'NONEXISTENT')).status, 404)
  assert.equal((await link('unlinked', member, 'ACM-3')).status, 200)
  assert.deepEqual(await intake(), ['second'])
  const bulk = await api(path + '-bulk?view=intake', { cookie: member, body: { ids: ['unlinked', 'source'], action: 'ticket' } })
  assert.equal(bulk.status, 200)
  assert.deepEqual(bulk.body.tickets, [])
  assert.deepEqual(bulk.body.requests.map((r: { id: string }) => r.id), ['second'])
  assert.equal((await api(path + '/unlinked/promote', { cookie: member, body: {} })).status, 400)
  assert.equal((await link('second', member, 'ACM-3')).status, 200)
  assert.deepEqual(await intake(), [])
  const history = (await api(path, { cookie: viewer })).body.requests
  assert.equal(history.length, requests.length)
  assert.equal(history.find((r: { id: string }) => r.id === 'unlinked').ticket, 'ACM-3')
  const items = parse(git(bare, 'show', 'HEAD:context/work/lore/ACM.yaml'))
  assert.deepEqual(items.map((i: { key: string }) => i.key), ['ACM-1', 'ACM-2', 'ACM-3'])
  assert.deepEqual(items[2].linked_requests, ['unlinked', 'second'])
  assert.equal(items[2].request, 'promoted')
  assert.equal(items[2].status, 'done')
  assert.equal(stored(), original)
})
