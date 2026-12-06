import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REPO_ROOT,
  cleanGitEnv,
  commitTemplateChange,
  createTaggedTemplateRepo,
  ensureCopierBin,
  mustRun,
  packStandardsTarball,
  runCmd,
  withPrependedPath,
} from './copier.ts'

const CAP_MS = 180_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-template-'))
let copierBinDir = ''
let tarball = ''

beforeAll(() => {
  copierBinDir = ensureCopierBin()
  tarball = packStandardsTarball(join(scratch, 'pack'))
}, CAP_MS)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function copierEnv(): Record<string, string> {
  return withPrependedPath(copierBinDir, cleanGitEnv())
}

interface Combination {
  readonly label: string
  readonly data: Readonly<Record<string, string>>
  readonly expectFiles: readonly string[]
  readonly expectAbsent: readonly string[]
}

const COMBINATIONS: readonly Combination[] = [
  {
    label: 'bun library public with hooks',
    data: {
      name: 'sample-bun-lib',
      ts_runtime: 'bun',
      react: 'false',
      surface: 'library',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: [
      '.standards.json',
      '.copier-answers.yml',
      'tsconfig.build.json',
      '.github/workflows/ci.yml',
      'lefthook.yml',
      'test/pack.test.ts',
    ],
    expectAbsent: ['src/cli.ts', 'src/main.ts'],
  },
  {
    label: 'nodenext library public with hooks',
    data: {
      name: 'sample-node-lib',
      ts_runtime: 'nodenext',
      react: 'false',
      surface: 'library',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: ['tsconfig.build.json', '.github/workflows/ci.yml', 'test/pack.test.ts'],
    expectAbsent: ['src/main.ts'],
  },
  {
    label: 'dom react web public with hooks',
    data: {
      name: 'sample-react-web',
      ts_runtime: 'dom',
      react: 'true',
      surface: 'web',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: ['src/main.tsx', 'test/main.test.tsx', '.github/workflows/ci.yml'],
    expectAbsent: ['tsconfig.build.json', 'src/index.ts', 'test/pack.test.ts'],
  },
  {
    label: 'bun cli public without hooks',
    data: {
      name: 'sample-cli',
      ts_runtime: 'bun',
      react: 'false',
      surface: 'cli',
      visibility: 'public',
      hooks: 'false',
    },
    expectFiles: ['src/cli.ts', 'test/cli.test.ts', '.github/workflows/ci.yml'],
    expectAbsent: ['lefthook.yml', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'nodenext service private with hooks',
    data: {
      name: 'sample-private-svc',
      ts_runtime: 'nodenext',
      react: 'false',
      surface: 'service',
      visibility: 'private',
      hooks: 'true',
    },
    expectFiles: ['src/main.ts', 'test/main.test.ts', 'lefthook.yml'],
    expectAbsent: ['.github', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'dom react library private without hooks',
    data: {
      name: 'sample-react-lib',
      ts_runtime: 'dom',
      react: 'true',
      surface: 'library',
      visibility: 'private',
      hooks: 'false',
    },
    expectFiles: [
      'src/index.tsx',
      'test/index.test.tsx',
      'test/pack.test.ts',
      'tsconfig.build.json',
    ],
    expectAbsent: ['.github', 'lefthook.yml'],
  },
]

function renderCombination(
  templateRepo: string,
  targetDir: string,
  data: Readonly<Record<string, string>>,
  vcsRef?: string,
): void {
  const args = ['copier', 'copy', '--defaults']
  if (vcsRef !== undefined) args.push('--vcs-ref', vcsRef)
  const merged: Record<string, string> = {
    languages: '["ts"]',
    standards_package: `file:${tarball}`,
    ...data,
  }
  for (const [key, value] of Object.entries(merged)) {
    args.push('--data', `${key}=${value}`)
  }
  args.push(templateRepo, targetDir)
  mustRun(args, scratch, copierEnv())
}

describe('Copier template rendering (no Git history)', () => {
  for (const combo of COMBINATIONS) {
    test(
      `${combo.label} renders and passes bun run check with zero commits`,
      () => {
        const dir = join(scratch, `combo-${combo.data.name}`)
        renderCombination(REPO_ROOT, dir, combo.data)
        for (const file of combo.expectFiles) {
          expect(existsSync(join(dir, file))).toBe(true)
        }
        for (const file of combo.expectAbsent) {
          expect(existsSync(join(dir, file))).toBe(false)
        }
        // CLAUDE.md must be a real symlink pointing to AGENTS.md.
        expect(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
        expect(readlinkSync(join(dir, 'CLAUDE.md'))).toBe('AGENTS.md')
        if (combo.data.visibility === 'private') {
          expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
            'GitHub Actions is disabled',
          )
        }
        // Fresh Git work tree with ZERO commits (no history, no origin/main, no HEAD).
        mustRun(['git', 'init', '-q'], dir, cleanGitEnv())
        mustRun(['bun', 'install'], dir, copierEnv())
        const check = runCmd(['bun', 'run', 'check'], dir, copierEnv())
        expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
      },
      CAP_MS,
    )
  }
})

describe('Copier updates, starter exclusion, adopt_configs_only, and update orders', () => {
  test(
    'copier update applies managed changes, preserves workflow pin, and never resurrects deleted or renamed starter files',
    () => {
      const templateRepo = join(scratch, 'tpl-update')
      createTaggedTemplateRepo(templateRepo, 'v0.1.1')
      commitTemplateChange(templateRepo, 'v0.1.2', {
        'template/.oxfmtignore': 'dist/\ncoverage/\n',
      })

      const consumer = join(scratch, 'consumer-update')
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'update-probe',
          ts_runtime: 'nodenext',
          react: 'false',
          surface: 'library',
          visibility: 'public',
          hooks: 'true',
        },
        'v0.1.1',
      )

      // Customize workflow pin, delete a starter file, and rename another starter file.
      const ciPath = join(consumer, '.github/workflows/ci.yml')
      const customSha = '1111111111111111111111111111111111111111'
      writeFileSync(
        ciPath,
        readFileSync(ciPath, 'utf8').replace(/check\.yml@[0-9a-f]{40}/, `check.yml@${customSha}`),
      )
      rmSync(join(consumer, 'lefthook.yml'))
      renameSync(join(consumer, 'README.md'), join(consumer, 'OVERVIEW.md'))

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Initial copy at v0.1.1'], consumer, env)

      // Task-free update: no --trust flag.
      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.2'], consumer, env)

      // Managed file updated.
      expect(readFileSync(join(consumer, '.oxfmtignore'), 'utf8')).toContain('coverage/')
      expect(readFileSync(join(consumer, '.copier-answers.yml'), 'utf8')).toContain(
        '_commit: v0.1.2',
      )
      // Caller workflow SHA pin untouched.
      expect(readFileSync(ciPath, 'utf8')).toContain(`check.yml@${customSha}`)
      // Deleted and renamed starter files stay gone.
      expect(existsSync(join(consumer, 'lefthook.yml'))).toBe(false)
      expect(existsSync(join(consumer, 'README.md'))).toBe(false)
      expect(existsSync(join(consumer, 'OVERVIEW.md'))).toBe(true)
    },
    CAP_MS,
  )

  test(
    'adopt_configs_only repo receives no starter files on initial copy or on copier update',
    () => {
      const templateRepo = join(scratch, 'tpl-adopt-only')
      createTaggedTemplateRepo(templateRepo, 'v0.1.1')
      commitTemplateChange(templateRepo, 'v0.1.2', {
        'template/.oxfmtignore': 'dist/\nbuild/\n',
      })

      const consumer = join(scratch, 'consumer-adopt-only')
      mkdirSync(consumer, { recursive: true })
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'existing-repo',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'service',
          visibility: 'public',
          hooks: 'true',
          adopt_configs_only: 'true',
        },
        'v0.1.1',
      )

      const starterPaths = [
        '.gitignore',
        '.github',
        'renovate.json',
        'package.json',
        'src',
        'test',
        'lefthook.yml',
        'AGENTS.md',
        'CLAUDE.md',
        'README.md',
        'LICENSE',
      ]
      for (const path of starterPaths) {
        expect(existsSync(join(consumer, path))).toBe(false)
      }
      expect(existsSync(join(consumer, '.oxlintrc.json'))).toBe(true)
      expect(existsSync(join(consumer, '.standards.json'))).toBe(true)

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Adopt managed configs'], consumer, env)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.2'], consumer, env)

      expect(readFileSync(join(consumer, '.oxfmtignore'), 'utf8')).toContain('build/')
      for (const path of starterPaths) {
        expect(existsSync(join(consumer, path))).toBe(false)
      }
    },
    CAP_MS,
  )

  test(
    'raising minVersion in tag 2 fails the first standards command on the older installed package',
    () => {
      const templateRepo = join(scratch, 'tpl-min-version')
      createTaggedTemplateRepo(templateRepo, 'v0.1.1')
      commitTemplateChange(templateRepo, 'v0.1.2', {
        'template/.standards.json': '{\n  "minVersion": "9.0.0"\n}\n',
      })

      const consumer = join(scratch, 'consumer-min-version')
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'min-version-probe',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.1',
      )

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['bun', 'install'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Initial'], consumer, env)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.2'], consumer, env)

      const firstGate = runCmd(
        [join(consumer, 'node_modules/.bin/standards'), 'oxfmt', '--check'],
        consumer,
        env,
      )
      expect(firstGate.exitCode).toBe(2)
      expect(firstGate.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(firstGate.stderr).toContain('Update @shaulavo/standards to 9.0.0 or later.')
    },
    CAP_MS,
  )

  test(
    'supported update orders pass: package-first then template, and compatible template-first then package',
    () => {
      const templateRepo = join(scratch, 'tpl-orders')
      createTaggedTemplateRepo(templateRepo, 'v0.1.1', {
        'template/.standards.json': '{\n  "minVersion": "0.0.9"\n}\n',
      })
      commitTemplateChange(templateRepo, 'v0.1.2', {
        'template/.standards.json': '{\n  "minVersion": "0.1.0"\n}\n',
        'template/.oxfmtignore': 'dist/\n.copier-answers.yml\ntmp/\n',
      })

      // Order 1: package (0.1.0) is already newer than template v0.1.1 (minVersion 0.0.9), then template updates to v0.1.2.
      const pkgFirst = join(scratch, 'order-package-first')
      renderCombination(
        templateRepo,
        pkgFirst,
        {
          name: 'order-pkg-first',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.1',
      )
      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], pkgFirst, env)
      mustRun(['bun', 'install'], pkgFirst, env)
      mustRun(['git', 'add', '.'], pkgFirst, env)
      mustRun(['git', 'commit', '-q', '-m', 'Package updated first'], pkgFirst, env)
      expect(runCmd(['bun', 'run', 'check'], pkgFirst, env).exitCode).toBe(0)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.2'], pkgFirst, env)
      expect(runCmd(['bun', 'run', 'check'], pkgFirst, env).exitCode).toBe(0)

      // Order 2: template updates first from v0.1.1 -> v0.1.2 within compatible minVersion, then check passes.
      const tplFirst = join(scratch, 'order-template-first')
      renderCombination(
        templateRepo,
        tplFirst,
        {
          name: 'order-tpl-first',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.1',
      )
      mustRun(['git', 'init', '-q', '-b', 'main'], tplFirst, env)
      mustRun(['bun', 'install'], tplFirst, env)
      mustRun(['git', 'add', '.'], tplFirst, env)
      mustRun(['git', 'commit', '-q', '-m', 'Baseline'], tplFirst, env)
      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.2'], tplFirst, env)
      expect(runCmd(['bun', 'run', 'check'], tplFirst, env).exitCode).toBe(0)
    },
    CAP_MS,
  )
})
