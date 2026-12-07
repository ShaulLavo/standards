import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  audit,
  parseBunAuditJson,
  parseCargoAuditJson,
  parseGovulncheckJson,
} from '../src/gates/audit.ts'
import { readReportDir } from '../src/report.ts'
import { CLI, runCliAsync } from './report-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-audit-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function writeFakeBin(dir: string, name: string, script: string): void {
  mkdirSync(dir, { recursive: true })
  const full = join(dir, name)
  writeFileSync(full, `#!/usr/bin/env node\n${script}\n`)
  chmodSync(full, 0o755)
}

function runAuditCli(
  args: readonly string[],
  cwd: string,
  binDir: string,
  extraEnv: Record<string, string> = {},
) {
  return runCliAsync(['audit'].concat(args), cwd, scratch, {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    ...extraEnv,
  })
}

describe('standards audit parsers (captured native output shapes)', () => {
  test('parses unfiltered bun audit --json output', () => {
    const clean = parseBunAuditJson('{}')
    expect(clean).toEqual({ ok: true, advisories: [] })

    const sample = JSON.stringify({
      lodash: [
        { id: 1001, title: 'Prototype Pollution', severity: 'critical', url: 'https://example/1' },
        { id: 1002, title: 'Minor ReDoS', severity: 'low', url: 'https://example/2' },
      ],
      minimist: [{ id: 1003, title: 'High Issue', severity: 'high', url: 'https://example/3' }],
    })
    const parsed = parseBunAuditJson(sample)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.advisories).toHaveLength(3)
    }
    expect(parseBunAuditJson('not json').ok).toBe(false)
  })

  test('parses cargo audit --json with CVSS mapping and unknown fallback', () => {
    const sample = JSON.stringify({
      vulnerabilities: {
        found: true,
        count: 2,
        list: [
          {
            advisory: {
              id: 'RUSTSEC-2026-0001',
              package: 'openssl',
              title: 'Critical buffer overflow',
              cvss: 9.8,
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0002',
              package: 'time',
              title: 'Unspecified severity issue',
              cvss: null,
            },
          },
        ],
      },
    })
    const parsed = parseCargoAuditJson(sample)
    expect(parsed).toEqual({
      ok: true,
      advisories: [
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0001',
          pkg: 'openssl',
          severity: 'critical',
          title: 'Critical buffer overflow',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0002',
          pkg: 'time',
          severity: 'unknown',
          title: 'Unspecified severity issue',
        },
      ],
    })
  })

  test('parses govulncheck -json requiring config frame and symbol-level trace[0].function reachability', () => {
    // Missing config frame is rejected as malformed.
    expect(parseGovulncheckJson('').ok).toBe(false)
    expect(parseGovulncheckJson('{"progress":{"message":"Scanning"}}\n').ok).toBe(false)

    // Pretty-printed concatenated JSON objects: module-only and import-only findings are ignored;
    // symbol-level finding with trace[0].function is kept.
    const stream = [
      JSON.stringify(
        { config: { protocol_version: 'v1.0.0', scanner_name: 'govulncheck' } },
        null,
        2,
      ),
      JSON.stringify({
        osv: { id: 'GO-2026-0001', summary: 'Import-only advisory (not called)' },
      }),
      JSON.stringify({
        osv: { id: 'GO-2026-0002', summary: 'Reachable symbol vulnerability' },
      }),
      // Module-only finding (no function):
      JSON.stringify({
        finding: { osv: 'GO-2026-0001', trace: [{ module: 'example.com/mod' }] },
      }),
      // Import-only finding (package present, no function):
      JSON.stringify({
        finding: {
          osv: 'GO-2026-0001',
          trace: [{ module: 'example.com/mod', package: 'example.com/mod/pkg' }],
        },
      }),
      // Two symbol-level traces for GO-2026-0002:
      JSON.stringify({
        finding: {
          osv: 'GO-2026-0002',
          trace: [
            { module: 'example.com/vuln', package: 'example.com/vuln/p', function: 'BadCall' },
            { module: 'example.com/app', package: 'example.com/app', function: 'main' },
          ],
        },
      }),
      JSON.stringify({
        finding: {
          osv: 'GO-2026-0002',
          trace: [
            { module: 'example.com/vuln', package: 'example.com/vuln/p', function: 'BadCall2' },
          ],
        },
      }),
    ].join('\n')

    const parsed = parseGovulncheckJson(stream)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.advisories).toHaveLength(2)
      expect(
        parsed.advisories.every((a) => a.id === 'GO-2026-0002' && a.severity === 'unknown'),
      ).toBe(true)
    }
  })
})

describe('standards audit CLI behavior', () => {
  test('filters unfiltered bun audit JSON client-side, stays advisory by default, and enforces --fail-on', async () => {
    const project = join(scratch, 'bun-proj')
    const binDir = join(scratch, 'bun-bins')
    const reportDir = join(scratch, 'bun-report')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'bun.lock'), '')
    writeFakeBin(
      binDir,
      'bun',
      `console.log(JSON.stringify({
        a: [{ id: 1, title: 'Low bug', severity: 'low' }, { id: 2, title: 'High bug', severity: 'high' }],
        b: [{ id: 3, title: 'Critical bug', severity: 'critical' }]
      })); process.exit(1);`,
    )

    // Default advisory mode: filters to high+critical (2 advisories), exits 0, records findings (not warnings).
    const advisory = await runAuditCli([], project, binDir, { STANDARDS_REPORT_DIR: reportDir })
    expect(advisory.exitCode).toBe(0)
    expect(advisory.stdout).toContain('advisory: 1 critical, 1 high (bun)')
    const rec = readReportDir(reportDir).gates[0]
    expect(rec?.status).toBe('pass')
    expect(rec?.metrics).toEqual({ inputs: 1, unit: 'ecosystems', findings: 2 })
    expect(rec?.details).toContain('Critical bug')
    expect(rec?.details).toContain('High bug')
    expect(rec?.details).not.toContain('Low bug')

    // --fail-on critical fails with exit 1 and only reports critical.
    const critOnly = await runAuditCli(['--fail-on', 'critical'], project, binDir)
    expect(critOnly.exitCode).toBe(1)
    expect(critOnly.stderr).toContain('1 critical (bun)')
  })

  test('govulncheck exit 0 with symbol-level findings trips --fail-on high (deduped), while import-only findings pass, and --fail-on critical ignores unknown severity', async () => {
    const project = join(scratch, 'go-proj')
    const binDir = join(scratch, 'go-bins')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'go.mod'), 'module example.com/demo\n')

    // Import-only finding must NOT trip --fail-on low.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-2026-0001', summary: 'Not called' } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-2026-0001', trace: [{ module: 'example.com/m', package: 'example.com/m/p' }] } }));
       process.exit(0);`,
    )
    const importOnly = await runAuditCli(['--fail-on', 'low'], project, binDir)
    expect(importOnly.exitCode).toBe(0)
    expect(importOnly.stdout).toContain('0 low+ advisories (go)')

    // Duplicate symbol-level traces with unknown severity deduplicate to 1, fail --fail-on high, pass --fail-on critical.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-2026-0009', summary: 'Called vuln' } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-2026-0009', trace: [{ module: 'example.com/v', function: 'Fn1' }] } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-2026-0009', trace: [{ module: 'example.com/v', function: 'Fn2' }] } }));
       process.exit(0);`,
    )
    const highFail = await runAuditCli(['--fail-on', 'high'], project, binDir)
    expect(highFail.exitCode).toBe(1)
    expect(highFail.stderr).toContain('1 unknown (go)')

    const critPass = await runAuditCli(['--fail-on', 'critical'], project, binDir)
    expect(critPass.exitCode).toBe(0)
    expect(critPass.stdout).toContain('0 critical+ advisories (go)')
  })

  test('requires Cargo.lock even with --eco cargo, fails closed on zero lockfiles, and distinguishes unavailable from clean', async () => {
    const emptyProj = join(scratch, 'empty-proj')
    mkdirSync(emptyProj, { recursive: true })
    const noLock = await runAuditCli([], emptyProj, join(scratch, 'empty-bin'))
    expect(noLock.exitCode).toBe(2)
    expect(noLock.stderr).toContain('no supported lockfile found')

    const cargoNoLock = await runAuditCli(['--eco', 'cargo'], emptyProj, join(scratch, 'empty-bin'))
    expect(cargoNoLock.exitCode).toBe(2)
    expect(cargoNoLock.stderr).toContain('requires Cargo.lock')

    // Zero completed ecosystems in advisory mode omits metrics.findings and never reports 0 advisories.
    const brokenProj = join(scratch, 'broken-proj')
    const brokenBin = join(scratch, 'broken-bin')
    const brokenReport = join(scratch, 'broken-report')
    mkdirSync(brokenProj, { recursive: true })
    writeFileSync(join(brokenProj, 'bun.lock'), '')
    writeFakeBin(brokenBin, 'bun', "console.error('network down'); process.exit(2);")

    const unavail = await runAuditCli([], brokenProj, brokenBin, {
      STANDARDS_REPORT_DIR: brokenReport,
    })
    expect(unavail.exitCode).toBe(0)
    expect(unavail.stdout).toContain('audit unavailable (0/1 ecosystems scanned)')
    expect(readReportDir(brokenReport).gates[0]?.metrics).toBeUndefined()

    // Same scanner failure fails closed under --fail-on.
    const blockingErr = await runAuditCli(['--fail-on', 'high'], brokenProj, brokenBin)
    expect(blockingErr.exitCode).toBe(2)
  })

  test('bounds oversized scanner output and timeouts via runProcess', async () => {
    const project = join(scratch, 'bound-proj')
    const binDir = join(scratch, 'bound-bin')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'bun.lock'), '')

    // Oversized output fails closed under --fail-on.
    writeFakeBin(binDir, 'bun', "process.stdout.write('x'.repeat(5000));")
    const origPath = process.env.PATH
    process.env.PATH = `${binDir}${delimiter}${origPath ?? ''}`
    try {
      await expect(
        audit(project, ['--fail-on', 'high'], { timeoutMs: 5000, maxOutputBytes: 1024 }),
      ).rejects.toThrow('output exceeded 1024 bytes')

      writeFakeBin(binDir, 'bun', 'setTimeout(() => {}, 5000);')
      await expect(
        audit(project, ['--fail-on', 'high'], { timeoutMs: 120, maxOutputBytes: 4096 }),
      ).rejects.toThrow('timed out after 120ms')
    } finally {
      process.env.PATH = origPath
    }
    expect(CLI).toContain('dist/cli.js')
  })
})
