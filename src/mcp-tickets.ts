import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer, ProtocolError } from '@modelcontextprotocol/server'
import { z } from 'zod4'
import type { BareProject } from './board/access.js'
import { BoardSnapshots, readBlockedBlob, trackerBlob } from './board/snapshots.js'
import { BLOCKED_EVENT, type BlockedChange } from './blocked-events.js'
import { doneRange, portfolioDone, renderPortfolio } from './done.js'

const extension = 'io.modelcontextprotocol/events'
const scope = z.object({ context: z.string().min(1).optional() }).strict()
const namedEventRequest = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.enum(['events/poll', 'events/subscribe', 'events/unsubscribe', 'events/stream']),
  params: z.object({ name: z.string() }),
})
const pollParams = z.object({
  name: z.string(), arguments: scope.optional(), cursor: z.string().nullish(),
  maxAgeMs: z.number().int().nonnegative().optional(), maxEvents: z.number().int().positive().optional(),
})

interface Position { base: string | null; page?: { target: string | null; offset: number } }
type Positions = Map<string, Position>

function invalid(message: string) { return new ProtocolError(-32602, message) }
function denied() { return new ProtocolError(-32024, 'Project access changed or the requested project is unavailable.') }

function cursorCodec(secret: string, principal: string, context?: string, projectScope?: string) {
  const mac = (body: string) => createHmac('sha256', secret).update(JSON.stringify(['blocked-v1', principal, projectScope ?? null, context ?? null, body])).digest()
  return {
    encode(positions: Positions) {
      const body = Buffer.from(JSON.stringify([...positions])).toString('base64url')
      return body + '.' + mac(body).toString('base64url')
    },
    decode(cursor: string): Positions {
      const [body, signature, extra] = cursor.split('.')
      const digest = Buffer.from(signature ?? '', 'base64url')
      if (extra !== undefined || digest.length !== 32 || !timingSafeEqual(digest, mac(body))) throw invalid('Invalid cursor for this subscription.')
      return new Map(JSON.parse(Buffer.from(body, 'base64url').toString()))
    },
  }
}

const event = {
  name: BLOCKED_EVENT, description: 'A ticket entered the combination of P1 priority and blocked status.',
  inputSchema: z.toJSONSchema(scope), delivery: ['poll'],
  payloadSchema: z.toJSONSchema(z.object({ context: z.string(), key: z.string(), status: z.literal('blocked'), priority: z.literal('P1') })),
}

const workQuery = z.object({
  context: z.string().optional(), key: z.string().optional(),
  status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done', 'archived', 'all']).default('blocked'),
  priority: z.enum(['P1', 'P2', 'P3']).optional(), includeArchived: z.boolean().default(false),
  offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50),
})

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const doneQuery = z.object({
  from: day.optional().describe('First day, YYYY-MM-DD. With `days` and no `to`, the period runs `days` days from here.'),
  to: day.optional().describe('Day after the last day, YYYY-MM-DD (the period is [from, to)).'),
  days: z.number().int().min(1).max(366).optional().describe('Length in days when `from` or `to` is missing. Default 7; with neither date, the last 7 days including today.'),
  tz: z.string().optional().describe('IANA timezone the days are counted in. Default UTC.'),
  context: z.string().optional().describe('One project (its context name) instead of all of them.'),
  limit: z.number().int().min(1).max(20).optional().describe('Most bullets per project. Default 4, or 8 for one project.'),
}).strict()

export class HostedTickets {
  private snapshots: BoardSnapshots
  private mcp = createMcpHandler(({ era, authInfo }) => {
    const projectScope = authInfo?.extra?.projectScope
    if (!authInfo || (projectScope !== null && typeof projectScope !== 'string')) throw denied()
    return this.server(authInfo.clientId, era === 'modern', projectScope ?? undefined)
  })
  private serve = toNodeHandler(this.mcp)

  constructor(private repos: string, private secret: string, private visibleFor: (principal: string, projectScope?: string) => BareProject[]) {
    this.snapshots = new BoardSnapshots(repos)
  }

  async handle(req: IncomingMessage, res: ServerResponse, principal: string, body: unknown, projectScope?: string) {
    // The SDK validates core method headers. Events adds its own named methods.
    const named = namedEventRequest.safeParse(body)
    if (named.success && req.headers['mcp-protocol-version'] === '2026-07-28') {
      const name = named.data.params.name
      const header = req.headers['mcp-name']
      const encoded = '=?base64?' + Buffer.from(name).toString('base64') + '?='
      if (header !== name && header !== encoded) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: named.data.id,
          error: { code: -32020, message: 'Mcp-Name must match the event name.' } }))
        return
      }
    }
    await this.serve(Object.assign(req, { auth: { token: '', clientId: principal, scopes: [], extra: { projectScope: projectScope ?? null } } }), res, body)
  }

  close() { return this.mcp.close() }

  private server(principal: string, modern: boolean, projectScope?: string) {
    const projects = (context?: string, includeArchived = false) => {
      const all = this.visibleFor(principal, projectScope)
      if (!all.length || (context && !all.some(p => p.context === context))) throw denied()
      return all.filter(p => (!context || p.context === context) && (includeArchived || p.config.lifecycle !== 'archived'))
    }
    const confirm = (before: BareProject[], context?: string, includeArchived = false) => {
      const visible = new Set(projects(context, includeArchived).map(p => p.context))
      if (before.some(p => !visible.has(p.context))) throw denied()
    }

    const server = new McpServer({ name: projectScope ? 'lore-project-events' : 'lore-portfolio', version: '1.0.0' }, modern ? { capabilities: { extensions: { [extension]: {} } } } : {})
    server.registerTool(projectScope ? 'lore_project_work' : 'lore_portfolio_work', {
      description: projectScope ? 'Read tickets in this project. Defaults to blocked tickets. Use status=all and key for a specific ticket.' : 'Read tickets across your projects. Defaults to blocked tickets in active projects. Use status=all with context and key to look up a specific ticket.',
      inputSchema: workQuery, annotations: { readOnlyHint: true },
    }, async q => {
      const visible = projects(q.context, q.includeArchived)
      const tickets = []
      const summaries = []
      let total = 0
      for (const p of visible) {
        const items = await this.snapshots.read(p, 'items')
        const matches = items.filter(i => (q.status === 'all' || i.status === q.status) && (!q.priority || i.priority === q.priority)
          && (!q.key || i.key.toLowerCase() === q.key.toLowerCase()))
        summaries.push({ context: p.context, project: p.config.project, matches: matches.length })
        const page = matches.slice(Math.max(0, q.offset - total), Math.max(0, q.offset + q.limit - total))
        total += matches.length
        for (const i of page) tickets.push({
          context: p.context, key: i.key, title: i.title, status: i.status, priority: i.priority, assignee: i.assignee,
          boardPath: '/board/p/' + p.context + '?item=' + encodeURIComponent(i.key),
          ...(q.key ? { description: i.description, lastChange: i.last, sources: i.sources } : {}),
        })
      }
      confirm(visible, q.context, q.includeArchived)
      const end = q.offset + q.limit
      const result = { projects: summaries, tickets, total, nextOffset: end < total ? end : null }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    })
    if (!projectScope) server.registerTool('lore_portfolio_done', {
      description: 'What was finished across your projects in a period, as a few bullets per project ready to relay: tickets completed and pull requests merged, condensed, each bullet naming the tickets or PRs it stands on. Use when asked what got done, shipped or delivered this week, last month, or between two dates. Defaults to the last 7 days including today, in active projects. Headers carry exact counts; bullets summarise the titles and are not a full list. A pull request in a repository several projects share is reported once, under those projects. Pass context for one project in more detail. Meetings, messages and work in progress are not included.',
      inputSchema: doneQuery, annotations: { readOnlyHint: true },
    }, async q => {
      let range
      try { range = doneRange(q) } catch (err) { return { content: [{ type: 'text', text: (err as Error).message }], isError: true } }
      const visible = projects(q.context)
      const sections = await portfolioDone(visible.map(p => ({ dir: join(this.repos, p.context + '.git'), fallbackName: p.config.client?.name ?? p.config.project })), range)
      confirm(visible, q.context)
      return { content: [{ type: 'text', text: renderPortfolio(sections, range, q.limit ?? (q.context ? 8 : 4)) }] }
    })
    if (modern) {
      for (const [method, mode] of [['events/stream', 'push'], ['events/subscribe', 'webhook'], ['events/unsubscribe', 'webhook']]) {
        server.server.setRequestHandler(method, { params: z.object({ name: z.string() }) }, ({ name }) => {
          if (name !== BLOCKED_EVENT) throw new ProtocolError(-32023, 'Unknown event', { kind: 'event' })
          throw new ProtocolError(-32026, 'This event supports polling.', { feature: 'deliveryMode', value: mode })
        })
      }
      server.server.setRequestHandler('events/list', { params: z.object({}) }, () => ({ resultType: 'complete', events: [event] }))
      server.server.setRequestHandler('events/poll', { params: pollParams }, async params => {
        if (params.name !== BLOCKED_EVENT) throw new ProtocolError(-32023, 'Unknown event', { kind: 'event' })
        const context = params.arguments?.context
        const visible = projects(context)
        const codec = cursorCodec(this.secret, principal, context, projectScope)
        const previous = params.cursor == null ? new Map<string, Position>() : codec.decode(params.cursor)
        const { positions, ...result } = await this.poll(visible, previous, Math.min(params.maxEvents ?? 50, 100), params.maxAgeMs)
        confirm(visible, context)
        return { resultType: 'complete', ...result, cursor: codec.encode(positions), nextPollMs: 30000 }
      })
    }
    return server
  }

  private async poll(projects: BareProject[], previous: Positions, limit: number, maxAgeMs?: number) {
    const positions: Positions = new Map()
    const events = []
    let truncated = false
    let hasMore = false
    const floor = maxAgeMs === undefined ? -Infinity : Date.now() - maxAgeMs
    for (const p of projects) {
      const repo = join(this.repos, p.context + '.git')
      const head = await trackerBlob(repo, p)
      const pos = previous.get(p.context)
      // Start at the live tracker for new subscriptions and newly visible projects.
      positions.set(p.context, { base: head })
      if (!pos || (!pos.page && pos.base === head)) continue
      const target = pos.page ? pos.page.target : head
      // Read the live tracker first. A damaged current tracker must fail the poll
      // without advancing its cursor. A missing historical blob is a replay gap.
      const current = await readBlockedBlob(repo, head, p)
      let before: BlockedChange[], after: BlockedChange[]
      try {
        before = await readBlockedBlob(repo, pos.base, p)
        after = head === target ? current : await readBlockedBlob(repo, target, p)
      } catch {
        truncated = true
        continue
      }
      const known = new Set(before.map(change => change.id))
      const present = new Set(current.map(change => change.id))
      if (before.some(change => !present.has(change.id))) truncated = true
      const additions = after.filter(change => !known.has(change.id))
      let offset = pos.page?.offset ?? 0
      for (; offset < additions.length; offset++) {
        const change = additions[offset]
        if (!present.has(change.id) || Date.parse(change.at) < floor) { truncated = true; continue }
        if (events.length === limit) break
        events.push({
          eventId: createHash('sha256').update(JSON.stringify([p.context, change.id])).digest('hex'),
          name: BLOCKED_EVENT, timestamp: change.at,
          data: { context: p.context, key: change.key, status: 'blocked', priority: 'P1' },
        })
      }
      if (offset < additions.length) {
        positions.set(p.context, { base: pos.base, page: { target, offset } })
        hasMore = true
      } else {
        positions.set(p.context, { base: target })
        if (target !== head) hasMore = true
      }
    }
    return { events, positions, hasMore, truncated }
  }
}
