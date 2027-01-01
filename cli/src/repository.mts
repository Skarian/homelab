import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, decode, hex, IO, isId, repoPattern, Stop, usage } from './io.mts'
import { standaloneCopy as copy } from './setup/standalone-copy.mts'

export type Target = { repo: string, id?: number, local?: boolean }

const profile = (io: IO, pending: boolean) =>
  join(io.home, '.config', 'homelab', pending ? 'creating.json' : 'repository.json')

// Only an owner/name and its immutable GitHub ID. Domains and vault bindings
// still come from GitHub and the private receipt on every invocation.
export function remembered(io: IO, pending = false): Target | undefined {
  const path = profile(io, pending)
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    check(stat.isFile() && stat.size < 2048, 'Expected a regular repository file.')
    const saved = decode(readFileSync(path, 'utf8'))
    check(typeof saved?.repo === 'string' && repoPattern.test(saved.repo) && isId(saved.id), 'Invalid repository or ID.')
    return { repo: saved.repo, id: saved.id }
  } catch (err) {
    throw new Stop(copy.invalidProfileError(path) + '\n' + io.diagnostics.capture('Read saved repository', err))
  }
}

export function remember(io: IO, repo: string, id: number, pending = false) {
  check(repoPattern.test(repo) && isId(id), 'GitHub did not confirm the repository identity.')
  const path = profile(io, pending), temp = path + '.' + hex(12)
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const stat = lstatSync(path, { throwIfNoEntry: false })
    check(!stat || stat.isFile(), 'Expected a regular repository file.')
    writeFileSync(temp, JSON.stringify({ repo, id }) + '\n', { mode: 0o600, flag: 'wx' })
    try { renameSync(temp, path) }
    finally { rmSync(temp, { force: true }) }
  } catch (err) {
    throw new Stop(copy.saveProfileError(path) + '\n' + io.diagnostics.capture('Save default repository', err))
  }
}

export function finishCreation(io: IO, id: number) {
  if (remembered(io, true)?.id === id) rmSync(profile(io, true), { force: true })
}

export async function selection(io: IO, explicit?: string): Promise<Target | undefined> {
  const override = explicit ?? process.env.HOMELAB_REPO
  if (override !== undefined) {
    usage(repoPattern.test(override), copy.invalidRepoFormatError)
    io.repoFlag = ' --repo ' + override
    io.diagnostics.event('lab', { repo: override, source: explicit === undefined ? 'HOMELAB_REPO' : '--repo' })
    // Copying a suggested --repo command must not bypass the saved ID
    // check for that same lab. A different name is a one-off selection.
    try {
      const saved = remembered(io)
      if (saved?.repo.toLowerCase() === override.toLowerCase()) return saved
    } catch (error) {
      // The explicit selector is also the recovery path for a broken profile.
      if (!(error instanceof Stop)) throw error
      io.warn(error.message)
    }
    return { repo: override }
  }
  const saved = remembered(io)
  if (saved) {
    io.diagnostics.event('lab', { repo: saved.repo, source: 'saved repository' })
    return saved
  }
  const repo = await io.checkout()
  if (!repo) return
  io.diagnostics.event('lab', { repo, source: 'local checkout' })
  // Only legacy combined roots synchronize a local domain file. In config
  // repositories the neutral placeholder must stay neutral, even in a clone.
  const configOnly = existsSync(join(io.cwd, 'terraform/placement.tf')) &&
    !existsSync(join(io.cwd, 'terraform/platform.tf'))
  return { repo, local: !configOnly }
}

export async function requireTarget(io: IO, explicit?: string): Promise<Target> {
  const target = await selection(io, explicit)
  if (!target) throw new Stop(io.interactive ? copy.missingRepoError : copy.nonInteractiveRepoError, 'input_required', 3)
  return target
}
