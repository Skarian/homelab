import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attempt, read, run } from '../run.ts'

const starterFiles = fileURLToPath(new URL('../../new-repo/', import.meta.url))

export function repoExists(name: string): boolean {
  return attempt('gh', ['repo', 'view', name]).status === 0
}

export function isLabRepo(name: string, domain: string): boolean {
  const owner = read('gh', 'api', 'user', '--jq', '.login')
  const file = `repos/${owner}/${name}/contents/domain`
  const { status, output } = attempt('gh', [
    'api',
    file,
    '--header',
    'Accept: application/vnd.github.raw',
  ])
  return status === 0 && output.trim() === domain
}

export function createLabRepo(name: string, domain: string): void {
  const folder = mkdtempSync(join(tmpdir(), 'homelab-'))
  cpSync(starterFiles, folder, { recursive: true })
  const serverSetup = join(folder, 'server.yml')
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions()
  writeFileSync(serverSetup, readFileSync(serverSetup, 'utf8').replace('Etc/UTC', timeZone))
  writeFileSync(join(folder, 'domain'), `${domain}\n`)
  writeFileSync(join(folder, '.gitignore'), '.terraform*\n')
  read('git', '-C', folder, 'init', '--initial-branch', 'main')
  read('git', '-C', folder, 'add', '.')
  read('git', '-C', folder, 'commit', '--message', 'Start the homelab')
  run('gh', 'repo', 'create', name, '--private', '--source', folder, '--push')
  rmSync(folder, { recursive: true, force: true })
}
