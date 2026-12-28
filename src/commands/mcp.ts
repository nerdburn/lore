import { readFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { git, NoContextError, readRegistry, resolveContext, type ResolvedContext, type ResolveOptions } from '../context.js'
import { recallData, roadmapAnswer } from '../recall.js'
import { readRoadmap } from '../roadmap.js'
import { liveCoverageCache } from '../request-coverage.js'
import { triageRequest } from '../triage.js'
import { statusView } from '../status.js'
import { grepContext } from '../search.js'
import { refresh } from './refresh.js'
import { remember } from './remember.js'
import { docAdd, docAddFolder } from './doc.js'
import { googleFolderId } from '../gdoc.js'
import { sowAdd } from './sow.js'
import { ClaimHeldError, workClaim, workLabel, workPromote, workRank, workRelease } from './work.js'
import { workAdd, workMove, workSet, projectItemAdd, projectItemMove } from './project.js'
import { addComment } from '../comments.js'
import { workPush } from './work-push.js'
import { sourceAdd, sourceList } from './source.js'
import { KNOWN_SOURCES } from '../config.js'
import { describeClaim, labelKey, liveLabels, readWorkItems, workPrefix, WORK_PRIORITIES, WORK_STATUSES } from '../work.js'
import type { WriteGateOptions } from '../write.js'
import { queryLoad, loadQuerySchema } from '../load/query.js'
import { readLoad, loadFreshness } from '../load/store.js'
import { portfolioLoad, portfolioQuerySchema } from '../load/portfolio.js'
import { portfolioEntries } from './load.js'
import { doneRange, projectDone, renderDone } from '../done.js'
import { dateSchema, timezoneSchema } from '../load/schema.js'

const doneInput = {
  from: dateSchema.optional().describe('First day, YYYY-MM-DD. With `days` and no `to`, the period runs `days` days from here.'),
  to: dateSchema.optional().describe('Day after the last day, YYYY-MM-DD (the period is [from, to)).'),
  days: z.number().int().min(1).max(366).optional().describe('Length in days when `from` or `to` is missing. Default 7; with neither date, the last 7 days including today.'),
  tz: timezoneSchema.optional().describe('IANA timezone the days are counted in. Default: the project Load timezone, otherwise UTC.'),
  limit: z.number().int().min(1).max(20).optional().describe('Most bullets to show. Default 8.'),
}

const PULL_INTERVAL_MS = 60_000

/**
 * Every tool the server registers, and whether it writes to the context repo.
 * `lore mcp --list-tools` prints this table, so anything that provisions an
 * agent (enso-agent-bootstrap's channel routing, the onboarding playbook)
 * derives its allow list from the installed binary instead of a hand copy
 * that drifts. A test asserts the registered tools match this table exactly.
 */
/** The ticket tools `lore_work_batch` runs. Not push (it calls Jira) or the project tools (they call GitHub). */
const BATCHABLE = ['lore_work_add', 'lore_work_promote', 'lore_work_move', 'lore_work_set', 'lore_work_claim', 'lore_work_release', 'lore_work_label', 'lore_work_comment'] as const

export const MCP_TOOLS: readonly { name: string; writes: boolean; summary: string }[] = [
  { name: 'lore_load', writes: false, summary: 'observed activity counts, project roles, source coverage and paginated evidence' },
  { name: 'lore_grep', writes: false, summary: 'regex search across synced memory' },
  { name: 'lore_read', writes: false, summary: 'read a file or line range from the context repo' },
  { name: 'lore_status', writes: false, summary: "what's outstanding, ready to relay: summary, live open work, freshness" },
  { name: 'lore_done', writes: false, summary: 'what was finished in a period, in a few bullets: tickets completed and PRs merged' },
  { name: 'lore_request_triage', writes: false, summary: 'compare an incoming ask to project goals and show work already underway' },
  { name: 'lore_recall', writes: false, summary: 'pins, tracker, derived artifacts, reports, SOWs at once' },
  { name: 'lore_sync_now', writes: false, summary: 'pull, and ask the host to sync (and fold) now' },
  { name: 'lore_source_list', writes: false, summary: 'what is synced: each source, its scope, and its health' },
  { name: 'lore_remember', writes: true, summary: 'pin a fact (explicit user instruction only)' },
  { name: 'lore_sow_add', writes: true, summary: 'attach a statement of work' },
  { name: 'lore_doc_add', writes: true, summary: 'attach a document or link the client sent' },
  { name: 'lore_source_add', writes: true, summary: 'add a source or widen its scope: a repo, channel, folder, page, design file, board, mailbox (explicit only)' },
  { name: 'lore_project_item_add', writes: true, summary: 'add a GitHub Project item linked to a Lore ticket' },
  { name: 'lore_project_item_move', writes: true, summary: 'move a linked GitHub Project item and its Lore ticket' },
  { name: 'lore_work_add', writes: true, summary: 'open a tracker ticket' },
  { name: 'lore_work_promote', writes: true, summary: 'turn a derived request into a ticket' },
  { name: 'lore_work_move', writes: true, summary: 'change a ticket status, with a reason' },
  { name: 'lore_work_set', writes: true, summary: 'priority, assignee, labels, title, evidence, rank' },
  { name: 'lore_work_claim', writes: true, summary: 'take a ticket for a run (one holder at a time), or confirm and update a claim already held' },
  { name: 'lore_work_release', writes: true, summary: 'let go of a claimed ticket, optionally moving it' },
  { name: 'lore_work_label', writes: true, summary: 'add or remove a project label on several tickets at once' },
  { name: 'lore_work_comment', writes: true, summary: 'comment on a work item (shown on the board with the linked issue\'s comments)' },
  { name: 'lore_work_batch', writes: true, summary: 'several ticket writes in one call: add, promote, move, set, claim, release, label, comment' },
  { name: 'lore_work_push', writes: true, summary: 'write ticket state to Jira: transition linked issues, create missing ones, put in-flight or requested tickets in a sprint (explicit only)' },
]

/**
 * Tools that read every registered project, not just this one. Only
 * `lore mcp --portfolio` serves them (the team plugin passes it): they show
 * every client's activity, so the hosted per-context endpoint, which client
 * agents reach, never registers them.
 */
export const PORTFOLIO_TOOLS: readonly { name: string; writes: boolean; summary: string }[] = [
  { name: 'lore_load_all', writes: false, summary: 'activity counts across every registered project, shared evidence counted once' },
]

export interface McpCommandOptions extends ResolveOptions {
  /** Print the tool table as JSON and exit without resolving a context. */
  listTools?: boolean
  /** Also register PORTFOLIO_TOOLS. */
  portfolio?: boolean
}

/**
 * Expose the query surface as MCP tools over stdio, so agents get project
 * memory without knowing it's a git repo. The context is resolved once at
 * startup; reads re-pull at most once a minute.
 */
export async function mcp(cwd: string, opts: McpCommandOptions): Promise<void> {
  if (opts.listTools) {
    // No context needed: provisioning scripts call this on a VM whose lore
    // key may not be registered yet, so it must never touch the network.
    console.log(JSON.stringify(opts.portfolio ? [...MCP_TOOLS, ...PORTFOLIO_TOOLS] : MCP_TOOLS, null, 2))
    return
  }
  let server: McpServer
  try {
    server = createServer(resolveContext(cwd, opts), { cwd, opts })
  } catch (err) {
    // A plugin starts this in whatever folder the agent opened. Exiting
    // there reads as a broken connection; serve the explanation instead.
    if (!(err instanceof NoContextError)) throw err
    // The unlinked server always carries the portfolio tools.
    await createUnlinkedServer(cwd, err.message).connect(new StdioServerTransport())
    return
  }
  if (opts.portfolio) registerPortfolioTools(server, cwd)
  await server.connect(new StdioServerTransport())
}

/**
 * The server for a folder that isn't linked to any project: lore_status says
 * so and lists the registered projects, and lore_load_all still works,
 * since it reads the registry rather than this folder.
 */
export function createUnlinkedServer(cwd: string, reason: string): McpServer {
  const server = new McpServer({ name: 'lore', version: '0.5.5' })
  server.registerTool(
    'lore_status',
    {
      description: 'This folder is not linked to a lore project, so project memory tools are unavailable here. Call this to learn why and which projects exist, then tell the user how to link the folder or where to open the agent instead.',
      inputSchema: {},
    },
    async () => {
      const projects = Object.keys(readRegistry()).sort()
      const lines = [
        `Not linked to a lore project: ${reason}.`,
        'Open the agent in a project repo that has a lore.json, or set LORE_PROJECT / LORE_CONTEXT in the MCP server config.',
        projects.length ? `Registered projects: ${projects.join(', ')}.` : 'No projects are registered on this machine yet.',
      ]
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] }
    },
  )
  registerPortfolioTools(server, cwd)
  return server
}

/** Register PORTFOLIO_TOOLS. Each project's clone is re-pulled at most once a minute. */
export function registerPortfolioTools(server: McpServer, cwd: string): void {
  let lastPull = 0
  server.registerTool(
    'lore_load_all',
    {
      description: 'Activity counts across every registered project, from each project’s prebuilt Load snapshot: one row per project plus unique totals. These are observed activities, never hours or effort. Events retained by several projects (a shared repo or mailbox) count in each project row but once in totals; report `shared` when it explains a total. Report each project’s freshness, sourcesUnavailable and semanticPending, and any error rows. For one project’s roles, actors or evidence, use lore_load on that project.',
      inputSchema: portfolioQuerySchema.innerType().shape,
    },
    async (args) => {
      const pull = Date.now() - lastPull >= PULL_INTERVAL_MS
      if (pull) lastPull = Date.now()
      const result = portfolioLoad(portfolioEntries(cwd, { pull }), args)
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] }
    },
  )
}

/** Options the write tools re-resolve with: the context, plus (hosted) the attested actor. */
export type ServerWriteOptions = ResolveOptions & Pick<WriteGateOptions, 'actor'>

export interface ServerHooks {
  /**
   * Runs every write tool through this, so a server that hosts several
   * sessions on one clone can serialise their commits. Reads are not wrapped.
   */
  serialize?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Register only the read tools (a board viewer connecting over OAuth). */
  readOnly?: boolean
}

/**
 * Build the server for an already-resolved context. Split from `mcp()` so
 * tests can connect it over an in-memory transport against a fixture repo,
 * and so `lore www` can host one per HTTP session. `rememberOpts` are the
 * resolve options the write path re-resolves with, so cache mode still
 * commits + pushes; `opts.actor` (hosted only) is who the writes are
 * attributed to.
 */
export function createServer(ctx: ResolvedContext, rememberOpts: { cwd: string; opts: ServerWriteOptions }, hooks: ServerHooks = {}): McpServer {
  let lastPull = Date.now()
  const freshen = () => {
    if (ctx.mode !== 'cache' || Date.now() - lastPull < PULL_INTERVAL_MS) return
    lastPull = Date.now()
    try {
      git(ctx.root, 'pull', '--ff-only', '--quiet')
    } catch {
      /* offline — serve the cached copy */
    }
  }

  const archived = ctx.config.lifecycle === 'archived'
  const label = archived
    ? `ARCHIVED client (engagement ended ${ctx.config.archived_at?.slice(0, 10) ?? 'unknown'}; this is history, not current state). `
    : ''
  const server = new McpServer({ name: 'lore', version: '0.5.5' }, {
    instructions: 'For new client work requests, call lore_request_triage before promising or starting work. Keep current commitments first. To move a request ahead, establish which work the client or project lead wants to defer and record the decision.',
  })
  const text = (value: unknown) => ({
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  })
  const writes = new Set(MCP_TOOLS.filter((t) => t.writes).map((t) => t.name))
  // The ticket tools lore_work_batch can run, by name, as registered (unserialized: the batch holds the queue).
  type BatchHandler = (input: unknown, extra: unknown) => Promise<{ content: { type: 'text'; text: string }[] }>
  const batchable = new Map<string, { schema: z.ZodTypeAny; run: BatchHandler }>()
  // registerTool with the write hook applied: the name decides, so the table
  // above stays the one place that says which tools write.
  const tool: McpServer['registerTool'] = (name, def, handler) => {
    // Read-only sessions never see the write tools at all.
    if (hooks.readOnly && writes.has(name)) return undefined as unknown as ReturnType<McpServer['registerTool']>
    const wrapped = writes.has(name) && hooks.serialize ? ((...args: Parameters<typeof handler>) => hooks.serialize!(async () => (handler as (...a: unknown[]) => Promise<unknown>)(...args))) : handler
    if ((BATCHABLE as readonly string[]).includes(name)) {
      batchable.set(name, { schema: z.object((def as { inputSchema: z.ZodRawShape }).inputSchema).strict(), run: handler as unknown as BatchHandler })
    }
    return server.registerTool(name, def, wrapped as typeof handler)
  }

  tool(
    'lore_load',
    {
      description: 'Query this project’s prebuilt Load activity counts. These are observed activities, never hours or effort. Report source coverage, semanticCoverage.pending/errors, unknown attribution and undated exclusions. Decisions, customer requests and commitments are inferred events with quoted evidence; distinguish accepted from candidates and source from inferred counts. Role filters default to involvement; use participation=performed for the primary actor. Legacy board mutations are candidates, not exact action counts. ticket.completed counts the first recorded done transition per non-archived item, without repeat credit after reopening. Report completionBySurface to distinguish direct changes, Slack, fold inference and tracker sync; the recording actor is not necessarily the implementer. No extraction or writes occur. Use events=true for paginated evidence. Missing snapshot: ask the host operator to run lore load rebuild.',
      inputSchema: loadQuerySchema.innerType().shape,
    },
    async (args) => {
      freshen()
      const snapshot = readLoad(ctx.root)
      const freshness = loadFreshness(ctx.root, snapshot)
      const result = queryLoad(snapshot, args)
      if (freshness !== 'current') result.warnings.push(`Projection freshness: ${freshness}; rebuild to include newer source data or role mappings.`)
      return text({ ...result, freshness })
    },
  )

  tool(
    'lore_grep',
    {
      description: `${label}Search ${ctx.config.project}'s project memory (synced Slack, email, meetings, attached documents, decisions, pinned facts). Pattern is a regex; falls back to literal. Returns file:line matches — read surrounding context with lore_read.`,
      inputSchema: {
        pattern: z.string().describe('regex or literal to search for'),
        channel: z.string().optional().describe('substring filter on the file path, e.g. a channel name'),
        ignoreCase: z.boolean().optional().default(true),
        limit: z.number().int().min(1).max(500).optional().default(50),
      },
    },
    async ({ pattern, channel, ignoreCase, limit }) => {
      freshen()
      return text(grepContext(ctx.root, pattern, { ignoreCase, path: channel, limit }))
    },
  )

  tool(
    'lore_read',
    {
      description: 'Read a file from project memory by the path lore_grep returned (e.g. "context/streams/slack/#acme/2026-07-01.md").',
      inputSchema: { path: z.string() },
    },
    async ({ path }) => {
      freshen()
      const rel = normalize(path)
      if (rel.startsWith('..') || !rel.startsWith('context')) {
        throw new Error('path must be inside context/')
      }
      return text(readFileSync(join(ctx.root, rel), 'utf8'))
    },
  )

  tool(
    'lore_status',
    {
      description:
        label +
        `The status of ${ctx.config.project}, ready to relay: a short summary written after the last fold, anything the tracker recorded since, and the live outstanding list (open tickets by status, requests not yet ticketed, active roadmap goals), with source freshness. Call this FIRST for "what's outstanding", "where are we", "status update", "what's left" — and relay the status in plain English: lead with a short description of the work, followed by its ticket number in square brackets ("Fix payment retries [COI-14]"). Never answer with ticket numbers or ranges alone. If an older saved summary names only keys, use the work descriptions in the returned page to explain them. Preserve the meaning and freshness; trim or filter only if asked (e.g. "just the blocked ones"). Do not also call lore_recall to rebuild it. Use lore_recall or lore_grep only for detail the page doesn't carry.`,
      inputSchema: {},
    },
    async () => {
      freshen()
      return text(statusView(ctx.root, ctx.config))
    },
  )

  tool(
    'lore_done',
    {
      description: `${label}What this project finished in a period, as a few bullets ready to relay: tickets completed and pull requests merged, condensed, each bullet naming the tickets or PRs it stands on. Use when asked what got done, shipped or delivered this week, last month, or between two dates. Defaults to the last 7 days including today. The header carries the exact counts; the bullets are a summary of the titles, not a full list. Meetings, messages and work still in progress are not included: use lore_status for what is open.`,
      inputSchema: doneInput,
    },
    async ({ limit, ...period }) => {
      freshen()
      const range = doneRange({ ...period, tz: period.tz ?? ctx.config.load?.timezone })
      return text(renderDone(await projectDone(ctx.root, range), range, limit))
    },
  )

  tool('lore_request_triage', {
    description: label + 'Use on incoming client work requests before offering to start, assigning a runner or changing rank. Shows work already underway, the head of the ranked backlog, suggested goal matches and possible coverage by an open ticket. When Jev finds coverage, acknowledge the existing ticket by title and key. Lore links the recorded request automatically on extraction. No confirmation or new ticket is needed. A shortlist with no match is inconclusive. Acknowledge the ask and keep existing commitments first. Only advance an ask ahead of them on an explicit priority decision. When classification needs review, compare the returned outcomes or leave the ask unlinked.',
    inputSchema: { request: z.string().trim().min(1).max(20000).describe('the concrete ask in the client’s words') },
  }, async ({ request }) => {
    freshen()
    return text(await triageRequest(request, readRoadmap(ctx.root), readWorkItems(ctx.root, workPrefix(ctx.config)), { apiKey: process.env.TYPESAFE_API_KEY, liveCache: !archived && !hooks.readOnly ? liveCoverageCache(ctx.root) : undefined }))
  })

  tool(
    'lore_recall',
    {
      description:
        label +
        'Pinned facts, every derived artifact (requests, decisions, roadmap, contradictions), the lore work tracker (work["lore/<PREFIX>"] — the tracker of record for delivery state, each item with who last moved it and why; drift: true where lore and Jira/GitHub disagree), external tracker snapshots (work["github/…"], work["jira/…"] — what the tracker itself says; open items in full, closed/merged as counts, full table via lore_read of the given file), recent weekly reports, and statements of work (sow: human-weeks sold and effective date — authoritative for what was committed; weeks allocated against them are not tracked yet, and calendar time is never a proxy), with source-freshness timestamps — "what do we know" without a search term. Pins win over derived data on conflict; work tables win over derived for delivery state. Filter with category: a pin category or one of requests|decisions|roadmap|contradictions|work|reports|sow. For roadmap, goals, strategy, short/long-term direction, or why work matters, use category roadmap and relay the English roadmap response (roadmap.text in unfiltered recall): outcomes, rationale, time horizons and implications for work priorities. Do not return raw JSON, roadmap IDs, a ticket inventory, or equate Jira epics with goals. Supporting work is described first with ticket keys in brackets. Legacy roadmap entries awaiting review are not established goals. The lore tracker lists its project labels (themes like "onboarding", "stripe integration") with open/closed counts; pass label to get just that theme\'s tickets, open and closed.',
      inputSchema: {
        category: z.string().optional(),
        label: z.string().optional().describe('only work items carrying this label (case-insensitive); implies category "work"'),
      },
    },
    async ({ category, label }) => {
      freshen()
      const recalled = recallData(ctx.root, ctx.config, category ?? (label ? 'work' : undefined), { label })
      return text(category === 'roadmap' ? roadmapAnswer(recalled) : recalled)
    },
  )

  tool(
    'lore_sync_now',
    {
      description:
        'Refresh project memory. Not the first step: answer from lore_recall (which reports lastSync/lastExtract; the host syncs and folds every 15 min) and state the freshness — use this only when the user asks for fresh data, when lastSync is older than ~20 minutes, or when the question is about the last few minutes. Pulls the latest synced data; with trigger=true also asks the lore host to sync right now (Slack, GitHub, Granola, Notion, Jira, Gmail) and waits for it — about a minute. Raw streams (lore_grep/lore_read) are then current; derived artifacts (lore_recall: requests/decisions/roadmap) only update with fold=true (about a minute more), so pass fold=true when the refreshed answer must come from recall, and leave it off when you will read the raw streams yourself. If a host run is already in flight it waits for that one instead of starting another (host: "waited"). Rate-limited to once per 5 minutes unless force. Never run `lore sync` yourself: agents cannot sync, only the host can. Returns before/after freshness plus host/outcome; a failed host run is reported in outcome, not thrown.',
      inputSchema: {
        trigger: z.boolean().optional().default(true).describe('ask the host to sync now (default true); false = just pull what the host already has'),
        fold: z.boolean().optional().default(false).describe('also run the LLM fold so recall (requests/decisions/roadmap) is current, not just the raw streams (default false; costs a fold, ~1–2 min)'),
        force: z.boolean().optional().default(false).describe('re-run even if the host synced (or, with fold, folded) within the last 5 minutes'),
      },
    },
    async ({ trigger, force, fold }) => {
      lastPull = Date.now()
      const r = await refresh(rememberOpts.cwd, { ...rememberOpts.opts, trigger, force, fold })
      return text(r)
    },
  )

  tool(
    'lore_remember',
    {
      description: archived
        ? 'Unavailable: this client is archived and its memory is read-only.'
        : 'Pin a fact to project memory permanently. Use ONLY on explicit user instruction — never to cache your own inferences.',
      inputSchema: {
        fact: z.string(),
        category: z.string().optional().describe('e.g. client, deployment, decisions'),
        source: z.string().optional().describe('optional source link'),
      },
    },
    async ({ fact, category, source }) => {
      // The caller never supplies the actor: it is the OS identity the
      // server runs as, tagged as an MCP write in the audit log.
      const pin = remember(rememberOpts.cwd, fact, { ...rememberOpts.opts, category, source, via: 'mcp' })
      return text(`pinned ${pin.id}: ${fact}`)
    },
  )

  tool(
    'lore_sow_add',
    {
      description: archived
        ? 'Unavailable: this client is archived and its memory is read-only.'
        : 'Attach a statement of work to project memory: the document — a docs.google.com link (url; lore exports it as markdown via the Workspace service account, reading as the client owner) or its text (text) — plus the commitment: human-weeks sold, period start/end, optional signed date, source link, and named scope items. Use ONLY on explicit user instruction, with the numbers the user or the document states — never estimate them. Lines carrying currency amounts are stripped unless keep_commercials. Re-adding the same name updates it (e.g. status: exhausted | superseded | closed).',
      inputSchema: {
        name: z.string().describe('e.g. "Jointly SOW 4"'),
        text: z.string().optional().describe('the SOW document as markdown/plain text (or give url)'),
        url: z.string().optional().describe('docs.google.com link to the SOW (or give text)'),
        weeks: z.number().positive().describe('human-weeks sold'),
        start: z.string().describe('effective date, YYYY-MM-DD'),
        end: z.string().optional().describe('period end, YYYY-MM-DD — only when the SOW states one'),
        signed: z.string().optional().describe('date signed, YYYY-MM-DD'),
        source: z.string().optional().describe('where the document lives (Google Doc URL)'),
        scope: z.array(z.string()).optional().describe('named deliverables, when the SOW lists any'),
        status: z.enum(['active', 'exhausted', 'superseded', 'closed']).optional(),
        keep_commercials: z.boolean().optional(),
      },
    },
    async ({ name, text: body, url, weeks, start, end, signed, source, scope, status, keep_commercials }) => {
      const s = await sowAdd(
        rememberOpts.cwd,
        { name, text: body, file: url, weeks, start, end, signed, source, scope, status, keepCommercials: keep_commercials },
        { ...rememberOpts.opts, via: 'mcp' },
      )
      return text(s)
    },
  )

  tool(
    'lore_doc_add',
    {
      description: archived
        ? 'Unavailable: this client is archived and its memory is read-only.'
        : 'Add a document to project memory as raw material — a spec, brief, deck, handoff package, anything a client sends that is not a statement of work. Give a Google Docs/Drive link (url; lore reads it via the Workspace service account as the client owner — Docs, Slides, Sheets, PDFs, text), a Drive folder link (url; every readable file in it and its subfolders is added, each under its own name and link — the result lists added, unchanged, and skipped files), or the text itself (text, with a title). It lands in the docs stream like a Slack message or an email: grep-able at once, folded by the next extract into requests/decisions/roadmap citing the link. Nothing in it becomes authoritative; for commitments use lore_sow_add. Use on explicit user instruction. Re-adding identical content is a no-op; changed content adds a new version.',
      inputSchema: {
        url: z.string().optional().describe('docs.google.com or drive.google.com file link, or a drive.google.com/drive/folders/… folder link (or give text)'),
        text: z.string().optional().describe('the document as markdown/plain text (or give url)'),
        title: z.string().optional().describe('title — required with text; defaults to the Google Doc name'),
        from: z.string().optional().describe('who sent or authored it (default: the Drive owner)'),
        date: z.string().optional().describe('YYYY-MM-DD the document belongs to (default today)'),
        source: z.string().optional().describe('where it lives, when not the Google link'),
      },
    },
    async ({ url, text: body, title, from, date, source }) => {
      if (url && body === undefined && googleFolderId(url)) {
        return text(await docAddFolder(rememberOpts.cwd, { url, from, date, title, source }, { ...rememberOpts.opts, via: 'mcp' }))
      }
      const d = await docAdd(rememberOpts.cwd, { file: url, text: body, title, from, date, source }, { ...rememberOpts.opts, via: 'mcp' })
      return text(d)
    },
  )

  tool(
    'lore_source_list',
    {
      description:
        label +
        `What ${ctx.config.project}'s memory is synced from: each configured source (slack, github, granola, notion, figma, jira, linear, gmail) with its scope in its own terms (channels, repos, folders, roots, files, projects/boards, teams, mailboxes), whether it is disabled, how the host authenticates, and its last successful sync / last error. Use it to answer "which repos/channels are synced", to check a scope before adding to it, and to explain a source that is failing.`,
      inputSchema: {},
    },
    async () => {
      freshen()
      return text(sourceList(rememberOpts.cwd, { ...rememberOpts.opts, pull: false }))
    },
  )

  tool(
    'lore_source_add',
    {
      description: archived
        ? 'Unavailable: this client is archived and its memory is read-only.'
        : 'Add a source to project memory, or widen one: a GitHub repo, a Slack channel, a Granola folder, a Notion page, a Figma design file, a Jira project/board, a Linear team, or Gmail mailboxes. Use ONLY on explicit instruction from a teammate ("add the mobile repo to lore", "sync #acme-dev too"), with the identifiers exactly as given — never guess a repo name, channel, or folder, and never add a scope you merely saw mentioned. Credentials are never part of this: the config records identifiers only, and the host authenticates through its proxies. The result lists what was added, what was already there, and `next`: the steps only a person can do (invite the bot to the channel, attach the GitHub integration, share the Notion page) — relay those verbatim, because the host cannot read the new scope until they are done. The new scope backfills automatically on the host\'s next sync (or lore_sync_now). Scope is never removed here; that is a human edit.',
      inputSchema: {
        kind: z.enum(KNOWN_SOURCES as [string, ...string[]]).describe('slack | github | granola | notion | figma | jira | linear | gmail'),
        scope: z
          .array(z.string().min(1))
          .describe('in the source\'s own terms: "#channel"; "owner/repo"; a Granola folder title; a Notion page/database URL or id; a Figma file URL or key (not a Slides deck); a Jira project key (ACM) or "board:293"; a Linear team key (PRP — the prefix on its issue ids; widening only when the client has no Linear source yet on a self-hosted install, since each client needs its own key proxy); mailboxes as emails, or "all" for every Workspace mailbox (gmail: an empty list means the team-side contacts\' inboxes)'),
        site: z.string().optional().describe('jira only: https://<site>.atlassian.net, for permalinks'),
      },
    },
    async ({ kind, scope, site }) => {
      const r = await sourceAdd(rememberOpts.cwd, { kind, scope, site }, { ...rememberOpts.opts, via: 'mcp' })
      return text(r)
    },
  )

  const unavailable = 'Unavailable: this client is archived and its memory is read-only.'
  const workVia = { ...rememberOpts.opts, via: 'mcp' as const }
  const LABEL_RULE = ' Labels: reuse a label the project already has (lore_recall shows them with counts); only add a new one when a person asked for it or agreed to it.'
  /** The project's labels before a write, so the reply can say when the write coined a new one. */
  const labelsBefore = (): string[] => {
    try {
      return liveLabels(readWorkItems(ctx.root, workPrefix(ctx.config)))
    } catch {
      return []
    }
  }
  const newLabelNote = (before: string[], wanted: string[] | undefined): string => {
    const known = new Set(before.map(labelKey))
    const coined = [...new Set((wanted ?? []).map((l) => l.trim()).filter((l) => l && !known.has(labelKey(l))))]
    // With no labels yet there is nothing to reuse, so the first ones pass without comment.
    if (!coined.length || !before.length) return ''
    return `\nnote: this created ${coined.length === 1 ? 'a new label' : 'new labels'} (${coined.join(', ')}). The project already uses: ${before.join(', ')}. If one of those fits, switch to it; otherwise check with a person that the new label is wanted.`
  }
  const reasonField = z.string().min(1).describe('why — recorded in the item\'s history with you as the actor; cite what the person said or the evidence')
  const sourcesField = z.array(z.string()).optional().describe('permalinks to the evidence (Slack message, email, PR)')

  tool('lore_project_item_add', {
    description: archived ? unavailable : 'Add a draft to a configured GitHub Project, or add the GitHub issue already linked to link_work. Creates a Lore ticket when link_work is omitted. status is a Lore status; writes are recorded in history.',
    inputSchema: { project: z.string().min(1), title: z.string().min(1), body: z.string().optional(), status: z.enum(WORK_STATUSES as [string, ...string[]]).optional(), link_work: z.string().optional(), reason: z.string().optional() },
  }, async input => text(await projectItemAdd(rememberOpts.cwd, input, workVia)))
  tool('lore_project_item_move', {
    description: archived ? unavailable : 'Move a linked project item and its Lore ticket. item is a Lore work key or a GitHub project item node id; status is a Lore status.',
    inputSchema: { item: z.string().min(1), status: z.enum(WORK_STATUSES as [string, ...string[]]), reason: z.string().optional() },
  }, async input => text(await projectItemMove(rememberOpts.cwd, input, workVia)))

  tool(
    'lore_work_add',
    {
      description: archived
        ? unavailable
        : 'Create a work item in the lore tracker (the tracker of record). Use when a person asks to track/ticket something new; to track an existing derived request use lore_work_promote instead. For incoming asks call lore_request_triage first. New tickets default to unassigned, at the end of the queue. Give a title and a reason; link a Jira/GitHub issue with external ("jira:INPT-9" / "github:owner/repo#42") if one exists.',
      inputSchema: {
        title: z.string().min(1),
        description: z.string().optional().describe('markdown body: what the ticket is, for people reading it'),
        status: z.enum(WORK_STATUSES as [string, ...string[]]).optional().describe('default todo'),
        priority: z.enum(WORK_PRIORITIES as [string, ...string[]]).optional(),
        assignee: z.string().optional(),
        labels: z.array(z.string()).optional().describe(`themes for the ticket.${LABEL_RULE}`),
        sources: sourcesField,
        external: z.string().optional().describe('"jira:<KEY>", "github:<owner>/<repo>#<n>" or "linear:<KEY>"'),
        reason: reasonField,
        project: z.object({ owner: z.string(), number: z.number().int().positive(), column: z.string().optional() }).optional(),
      },
    },
    async ({ title, description, status, priority, assignee, labels, sources, external, reason, project }) => {
      const before = labelsBefore()
      const item = await workAdd(rememberOpts.cwd, { title, description, project, status: status as never, priority: priority as never, assignee, labels, sources, external, reason }, workVia)
      return text(`added ${item.key}: ${item.title} [${item.status}]${newLabelNote(before, labels)}`)
    },
  )

  tool(
    'lore_work_promote',
    {
      description: archived
        ? unavailable
        : 'Promote a derived request (req-0007, from lore_recall category "requests") into a tracked work item, keeping its evidence. Use when a person says to track, ticket, or schedule a request.',
      inputSchema: {
        request_id: z.string().min(1),
        title: z.string().optional().describe('ticket title (default: the request text)'),
        priority: z.enum(WORK_PRIORITIES as [string, ...string[]]).optional(),
        reason: z.string().optional().describe('why now'),
      },
    },
    async ({ request_id, title, priority, reason }) => {
      const item = workPromote(rememberOpts.cwd, request_id, { title, priority: priority as never, reason }, workVia)
      return text(`promoted ${request_id} → ${item.key}: ${item.title}`)
    },
  )

  tool(
    'lore_work_move',
    {
      description: archived
        ? unavailable
        : 'Change a work item\'s status (todo | in_progress | review | blocked | done | archived). Move it when a person asks, or when the evidence in front of you is unambiguous (a merged PR, "shipped", "this is blocked on X") — always with the reason and sources. Never archive on your own initiative.',
      inputSchema: {
        key: z.string().min(1).describe('e.g. CAR-3'),
        status: z.enum(WORK_STATUSES as [string, ...string[]]),
        reason: reasonField,
        sources: sourcesField,
      },
    },
    async ({ key, status, reason, sources }) => {
      const item = await workMove(rememberOpts.cwd, key, status, { reason, sources }, workVia)
      return text(`moved ${item.key} → ${item.status}: ${item.title}`)
    },
  )

  tool(
    'lore_work_claim',
    {
      description: archived
        ? unavailable
        : 'For unattended runs: take a ticket before a run starts work on it, so two agents or two runs never work the same ticket. In client conversations triage incoming asks first. Record a start only when work actually begins. A ticket has one holder: if someone else holds it — or you hold it under a different ref, meaning a run already exists — the claim is refused and tells you who has it; do not start work then. Calling it again with the same holder and ref confirms the claim and updates the stage, so call it on every handoff (build → review → qa). Only pass force when a person tells you to take the ticket over.',
      inputSchema: {
        key: z.string().min(1).describe('e.g. CAR-3'),
        holder: z.string().optional().describe('who holds it, e.g. "enso:athena"; defaults to you'),
        ref: z.string().optional().describe('your own id for this run, e.g. an enso task ref'),
        stage: z.string().optional().describe('where the run is: build, review, qa, deploy…'),
        url: z.string().optional(),
        status: z.enum(WORK_STATUSES as [string, ...string[]]).optional().describe('move the ticket in the same write'),
        force: z.boolean().optional(),
        reason: z.string().optional().describe('required with force'),
      },
    },
    async ({ key, holder, ref, stage, url, status, force, reason }) => {
      try {
        const { item, outcome } = workClaim(rememberOpts.cwd, key, { holder, ref, stage, url, status, force, reason }, workVia)
        return text(`${outcome} ${item.key}: ${describeClaim(item.claim)} (status ${item.status})`)
      } catch (err) {
        if (err instanceof ClaimHeldError) return text(`REFUSED — ${err.message}`)
        throw err
      }
    },
  )

  tool(
    'lore_work_release',
    {
      description: archived
        ? unavailable
        : 'Let go of a ticket you claimed: when the run finishes (pass status done), is cancelled, or hands the ticket back to people. Only the holder can release; force is for a person taking it away from a holder that has gone quiet.',
      inputSchema: {
        key: z.string().min(1),
        holder: z.string().optional().describe('defaults to you'),
        ref: z.string().optional(),
        status: z.enum(WORK_STATUSES as [string, ...string[]]).optional().describe('move the ticket in the same write, e.g. done'),
        force: z.boolean().optional(),
        reason: reasonField,
      },
    },
    async ({ key, holder, ref, status, force, reason }) => {
      try {
        const { item, released } = workRelease(rememberOpts.cwd, key, { holder, ref, status, force, reason }, workVia)
        return text(released ? `released ${item.key} (status ${item.status})` : `${item.key} was not claimed (status ${item.status})`)
      } catch (err) {
        if (err instanceof ClaimHeldError) return text(`REFUSED — ${err.message}`)
        throw err
      }
    },
  )

  tool(
    'lore_work_set',
    {
      description: archived
        ? unavailable
        : 'Change a work item\'s title, description, priority, assignee, labels, evidence links, linked tracker issue, or rank (rank_above = the key it should sit directly above; "top" / "bottom" also accepted). Always with a reason.',
      inputSchema: {
        key: z.string().min(1),
        title: z.string().optional(),
        description: z.string().optional().describe('markdown body; "" clears it'),
        priority: z.enum(WORK_PRIORITIES as [string, ...string[]]).optional(),
        assignee: z.string().optional().describe('"" clears it'),
        labels: z.array(z.string()).optional().describe(`replaces the list.${LABEL_RULE}`),
        sources: sourcesField,
        external: z.string().optional().describe('"jira:<KEY>", "github:<owner>/<repo>#<n>" or "linear:<KEY>"'),
        rank_above: z.string().optional().describe('a key, or "top" / "bottom"'),
        reason: reasonField,
      },
    },
    async ({ key, title, description, priority, assignee, labels, sources, external, rank_above, reason }) => {
      const notes: string[] = []
      if (title !== undefined || description !== undefined || priority !== undefined || assignee !== undefined || labels !== undefined || sources !== undefined || external !== undefined) {
        const before = labelsBefore()
        const item = await workSet(rememberOpts.cwd, key, { title, description, priority: priority as never, assignee, labels, sources, external }, { reason }, workVia)
        const coined = newLabelNote(before, labels)
        if (coined) notes.push(coined.trim())
        notes.push(`updated ${item.key}`)
      }
      if (rank_above !== undefined) {
        const target = rank_above === 'top' ? { top: true } : rank_above === 'bottom' ? { bottom: true } : { above: rank_above }
        const item = workRank(rememberOpts.cwd, key, target, { reason }, workVia)
        notes.push(`ranked ${item.key} ${rank_above === 'top' || rank_above === 'bottom' ? rank_above : `above ${rank_above}`}`)
      }
      if (notes.length === 0) throw new Error('lore_work_set: give at least one field to change')
      return text(notes.join('; '))
    },
  )

  tool(
    'lore_work_label',
    {
      description: archived
        ? unavailable
        : 'Add (or remove) a project-specific label — a theme, epic or workstream such as "onboarding" or "stripe integration" — on several work items in one change. Use when a person asks to label, tag, or group tickets. When they say "these", resolve the keys from the conversation or lore_recall first and name every labeled ticket in your reply; if it is unclear which tickets they mean, ask before labeling. A label the project already uses keeps its spelling. Find a label\'s tickets later with lore_recall { label }.',
      inputSchema: {
        keys: z.array(z.string().min(1)).min(1).describe('ticket keys, e.g. ["CAR-3", "CAR-7"]'),
        add: z.array(z.string().min(1)).optional().describe('labels to add, e.g. ["stripe integration"]'),
        remove: z.array(z.string().min(1)).optional().describe('labels to remove'),
        reason: reasonField,
      },
    },
    async ({ keys, add, remove, reason }) => {
      const before = labelsBefore()
      const r = await workLabel(rememberOpts.cwd, keys, { add, remove }, { reason }, workVia)
      const lines = r.labeled.map((l) => `${l.key}: ${l.title} — labels: ${l.labels.join(', ') || '(none)'}`)
      if (r.unchanged.length) lines.push(`unchanged (already so): ${r.unchanged.join(', ')}`)
      return text((lines.join('\n') || 'nothing changed') + newLabelNote(before, add))
    },
  )

  tool(
    'lore_work_comment',
    {
      description: archived
        ? unavailable
        : 'Add a comment to a work item — what a person would write on the ticket: a question, an update, a decision about it. Shown on the board next to the linked Jira/GitHub/Linear issue\'s own comments, and read by the fold like any conversation. Not posted to the external tracker. Use when a person asks you to note something on a ticket, or to reply on it.',
      inputSchema: {
        key: z.string().min(1).describe('e.g. CAR-3'),
        body: z.string().min(1).describe('markdown'),
      },
    },
    async ({ key, body }) => {
      const c = addComment(rememberOpts.cwd, key, body, workVia)
      return text(`commented on ${key.toUpperCase()} as ${c.author}`)
    },
  )

  tool(
    'lore_work_batch',
    {
      description: archived
        ? unavailable
        : `Run several ticket writes in one call, in order — use it whenever you have more than two ticket changes to make (opening a set of tickets, claiming them, setting fields on several). Each operation is one of ${BATCHABLE.join(', ')} with exactly the input that tool takes, and is recorded exactly as if you had called that tool: its own history entry, reason and audit line. It stops at the first operation that fails or is refused and tells you which ran, so later operations may rely on earlier ones (but a new ticket's key is not known until the batch returns: create tickets in one batch, then act on their keys in the next).`,
      inputSchema: {
        operations: z.array(z.object({
          tool: z.enum(BATCHABLE),
          input: z.record(z.unknown()).describe('the arguments that tool takes'),
        })).min(1).max(50),
      },
    },
    async ({ operations }, extra) => {
      const lines: string[] = []
      for (const [n, op] of operations.entries()) {
        const target = batchable.get(op.tool)!
        let out: string
        let failed = false
        try {
          out = (await target.run(target.schema.parse(op.input), extra)).content.map((c) => c.text).join(' ')
          failed = out.startsWith('REFUSED')
        } catch (err) {
          failed = true
          out = `FAILED — ${err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') : err instanceof Error ? err.message : String(err)}`
        }
        lines.push(`${n + 1}. ${op.tool}: ${out}`)
        if (failed) {
          const left = operations.length - n - 1
          lines.push(`Stopped here: ${n} of ${operations.length} ran before this one${left ? `, ${left} after it did not run` : ''}. Nothing that ran was undone.`)
          break
        }
      }
      return text(lines.join('\n'))
    },
  )

  tool(
    'lore_work_push',
    {
      description: archived
        ? unavailable
        : 'Write lore\'s tracker state to Jira for the given tickets: a ticket linked to a Jira issue whose status disagrees with lore\'s gets the matching workflow transition; an open ticket with no Jira issue gets one created on the client\'s board and linked back. Tickets in progress or blocked in lore that sit in no Jira sprint go into the board\'s active sprint; with sprint, the given tickets go into that sprint. Lore stores no sprints — Jira owns sprint planning. Only when a person asks ("push this to Jira", "create the Jira ticket for JNT-3", "sync Jira"); never on your own initiative. Use dry_run first when the person is unsure what will change. Runs on the lore host; takes a few seconds per ticket.',
      inputSchema: {
        keys: z.array(z.string().min(1)).optional().describe('ticket keys, e.g. ["JNT-3"] — or all: true'),
        all: z.boolean().optional().describe('every ticket that differs from Jira'),
        dry_run: z.boolean().optional().describe('report what would change without changing Jira'),
        sprint: z
          .string()
          .optional()
          .describe('put the given tickets in a Jira sprint: "active" for the current one, or a sprint name — only when a person asks for tickets to go into a sprint. Without it, in-flight tickets that are in no sprint go into the active one.'),
      },
    },
    async ({ keys, all, dry_run, sprint }) => {
      const r = await workPush(rememberOpts.cwd, { keys, all, dryRun: dry_run, sprint }, workVia)
      return text(r)
    },
  )

  return server
}
