// Run in a child process: a large tracker parse and a model call both block,
// and the hosted server must keep answering while they run.
import { readDone, summarizeDone, type DoneFacts, type DoneRange } from './done.js'

interface Input {
  read?: { dir: string; range: DoneRange }
  summarize?: { name: string; facts: DoneFacts; range: DoneRange }
}

try {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const input = JSON.parse(Buffer.concat(chunks).toString()) as Input
  const result = input.read ? readDone(input.read.dir, input.read.range)
    : await summarizeDone(input.summarize!.name, input.summarize!.range, input.summarize!.facts)
  process.stdout.write(JSON.stringify(result))
} catch {
  process.stderr.write('Could not summarise finished work.\n')
  process.exitCode = 1
}
