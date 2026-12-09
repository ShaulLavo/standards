import ignore from 'ignore'

/** Whether a root-relative path is excluded. */
export type Excluded = (path: string) => boolean

/**
 * Whether a root-relative path falls under `globs`, matched the way oxlint and oxfmt read
 * `anchoredExcludes`: case-sensitive, `*` within one segment, a matched directory covering its subtree.
 */
export function excludeMatcher(globs: readonly string[]): Excluded {
  const matcher = ignore({ ignorecase: false }).add(globs.map((glob) => `/${glob}`))
  return (path) => matcher.ignores(path)
}
