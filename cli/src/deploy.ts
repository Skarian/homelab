import { existsSync, readdirSync } from 'node:fs'
import {
  backupKeysItem,
  backupLoginsItem,
  backupTailscaleItem,
  labDomain,
  passwordsItem,
} from './lab.ts'
import { checkRoom } from './room.ts'
import { read, run, runWithEnv } from './run.ts'

const planFile = '.terraform/deploy.tfplan'

export function deploy(name?: string, useNewDisks = false): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  const allServers = readdirSync('servers')
  const servers = name ? [name] : allServers
  const backupServer = allServers.find((server) => existsSync(`servers/${server}/backup.tf`))
  for (const server of servers) setUpServer(server, useNewDisks)
  for (const server of servers) changeVms(server)
  for (const server of servers) setUpVms(server)
  if (!backupServer) return
  setUpBackupVm(backupServer)
  for (const server of servers) scheduleBackups(server)
}

function setUpServer(server: string, useNewDisks: boolean): void {
  run('git', 'push', `ssh://root@${server}/srv/lab`, 'main')
  const playbook = `/srv/lab/servers/${server}/server.yml`
  const options = useNewDisks ? ['--extra-vars', 'use_new_disks=yes'] : []
  run('ssh', '-t', `root@${server}`, 'ansible-playbook', playbook, ...options)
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
  const connection = ['-o', 'SendEnv=PROXMOX_PASSWORD BACKUP_*', `root@${server}`]
  const command = ['ssh', ...connection, 'ansible-playbook', ...options, `/srv/lab/${file}`]
  runWithEnv(keys, 'op', 'run', '--', ...command)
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

function secret(item: string, field: string): string {
  return `op://${labDomain()}/${item}/${field}`
}
