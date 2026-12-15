import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { entriesSync } from 'tar'
import { GateError } from '../gate.ts'
import { json } from './inputs.ts'
import type { Plan } from './plan.ts'

const PACKED = 'package/package.json'
const SUMS = 'SHA256SUMS'
const OUTPUT = 'release-manifest.json'

function archive(dir: string, tarball: string) {
  const file = join(dir, tarball)
  if (!/^[\w@-][\w@.+-]*\.tgz$/.test(tarball) || !lstatSync(file).isFile())
    throw new GateError(`Unexpected archive path ${tarball}.`)
  const bytes = readFileSync(file)
  const entries: string[] = []
  for (const entry of entriesSync(bytes, { strict: true })) {
    if (entry.path === PACKED && entry.type === 'File') entries.push(entry.text())
  }
  if (entries.length !== 1 || !entries[0]) throw new GateError(`Expected one ${PACKED} in ${file}.`)
  const { name, version } = json(entries[0], file)
  const hash = (algorithm: string) => createHash(algorithm).update(bytes).digest('hex')
  return {
    name,
    version,
    tarball,
    size: bytes.length,
    sha256: hash('sha256'),
    sha512: hash('sha512'),
  }
}

export function writeManifest(
  dir: string,
  out: string,
  repository: string,
  commit: string,
  plan: Plan,
) {
  const files = readdirSync(dir)
  if (files.length !== plan.packages.length)
    throw new GateError('Archive set does not match the release plan.')
  const archives = files.map((file) => archive(dir, file))
  const packages = plan.packages.map(
    ({ name, version, directory, requireGitHead, deferRelease }) => {
      const match = archives.find((pkg) => pkg.name === name && pkg.version === version)
      if (!match) throw new GateError(`Missing archive for ${name}@${version}.`)
      const { tarball, size, sha256, sha512 } = match
      return {
        name,
        version,
        directory,
        tarball,
        size,
        sha256,
        sha512,
        requireGitHead,
        deferRelease,
      }
    },
  )
  const manifest = { version: 1, repository, commit, packages }
  mkdirSync(out, { recursive: true })
  writeFileSync(
    join(out, SUMS),
    packages.map((pkg) => `${pkg.sha256}  ${pkg.tarball}\n`).join(''),
    { flag: 'wx' },
  )
  writeFileSync(join(out, OUTPUT), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  return manifest
}
