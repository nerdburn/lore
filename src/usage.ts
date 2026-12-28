import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * One line per model call, so a bill can be traced to the project and the
 * kind of call that ran it up. Token counts and the CLI's own cost figure
 * only — never prompt or reply text.
 */
export interface UsageEntry {
  at: string
  project: string
  kind: string
  backend: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** As reported by `claude -p`; absent on the API backend, which reports tokens only. */
  costUsd?: number
}

const scope = new AsyncLocalStorage<{ project: string }>()

/** Calls made inside `fn` are recorded against `project`. */
export function usageScope<T>(project: string, fn: () => T): T {
  return scope.run({ project }, fn)
}

export const usageDir = (env = process.env) => env.LORE_USAGE_DIR ?? env.LORE_LOAD_METRICS_DIR ?? join(homedir(), '.lore', 'load-metrics')
const usageFile = (env = process.env) => join(usageDir(env), 'llm-usage.jsonl')
const MAX_BYTES = 20 * 1024 * 1024

const count = (raw: Record<string, unknown>, key: string) => (typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : 0)

/** Record a call from the provider's raw usage object. Never throws: accounting must not fail a fold. */
export function recordUsage(kind: string, backend: string, model: string, raw: Record<string, unknown> | undefined, costUsd?: number): UsageEntry | undefined {
  if (!raw) return undefined
  const entry: UsageEntry = {
    at: new Date().toISOString(),
    project: scope.getStore()?.project ?? '-',
    kind, backend, model,
    inputTokens: count(raw, 'input_tokens'),
    outputTokens: count(raw, 'output_tokens'),
    cacheReadTokens: count(raw, 'cache_read_input_tokens'),
    cacheWriteTokens: count(raw, 'cache_creation_input_tokens'),
    ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { costUsd } : {}),
  }
  try {
    const path = usageFile()
    mkdirSync(usageDir(), { recursive: true, mode: 0o700 })
    try { if (statSync(path).size > MAX_BYTES) renameSync(path, `${path}.previous`) } catch { /* first use */ }
    appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 })
  } catch { /* an unwritable directory loses the record, not the run */ }
  return entry
}

/** Everything the model read: fresh input plus what it read from or wrote to the prompt cache. */
export const totalInput = (e: Pick<UsageEntry, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>) => e.inputTokens + e.cacheReadTokens + e.cacheWriteTokens

export function readUsage(sinceIso: string, env = process.env): UsageEntry[] {
  const path = usageFile(env)
  const entries: UsageEntry[] = []
  for (const file of [`${path}.previous`, path]) {
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue
      try {
        const e = JSON.parse(line) as UsageEntry
        if (e.at >= sinceIso) entries.push(e)
      } catch { /* a torn line */ }
    }
  }
  return entries
}

export interface UsageRow { key: string; calls: number; input: number; output: number; costUsd: number }

/** Totals grouped by project (or by kind), largest input first. */
export function summarizeUsage(entries: UsageEntry[], by: 'project' | 'kind' | 'both' = 'project'): UsageRow[] {
  const rows = new Map<string, UsageRow>()
  for (const e of entries) {
    const key = by === 'both' ? `${e.project} ${e.kind}` : e[by]
    const row = rows.get(key) ?? { key, calls: 0, input: 0, output: 0, costUsd: 0 }
    row.calls++
    row.input += totalInput(e)
    row.output += e.outputTokens
    row.costUsd += e.costUsd ?? 0
    rows.set(key, row)
  }
  return [...rows.values()].sort((a, b) => b.input - a.input)
}
