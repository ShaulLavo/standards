import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

  test('parses native cargo audit --json CVSS vectors (3.1, 3.0, 4.0, 2.0) and unknown fallback', () => {
    const sample = JSON.stringify({
      database: { 'advisory-count': 1, 'last-commit': '0000000', 'last-updated': '2026-01-01' },
      lockfile: { 'dependency-count': 2 },
      settings: {
        target_arch: [],
        target_os: [],
        severity: null,
        ignore: [],
        informational_security: [],
      },
      vulnerabilities: {
        found: true,
        count: 5,
        list: [
          {
            advisory: {
              id: 'RUSTSEC-2026-0001',
              package: 'openssl',
              title: 'Critical buffer overflow',
              cvss: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0002',
              package: 'hyper',
              title: 'High CVSS 3.0 issue',
              cvss: 'CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0003',
              package: 'ring',
              title: 'Critical CVSS 4.0 issue',
              cvss: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0004',
              package: 'legacy',
              title: 'High CVSS 2.0 issue',
              cvss: 'AV:N/AC:L/Au:N/C:P/I:P/A:P',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0005',
              package: 'time',
              title: 'Unspecified severity issue',
              cvss: null,
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0006',
              package: 'incomplete-v31',
              title: 'Incomplete CVSS 3.1 vector',
              cvss: 'CVSS:3.1/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0007',
              package: 'incomplete-v30',
              title: 'Incomplete CVSS 3.0 vector',
              cvss: 'CVSS:3.0/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0008',
              package: 'incomplete-zero-v31',
              title: 'Incomplete zero-impact CVSS 3.1 vector',
              cvss: 'CVSS:3.1/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N',
            },
          },
          {
            advisory: {
              id: 'RUSTSEC-2026-0009',
              package: 'valid-zero-v31',
              title: 'Valid zero-score CVSS 3.1 vector',
              cvss: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N',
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
          pkg: 'hyper',
          severity: 'high',
          title: 'High CVSS 3.0 issue',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0003',
          pkg: 'ring',
          severity: 'critical',
          title: 'Critical CVSS 4.0 issue',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0004',
          pkg: 'legacy',
          severity: 'high',
          title: 'High CVSS 2.0 issue',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0005',
          pkg: 'time',
          severity: 'unknown',
          title: 'Unspecified severity issue',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0006',
          pkg: 'incomplete-v31',
          severity: 'unknown',
          title: 'Incomplete CVSS 3.1 vector',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0007',
          pkg: 'incomplete-v30',
          severity: 'unknown',
          title: 'Incomplete CVSS 3.0 vector',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0008',
          pkg: 'incomplete-zero-v31',
          severity: 'unknown',
          title: 'Incomplete zero-impact CVSS 3.1 vector',
        },
        {
          ecosystem: 'cargo',
          id: 'RUSTSEC-2026-0009',
          pkg: 'valid-zero-v31',
          severity: 'low',
          title: 'Valid zero-score CVSS 3.1 vector',
        },
      ],
    })
  })

  test('parses govulncheck -json requiring config protocol_version, valid finding frames, and symbol-level reachability', () => {
    // Missing or invalid config header frame is rejected as malformed.
    expect(parseGovulncheckJson('').ok).toBe(false)
    expect(parseGovulncheckJson('{"progress":{"message":"Scanning"}}\n').ok).toBe(false)
    expect(parseGovulncheckJson('{"config":{}}\n').ok).toBe(false)
    // Malformed finding trace field (non-string function) is rejected instead of ignored.
    const malformedTrace = [
      JSON.stringify({ config: { protocol_version: 'v1.0.0' } }),
      JSON.stringify({
        finding: { osv: 'GO-FIXTURE', trace: [{ module: 'example.com/m', function: 42 }] },
      }),
    ].join('\n')
    expect(parseGovulncheckJson(malformedTrace).ok).toBe(false)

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

  test('cargo audit native CVSS 3.1 vector trips --fail-on critical', async () => {
    const project = join(scratch, 'cargo-proj')
    const binDir = join(scratch, 'cargo-bins')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'Cargo.lock'), 'version = 4\n')
    writeFakeBin(
      binDir,
      'cargo',
      `console.log(JSON.stringify({
        vulnerabilities: {
          found: true,
          count: 1,
          list: [{
            advisory: {
              id: 'RUSTSEC-2026-9999',
              package: 'openssl',
              title: 'Native CVSS 3.1 critical issue',
              cvss: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'
            }
          }]
        }
      })); process.exit(1);`,
    )
    const crit = await runAuditCli(['--eco', 'cargo', '--fail-on', 'critical'], project, binDir)
    expect(crit.exitCode).toBe(1)
    expect(crit.stderr).toContain('1 critical (cargo)')

    // Incomplete zero-impact CVSS v3 vector (missing mandatory AV) must map to unknown, never low.
    writeFakeBin(
      binDir,
      'cargo',
      `console.log(JSON.stringify({
        vulnerabilities: {
          found: true,
          count: 1,
          list: [{
            advisory: {
              id: 'RUSTSEC-2026-9998',
              package: 'openssl',
              title: 'Incomplete CVSS vector',
              cvss: 'CVSS:3.1/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N'
            }
          }]
        }
      })); process.exit(1);`,
    )
    const incompleteHigh = await runAuditCli(
      ['--eco', 'cargo', '--fail-on', 'high'],
      project,
      binDir,
    )
    expect(incompleteHigh.exitCode).toBe(1)
    expect(incompleteHigh.stderr).toContain('1 unknown (cargo)')
  })

  test('govulncheck exit 0 deduplicates OSV across modules, ignores import-only findings, and fails closed on malformed frames or nonzero exits', async () => {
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

    // Duplicate symbol-level traces for one OSV across different modules deduplicate to 1.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-2026-0009', summary: 'Called vuln' } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-2026-0009', trace: [{ module: 'example.com/a', package: 'example.com/a/p', function: 'Fn1' }] } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-2026-0009', trace: [{ module: 'example.com/b', package: 'example.com/b/p', function: 'Fn2' }] } }));
       process.exit(0);`,
    )
    const highFail = await runAuditCli(['--fail-on', 'high'], project, binDir)
    expect(highFail.exitCode).toBe(1)
    expect(highFail.stderr).toContain('1 unknown (go)')

    const critPass = await runAuditCli(['--fail-on', 'critical'], project, binDir)
    expect(critPass.exitCode).toBe(0)
    expect(critPass.stdout).toContain('0 critical+ advisories (go)')

    // Malformed config (missing protocol_version), malformed trace field, and nonzero exit 3 all fail closed.
    writeFakeBin(binDir, 'govulncheck', `console.log('{"config":{}}'); process.exit(0);`)
    expect(
      (await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)).exitCode,
    ).toBe(2)

    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-FIXTURE', trace: [{ module: 'example.com/m', function: 42 }] } }));
       process.exit(0);`,
    )
    expect(
      (await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)).exitCode,
    ).toBe(2)

    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       process.exit(3);`,
    )
    expect(
      (await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)).exitCode,
    ).toBe(2)

    // Empty finding trace and non-string osv.summary fail closed with exit 2 and diagnostics.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-FIXTURE', summary: 'Empty trace' } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-FIXTURE', trace: [] } }));
       process.exit(0);`,
    )
    const emptyTrace = await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)
    expect(emptyTrace.exitCode).toBe(2)
    expect(emptyTrace.stderr).toContain('finding trace must be non-empty')

    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-FIXTURE', summary: 42 } }));
       process.exit(0);`,
    )
    const badSummary = await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)
    expect(badSummary.exitCode).toBe(2)
    expect(badSummary.stderr).toContain('invalid osv summary')

    // Malformed second trace frame (function without package/module) fails closed with exit 2.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-FIXTURE', summary: 'Low issue', database_specific: { severity: 'LOW' } } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-FIXTURE', trace: [{ module: 'example.com/m', package: 'example.com/m/p', function: 'Leaf' }, { function: 'Caller' }] } }));
       process.exit(0);`,
    )
    const badSecondFrame = await runAuditCli(['--eco', 'go', '--fail-on', 'high'], project, binDir)
    expect(badSecondFrame.exitCode).toBe(2)
    expect(badSecondFrame.stderr).toContain('invalid finding trace entry')

    // OSV severity item missing score fails closed with exit 2 under --fail-on critical.
    writeFakeBin(
      binDir,
      'govulncheck',
      `console.log(JSON.stringify({ config: { protocol_version: 'v1.0.0' } }));
       console.log(JSON.stringify({ osv: { id: 'GO-FIXTURE', summary: 'Missing score', severity: [{ type: 'CVSS_V3' }] } }));
       console.log(JSON.stringify({ finding: { osv: 'GO-FIXTURE', trace: [{ module: 'example.com/m', package: 'example.com/m/p', function: 'Leaf' }] } }));
       process.exit(0);`,
    )
    const missingSevScore = await runAuditCli(
      ['--eco', 'go', '--fail-on', 'critical'],
      project,
      binDir,
    )
    expect(missingSevScore.exitCode).toBe(2)
    expect(missingSevScore.stderr).toContain('invalid osv severity metadata')
  })

  test('redacts credentials in scanner diagnostics across advisory details, blocking stderr, and failure excerpts', async () => {
    const project = join(scratch, 'secret-proj')
    const binDir = join(scratch, 'secret-bin')
    const advisoryReport = join(scratch, 'secret-advisory-report')
    const blockingReport = join(scratch, 'secret-blocking-report')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'bun.lock'), '')
    const token = 'fixture-only-value-12345'
    writeFakeBin(
      binDir,
      'bun',
      `console.error('scanner rejected settings: Bearer ${token} raw=${token}'); process.exit(2);`,
    )

    const advisory = await runAuditCli([], project, binDir, {
      GITHUB_TOKEN: token,
      STANDARDS_REPORT_DIR: advisoryReport,
    })
    expect(advisory.exitCode).toBe(0)
    const advisoryRecord = readReportDir(advisoryReport).gates[0]
    expect(advisoryRecord?.details).toContain('Bearer \\[REDACTED\\]')
    expect(advisoryRecord?.details).toContain('raw=\\[REDACTED\\]')
    expect(advisoryRecord?.details).not.toContain(token)

    const blocking = await runAuditCli(['--fail-on', 'high'], project, binDir, {
      GITHUB_TOKEN: token,
      STANDARDS_REPORT_DIR: blockingReport,
    })
    expect(blocking.exitCode).toBe(2)
    expect(blocking.stderr).toContain('[REDACTED]')
    expect(blocking.stderr).not.toContain(token)
    const blockingRecord = readReportDir(blockingReport).gates[0]
    expect(blockingRecord?.excerpt).not.toContain(token)
    expect(blockingRecord?.summary).not.toContain(token)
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

  test('bounds oversized scanner output and timeouts via runProcess and kills SIGTERM-ignoring children', async () => {
    const project = join(scratch, 'bound-proj')
    const binDir = join(scratch, 'bound-bin')
    const overflowPidFile = join(scratch, 'overflow.pid')
    const timeoutPidFile = join(scratch, 'timeout.pid')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'bun.lock'), '')

    const origPath = process.env.PATH
    process.env.PATH = `${binDir}${delimiter}${origPath ?? ''}`
    try {
      // Child ignores SIGTERM and floods stdout beyond maxOutputBytes -> must be dead when rejected.
      writeFakeBin(
        binDir,
        'bun',
        `const fs = require('node:fs');
         process.on('SIGTERM', () => {});
         fs.writeFileSync(${JSON.stringify(overflowPidFile)}, String(process.pid));
         process.stdout.write('x'.repeat(5000));
         setInterval(() => {}, 1000);`,
      )
      await expect(
        audit(project, ['--fail-on', 'high'], {
          timeoutMs: 5000,
          maxOutputBytes: 1024,
          killGraceMs: 100,
        }),
      ).rejects.toThrow('output exceeded 1024 bytes')
      assertProcessDead(overflowPidFile)

      // Child ignores SIGTERM and stalls beyond timeoutMs -> must be dead when rejected.
      writeFakeBin(
        binDir,
        'bun',
        `const fs = require('node:fs');
         process.on('SIGTERM', () => {});
         fs.writeFileSync(${JSON.stringify(timeoutPidFile)}, String(process.pid));
         setInterval(() => {}, 1000);`,
      )
      await expect(
        audit(project, ['--fail-on', 'high'], {
          timeoutMs: 600,
          maxOutputBytes: 4096,
          killGraceMs: 100,
        }),
      ).rejects.toThrow('timed out after 600ms')
      assertProcessDead(timeoutPidFile)
    } finally {
      process.env.PATH = origPath
      cleanupPidFile(overflowPidFile)
      cleanupPidFile(timeoutPidFile)
    }
    expect(CLI).toContain('dist/cli.js')
  })
})

function assertProcessDead(pidFile: string): void {
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  expect(Number.isInteger(pid) && pid > 0).toBe(true)
  let alive = false
  try {
    process.kill(pid, 0)
    alive = true
  } catch {
    alive = false
  }
  expect(alive).toBe(false)
}

function cleanupPidFile(pidFile: string): void {
  if (!existsSync(pidFile)) return
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}
