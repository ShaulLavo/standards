/** An environment variable's value, with an empty value read as unset, as XDG and most tools do. */
export function envSetting(name: string): string | undefined {
  const value = process.env[name]
  return value === '' ? undefined : value
}
