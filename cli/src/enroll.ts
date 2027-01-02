import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { labDomain, passwordsItem, resourceName } from './lab.ts'
import { read, run, runWithInput } from './run.ts'

const starterFiles = new URL('../new-server/', import.meta.url)

interface TailscaleStatus {
  Peer?: Record<string, { DNSName: string; Tags?: string[] }>
}

export function enroll(): void {
  run('git', 'fetch', 'origin')
  const servers = newServers()
  if (servers.length === 0) console.log('No new servers on Tailscale')
  for (const server of servers) {
    setRootPassword(server)
    openPullRequest(server)
  }
}

function newServers(): string[] {
  const enrolled = read('git', 'ls-tree', '--name-only', 'origin/main', 'servers/').split('\n')
  const tailscale: TailscaleStatus = JSON.parse(read('tailscale', 'status', '--json'))
  const machines = Object.values(tailscale.Peer ?? {})
  return machines
    .filter((machine) => machine.Tags?.includes('tag:server'))
    .map((machine) => machine.DNSName.replace(/\..*/, ''))
    .filter((name) => !enrolled.includes(`servers/${name}`))
}

function setRootPassword(server: string): void {
  const password = randomBytes(24).toString('hex')
  run(
    'op',
    'item',
    'edit',
    passwordsItem,
    '--vault',
    labDomain(),
    `${server}[password]=${password}`,
  )
  runWithInput(
    `root:${password}\n`,
    'ssh',
    '-o',
    'StrictHostKeyChecking=accept-new',
    `root@${server}`,
    'chpasswd',
  )
}

function openPullRequest(server: string): void {
  const branch = `enroll-${server}`
  const folder = `servers/${server}`
  run('git', 'switch', '--create', branch, '--no-track', 'origin/main')
  mkdirSync(folder, { recursive: true })
  for (const file of readdirSync(starterFiles)) {
    const content = readFileSync(new URL(file, starterFiles), 'utf8')
      .replaceAll('proxmox-1', server)
      .replaceAll('Etc/UTC', Intl.DateTimeFormat().resolvedOptions().timeZone)
      .replaceAll('example-com-opentofu', resourceName(labDomain(), 'opentofu'))
    writeFileSync(`${folder}/${file}`, content)
  }
  run('git', 'add', folder)
  run('git', 'commit', '--message', `Add ${server}`, '--', folder)
  run('git', 'push', '--set-upstream', 'origin', branch)
  run('gh', 'pr', 'create', '--fill')
  run('git', 'switch', '-')
}
