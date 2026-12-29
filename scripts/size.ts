import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const packDir = mkdtempSync(join(tmpdir(), 'standards-size-pack-'))
try {
  const packOut = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--silent', '--pack-destination', packDir],
    { encoding: 'utf8' },
  ).trim()
  const tarballName = packOut.split(/\r?\n/).at(-1)?.trim()
  if (!tarballName) throw new Error('npm pack did not print a tarball filename.')
  execFileSync(
    'node',
    [
      'dist/cli.js',
      'size',
      'measure',
      '--gzip',
      '--step-summary',
      `tarball=${join(packDir, tarballName)}`,
      'dist/cli.js',
      'dist/fast-check.js',
      'dist/knip-reporter.js',
      'dist/oxlint-plugin.js',
      'dist/react-compiler-plugin.js',
    ],
    { stdio: 'inherit' },
  )
} finally {
  rmSync(packDir, { recursive: true, force: true })
}
