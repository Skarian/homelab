import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { labDomain, passwordsItem } from './lab.ts'
import { read, run, runWithInput } from './run.ts'

const serverFiles = new URL('../new-server/', import.meta.url)
const backupVmFiles = new URL('../backup-vm/', import.meta.url)

interface TailscaleStatus {
  Peer?: Record<string, { DNSName: string; Tags?: string[] }>
}

export function enroll(): void {
  run('git', 'fetch', 'origin')
  const enrolled = enrolledServers()
  const servers = newServers(enrolled)
  if (servers.length === 0) console.log('No new servers on Tailscale')
  for (const server of servers) {
    setRootPassword(server)
    const isFirst = enrolled.length === 0 && server === servers[0]
    openPullRequest(server, isFirst ? [serverFiles, backupVmFiles] : [serverFiles])
  }
}

function enrolledServers(): string[] {
  const folders = read('git', 'ls-tree', '--name-only', 'origin/main', 'servers/')
  return folders.split('\n').filter(Boolean)
}

function newServers(enrolled: string[]): string[] {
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

function openPullRequest(server: string, starters: URL[]): void {
  const branch = `enroll-${server}`
  const folder = `servers/${server}`
  run('git', 'switch', '--create', branch, '--no-track', 'origin/main')
  mkdirSync(folder, { recursive: true })
  for (const starter of starters) {
    for (const file of readdirSync(starter)) {
      const content = readFileSync(new URL(file, starter), 'utf8')
        .replaceAll('proxmox-1', server)
        .replaceAll('Etc/UTC', Intl.DateTimeFormat().resolvedOptions().timeZone)
        .replaceAll('example-com', labDomain().replaceAll('.', '-'))
      writeFileSync(`${folder}/${file}`, content)
    }
  }
  run('git', 'add', folder)
  run('git', 'commit', '--message', `Add ${server}`, '--', folder)
  run('git', 'push', '--set-upstream', 'origin', branch)
  run('gh', 'pr', 'create', '--fill')
  run('git', 'switch', '-')
}
