import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_LINE_BUFFER_CHARS,
  MAX_UNIQUE_WARNINGS,
  MAX_WARNING_LINE_CHARS,
  createLogScanner,
  extractWarningsFromText,
  redactSecrets,
  scanLogFile,
} from '../src/report-warnings.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-report-warnings-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('report warning and runtime-error extraction', () => {
  test('extracts real Vite/Rolldown, Astro, esbuild, Cargo, tsc, Go, Node, and GitHub warnings', () => {
    const log = [
      '\u001b[33m\u001b[33m[INEFFECTIVE_DYNAMIC_IMPORT] \u001b[0m../packages/editor/dist/index.js is dynamically imported by ../packages/tree-sitter/dist/editorSyntaxBinding.js',
      '\u001b[33m[plugin builtin:vite-reporter] ',
      '(!) Some chunks are larger than 500 kB after minification. Consider:',
      '- Using dynamic import() to code-split the application',
      '- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.\u001b[39m',
      '16:01:38 [WARN] [vite] [plugin builtin:vite-reporter] ',
      '(!) Some chunks are larger than 500 kB after minification. Consider:',
      '- Using dynamic import() to code-split the application',
      'new URL("../lib/web-tree-sitter.wasm",import.meta.url) doesn\'t exist at build time, it will remain unchanged to be resolved at runtime.',
      '▲ [WARNING] Duplicate key "foo" in object literal [duplicate-object-key]',
      '',
      '    src/index.ts:12:4:',
      '      12 │     foo: 2,',
      'warning: unused variable: `count`',
      '  --> src/lib.rs:14:9',
      '   |',
      '14 |     let count = 0;',
      'warning: field `old` is never read',
      '  --> src/lib.rs:20:5',
      'warning: `demo` (lib) generated 2 warnings (run `cargo fix --lib -p demo` to apply 1 suggestion)',
      'warning: 2 warnings emitted',
      'src/app.ts(10,3): warning TS6133: unused local',
      'src/app.ts:12:5 - warning TS6196: unused type',
      'go: warning: "./..." matched no packages',
      'wasm-ld: warning: function signature mismatch',
      'src/native.c:44:12: warning: implicit conversion loses integer precision',
      '(node:2236) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
      '(Use `node --trace-deprecation ...` to show where the warning was created)',
      '(node:9999) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
      '(Use `node --trace-deprecation ...` to show where the warning was created)',
      '::warning file=src/index.ts,line=8::Deprecated helper used',
    ].join('\n')

    const result = extractWarningsFromText(log)
    expect(result.scanIncompleteReason).toBeUndefined()
    // 1 ineffective import + 2 vite-reporter blocks + 1 vite url + 1 esbuild + 2 cargo (summaries excluded)
    // + 2 tsc + 3 go/ld/c + 2 node deprecation (deduped to 1 with ×2) + 1 gh ::warning:: = 15
    expect(result.totalWarnings).toBe(15)
    expect(result.warningsText).toContain('[INEFFECTIVE_DYNAMIC_IMPORT]')
    expect(result.warningsText).toContain('[plugin builtin:vite-reporter]\n(!) Some chunks')
    expect(result.warningsText).toContain('▲ [WARNING] Duplicate key "foo"')
    expect(result.warningsText).toContain(
      'warning: unused variable: `count`\n  --> src/lib.rs:14:9',
    )
    expect(result.warningsText).toContain(
      'warning: field `old` is never read\n  --> src/lib.rs:20:5',
    )
    expect(result.warningsText).not.toContain('generated 2 warnings')
    expect(result.warningsText).not.toContain('2 warnings emitted')
    expect(result.warningsText).toContain(
      '(×2) (node) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
    )
    expect(result.warningsText).not.toContain('trace-deprecation')
    expect(result.warningsText).toContain(
      '::warning file=src/index.ts,line=8::Deprecated helper used',
    )
  })

  test('rejects Rolldown errors, bare mixed-use codes, and ordinary build/test noise', () => {
    const noise = [
      '[plugin vite:esbuild]',
      'Error: Transform failed with 1 error',
      '[plugin custom] Parse failure in src/a.ts',
      '[PARSE_ERROR] Unexpected token',
      '[UNRESOLVED_IMPORT] "./missing" is imported by "src/index.ts"',
      '[INFO] Build started',
      '[PASS] tests/warnings.test.ts',
      '✓ emits warning on invalid config [1.20ms]',
      '✖ 0 problems (0 errors, 0 warnings)',
      'Found 0 warnings.',
      '$ standards oxlint --deny-warnings',
      '+ echo "::warning::script trace must not match"',
      'echo "::warning::not a real command"',
      'hint: to use in all of your new repositories, which will suppress this warning,',
      'warning: build failed, waiting for other jobs to finish...',
    ].join('\n')

    const clean = extractWarningsFromText(noise)
    expect(clean.totalWarnings).toBe(0)
    expect(clean.warningsText).toBeUndefined()

    // Mixed-use UNRESOLVED_IMPORT matches only with explicit warning severity.
    const explicit = extractWarningsFromText(
      '(!) [UNRESOLVED_IMPORT] "virtual:mod" is treated as external dependency\n',
    )
    expect(explicit.totalWarnings).toBe(1)
  })

  test('captures runtime test errors logged during a real passing test child process', () => {
    const script = [
      'console.error(\'Warning: Each child in a list should have a unique "key" prop.\')',
      "console.error('An update to Widget inside a test was not wrapped in act(...)')",
      "console.error('UnhandledPromiseRejection: boom\\n    at run (/app/test.ts:10:5)')",
      "console.error('console.error: failed to load preview')",
      "console.error('pageerror: TypeError: cannot read properties of undefined')",
      "console.error('plain untagged stderr log should not trigger')",
    ].join('\n')
    const run = Bun.spawnSync(['node', '-e', script], { stdout: 'pipe', stderr: 'pipe' })
    expect(run.exitCode).toBe(0)

    const scanner = createLogScanner()
    scanner.pushChunk('stdout', run.stdout)
    scanner.pushChunk('stderr', run.stderr)
    const result = scanner.finalize()

    expect(result.totalWarnings).toBe(5)
    expect(result.warningsText).toContain('Warning: Each child in a list')
    expect(result.warningsText).toContain(
      'An update to Widget inside a test was not wrapped in act',
    )
    expect(result.warningsText).toContain(
      'UnhandledPromiseRejection: boom\n    at run (/app/test.ts:10:5)',
    )
    expect(result.warningsText).toContain('console.error: failed to load preview')
    expect(result.warningsText).toContain(
      'pageerror: TypeError: cannot read properties of undefined',
    )
    expect(result.warningsText).not.toContain('plain untagged stderr log')
  })

  test('keeps stdout and stderr multi-line blocks isolated and flushes unterminated EOF lines', () => {
    const scanner = createLogScanner()
    scanner.pushChunk('stderr', '[plugin builtin:vite-reporter]\n')
    scanner.pushChunk('stdout', '.capture/assets/tree-sitter-html.wasm 18.38 kB\n')
    scanner.pushChunk('stderr', '(!) Some chunks are larger than 500 kB\n')
    scanner.pushChunk('stdout', '.capture/assets/tree-sitter-json.wasm 21.25 kB\n')
    scanner.pushChunk('stderr', '- Using dynamic import() to code-split\n')
    // Unterminated final line without trailing newline:
    scanner.pushChunk('stderr', 'go: warning: trailing eof warning')
    const result = scanner.finalize()

    expect(result.totalWarnings).toBe(2)
    expect(result.warningsText).toContain(
      '[plugin builtin:vite-reporter]\n(!) Some chunks are larger than 500 kB\n- Using dynamic import() to code-split',
    )
    expect(result.warningsText).toContain('go: warning: trailing eof warning')
    expect(result.warningsText).not.toContain('tree-sitter-html.wasm')
  })

  test('resolves carriage-return progress overwrites and redacts secrets before truncation', () => {
    const padding = 'x'.repeat(MAX_WARNING_LINE_CHARS - 20)
    const secret = 'ghp_1234567890abcdef1234567890'
    const envSecret = 'super-secret-ci-token-987654'
    const line = `spinner 10%\rspinner 50%\rgo: warning: ${padding} Bearer ${secret} https://user:pass@example.com/a ${envSecret}\n`

    const result = extractWarningsFromText(line, {
      env: { GITHUB_TOKEN: envSecret },
    })
    expect(result.totalWarnings).toBe(1)
    expect(result.warningsText).not.toContain('ghp_')
    expect(result.warningsText).not.toContain('1234567890abcdef')
    expect(result.warningsText).not.toContain('user:pass')
    expect(result.warningsText).not.toContain(envSecret)
    expect(result.warningsText).not.toContain('spinner 10%')
    expect((result.warningsText ?? '').length).toBeLessThanOrEqual(MAX_WARNING_LINE_CHARS)

    expect(
      redactSecrets(
        'auth Bearer tok_abc https://alice:pw@git.example/repo npm_1234567890ab github_pat_1234567890ab',
      ),
    ).toBe('auth Bearer [REDACTED] https://[REDACTED]@git.example/repo [REDACTED] [REDACTED]')
  })

  test('drops oversized >16 KiB lines without retaining prefixes and marks scan incomplete', () => {
    const huge = `go: warning: ${'a'.repeat(MAX_LINE_BUFFER_CHARS)} ghp_secret1234567890\n`
    const result = extractWarningsFromText(`${huge}go: warning: normal after huge\n`)

    expect(result.droppedOversizedLines).toBe(1)
    expect(result.scanIncompleteReason).toContain('dropped 1 oversized line exceeding 16 KiB')
    expect(result.totalWarnings).toBe(1)
    expect(result.warningsText).toContain('go: warning: normal after huge')
    expect(result.warningsText).toContain('[scan incomplete:')
    expect(result.warningsText).not.toContain('aaaa')
    expect(result.warningsText).not.toContain('ghp_')
    expect(result.excerpt).toContain('[omitted oversized line (>16 KiB)]')
  })

  test('caps unique stored warnings at 50 while preserving exact total count and omission marker', () => {
    const lines = Array.from(
      { length: MAX_UNIQUE_WARNINGS + 10 },
      (_, i) => `go: warning: msg-${i}`,
    )
    const result = extractWarningsFromText(lines.join('\n'))

    expect(result.totalWarnings).toBe(MAX_UNIQUE_WARNINGS + 10)
    expect(result.warningsText).toContain('go: warning: msg-0')
    expect(result.warningsText).toContain(`go: warning: msg-${MAX_UNIQUE_WARNINGS - 1}`)
    expect(result.warningsText).not.toContain(`go: warning: msg-${MAX_UNIQUE_WARNINGS}`)
    expect(result.warningsText).toContain('... (additional warnings omitted)')
  })

  test('scanLogFile streams a file cleanly across chunk boundaries', async () => {
    const logPath = join(scratch, 'stream.log')
    const filler = `${'info: ok line\n'.repeat(6000)}`
    writeFileSync(logPath, `${filler}go: warning: streamed warning\n`)

    const result = await scanLogFile(logPath)
    expect(result.totalWarnings).toBe(1)
    expect(result.warningsText).toBe('go: warning: streamed warning')
    expect(result.scanIncompleteReason).toBeUndefined()
  })

  test('does not let completed plugin warnings swallow next (!), ignores bodyless Astro error headers, preserves start order across streams, and discards fragments on forced close', () => {
    // Completed plugin warning followed by (!) counts as 2 distinct warnings.
    const adjacent = extractWarningsFromText(
      '[plugin vite:demo] warning: first diagnostic\n(!) second diagnostic\n',
    )
    expect(adjacent.totalWarnings).toBe(2)

    // Bodyless Astro plugin header followed by an Error is NOT counted as a warning.
    const astroError = extractWarningsFromText(
      '16:01:38 [WARN] [vite] [plugin vite:esbuild]\nError: Transform failed with 1 error\n',
    )
    expect(astroError.totalWarnings).toBe(0)

    // First-seen start order is preserved across streams under the 50-entry retention cap.
    const multiStream = createLogScanner()
    multiStream.pushChunk('stdout', 'warning: first observed\n')
    for (let i = 0; i < MAX_UNIQUE_WARNINGS; i += 1) {
      multiStream.pushChunk('stderr', `go: warning: stderr-${i}\n`)
    }
    const multiResult = multiStream.finalize()
    expect(multiResult.totalWarnings).toBe(MAX_UNIQUE_WARNINGS + 1)
    expect(multiResult.warningsText).toContain('warning: first observed')
    expect(multiResult.warningsText).not.toContain(`go: warning: stderr-${MAX_UNIQUE_WARNINGS - 1}`)
    expect(multiResult.warningsText).toContain('... (additional warnings omitted)')

    // Same warning started early on stdout and repeated on stderr after the 50-entry cap marks its count partial (×1+).
    const crossCap = createLogScanner()
    crossCap.pushChunk('stdout', '(!) repeat diagnostic\n')
    for (let i = 0; i < MAX_UNIQUE_WARNINGS; i += 1) {
      crossCap.pushChunk('stderr', `go: warning: cap-${i}\n`)
    }
    crossCap.pushChunk('stderr', '(!) repeat diagnostic\nordinary line\n')
    const crossCapResult = crossCap.finalize()
    expect(crossCapResult.totalWarnings).toBe(MAX_UNIQUE_WARNINGS + 2)
    expect(crossCapResult.warningsText).toContain('(×1+) (!) repeat diagnostic')

    // Forced incomplete close discards unterminated fragments so split credentials cannot leak.
    const forced = createLogScanner()
    forced.pushChunk('stderr', 'go: warning: completed line\n')
    forced.pushChunk('stderr', 'go: warning: cut off fragment ghp_halfsecre')
    forced.markIncomplete('pipe drain timed out')
    const forcedResult = forced.finalize()
    expect(forcedResult.totalWarnings).toBe(1)
    expect(forcedResult.warningsText).toContain('[scan incomplete: pipe drain timed out]')
    expect(forcedResult.warningsText).not.toContain('cut off fragment')
    expect(forcedResult.excerpt).not.toContain('cut off fragment')
  })
})
