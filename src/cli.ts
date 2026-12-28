#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Command } from 'commander'
import { agentsAllow, agentsList, agentsRevoke } from './commands/agents.js'
import { boardAdd, boardEnable, boardRemove, boardShow } from './commands/board.js'
import { loadAll, loadExtract, loadQuery, loadRebuild } from './commands/load.js'
import { addComment } from './comments.js'
import { archive } from './commands/archive.js'
import { auth } from './commands/auth.js'
import { check } from './commands/check.js'
import { extract } from './commands/extract.js'
import { grep } from './commands/grep.js'
import { init } from './commands/init.js'
import { link } from './commands/link.js'
import { manifest } from './commands/manifest.js'
import { mcp } from './commands/mcp.js'
import { recall } from './commands/recall.js'
import { refresh } from './commands/refresh.js'
import { remember } from './commands/remember.js'
import { runAll } from './commands/run-all.js'
import { readUsage, summarizeUsage, usageDir } from './usage.js'
import { setup } from './commands/setup.js'
import { sync } from './commands/sync.js'
import { www } from './commands/www.js'
import { sowAdd, sowList } from './commands/sow.js'
import { workAdd, workMove, workSet, projectItemAdd, projectItemMove, projectSync } from './commands/project.js'
import { docAdd, docAddFolder, docList } from './commands/doc.js'
import { workLabel, workArchive, workUnarchive, workClaim, workRelease, workRenew, workCompact, ClaimHeldError, DispatchDeferredError, workList, workPromote, workRank, workShow } from './commands/work.js'
import { enableCheckoutLocking, holdCheckout, releaseCheckout } from './checkout-lock.js'
import { loreHome, resolveContext } from './context.js'
import { statusView } from './status.js'
import { printPush, workPush } from './commands/work-push.js'
import { sourceAdd, sourceList } from './commands/source.js'
import { exportGoogleDoc, exportGoogleFolder, googleFolderId } from './gdoc.js'

function splitList(value: unknown): string[] | undefined {
  return value === undefined ? undefined : String(value).split(/[;,]/).map((s) => s.trim()).filter(Boolean)
}

/** Options shared by every command that reads or writes a context repo. */
function contextual(cmd: Command): Command {
  return cmd
    .option('--context <repo>', 'context repo ("owner/repo" or path), overriding lore.json resolution')
    .option('-p, --project <name>', 'resolve the context repo from ~/.lore/registry.json by project name')
    .option('--no-pull', 'skip pulling the cache clone (offline / hot loop)')
}

const program = new Command()
const root = process.cwd()

function loadOptions(cmd: Command): Command {
  return contextual(cmd)
    .option('--from <date>', 'inclusive local date YYYY-MM-DD')
    .option('--to <date>', 'exclusive local date YYYY-MM-DD')
    .option('--tz <timezone>', 'IANA timezone (default: project Load timezone, otherwise UTC)')
    .option('--type <type>', 'activity type, e.g. ticket.completed, pr.created or meeting.held')
    .option('--role <role>', 'customer, account_manager, client_strategist, technical_lead, software_developer, designer')
    .option('--actor-kind <kind>', 'human, agent, service, unknown')
    .option('--actor <id>', 'canonical actor ID')
    .option('--participation <mode>', 'involved (default), performed, attendee, recipient, assignee, or contributor')
    .option('--method <method>', 'source or inferred')
    .option('--status <status>', 'accepted or candidate')
    .option('--undated', 'inspect events with unknown occurrence dates (cannot combine with --from/--to)')
    .option('--group-by <field>', 'type, role, actor-kind, actor, day, week (Monday), month')
    .option('--offset <n>', 'event pagination offset', value => Number(value))
    .option('--limit <n>', 'event page size (1–200)', value => Number(value))
    .option('--json', 'machine-readable result including evidence and coverage')
}

const load = loadOptions(program.command('load').description('evidence-backed activity counts with project roles and coverage'))
load.action(opts => void loadQuery(root, opts))
load.command('all').description('one table across every registered project, from prebuilt counts; shared repos and mailboxes counted once')
  .option('--from <date>', 'inclusive local date YYYY-MM-DD')
  .option('--to <date>', 'exclusive local date YYYY-MM-DD')
  .option('--tz <timezone>', 'IANA timezone (default: each project\'s Load timezone)')
  .option('--type <type>', 'one activity type, e.g. ticket.completed')
  .option('--method <method>', 'source or inferred')
  .option('--status <status>', 'accepted or candidate')
  .option('--no-pull', 'skip pulling each project\'s cache clone')
  .option('--json', 'machine-readable result')
  .action(opts => {
    // `lore load` declares the same flags, so Commander may parse them there.
    const merged = { ...load.opts(), ...opts }
    const scoped = ['project', 'context', 'role', 'actor', 'actorKind'].filter(k => merged[k] !== undefined)
    if (scoped.length) throw new Error(`lore load all: ${scoped.map(k => `--${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`).join(', ')} filter one project's counts; use lore load -p <project>`)
    loadAll(root, merged)
  })
loadOptions(load.command('events').description('drill into the evidence behind activity counts'))
  .action(opts => void loadQuery(root, { ...load.opts(), ...opts, events: true }))
loadOptions(load.command('rebuild').description('build counts from retained local evidence; no LLM or source API calls'))
  .option('--preview', 'analyze without writing to the context repo (also works on archived contexts)')
  .option('--by <who>', 'who requested the rebuild')
  .action(opts => void loadRebuild(root, { ...load.opts(), ...opts }))
loadOptions(load.command('extract').description('extract evidenced decisions, customer requests and human commitments with the configured LLM'))
  .option('--max-batches <n>', 'bounded batches this run (1–100; default: project setting)', value => Number(value))
  .option('--by <who>', 'who requested the extraction')
  .action(async opts => { await loadExtract(root, { ...load.opts(), ...opts }) })

// Load .env from the context repo so tokens don't need exporting per-session.
// Real env vars win over .env values (Node's loadEnvFile semantics).
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'))

program
  .name('lore')
  .description('Git-native project memory for agents. Everything derived, except what you explicitly remember.')
  .version('0.5.17')
  .hook('preAction', (_program, command) => {
    // Servers and the host scheduler manage their own request/run lifetimes.
    if (['mcp', 'www', 'run-all'].includes(command.name())) return
    enableCheckoutLocking(loreHome())
    if (['sync', 'extract', 'init'].includes(command.name()) && command.parent === program) holdCheckout(root)
  })

program
  .command('init')
  .description('scaffold lore.json, context/, and an AGENTS.md pointer')
  .action(() => init(root))

program
  .command('setup')
  .description('wizard: create + scaffold + push a context repo, set the secret, dispatch the first sync, link this repo')
  .argument('[repo]', 'context repo name or "owner/name" (derived from cwd/channels if omitted)')
  .option('--channels <list>', 'comma-separated Slack channels, e.g. "#acme,#acme-dev"')
  .option('--slack-proxy <url>', 'Slack API base for this client when its channels are in a different workspace than the default proxy, e.g. https://slack-acme.int.exe.xyz/api (an exe.dev http-proxy holding that workspace\'s bot token)')
  .option('--github <repos>', 'comma-separated GitHub repos to sync, e.g. "acme/web,acme/mobile"')
  .option('--granola <folders>', 'comma-separated Granola folder titles holding this client\'s meetings, e.g. "Acme"')
  .option('--notion <roots>', 'comma-separated Notion page/database ids or URLs scoping this client\'s docs')
  .option('--jira <scopes>', 'comma-separated Jira project keys and/or board:<id> entries, e.g. "JNT" or "board:293"')
  .option('--jira-site <url>', 'https://<site>.atlassian.net (permalinks; the API too when no proxy)')
  .option('--figma <files>', 'comma-separated Figma file URLs or keys (design files, FigJam boards, Slides decks) — the design as evidence, frame by frame')
  .option('--gmail [mailboxes]', 'sync client email from the team\'s Gmail inboxes: comma-separated teammate addresses, "all" for every Workspace mailbox, or no value for the team-side contacts')
  .option('--client <name>', 'client display name (default: project name)')
  .option('--owner <email>', 'team-side account lead → client.owner (default: saved once in ~/.lore/config.json)')
  .option('--domains <list>', 'comma-separated client email domains, e.g. "acme.com,acme.ca" — scopes Granola meetings and tells extract who the client is')
  .option('--backfill <months>', 'backfill window for the first sync (default 3)')
  .option('--org <org>', 'GitHub org for context repos (asked once and saved to ~/.lore/config.json)')
  .option('-y, --yes', 'no prompts: accept derived defaults (for agents and scripts)')
  .action((repo, opts) => setup(root, repo, opts))

program
  .command('check')
  .description('validate config, connectors, and env key references')
  .action(() => {
    if (!check(root)) process.exitCode = 1
  })

program
  .command('sync')
  .description('pull new docs from all configured sources into context/streams/ (no LLM; new channels backfill automatically)')
  .action(async () => {
    const summary = await sync(root)
    if (!summary.ok) process.exitCode = 1
  })

program
  .command('extract')
  .description('LLM fold: streams → derived artifacts (requests, decisions, roadmap, weekly report)')
  .option('--report', 'generate the weekly report now, regardless of the configured day')
  .option('--review', 'fold once even with no new material: review current artifacts and the tracker under the current rules (opens tickets for committed work)')
  .action((opts) => extract(root, opts))

program
  .command('run-all')
  .description('self-hosted scheduler: sync (+ extract) every context repo under --repos, commit, push (run from a timer on the host)')
  .requiredOption('--repos <dir>', 'directory of bare context repos, <name>.git each')
  .requiredOption('--work <dir>', 'directory for working clones')
  .option('--extract', 'run extract after sync (needs LLM credentials in the environment)')
  .option('--report', 'force the weekly report')
  .option('--fold-interval <minutes>', 'fold each client at most this often; a merged pull request folds at once (default LORE_FOLD_INTERVAL_MIN, else 60; 0 = every run)')
  .option('--concurrency <n>', 'clients to run at once (default 3)', '3')
  .action(async (opts) => {
    const summary = await runAll({ ...opts, concurrency: Number(opts.concurrency), ...(opts.foldInterval !== undefined ? { foldInterval: Number(opts.foldInterval) } : {}) })
    if (!summary.ok) process.exitCode = 1
  })

program
  .command('usage')
  .description('model tokens used by this machine\'s folds, summaries and reports, by project (from the usage log)')
  .option('--days <n>', 'how far back to total', '30')
  .option('--by <field>', 'group by project, kind, or both', 'project')
  .action((opts) => {
    const days = Number(opts.days) > 0 ? Number(opts.days) : 30
    const by = opts.by === 'kind' || opts.by === 'both' ? opts.by : 'project'
    const entries = readUsage(new Date(Date.now() - days * 86_400_000).toISOString())
    if (entries.length === 0) return console.log(`no model calls recorded in the last ${days} days (${usageDir()})`)
    const rows = summarizeUsage(entries, by)
    const n = (value: number) => value.toLocaleString().padStart(15)
    console.log(`${by.padEnd(44)}${'calls'.padStart(8)}${'tokens in'.padStart(15)}${'tokens out'.padStart(15)}${'cost (cli)'.padStart(12)}`)
    for (const r of rows) console.log(`${r.key.padEnd(44)}${String(r.calls).padStart(8)}${n(r.input)}${n(r.output)}${`$${r.costUsd.toFixed(2)}`.padStart(12)}`)
    const total = rows.reduce((t, r) => ({ calls: t.calls + r.calls, input: t.input + r.input, output: t.output + r.output, costUsd: t.costUsd + r.costUsd }), { calls: 0, input: 0, output: 0, costUsd: 0 })
    console.log(`${'total'.padEnd(44)}${String(total.calls).padStart(8)}${n(total.input)}${n(total.output)}${`$${total.costUsd.toFixed(2)}`.padStart(12)}`)
  })

program
  .command('auth')
  .description('authorise a source that needs OAuth (granola): device-code flow, tokens saved to a file the connector refreshes')
  .argument('<source>', 'granola')
  .option('--file <path>', 'token file (default ~/.lore/granola-auth.json)')
  .action((source, opts) => auth(source, opts))

program
  .command('www')
  .description('serve the onboarding playbook + live client status for a self-hosted lore host, and the hosted MCP endpoint (/mcp/<context>)')
  .requiredOption('--repos <dir>', 'directory of bare context repos')
  .option('--port <n>', 'port (default 8000)', '8000')
  .option('--host <addr>', 'bind address (default 0.0.0.0)')
  .option('--agents <file>', 'who may open which context over MCP (default ~/.lore/agents.json; see `lore agents`)')
  .option('--no-mcp', 'serve the page only, no MCP endpoint')
  .option('--board', 'serve the web board at /board (default: LORE_BOARD=1 in the environment)')
  .action((opts) => {
    www({ repos: opts.repos, port: Number(opts.port), host: opts.host, agents: opts.agents, mcp: opts.mcp, board: opts.board })
  })

const board = program
  .command('board')
  .description('the web board (list + kanban over the work tracker, `lore www` with LORE_BOARD=1): turn it on per project, and say who may sign in')
contextual(board.command('enable').description('turn the board on for this project').option('--by <who>', 'who is changing it')).action((o) => void boardEnable(root, true, o))
contextual(board.command('disable').description('turn the board off (no web view for anyone, admins included)').option('--by <who>', 'who is changing it')).action((o) => void boardEnable(root, false, o))
contextual(
  board
    .command('add')
    .description('let people sign in: emails, or @domain for everyone at a domain; members may edit, viewers only look')
    .argument('<entries...>', 'jane@acme.com, @acme.com')
    .option('--viewer', 'read-only (default: member)')
    .option('--by <who>', 'who is changing it'),
).action((entries: string[], o) => void boardAdd(root, entries, o.viewer ? 'viewer' : 'member', o))
contextual(board.command('remove').description('take people off the board (their sessions stop working at once)').argument('<entries...>').option('--by <who>', 'who is changing it')).action(
  (entries: string[], o) => void boardRemove(root, entries, o),
)
contextual(board.command('show').description('is the board on, and who may sign in').option('--json', 'machine-readable output')).action((o) => void boardShow(root, o))

const agents = program
  .command('agents')
  .description('hosted MCP access: which agent VMs may open which context repos (edits ~/.lore/agents.json on the host)')
agents
  .command('allow')
  .description('let an agent VM open a context over the hosted MCP endpoint ("*" for every context)')
  .argument('<vm>', 'the calling VM name, as X-Exedev-Source-Vm reports it (e.g. accord-agent)')
  .argument('<context...>', 'context repo names, e.g. lore-acme')
  .option('--as <actor>', 'attribute its writes to this name instead of the VM name')
  .option('--file <path>', 'agents file (default ~/.lore/agents.json)')
  .action((vm, contexts, opts) => {
    const g = agentsAllow(vm, contexts, { as: opts.as, file: opts.file })
    console.log(`${vm}: ${g.contexts === '*' ? 'every context' : g.contexts.join(', ')}${g.actor ? ` (as ${g.actor})` : ''}`)
  })
agents
  .command('revoke')
  .description('remove contexts from an agent VM (no context: remove the agent)')
  .argument('<vm>')
  .argument('[context...]')
  .option('--file <path>', 'agents file (default ~/.lore/agents.json)')
  .action((vm, contexts, opts) => {
    const g = agentsRevoke(vm, contexts ?? [], { file: opts.file })
    console.log(g ? `${vm}: ${g.contexts === '*' ? 'every context' : g.contexts.join(', ')}` : `${vm}: removed`)
  })
agents
  .command('list')
  .description('show every agent VM and the contexts it may open')
  .option('--json')
  .option('--file <path>', 'agents file (default ~/.lore/agents.json)')
  .action((opts) => agentsList({ json: opts.json, file: opts.file }))

program
  .command('manifest')
  .description('print a bundled app manifest for a source (e.g. `lore manifest slack | pbcopy`)')
  .argument('<source>', 'source to print the manifest for')
  .action((source) => manifest(source))

contextual(
  program
    .command('remember')
    .description('pin a fact — the only explicit write path (pushes immediately in pointer mode)')
    .argument('<fact>', 'the fact to store')
    .option('-c, --category <category>', 'e.g. client, deployment, decisions')
    .option('--by <who>', 'who authorized this (defaults to OS username)')
    .option('--source <url>', 'optional source link'),
).action((fact, opts) => {
  remember(root, fact, opts)
})

const sow = program.command('sow').description('statements of work — the commitments layer: human-weeks sold over a period (human-attached, never LLM-written)')
contextual(
  sow
    .command('add')
    .description('attach an SOW: the document (Markdown/text/PDF; Google Docs: File → Download → Markdown) plus its budget and period; commits and pushes')
    .argument('<file>', 'path to the SOW as .md, .txt, or .pdf — or a docs.google.com link (read via the Workspace service account)')
    .requiredOption('--name <name>', 'e.g. "Jointly SOW 4" (becomes the file slug)')
    .requiredOption('--weeks <n>', 'human-weeks sold', Number)
    .requiredOption('--start <date>', 'effective date, YYYY-MM-DD')
    .option('--end <date>', 'period end, YYYY-MM-DD — only when the SOW states one')
    .option('--signed <date>', 'date signed, YYYY-MM-DD')
    .option('--source <url>', 'where the document lives (Google Doc link)')
    .option('--scope <items>', 'named deliverables, comma- or semicolon-separated, when the SOW lists any')
    .option('--status <s>', 'active | exhausted | superseded | closed (default active)')
    .option('--as <email>', 'for a Google Doc link: the teammate the service account reads it as (default client.owner)')
    .option('--by <who>', 'who is attaching this (defaults to OS username)')
    .option('--keep-commercials', 'keep lines with currency amounts (default: strip them — the repo is readable by every agent)'),
).action(async (file: string, o) => {
  await sowAdd(
    root,
    {
      file,
      name: o.name,
      weeks: o.weeks,
      start: o.start,
      end: o.end,
      signed: o.signed,
      source: o.source,
      scope: o.scope ? String(o.scope).split(/[;,]/) : undefined,
      status: o.status,
      as: o.as,
      keepCommercials: o.keepCommercials,
    },
    o,
  )
})
program
  .command('gdoc')
  .description('Google Docs helpers (need the Workspace service account key on this machine)')
  .command('export')
  .description('export a Google Doc as Markdown via the service account, acting as a teammate — or, for a Drive folder link, every readable file under it')
  .argument('<url>', 'docs.google.com / drive.google.com file link, or a drive.google.com/drive/folders/… link')
  .requiredOption('--as <email>', 'the Workspace user to read as')
  .option('--json', 'emit {id, name, url, markdown} (a folder: {id, name, url, docs, skipped}) instead of the markdown')
  .action(async (url: string, o) => {
    if (googleFolderId(url)) {
      const folder = await exportGoogleFolder(url, o.as)
      if (o.json) console.log(JSON.stringify(folder))
      else {
        for (const d of folder.docs) console.log(`<!-- ${d.path} — ${d.url} -->\n\n${d.markdown}\n`)
        for (const sk of folder.skipped) console.error(`skipped ${sk}`)
      }
      return
    }
    const doc = await exportGoogleDoc(url, o.as)
    console.log(o.json ? JSON.stringify(doc) : doc.markdown)
  })
contextual(sow.command('list').description('list attached SOWs').option('--json', 'machine-readable output')).action((o) => void sowList(root, o))

const doc = program.command('doc').description('documents as a stream — specs, briefs, decks, handoff packages: raw material folded like Slack or email, never authoritative')
contextual(
  doc
    .command('add')
    .description('add a document to the `docs` stream: a Google Docs/Drive link (Doc, Slides, Sheet, uploaded Word/PowerPoint/Excel, PDF, text — read via the Workspace service account), a Drive folder link (every readable file in it, subfolders included), or a local .md/.txt/.csv/.pdf/.docx/.pptx/.xlsx; commits and pushes')
    .argument('<file>', 'path to a .md, .txt, .csv, .pdf, .docx, .pptx, or .xlsx — or a docs.google.com / drive.google.com file or folder link')
    .option('--title <title>', 'document title (default: the Google Doc name or the file name); becomes the stream channel')
    .option('--from <who>', 'who sent or authored it (default: the Drive owner, else you)')
    .option('--date <date>', 'YYYY-MM-DD the document belongs to (default today)')
    .option('--source <url>', 'where the document lives (default: the Google link) — the permalink derived items cite')
    .option('--as <email>', 'for a Google link: the teammate the service account reads it as (default client.owner)')
    .option('--by <who>', 'who is adding this (defaults to OS username)'),
).action(async (file: string, o) => {
  if (googleFolderId(file)) await docAddFolder(root, { url: file, from: o.from, date: o.date, as: o.as, title: o.title, source: o.source }, o)
  else await docAdd(root, { file, title: o.title, from: o.from, date: o.date, source: o.source, as: o.as }, o)
})
contextual(doc.command('list').description('list documents in the `docs` stream').option('--json', 'machine-readable output')).action((o) => void docList(root, o))


const project = program.command('project').description('GitHub Projects linked to Lore work')
const projectItem = project.command('item')
contextual(projectItem.command('add').argument('<project>', 'owner/number').argument('<title>')
  .option('--body <markdown>').option('--status <status>').option('--link-work <key>').option('--reason <why>').option('--by <who>'))
  .action(async (project, title, o) => console.log(JSON.stringify(await projectItemAdd(root, { project, title, body: o.body, status: o.status, link_work: o.linkWork, reason: o.reason }, o))))
contextual(projectItem.command('move').argument('<item>', 'work key or project item node id').argument('<status>')
  .option('--reason <why>').option('--by <who>'))
  .action(async (item, status, o) => console.log(JSON.stringify(await projectItemMove(root, { item, status, reason: o.reason }, o))))
contextual(project.command('sync').argument('<project>', 'owner/number').option('--by <who>'))
  .action(async (project, o) => { await projectSync(root, project, o); console.log(`synced ${project}`) })

const work = program.command('work').description('the work tracker of record: tickets mirrored from Jira/GitHub, moved by people, agents, and the fold — every move recorded with who and why')
contextual(
  work
    .command('add')
    .description('add a work item; commits and pushes')
    .argument('<title>', 'what the work is')
    .option('--description <md>', 'markdown body — what the ticket is')
    .option('--status <s>', `${['todo', 'in_progress', 'review', 'blocked', 'done', 'archived'].join(' | ')} (default todo)`)
    .option('--priority <p>', 'P1 | P2 | P3')
    .option('--assignee <who>', 'who is on it')
    .option('--labels <list>', 'comma-separated labels')
    .option('--source <urls>', 'comma-separated evidence links (a Slack permalink, an email)')
    .option('--external <ref>', 'link an existing tracker issue: "jira:INPT-9", "github:owner/repo#42" or "linear:PRP-12"')
    .option('--reason <why>', 'why this is being tracked (recorded in history)')
    .option('--by <who>', 'who is adding this (defaults to OS username)'),
).action(async (title: string, o) => {
  await workAdd(root, { title, description: o.description, status: o.status, priority: o.priority, assignee: o.assignee, labels: splitList(o.labels), sources: splitList(o.source), external: o.external, reason: o.reason }, o)
})
contextual(
  work
    .command('promote')
    .description('turn a derived request (req-0007) into a tracked item, keeping its evidence')
    .argument('<request-id>', 'id from `lore recall requests`')
    .option('--title <title>', 'ticket title (default: the request text)')
    .option('--priority <p>', 'P1 | P2 | P3')
    .option('--reason <why>', 'why now (recorded in history)')
    .option('--by <who>', 'who is promoting this'),
).action((id: string, o) => {
  workPromote(root, id, { title: o.title, priority: o.priority, reason: o.reason }, o)
})
contextual(
  work
    .command('move')
    .description('change an item\'s status')
    .argument('<key>', 'e.g. CAR-3')
    .argument('<status>', 'todo | in_progress | review | blocked | done | archived')
    .requiredOption('--reason <why>', 'why it moved — recorded in history')
    .option('--source <urls>', 'comma-separated evidence links')
    .option('--by <who>', 'who is moving it'),
).action(async (key: string, status: string, o) => {
  await workMove(root, key, status, { reason: o.reason, sources: splitList(o.source) }, o)
})
contextual(
  work
    .command('set')
    .description('change title, description, priority, assignee, labels, evidence, or the linked tracker issue')
    .argument('<key>', 'e.g. CAR-3')
    .option('--title <title>')
    .option('--description <md>', 'markdown body ("" to clear)')
    .option('--priority <p>', 'P1 | P2 | P3')
    .option('--assignee <who>', 'who is on it ("" to clear)')
    .option('--labels <list>', 'comma-separated, replaces the list')
    .option('--source <urls>', 'comma-separated evidence links to add')
    .option('--external <ref>', '"jira:INPT-9", "github:owner/repo#42" or "linear:PRP-12"')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--by <who>', 'who is changing it'),
).action(async (key: string, o) => {
  await workSet(root, key, { title: o.title, description: o.description, priority: o.priority, assignee: o.assignee, labels: splitList(o.labels), sources: splitList(o.source), external: o.external }, { reason: o.reason }, o)
})
contextual(
  work
    .command('rank')
    .description('move an item in the priority order (file order is rank)')
    .argument('<key>', 'e.g. CAR-3')
    .option('--above <key>', 'place it directly above this item')
    .option('--top', 'place it first')
    .option('--bottom', 'place it last')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--by <who>', 'who is ranking it'),
).action((key: string, o) => {
  workRank(root, key, { above: o.above, top: o.top, bottom: o.bottom }, { reason: o.reason }, o)
})
contextual(
  work
    .command('push')
    .description('write lore\'s tracker state to Jira: transition linked issues that disagree with lore, create issues for open tickets that have none (explicit only — never from the timer; runs on the lore host)')
    .argument('[keys...]', 'ticket keys, e.g. JNT-3 JNT-7')
    .option('--all', 'every ticket that differs from Jira')
    .option('--dry-run', 'show what would change, change nothing')
    .option('--sprint <name>', 'also put these tickets in a Jira sprint: "active" for the board\'s current one, or a sprint name (without it, only in-flight tickets in no sprint go into the active one)')
    .option('--json', 'machine-readable result')
    .option('--by <who>', 'who is pushing (defaults to OS username)'),
).action(async (keys: string[], o) => {
  const r = await workPush(root, { keys, all: o.all, dryRun: o.dryRun, sprint: o.sprint }, o)
  if (o.json) console.log(JSON.stringify(r, null, 2))
  else printPush(r)
})
contextual(
  work
    .command('label')
    .description('add or remove a project label (a theme like "onboarding" or "stripe integration") on several tickets at once')
    .argument('<keys...>', 'ticket keys, e.g. CAR-3 CAR-7')
    .option('--add <labels>', 'comma-separated labels to add')
    .option('--remove <labels>', 'comma-separated labels to remove')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--by <who>', 'who is labeling'),
).action(async (keys: string[], o) => {
  await workLabel(root, keys, { add: splitList(o.add), remove: splitList(o.remove) }, { reason: o.reason }, o)
})
contextual(
  work
    .command('claim')
    .description('take a ticket for a run, or confirm a claim already held; a ticket has one holder, so a second claim exits 3 and writes nothing')
    .argument('<key>', 'e.g. CAR-3')
    .option('--holder <who>', 'who holds it, e.g. enso:athena (default: you)')
    .option('--ref <id>', "the holder's own id for this run, e.g. an enso task ref")
    .option('--next-for <assignee>', 'fresh dispatch only: require the next ranked assigned ticket and free capacity')
    .option('--queue-label <label>', 'with --next-for, claim the first eligible labeled ticket in rank order, including unassigned work')
    .option('--max-in-flight <count>', 'capacity for --next-for (default 1)', Number)
    .option('--stage <name>', 'where the run is: build, review, qa…')
    .option('--url <url>', 'a link to the run')
    .option('--status <s>', 'move the ticket in the same write')
    .option('--force', 'take it from its current holder (needs --reason)')
    .option('--reason <why>', 'why — recorded in history')
    .option('--json', 'machine-readable result')
    .option('--by <who>', 'who is doing this'),
).action((key: string, o) => {
  try {
    const { item, outcome } = workClaim(root, key, o, { ...o, quiet: o.json })
    if (o.json) console.log(JSON.stringify({ ok: true, outcome, key: item.key, status: item.status, claim: item.claim }))
  } catch (err) {
    if (err instanceof DispatchDeferredError) {
      if (o.json) console.log(JSON.stringify({ ok: false, deferred: err.message }))
      else console.error(err.message)
      process.exitCode = 4
      return
    }
    if (!(err instanceof ClaimHeldError)) throw err
    if (o.json) console.log(JSON.stringify({ ok: false, key: err.key, held_by: err.claim }))
    else console.error(err.message)
    process.exitCode = 3
  }
})
contextual(
  work
    .command('release')
    .description('let go of a claimed ticket (only its holder, unless --force); releasing an unclaimed ticket changes nothing')
    .argument('<key>', 'e.g. CAR-3')
    .option('--holder <who>', 'default: you')
    .option('--ref <id>', 'the run letting go')
    .option('--status <s>', 'move the ticket in the same write, e.g. done')
    .option('--force', 'release a claim someone else holds')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--json', 'machine-readable result')
    .option('--by <who>', 'who is doing this'),
).action((key: string, o) => {
  try {
    const { item, released } = workRelease(root, key, o, { ...o, quiet: o.json })
    if (o.json) console.log(JSON.stringify({ ok: true, released, key: item.key, status: item.status }))
  } catch (err) {
    if (!(err instanceof ClaimHeldError)) throw err
    if (o.json) console.log(JSON.stringify({ ok: false, key: err.key, held_by: err.claim }))
    else console.error(err.message)
    process.exitCode = 3
  }
})
contextual(
  work
    .command('renew')
    .description("a holder's heartbeat: confirm every claim it holds in one write, and list them")
    .option('--holder <who>', 'default: you')
    .option('--json', 'machine-readable result')
    .option('--by <who>', 'who is doing this'),
).action((o) => {
  const r = workRenew(root, o, { ...o, quiet: o.json })
  if (o.json) console.log(JSON.stringify(r))
})
contextual(
  work
    .command('archive')
    .description('archive several tickets at once: the keys given, or every open ticket matching a filter; nothing is deleted and `work unarchive` puts them back')
    .argument('[keys...]', 'ticket keys, e.g. CAR-3 CAR-7 (omit to use a filter)')
    .option('--origin <system>', 'only tickets mirrored from linear | jira | github, or "lore" for tickets created here')
    .option('--status <s>', 'only tickets in this status (without it, a filter covers open tickets only)')
    .option('--label <label>', 'only tickets carrying this label')
    .option('--dry-run', 'list what would be archived without writing')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--by <who>', 'who is archiving'),
).action(async (keys: string[], o) => {
  await workArchive(root, keys, { origin: o.origin, status: o.status, label: o.label }, { reason: o.reason }, o)
})
contextual(
  work
    .command('unarchive')
    .description('put archived tickets back in the status they had before (or --to): the keys given, or every archived ticket matching a filter')
    .argument('[keys...]', 'ticket keys (omit to use a filter)')
    .option('--origin <system>', 'only tickets mirrored from linear | jira | github, or "lore" for tickets created here')
    .option('--label <label>', 'only tickets carrying this label')
    .option('--to <status>', 'put them all in this status instead')
    .option('--dry-run', 'list what would be restored without writing')
    .requiredOption('--reason <why>', 'why — recorded in history')
    .option('--by <who>', 'who is restoring'),
).action(async (keys: string[], o) => {
  await workUnarchive(root, keys, { origin: o.origin, label: o.label }, { reason: o.reason, to: o.to }, o)
})
contextual(
  work.command('compact').description('rewrite the tracker file in its current stored form (maintenance: no ticket or history entry changes)'),
).action((o) => {
  const r = workCompact(root, o)
  const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`
  console.log(r.before === r.after ? `${r.file}: already compact (${kb(r.after)})` : `${r.file}: ${kb(r.before)} → ${kb(r.after)}`)
})
contextual(
  work.command('list').description('open items in rank order').option('--all', 'include done and archived').option('--label <label>', 'only items carrying this label').option('--json', 'machine-readable output'),
).action((o) => void workList(root, o))
contextual(
  work
    .command('comment')
    .description('comment on a ticket (shown on the board with the linked issue\'s comments; never posted to the tracker); commits and pushes')
    .argument('<key>', 'e.g. CAR-3')
    .argument('<body>', 'the comment, markdown')
    .option('--by <who>', 'who is commenting (defaults to OS username)'),
).action((key: string, body: string, o) => {
  const c = addComment(root, key, body, o)
  console.log(`commented on ${key.toUpperCase()} as ${c.author}`)
})
contextual(work.command('show').description('one item with its full history').argument('<key>').option('--json', 'machine-readable output')).action((key: string, o) => void workShow(root, key, o))

const source = program.command('source').description('what memory is synced from — add a repo, channel, folder, page, design file, board, Linear team, or mailbox to an existing client (identifiers only; credentials stay in proxies / env)')
contextual(
  source
    .command('add')
    .description('add a source or widen its scope; validates lore.json, audits, commits and pushes — the host backfills the new scope on its next sync')
    .argument('<kind>', 'slack | github | granola | notion | figma | jira | linear | gmail')
    .argument('[scope...]', '"#channel" · "owner/repo" · Granola folder title · Notion page URL/id · Figma file URL/key · Jira key or board:<id> · Linear team key · mailboxes or "all" (gmail with none = team contacts)')
    .option('--site <url>', 'jira: https://<site>.atlassian.net, for permalinks')
    .option('--api-base <url>', "linear, new block only: this client's GraphQL proxy (each Linear key is one workspace)")
    .option('--uploads-base <url>', "linear, new block only: this client's uploads.linear.app proxy")
    .option('--by <who>', 'who is adding this (defaults to OS username)'),
).action(async (kind: string, scope: string[], o) => {
  await sourceAdd(root, { kind, scope, site: o.site, apiBase: o.apiBase, uploadsBase: o.uploadsBase }, o)
})
contextual(source.command('list').description('configured sources with scope, auth mode, and sync health').option('--json', 'machine-readable output')).action((o) => void sourceList(root, o))

program
  .command('link')
  .description('point this project repo at a context repo (writes a one-line lore.json pointer + AGENTS.md section)')
  .argument('<repo>', 'context repo, e.g. "inputlogic/lore-acme"')
  .action((repo) => link(root, repo))

contextual(
  program
    .command('grep')
    .description('search project memory (streams, facts, derived) — works from any linked repo, or anywhere with -p/--context')
    .argument('<pattern>', 'regex (falls back to literal)')
    .option('-i, --ignore-case', 'case-insensitive')
    .option('--channel <name>', 'filter by path substring, e.g. a channel name')
    .option('--limit <n>', 'max matches (default 100)')
    .option('--json', 'machine-readable output'),
).action((pattern, opts) => grep(root, pattern, opts))

contextual(
  program
    .command('recall')
    .description('pinned facts + derived artifacts — "what do we know" without a search term')
    .argument('[category]', 'filter, e.g. deployment, decisions')
    .option('--label <label>', 'only work items carrying this project label, open and closed')
    .option('--json', 'machine-readable output'),
).action((category, opts) => recall(root, category, opts))

contextual(program.command('status').description("what's outstanding: the fold's summary, anything moved since, and the live open work — what lore_status returns")).action((o) => {
  const ctx = resolveContext(root, o)
  console.log(statusView(ctx.root, ctx.config))
})

contextual(
  program
    .command('archive')
    .description('end an engagement: mark the context repo archived (sync/extract stop, writes refused, reads labelled), archive it on GitHub, drop the local cache')
    .option('--restore', 'reopen an archived client')
    .option('--keep-local', 'keep the ~/.lore cache clone and registry entry'),
).action((opts) => archive(root, opts))

contextual(
  program
    .command('refresh')
    .description('pull the latest synced memory; --trigger asks the self-hosted host to sync now and waits (~a minute; the fold stays on the timer), or waits out a run already in flight')
    .option('--trigger', 'run the host sync service now (SSH to the configured remote)')
    .option('--fold', 'with --trigger: run sync + the LLM fold (the timer unit) so derived artifacts update too; a minute or two')
    .option('--force', 're-run even if the host synced (or, with --fold, folded) within 5 minutes'),
).action(async (opts) => {
  const r = await refresh(root, opts)
  console.log(`host: ${r.host}${r.fold ? ' [sync + fold]' : ''}${r.outcome ? ` (${r.outcome})` : ''}${r.note ? ` — ${r.note}` : ''}`)
  console.log(`synced: ${r.before.lastSync ?? 'never'} → ${r.after.lastSync ?? 'never'}; extracted: ${r.before.lastExtract ?? 'never'} → ${r.after.lastExtract ?? 'never'}`)
})

contextual(
  program
    .command('mcp')
    .description('serve the query surface as MCP tools over stdio (lore_grep/lore_read/lore_recall/lore_sync_now/lore_remember/lore_sow_add/lore_doc_add/lore_source_list/lore_source_add/lore_work_*/lore_work_push)')
    .option('--list-tools', 'print the tool table as JSON ({name, writes, summary}) and exit — for provisioning scripts building allow lists; needs no context or network')
    .option('--portfolio', 'also serve lore_load_all: activity counts across every project in ~/.lore/registry.json — every client\'s counts, visible to this agent'),
).action((opts) => mcp(root, opts))

program.parseAsync().finally(releaseCheckout).catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
