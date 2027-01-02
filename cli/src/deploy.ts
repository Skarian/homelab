import { existsSync, readdirSync } from 'node:fs'
import { runWithKeys, secret } from './keys.ts'
import {
  backupKeysItem,
  backupLoginsItem,
  backupTailscaleItem,
  labDomain,
  passwordsItem,
  problemReportsItem,
} from './lab.ts'
import { checkRoom } from './room.ts'
import { fail, read, run, runWithEnv } from './run.ts'

const planFile = '.terraform/deploy.tfplan'

export function deploy(name?: string, useNewDisks = false): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  requirePrivateRepo()
  const allServers = readdirSync('servers')
  const servers = name ? [name] : allServers
  const backupServer = allServers.find((server) => existsSync(`servers/${server}/backup.tf`))
  const reportKey = read('op', 'read', secret(problemReportsItem, 'server key'))
  for (const server of servers) setUpServer(server, reportKey, useNewDisks)
  for (const server of servers) changeVms(server)
  for (const server of servers) setUpVms(server)
  if (!backupServer) return
  setUpBackupVm(backupServer)
  for (const server of servers) scheduleBackups(server)
}

function requirePrivateRepo(): void {
  const repo = JSON.parse(read('gh', 'repo', 'view', '--json', 'name,visibility'))
  if (repo.visibility !== 'PUBLIC') return
  fail(`${repo.name} is public, and its issues would show your homelab's problems.
Make it private in its GitHub settings, then deploy again.`)
}

function setUpServer(server: string, reportKey: string, useNewDisks: boolean): void {
  run('git', 'push', `ssh://root@${server}/srv/lab`, 'main')
  const playbooks = ['server.yml', `servers/${server}/server.yml`]
    .filter((file) => existsSync(file))
    .map((file) => `/srv/lab/${file}`)
  const options = useNewDisks ? ['--extra-vars', 'use_new_disks=yes'] : []
  const connection = ['-t', '-o', 'SendEnv=REPORT_KEY', `root@${server}`]
  runWithEnv(
    { REPORT_KEY: reportKey },
    'ssh',
    ...connection,
    'ansible-playbook',
    ...playbooks,
    ...options,
  )
}

function changeVms(server: string): void {
  Object.assign(process.env, openTofuKeys(server))
  const tofu = ['op', 'run', '--', 'tofu', `-chdir=servers/${server}`] as const
  run(...tofu, 'init')
  run(...tofu, 'plan', `-out=${planFile}`)
  checkRoom(server, read(...tofu, 'show', '-json', planFile))
  run(...tofu, 'apply', planFile)
}

function setUpVms(server: string): void {
  for (const file of readdirSync(`servers/${server}`)) {
    const vm = file.replace(/\.tf$/, '')
    if (['server', 'backup'].includes(vm)) continue
    if (existsSync(`servers/${server}/${vm}.yml`)) setUpVm(server, vm)
  }
}

function setUpVm(server: string, vm: string, keys: Record<string, string> = {}): void {
  const rootPassword = secret(passwordsItem, server)
  const inventory = ['--inventory', '/etc/ansible/vms.proxmox.yml']
  runPlaybook(
    server,
    `servers/${server}/${vm}.yml`,
    { PROXMOX_PASSWORD: rootPassword, ...keys },
    inventory,
  )
}

function setUpBackupVm(server: string): void {
  const logins = ['item', 'get', backupLoginsItem, '--vault', labDomain()]
  setUpVm(server, 'backup', {
    BACKUP_GOOGLE_DRIVE: secret('Google Drive', 'rclone settings'),
    BACKUP_LOGINS: read('op', ...logins, '--reveal', '--format=json'),
    BACKUP_TAILSCALE_ID: secret(backupTailscaleItem, 'client id'),
    BACKUP_TAILSCALE_SECRET: secret(backupTailscaleItem, 'client secret'),
  })
}

function scheduleBackups(server: string): void {
  runPlaybook(server, 'backup-schedule.yml', {
    BACKUP_KEY: secret(backupKeysItem, server),
    BACKUP_LOGIN: secret(backupLoginsItem, server),
  })
}

function runPlaybook(
  server: string,
  file: string,
  keys: Record<string, string>,
  options: string[] = [],
): void {
  runWithKeys(server, keys, 'ansible-playbook', ...options, `/srv/lab/${file}`)
}

function openTofuKeys(server: string): Record<string, string> {
  return {
    AWS_ENDPOINT_URL_S3: secret('OpenTofu', 'storage address'),
    AWS_ACCESS_KEY_ID: secret('OpenTofu', 'access key id'),
    AWS_SECRET_ACCESS_KEY: secret('OpenTofu', 'secret access key'),
    TF_VAR_record_password: secret('OpenTofu', 'encryption password'),
    PROXMOX_VE_PASSWORD: secret(passwordsItem, server),
  }
}
