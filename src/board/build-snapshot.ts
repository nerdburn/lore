// Run in a child process so a large tracker cannot block the web server.
import { blockedChanges } from '../blocked-events.js'
import { summarizeForRecall } from '../work.js'
import { trackerItems } from '../work-git.js'

try {
  const [repo, oid, part, prefix] = process.argv.slice(2)
  const items = trackerItems(repo, oid, prefix)
  process.stdout.write(JSON.stringify(part === 'blocked' ? blockedChanges(items) : items.map(summarizeForRecall)))
} catch {
  process.stderr.write('Could not build the board snapshot from the tracker.\n')
  process.exitCode = 1
}
