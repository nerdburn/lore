import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parse } from 'yaml'
import { makeContextRepo } from './helpers.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })

test('a pending push serializes reads and writes to that checkout, including project aliases', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lore-checkout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seed = makeContextRepo()
  git(seed, 'init', '-q', '-b', 'main')
  git(seed, 'add', '.')
  git(seed, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'seed')
  for (const repo of ['lore-acme', 'lore-other']) git(dir, 'clone', '-q', '--bare', seed, repo + '.git')
  const home = join(dir, 'home')
  mkdirSync(home)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ remote: dir }))
  writeFileSync(join(home, 'registry.json'), JSON.stringify({ web: 'lore-acme', api: 'lore-acme' }))
  const run = (...args: string[]) => exec(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
    cwd: dir, env: { ...process.env, LORE_HOME: home, LORE_CONTEXT: '', LORE_PROJECT: '' }, timeout: 60_000,
  })

  // Hold the first push on the bare remote so the test overlaps the whole
  // transaction deterministically. All checkouts start cold.
  const hook = join(dir, 'lore-acme.git', 'hooks', 'pre-receive')
  writeFileSync(hook, '#!/bin/sh\ntouch receiving\ni=0\nwhile test ! -f proceed; do sleep 0.1; i=$((i+1)); test "$i" -lt 400 || exit 1; done\n')
  chmodSync(hook, 0o755)
  const first = run('remember', 'first', '-p', 'web')
  // Attach rejection handlers immediately, also on test infrastructure failures.
  const entered = async () => {
    for (let i = 0; i < 300; i++) {
      if (existsSync(join(dir, 'lore-acme.git', 'receiving'))) return
      await delay(100)
    }
    throw new Error('first push did not reach the remote')
  }
  await Promise.race([entered(), first.then(() => { throw new Error('first push exited before release') })])
  let sameFinished = false
  const same = Promise.allSettled([
    run('remember', 'second', '-p', 'api'),
    run('remember', 'third', '--context', 'lore-acme'),
    run('work', 'list', '--json', '-p', 'web'),
  ])
  const reader = run('work', 'list', '--no-pull', '-p', 'api').finally(() => { sameFinished = true })
  const results = Promise.allSettled([first, reader])
  try {
    await run('work', 'list', '--context', 'lore-other')
    assert.equal(sameFinished, false, 'same-checkout reader must wait even with --no-pull')
  } finally {
    writeFileSync(join(dir, 'lore-acme.git', 'proceed'), '')
  }
  for (const result of [...await same, ...await results]) {
    if (result.status === 'rejected') throw result.reason
    assert.doesNotMatch(result.value.stderr, /index\.lock|using cached copy/)
  }
  const pins = parse(git(join(dir, 'lore-acme.git'), 'show', 'HEAD:context/facts.yaml')) as { id: string; fact: string }[]
  assert.deepEqual(pins.map(p => p.fact).sort(), ['first', 'second', 'third'])
  assert.equal(new Set(pins.map(p => p.id)).size, 3)
  assert.equal(git(join(home, 'cache', 'lore-acme'), 'status', '--porcelain'), '')
})
