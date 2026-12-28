import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'
import { git, readGlobalConfig, resolveContext, type ResolvedContext, type ResolveOptions } from '../context.js'
import { recallData, type Recalled } from '../recall.js'
import { describeDegraded } from '../health.js'

export interface RefreshResult {
  before: Recalled['synced']
  after: Recalled['synced']
  /**
   * What happened on the host: 'ran' (we started the sync service and waited
   * for it), 'waited' (a run was already in flight — we waited for that one
   * instead of starting another), 'skipped-recent', 'unavailable', 'not-requested'.
   */
  host: 'ran' | 'waited' | 'skipped-recent' | 'unavailable' | 'not-requested'
  /** How the host run ended, when host is 'ran' or 'waited'. A failed run is a result, not an error. */
  outcome?: 'success' | 'failed'
  /** True when the trigger asked for sync + fold (the timer's unit) rather than sync only. */
  fold?: true
  note?: string
}

export interface RefreshDeps {
  /** Run a command on the host over SSH; throws on non-zero exit. */
  ssh: (target: string, command: string, timeoutMs: number) => string | Promise<string>
  /**
   * Run a command here, when this machine IS the host (the remote is a local
   * directory and the sync unit is installed) — how the hosted MCP server
   * triggers a sync. Defaults to a local shell; undefined disables the path.
   */
  local?: (command: string, timeoutMs: number) => string | Promise<string>
  now?: () => number
}

const MIN_INTERVAL_MS = 5 * 60_000
const HOST_TIMEOUT_MS = 45 * 60_000
const STATUS_TIMEOUT_MS = 60_000

/**
 * Which unit a trigger means on the host. Newer hosts have a sync-only unit
 * (`lore-sync-now.service`, seconds) beside the timer's sync+fold unit
 * (`lore-sync.service`, minutes); older hosts only the latter. `--fold` asks
 * for the sync+fold unit outright. Every command resolves `$U` first so a
 * laptop on the new CLI still works against a host that has not been
 * re-provisioned.
 */
export const UNIT_PRELUDE = 'U=$(systemctl cat lore-sync-now.service >/dev/null 2>&1 && echo lore-sync-now.service || echo lore-sync.service)'
export const FOLD_UNIT_PRELUDE = 'U=lore-sync.service'
/** The timer folds a client at most hourly; this file tells the run it starts to fold what is pending now (run-all's foldNowMarker). */
export const FOLD_NOW_CMD = 'mkdir -p "${LORE_HOME:-$HOME/.lore}" && touch "${LORE_HOME:-$HOME/.lore}/fold-now"'
const SHOW_CMD = 'systemctl show -p Result,ExecMainStatus $U'

export interface HostCommands {
  /** Prints the unit's ActiveState; `is-active` exits non-zero for anything but `active`, so swallow that. */
  state: string
  /** Block until the in-flight run finishes (a oneshot is `activating` while ExecStart runs), then report how it ended. */
  wait: string
  /** `systemctl start` on a oneshot blocks until it exits; its exit code is not the signal, the unit's Result is. */
  start: string
}

export function hostCommands(fold: boolean): HostCommands {
  const prelude = fold ? FOLD_UNIT_PRELUDE : UNIT_PRELUDE
  return {
    state: `${prelude}; systemctl is-active $U || true`,
    wait: `${prelude}; while case "$(systemctl is-active $U)" in activating|active|deactivating) true;; *) false;; esac; do sleep 5; done; ${SHOW_CMD}`,
    start: `${prelude}; ${fold ? `${FOLD_NOW_CMD}; ` : ''}sudo systemctl start $U; ${SHOW_CMD}`,
  }
}

/** The sync-only commands, as constants for callers and tests. */
export const { state: STATE_CMD, wait: WAIT_CMD, start: START_CMD } = hostCommands(false)

const IN_FLIGHT = new Set(['activating', 'active', 'deactivating'])

/**
 * "Sync now" for agents and humans who don't sit on the host. Pulls the cache
 * clone so reads see everything the host has committed; with `trigger`, first
 * asks the host to run its sync-only service and waits for it — raw streams
 * land in about a minute; the LLM fold that updates derived artifacts stays
 * on the timer (every 15 min on the exe.dev host), so `lastExtract` may lag
 * `lastSync`. With `fold` it starts the timer's sync+fold unit instead and waits for that (a minute or
 * two for a routine delta). Only possible when the remote is an SSH target
 * the caller can reach — that is how self-hosted lore is wired. A run of
 * that unit already in flight (the timer fired, or another caller
 * triggered) is waited out rather than re-triggered; a sync (or, with fold,
 * a fold) that finished within the last 5 minutes is not re-run unless
 * forced. The run's outcome comes back in the result — only failing to
 * reach the host throws.
 */
export async function refresh(
  cwd: string,
  opts: ResolveOptions & { trigger?: boolean; force?: boolean; fold?: boolean },
  deps: RefreshDeps = { ssh: sshExec, local: localExec },
): Promise<RefreshResult> {
  const ctx = resolveContext(cwd, { ...opts, pull: opts.pull ?? true })
  const before = freshness(ctx)
  let host: RefreshResult['host'] = 'not-requested'
  let outcome: RefreshResult['outcome']
  let note: string | undefined

  if (opts.trigger) {
    const remote = ctx.mode === 'cache' ? readGlobalConfig().remote : undefined
    const target = sshTargetFromRemote(remote)
    // On the host itself the remote is a directory: run the same unit commands here.
    const onHost = !target && remote !== undefined && isAbsolute(remote) && deps.local !== undefined && (await hasSyncUnit(deps.local))
    const run = target ? (cmd: string, t: number) => deps.ssh(target, cmd, t) : onHost ? deps.local! : undefined
    if (!run) {
      host = 'unavailable'
      note = ctx.mode === 'cache' ? 'remote is not an SSH host — the host syncs on its own timer' : 'local context repo — run `lore sync` here'
    } else {
      const fold = opts.fold === true
      const cmd = hostCommands(fold)
      const what = fold ? 'sync + fold' : 'sync'
      const state = (await run(cmd.state, STATUS_TIMEOUT_MS)).trim()
      const now = deps.now?.() ?? Date.now()
      const last = fold ? before.lastExtract : before.lastSync
      const lastMs = last ? new Date(last).getTime() : 0
      if (IN_FLIGHT.has(state)) {
        host = 'waited'
        ;({ outcome, note } = unitOutcome(await run(cmd.wait, HOST_TIMEOUT_MS), `a ${what} was already running; waited for it`))
      } else if (!opts.force && now - lastMs < MIN_INTERVAL_MS) {
        host = 'skipped-recent'
        note = `host ${fold ? 'folded' : 'synced'} ${Math.round((now - lastMs) / 60_000)} min ago; not re-running (force to override)`
      } else {
        host = 'ran'
        ;({ outcome, note } = unitOutcome(await run(cmd.start, HOST_TIMEOUT_MS)))
      }
      if (outcome && ctx.mode === 'cache') git(ctx.root, 'pull', '--ff-only', '--quiet')
    }
  }
  const after = freshness(ctx)
  // A run can succeed with a source still down: the others synced and folded.
  // Say which, or the caller reads a fresh `lastSync` as complete coverage.
  const behind = describeDegraded(after.sources)
  if (behind) note = note ? `${note}; ${behind}` : behind
  return { before, after, host, ...(outcome ? { outcome } : {}), ...(opts.trigger && opts.fold ? { fold: true as const } : {}), ...(note ? { note } : {}) }
}

/** Parse `systemctl show -p Result,ExecMainStatus` into an outcome; `Result=success` is the only success. */
export function unitOutcome(show: string, prefix?: string): { outcome: 'success' | 'failed'; note?: string } {
  const props = new Map<string, string>()
  for (const line of show.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }
  const result = props.get('Result')
  const status = props.get('ExecMainStatus')
  const parts = prefix ? [prefix] : []
  if (result === 'success') return { outcome: 'success', ...(parts.length ? { note: parts.join('; ') } : {}) }
  parts.push(
    result
      ? `host run failed (${result}${status && status !== '0' ? `, exit ${status}` : ''}) — see journalctl -u lore-sync on the host`
      : 'could not read the unit result from the host',
  )
  return { outcome: 'failed', note: parts.join('; ') }
}

function freshness(ctx: ResolvedContext): Recalled['synced'] {
  return recallData(ctx.root, ctx.config, 'nothing').synced
}

/** "user@host:/path" or "ssh://user@host/path" → "user@host"; paths → undefined. */
export function sshTargetFromRemote(remote: string | undefined): string | undefined {
  if (!remote) return undefined
  const m = /^(?:ssh:\/\/)?([^/:@\s]+@[^/:\s]+)[:/]/.exec(remote)
  return m?.[1]
}

/** Is the sync unit installed on this machine? Cached: units do not come and go while a server runs. */
let syncUnitHere: boolean | undefined
async function hasSyncUnit(local: NonNullable<RefreshDeps['local']>): Promise<boolean> {
  if (syncUnitHere === undefined) {
    try {
      await local('systemctl cat lore-sync.service >/dev/null 2>&1', 10_000)
      syncUnitHere = true
    } catch {
      syncUnitHere = false
    }
  }
  return syncUnitHere
}

const execAsync = promisify(execFile)

/**
 * Waiting for the host's sync can take many minutes. These must not block:
 * `lore www` serves the board and every agent's MCP session from one
 * process, and a synchronous wait here froze all of them until the run ended.
 */
async function localExec(command: string, timeoutMs: number): Promise<string> {
  return (await execAsync('bash', ['-c', command], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })).stdout
}

async function sshExec(target: string, command: string, timeoutMs: number): Promise<string> {
  return (await execAsync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', target, command], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })).stdout
}
