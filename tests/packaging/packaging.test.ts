import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

// The packed tarball, installed into clean consumers the way users install it. Each consumer also
// depends on another oxlint version, so the adapters must run the copy this package pins.
const REPO_ROOT = resolve(import.meta.dir, '../..')
const INSTALL_CAP_MS = 300_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-packaging-'))
let tarball = ''

const CONSUMERS = [
  { name: 'bun, isolated linker', install: ['bun', 'install', '--linker', 'isolated'] },
  { name: 'bun, hoisted linker', install: ['bun', 'install', '--linker', 'hoisted'] },
  { name: 'npm', install: ['npm', 'install', '--no-audit', '--no-fund'] },
]

interface Run {
  readonly exitCode: number
  readonly output: string
}

function run(command: readonly string[], cwd: string): Run {
  const result = Bun.spawnSync(command.slice(), { cwd, stdout: 'pipe', stderr: 'pipe' })
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
}

function expectRun(command: readonly string[], cwd: string, exitCode: number, text: string): void {
  const result = run(command, cwd)
  expect({
    exitCode: result.exitCode,
    hasText: result.output.includes(text),
    output: result.output,
  }).toMatchObject({
    exitCode,
    hasText: true,
  })
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function consumerFiles(): Record<string, string> {
  const preset = (name: string): string => `@shaulavo/standards/config/tsconfig/${name}.json`
  return {
    'package.json': json({
      name: 'consumer',
      private: true,
      type: 'module',
      scripts: { check: 'standards oxlint' },
      dependencies: { react: '19.2.0' },
      devDependencies: {
        '@shaulavo/standards': `file:${tarball}`,
        '@types/bun': '1.4.4',
        '@types/node': '24.10.1',
        '@types/react': '19.2.2',
        oxlint: '1.85.0',
        typescript: '7.0.2',
      },
    }),
    '.gitignore': 'node_modules/\n',
    '.oxfmtignore': 'generated/\n',
    '.oxlintrc.json': json({
      extends: ['./node_modules/@shaulavo/standards/config/oxlint/react.json'],
    }),
    'knip.json': json({
      entry: ['src/main.tsx', 'tools/run.ts'],
      project: ['src/**/*.{ts,tsx}', 'tools/**/*.ts'],
      ignoreDependencies: ['oxlint'],
    }),
    'tsconfig.json': json({ extends: preset('bun'), include: ['src'] }),
    'tsconfig.dom.json': json({ extends: preset('dom'), include: ['src'] }),
    'tsconfig.node.json': json({ extends: preset('nodenext'), include: ['tools'] }),
    'src/Counter.tsx':
      "import { useState } from 'react'\n\nexport function Counter() {\n  const [count, setCount] = useState(0)\n  return <button onClick={() => setCount(count + 1)}>{count}</button>\n}\n",
    'src/main.tsx': "import { Counter } from './Counter.tsx'\n\nexport const app = <Counter />\n",
    'tools/run.ts': "export const tool = 'run'\n",
    'generated/out.ts': 'export const generated = "unformatted";\n',
  }
}

beforeAll(() => {
  const pack = run(['npm', 'pack', '--pack-destination', scratch], REPO_ROOT)
  if (pack.exitCode !== 0) throw new Error(`npm pack failed:\n${pack.output}`)
  const name = readdirSync(scratch).find((file) => file.endsWith('.tgz'))
  if (!name) throw new Error(`npm pack wrote no tarball:\n${pack.output}`)
  tarball = join(scratch, name)
}, INSTALL_CAP_MS)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('packed tarball in a clean consumer', () => {
  CONSUMERS.forEach((consumer, index) => {
    test(
      consumer.name,
      () => {
        const dir = join(scratch, `consumer-${index}`)
        write(dir, consumerFiles())
        expectRun(['git', 'init', '-q'], dir, 0, '')
        expectRun(consumer.install, dir, 0, '')
        const standards = join(dir, 'node_modules/.bin/standards')

        expectRun([join(dir, 'node_modules/.bin/oxlint'), '--version'], dir, 0, '1.85.0')
        expectRun([standards, 'oxlint'], dir, 0, 'oxlint 1.88.0 checked 4 files, no findings')
        write(dir, {
          'src/Bad.tsx':
            "import { useState } from 'react'\n\nexport function Bad() {\n  const [n, setN] = useState(0)\n  setN(n + 1)\n  return <p>{n}</p>\n}\n",
        })
        expectRun([standards, 'oxlint'], dir, 1, 'oxc-react-compiler(set-state-in-render)')
        rmSync(join(dir, 'src/Bad.tsx'))

        expectRun([standards, 'oxfmt'], dir, 0, 'oxfmt 0.70.0 checked')
        expectRun([standards, 'oxfmt', '--check'], dir, 0, 'no findings')
        write(dir, { 'src/style.ts': 'export const style = "double";\n' })
        expectRun([standards, 'oxfmt', '--check'], dir, 1, 'src/style.ts')
        rmSync(join(dir, 'src/style.ts'))

        for (const config of ['tsconfig.json', 'tsconfig.dom.json', 'tsconfig.node.json']) {
          expectRun([standards, 'tsc', '-p', config], dir, 0, 'tsc 7.0.2 checked')
        }
        expectRun([standards, 'knip'], dir, 0, 'knip 6.41.0 checked')
        expectRun([standards, 'structure'], dir, 0, 'unknot 0.1.2 checked')
        expectRun([standards, 'source'], dir, 0, 'no findings')
        expectRun([standards, 'suppressions'], dir, 0, 'no findings')
        expectRun([standards, 'doctor'], dir, 0, '14 checks passed')
      },
      INSTALL_CAP_MS,
    )
  })
})
