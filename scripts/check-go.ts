import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const goDir = resolve(import.meta.dir, '../go')

function run(command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, { cwd: goDir, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const fmt = spawnSync('gofmt', ['-l', '.'], { cwd: goDir, encoding: 'utf8' })
if (fmt.error) throw fmt.error
if (fmt.status !== 0) process.exit(fmt.status ?? 1)
if (fmt.stdout.trim() !== '') {
  process.stderr.write(`gofmt needed in go/:\n${fmt.stdout}`)
  process.exit(1)
}

run('go', ['vet', './...'])
run('go', ['test', './...'])
run('go', ['run', './cmd/checkgate', 'golangci'])
run('go', ['run', './cmd/checkgate', 'structure'])
