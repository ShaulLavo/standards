import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  close as fsClose,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  open as fsOpen,
  read as fsRead,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReportDir } from '../src/report.ts'
import {
  extractArtifactSizes,
  measureArtifacts,
  measureGzipStream,
  readSizeFile,
  renderSizeTable,
  summarizeSizes,
} from '../src/size.ts'
import { REPO_ROOT, runCmd } from './copier.ts'

const CLI = join(REPO_ROOT, 'dist/cli.js')
const scratch = mkdtempSync(join(tmpdir(), 'standards-size-test-'))

beforeAll(() => {
  if (!existsSync(CLI)) throw new Error('build first: bun run build')
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

const dataRows = (table: string) => table.split('\n').slice(4)

describe('size table and measurements', () => {
  test('a row only the head measures is new, not growth from zero', () => {
    const base = new Map([['bundle.js', 100]])
    const head = new Map([
      ['bundle.js', 90],
      ['worker.js', 134_510],
    ])
    expect(dataRows(renderSizeTable(head, base))).toEqual([
      '| bundle.js | 100 | 90 | -10 |',
      '| worker.js | — | 134510 | new |',
    ])
  })

  test('a row only the base measures is removed, not a shrink to zero', () => {
    const base = new Map([
      ['bundle.js', 100],
      ['legacy.js', 50],
    ])
    const head = new Map([['bundle.js', 120]])
    expect(dataRows(renderSizeTable(head, base))).toEqual([
      '| bundle.js | 100 | 120 | +20 |',
      '| legacy.js | 50 | — | removed |',
    ])
  })

  test('without a base the table lists the head sizes and escapes special labels', () => {
    const table = renderSizeTable(new Map([['a|b', 90]]), undefined, '### Custom heading')
    expect(table.split('\n')).toEqual([
      '### Custom heading',
      '',
      '| Artifact | Bytes |',
      '| --- | ---: |',
      '| a\\|b | 90 |',
    ])
  })

  test('measures raw and gzip sizes, writes JSON, compares against base, and records report note', () => {
    const dir = join(scratch, 'measure-ok')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cli.js'), 'console.log("hello world");\n'.repeat(20))
    writeFileSync(join(dir, 'extra.js'), 'export const x = 1;\n')
    writeFileSync(join(dir, 'pkg.tgz'), 'already-gzipped-placeholder')
    const headJson = join(dir, 'head.json')
    const baseJson = join(dir, 'base.json')
    const reportDir = join(dir, 'report-dir')

    const measure = runCmd(
      [
        'node',
        CLI,
        'size',
        'measure',
        '--gzip',
        '--json',
        '--out',
        headJson,
        'cli=cli.js',
        'extra.js',
        'tarball=pkg.tgz',
      ],
      dir,
      { ...process.env, STANDARDS_REPORT_DIR: reportDir },
    )
    expect({ exitCode: measure.exitCode, output: measure.output }).toMatchObject({ exitCode: 0 })
    const measured = readSizeFile(headJson)
    expect(measured.get('cli')).toBe('console.log("hello world");\n'.repeat(20).length)
    expect(measured.get('cli (gzip)')).toBeGreaterThan(0)
    expect(measured.get('cli (gzip)')).toBeLessThan(measured.get('cli') ?? 0)
    expect(measured.get('extra.js')).toBe('export const x = 1;\n'.length)
    expect(measured.get('tarball')).toBe('already-gzipped-placeholder'.length)
    expect(measured.has('tarball (gzip)')).toBe(false)
    expect(JSON.parse(measure.stdout)).toEqual(JSON.parse(readFileSync(headJson, 'utf8')))

    writeFileSync(baseJson, JSON.stringify({ cli: 500, 'cli (gzip)': 60, 'removed.js': 42 }))
    const summaryFile = join(dir, 'step-summary.md')
    const compared = runCmd(
      ['node', CLI, 'size', 'report', '--step-summary', headJson, baseJson],
      dir,
      {
        ...process.env,
        STANDARDS_REPORT_DIR: reportDir,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    )
    expect({ exitCode: compared.exitCode, output: compared.output }).toMatchObject({ exitCode: 0 })
    expect(compared.stdout).toContain('| Artifact | Merge base (B) | PR head (B) | Delta (B) |')
    expect(compared.stdout).toContain('| removed.js | 42 | — | removed |')
    expect(compared.stdout).toContain('| extra.js | — | 20 | new |')
    expect(readFileSync(summaryFile, 'utf8')).toContain('| removed.js | 42 | — | removed |')

    const records = readReportDir(reportDir)
    expect(records.invalid).toEqual([])
    expect(records.gates).toHaveLength(2)
    expect(records.gates[0]?.gate).toBe('size')
    expect(records.gates[0]?.summary).toContain('5 artifacts measured')
    expect(records.gates[0]?.metrics?.artifacts).toEqual([
      {
        name: 'cli',
        scope: 'measure',
        bytes: measured.get('cli') ?? 0,
        gzipBytes: measured.get('cli (gzip)'),
      },
      {
        name: 'extra.js',
        scope: 'measure',
        bytes: measured.get('extra.js') ?? 0,
        gzipBytes: measured.get('extra.js (gzip)'),
      },
      {
        name: 'tarball',
        scope: 'measure',
        bytes: measured.get('tarball') ?? 0,
      },
    ])
    expect(records.gates[1]?.summary).toContain('new')
    expect(records.gates[1]?.summary).toContain('removed')
    expect(records.gates[1]?.metrics?.artifacts).toEqual([
      {
        name: 'cli',
        scope: 'head',
        bytes: measured.get('cli') ?? 0,
        gzipBytes: measured.get('cli (gzip)'),
      },
      {
        name: 'extra.js',
        scope: 'head',
        bytes: measured.get('extra.js') ?? 0,
        gzipBytes: measured.get('extra.js (gzip)'),
      },
      {
        name: 'tarball',
        scope: 'head',
        bytes: measured.get('tarball') ?? 0,
      },
      {
        name: 'cli',
        scope: 'base',
        bytes: 500,
        gzipBytes: 60,
      },
      {
        name: 'removed.js',
        scope: 'base',
        bytes: 42,
      },
    ])
  })

  test('preserves literal "(gzip)" labels during measure and follows explicit suffix convention on imported maps', async () => {
    const dir = join(scratch, 'measure-literal-gzip')
    mkdirSync(dir, { recursive: true })
    const rawContent = 'export const alpha = 1;\n'.repeat(10)
    const companionContent = 'export const beta = 2;\n'.repeat(4)
    writeFileSync(join(dir, 'a.js'), rawContent)
    writeFileSync(join(dir, 'b.js'), companionContent)

    // Two independent artifacts labeled `bundle` and `bundle (gzip)` without `--gzip` stay distinct.
    const noGzipReportDir = join(dir, 'report-no-gzip')
    const noGzipRun = runCmd(
      ['node', CLI, 'size', 'measure', '--json', 'bundle=a.js', 'bundle (gzip)=b.js'],
      dir,
      { ...process.env, STANDARDS_REPORT_DIR: noGzipReportDir },
    )
    expect({ exitCode: noGzipRun.exitCode, output: noGzipRun.output }).toMatchObject({
      exitCode: 0,
    })
    expect(JSON.parse(noGzipRun.stdout)).toEqual({
      bundle: rawContent.length,
      'bundle (gzip)': companionContent.length,
    })
    const noGzipLoaded = readReportDir(noGzipReportDir)
    expect(noGzipLoaded.invalid).toEqual([])
    expect(noGzipLoaded.gates[0]?.metrics?.artifacts).toEqual([
      { name: 'bundle', scope: 'measure', bytes: rawContent.length },
      { name: 'bundle (gzip)', scope: 'measure', bytes: companionContent.length },
    ])

    // One literal `bundle (gzip)` label measured with `--gzip` emits a single paired artifact metric
    // while keeping the unchanged flat JSON encoding (`bundle (gzip)` + `bundle (gzip) (gzip)`).
    const withGzipReportDir = join(dir, 'report-with-gzip')
    const withGzipJson = join(dir, 'literal-gzip.json')
    const withGzipRun = runCmd(
      [
        'node',
        CLI,
        'size',
        'measure',
        '--gzip',
        '--json',
        '--out',
        withGzipJson,
        'bundle (gzip)=a.js',
      ],
      dir,
      { ...process.env, STANDARDS_REPORT_DIR: withGzipReportDir },
    )
    expect({ exitCode: withGzipRun.exitCode, output: withGzipRun.output }).toMatchObject({
      exitCode: 0,
    })
    const flatWithGzip = readSizeFile(withGzipJson)
    const doubleGzipBytes = flatWithGzip.get('bundle (gzip) (gzip)') ?? 0
    expect(flatWithGzip.get('bundle (gzip)')).toBe(rawContent.length)
    expect(doubleGzipBytes).toBeGreaterThan(0)
    const withGzipLoaded = readReportDir(withGzipReportDir)
    expect(withGzipLoaded.invalid).toEqual([])
    expect(withGzipLoaded.gates[0]?.metrics?.artifacts).toEqual([
      {
        name: 'bundle (gzip)',
        scope: 'measure',
        bytes: rawContent.length,
        gzipBytes: doubleGzipBytes,
      },
    ])

    // Measuring `bundle` with `--gzip` alongside a literal `bundle (gzip)` still fails closed on collision.
    await expect(
      measureArtifacts(dir, ['bundle=a.js', 'bundle (gzip)=b.js'], { gzip: true }),
    ).rejects.toThrow('duplicate artifact label "bundle (gzip)"')

    // Imported head/base flat maps follow the explicit ` (gzip)` suffix convention regardless of key order.
    expect(
      extractArtifactSizes(
        new Map([
          ['bundle (gzip)', 40],
          ['bundle', 100],
        ]),
        'head',
      ),
    ).toEqual([{ name: 'bundle', scope: 'head', bytes: 100, gzipBytes: 40 }])

    expect(extractArtifactSizes(new Map([['bundle (gzip)', 40]]), 'base')).toEqual([
      { name: 'bundle (gzip)', scope: 'base', bytes: 40 },
    ])

    expect(
      extractArtifactSizes(
        new Map([
          ['bundle (gzip)', rawContent.length],
          ['bundle (gzip) (gzip)', doubleGzipBytes],
        ]),
        'head',
      ),
    ).toEqual([
      {
        name: 'bundle (gzip)',
        scope: 'head',
        bytes: rawContent.length,
        gzipBytes: doubleGzipBytes,
      },
    ])

    expect(
      extractArtifactSizes(
        new Map([
          ['a', 100],
          ['a (gzip)', 40],
          ['a (gzip) (gzip)', 20],
        ]),
        'head',
      ),
    ).toEqual([
      { name: 'a', scope: 'head', bytes: 100, gzipBytes: 40 },
      { name: 'a (gzip) (gzip)', scope: 'head', bytes: 20 },
    ])
  })

  test('measures raw and already-compressed large sparse files via lstat without buffering into memory', () => {
    const dir = join(scratch, 'measure-sparse')
    mkdirSync(dir, { recursive: true })
    const threeGiB = 3 * 1024 * 1024 * 1024
    const sparseRaw = join(dir, 'huge.bin')
    const sparseTgz = join(dir, 'huge.tgz')
    writeFileSync(sparseRaw, '')
    truncateSync(sparseRaw, threeGiB)
    writeFileSync(sparseTgz, '')
    truncateSync(sparseTgz, threeGiB)
    const reportDir = join(dir, 'report-dir')

    const rawRun = runCmd(['node', CLI, 'size', 'measure', '--json', 'raw=huge.bin'], dir, {
      ...process.env,
      STANDARDS_REPORT_DIR: reportDir,
    })
    expect({ exitCode: rawRun.exitCode, output: rawRun.output }).toMatchObject({ exitCode: 0 })
    expect(JSON.parse(rawRun.stdout)).toEqual({ raw: threeGiB })

    const tgzRun = runCmd(
      ['node', CLI, 'size', 'measure', '--gzip', '--json', 'archive=huge.tgz'],
      dir,
      { ...process.env, STANDARDS_REPORT_DIR: reportDir },
    )
    expect({ exitCode: tgzRun.exitCode, output: tgzRun.output }).toMatchObject({ exitCode: 0 })
    expect(JSON.parse(tgzRun.stdout)).toEqual({ archive: threeGiB })

    const records = readReportDir(reportDir)
    expect(records.invalid).toEqual([])
    expect(records.gates).toHaveLength(2)
    expect(records.gates[0]?.status).toBe('pass')
    expect(records.gates[1]?.status).toBe('pass')
  })

  test('fails closed on missing files, empty files, symlinks, unreadable gzip input, duplicate labels, and malformed JSON', async () => {
    const dir = join(scratch, 'measure-bad')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'empty.js'), '')
    writeFileSync(join(dir, 'real.js'), 'ok')
    symlinkSync(join(dir, 'real.js'), join(dir, 'link.js'))

    await expect(measureArtifacts(dir, [], { gzip: false })).rejects.toThrow('at least one')
    await expect(measureArtifacts(dir, ['missing.js'], { gzip: false })).rejects.toThrow(
      'not found',
    )
    await expect(measureArtifacts(dir, ['empty.js'], { gzip: false })).rejects.toThrow('is empty')
    await expect(measureArtifacts(dir, ['link.js'], { gzip: false })).rejects.toThrow(
      'must be a regular file',
    )
    await expect(
      measureArtifacts(dir, ['dup=real.js', 'dup=real.js'], { gzip: false }),
    ).rejects.toThrow('duplicate artifact label')

    const unreadable = join(dir, 'unreadable.js')
    writeFileSync(unreadable, 'secret')
    chmodSync(unreadable, 0o000)
    try {
      const gzipErr = runCmd(['node', CLI, 'size', 'measure', '--gzip', 'unreadable.js'], dir)
      expect(gzipErr.exitCode).toBe(2)
      expect(gzipErr.stderr).toContain('cannot measure gzip size')
      expect(gzipErr.stderr).not.toContain('    at ')
    } finally {
      chmodSync(unreadable, 0o644)
    }

    const badJson = join(dir, 'bad.json')
    writeFileSync(badJson, '{"a": 0}')
    expect(() => readSizeFile(badJson)).toThrow('positive integer')
    writeFileSync(badJson, '{}')
    expect(() => readSizeFile(badJson)).toThrow('missing measurements')

    const badCli = runCmd(['node', CLI, 'size', 'unknown'], dir)
    expect(badCli.exitCode).toBe(2)
    expect(badCli.stderr).toContain('unknown subcommand')

    const delayedCloseFile = join(dir, 'delayed-close.js')
    writeFileSync(delayedCloseFile, 'export const delayed = true;\n')
    const failingStream = createReadStream(delayedCloseFile, {
      fs: {
        open: fsOpen,
        read: fsRead,
        close(fd, callback) {
          fsClose(fd, () => {
            setTimeout(() => callback(new Error('delayed close failure')), 15)
          })
        },
      },
    })
    await expect(
      measureGzipStream(failingStream, 'delayed-close.js', delayedCloseFile),
    ).rejects.toThrow('cannot measure gzip size of "delayed-close.js"')

    expect(summarizeSizes(new Map([['a', 100]]), new Map([['a', 100]]))).toContain('0 B vs base')
  })
})
