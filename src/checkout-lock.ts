import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { waitForLockSync } from 'fs-native-extensions'

// A short-lived CLI command may resolve its checkout several times, including
// during push retries. Keep the same descriptor until the whole action finishes.
let lockDirectory: string | undefined
let held: { root: string; fd: number } | undefined

export function enableCheckoutLocking(home: string): void {
  lockDirectory = join(home, 'checkout-locks')
}

export function holdCheckout(root: string): void {
  if (!lockDirectory) return
  // Cold clones have no .git directory yet. A persistent sibling lock also
  // survives removal of the clone by 'lore archive'.
  const canonical = existsSync(root) ? realpathSync(root) : join(realpathSync(dirname(root)), basename(root))
  if (held?.root === canonical) return
  if (held) throw new Error(`cannot lock ${canonical} while holding ${held.root}`)
  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 })
  const name = createHash('sha256').update(canonical).digest('hex')
  const fd = openSync(join(lockDirectory, name), 'a+', 0o600)
  try {
    waitForLockSync(fd)
    held = { root: canonical, fd }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function releaseCheckout(): void {
  if (!held) return
  // Closing the descriptor (including on process death) releases the kernel
  // lock. Never unlink the file: waiters must keep using the same inode.
  closeSync(held.fd)
  held = undefined
}
