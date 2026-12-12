import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lockCache, withCacheLock } from '../src/cache-lock.js'

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-lock-'))
  execFileSync('git', ['init', '--quiet', root])
  return root
}
const lockDir = (root: string) => join(root, '.git', 'lore-write.lock')

test('cache lock: held while the function runs, re-entrant in one process, gone after', () => {
  const root = repo()
  withCacheLock(root, () => {
    assert.ok(existsSync(lockDir(root)))
    withCacheLock(root, () => assert.ok(existsSync(lockDir(root))))
    assert.ok(existsSync(lockDir(root)), 'the inner release keeps the outer lock')
  })
  assert.ok(!existsSync(lockDir(root)))
})

test('cache lock: a directory that is not a git working copy needs no lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-lock-'))
  assert.equal(withCacheLock(root, () => 7), 7)
})

test('cache lock: a lock left by a dead process is taken over; a live holder is waited for, then reported', () => {
  const root = repo()
  mkdirSync(lockDir(root))
  writeFileSync(join(lockDir(root), 'owner'), JSON.stringify({ pid: 2 ** 22 + 12345 }))
  lockCache(root)()
  assert.ok(!existsSync(lockDir(root)))

  mkdirSync(lockDir(root))
  writeFileSync(join(lockDir(root), 'owner'), JSON.stringify({ pid: process.ppid }))
  process.env.LORE_LOCK_WAIT_MS = '300'
  try {
    assert.throws(() => lockCache(root), /another lore command is still writing/)
  } finally {
    delete process.env.LORE_LOCK_WAIT_MS
  }
})

test('cache lock: commands in separate processes commit to one working copy without colliding', async () => {
  const root = repo()
  const script = join(root, '..', `lock-worker-${process.pid}.mts`)
  writeFileSync(script, `
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { withCacheLock } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'cache-lock.ts'))}
const [root, name] = process.argv.slice(2)
for (let i = 0; i < 5; i++) withCacheLock(root, () => {
  appendFileSync(join(root, 'log.txt'), name + i + '\\n')
  execFileSync('git', ['-C', root, 'add', 'log.txt'])
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', name + i])
})
`)
  const codes = await Promise.all(['a', 'b', 'c', 'd'].map(name => new Promise<number>(done => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, root, name], { stdio: 'ignore' })
    child.on('close', code => done(code ?? 1))
  })))
  assert.deepEqual(codes, [0, 0, 0, 0])
  assert.equal(readFileSync(join(root, 'log.txt'), 'utf8').trim().split('\n').length, 20)
  assert.equal(execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD']).toString().trim(), '20')
})
