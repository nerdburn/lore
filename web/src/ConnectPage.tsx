import { Copy } from '@gravity-ui/icons'
import { Button, Card, Chip, Spinner, toast } from '@heroui/react'
import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, type Connection, type ProjectSummary } from './api'
import { ago } from './bits'

type SetupFormat = 'url' | 'claude'

function Endpoint({ path, name, format }: { path: string; name: string; format: SetupFormat }) {
  const url = window.location.origin + '/mcp/' + path
  const value = format === 'url' ? url : `claude mcp add --transport http ${name} ${url}`
  const label = format === 'url' ? 'server URL' : 'command'
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-lg bg-default px-3 py-2">
      <code className="mono flex-1 overflow-x-auto whitespace-nowrap text-xs">{value}</code>
      <Button isIconOnly size="sm" variant="ghost" aria-label={`Copy ${name} ${label}`} onPress={async () => {
        try {
          await navigator.clipboard.writeText(value)
          toast.success(format === 'url' ? 'Server URL copied' : 'Command copied')
        } catch {
          toast.danger('Copy failed. Select and copy the text manually.')
        }
      }}>
        <Copy />
      </Button>
    </div>
  )
}

function connectionScope(resource?: string) {
  if (!resource) return 'Accessible projects'
  const path = new URL(resource).pathname.replace('/mcp/', '').replace(/\/$/, '')
  return path === '-/portfolio' ? 'Your portfolio' : path
}

export function ConnectPage({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [format, setFormat] = useState<SetupFormat>('url')
  const [projects, setProjects] = useState<ProjectSummary[]>()
  const [connections, setConnections] = useState<Connection[]>()
  const fail = useCallback((err: unknown) => (err instanceof ApiError && err.status === 401 ? onUnauthorized() : toast.danger(err instanceof Error ? err.message : String(err))), [onUnauthorized])
  const load = useCallback(() => {
    api.projects().then((r) => setProjects(r.projects), fail)
    api.connections().then((r) => setConnections(r.connections), fail)
  }, [fail])
  useEffect(load, [load])

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8 px-4 py-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Connections</h1>
        <p className="mt-1 text-sm text-muted">
          Add a server URL to your MCP client using Streamable HTTP, then sign in with your Lore account.
        </p>
      </div>

      {!projects ? <Spinner /> : projects.length === 0 ? (
        <p className="text-sm text-muted">Your account has no project access yet. Ask a project lead to share a board with you.</p>
      ) : (
        <>
          <label className="flex items-center gap-3 text-sm">
            Setup format
            <select className="rounded-lg border border-separator bg-surface px-3 py-1.5" value={format}
              onChange={(e) => setFormat(e.target.value === 'claude' ? 'claude' : 'url')}>
              <option value="url">MCP server URL</option>
              <option value="claude">Claude Code command</option>
            </select>
          </label>

          <section aria-labelledby="portfolio-heading">
            <div className="mb-3 flex items-center gap-3">
              <h2 id="portfolio-heading" className="text-lg font-semibold">Your portfolio</h2>
              <Chip size="sm" variant="soft">Read only</Chip>
            </div>
            <Card className="flex flex-col gap-3 p-5">
              <p className="text-sm">Read tickets and watch for P1 blockers across the projects you can access. Access updates when your board membership changes.</p>
              <Endpoint path="-/portfolio" name="lore-org-portfolio" format={format} />
              <details className="text-sm text-muted">
                <summary className="cursor-pointer">Included projects ({projects.length})</summary>
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {projects.map(p => <li key={p.context}>{p.client ?? p.project}{p.archived && ' (archived)'}</li>)}
                </ul>
              </details>
            </Card>
          </section>

          <section aria-labelledby="projects-heading" className="flex flex-col gap-3">
            <div>
              <h2 id="projects-heading" className="text-lg font-semibold">Individual projects</h2>
              <p className="mt-1 text-sm text-muted">Connect to one project’s memory and tools with your board role.</p>
            </div>
            {projects.map(p => (
              <Card key={p.context} className="p-5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-medium">{p.client ?? p.project}</span>
                  <Chip size="sm" variant="soft" color={p.role === 'member' ? 'accent' : 'default'}>
                    {p.role === 'member' ? 'Read & write' : 'Read only'}
                  </Chip>
                </div>
                <Endpoint path={p.context} name={'lore-' + p.context.replace(/^lore-/, '')} format={format} />
              </Card>
            ))}
          </section>
        </>
      )}

      <section>
        <h2 className="mb-3 text-lg font-semibold">Connected apps</h2>
        {!connections ? (
          <Spinner />
        ) : connections.length === 0 ? (
          <p className="text-sm text-muted">None yet.</p>
        ) : (
          <div className="flex flex-col divide-y divide-separator rounded-2xl border border-separator bg-surface">
            {connections.map((c) => (
              <div key={c.id} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{c.client_name}</div>
                  <div className="text-xs text-muted">
                    {connectionScope(c.resource)} · connected {ago(c.created)} · last used {ago(c.last_used)}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="danger-soft"
                  onPress={async () => {
                    try {
                      await api.revokeConnection(c.id)
                      toast.success(`Revoked ${c.client_name}`)
                      load()
                    } catch (err) {
                      fail(err)
                    }
                  }}
                >
                  Revoke
                </Button>
              </div>
            ))}
          </div>
        )}
        <p className="mt-2 text-xs text-muted">Revoking a connection stops token renewal. Its current access expires within an hour.</p>
      </section>
    </div>
  )
}
