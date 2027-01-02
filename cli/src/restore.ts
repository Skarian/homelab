import { confirm, isCancel, select } from '@clack/prompts'
import { readWithKeys, runWithKeys, secret } from './keys.ts'
import { backupKeysItem, backupLoginsItem, labDomain } from './lab.ts'
import { fail, read } from './run.ts'
import { findVm, type Vm } from './vm.ts'

interface Backup {
  server: string
  vmNumber: string
  date: Date
}

interface Snapshot {
  'backup-id': string
  'backup-time': number
  comment?: string
  size?: number
}

const fingerprint = `$(awk '$1 == "fingerprint" {print $2; exit}' /etc/pve/storage.cfg)`

export async function restore(name: string, time?: string): Promise<void> {
  const vm = findVm(name)
  const backups = listBackups(name, vm.server)
  if (backups.length === 0) fail(`${name} has no backups`)

  if (time) {
    const backup = backups.find(({ date }) => shortTime(date) === time)
    if (!backup) fail(`${name} has no backup from ${time}`)
    restoreBackup(vm, backup)
  } else if (process.stdin.isTTY) {
    const backup = await chooseBackup(name, backups)
    if (backup) restoreBackup(vm, backup)
  } else {
    for (const { server, date } of backups) {
      console.log(
        `${longTime(date)}    from ${server}    homelab restore ${name} ${shortTime(date)}`,
      )
    }
  }
}

function listBackups(name: string, server: string): Backup[] {
  return serversWithLogins()
    .flatMap((owner) => {
      const list = `PBS_PASSWORD="$BACKUP_LOGIN" PBS_FINGERPRINT="${fingerprint}" \
proxmox-backup-client snapshot list --repository ${owner}@pbs@backup:homelab --ns ${owner} --output-format json`
      const login = { BACKUP_LOGIN: secret(backupLoginsItem, owner) }
      const snapshots: Snapshot[] = JSON.parse(readWithKeys(server, login, list))
      return snapshots
        .filter((snapshot) => snapshot.comment === name && snapshot.size)
        .map((snapshot) => ({
          server: owner,
          vmNumber: snapshot['backup-id'],
          date: new Date(snapshot['backup-time'] * 1000),
        }))
    })
    .sort((a, b) => b.date.getTime() - a.date.getTime())
}

function serversWithLogins(): string[] {
  const item = read('op', 'item', 'get', backupLoginsItem, '--vault', labDomain(), '--format=json')
  const { fields = [] }: { fields?: { type: string; label: string }[] } = JSON.parse(item)
  return fields.filter((field) => field.type === 'CONCEALED').map((field) => field.label)
}

async function chooseBackup(name: string, backups: Backup[]): Promise<Backup | undefined> {
  const backup = await select({
    message: `Which backup of ${name} do you want?`,
    options: backups.map((value) => ({
      value,
      label: `${longTime(value.date)}    from ${value.server}`,
    })),
  })
  if (isCancel(backup)) return
  const approved = await confirm({
    message: `Replace everything on ${name} with the backup from ${longTime(backup.date)}?
Anything that changed on it since then will be lost.`,
    initialValue: false,
  })
  return approved === true ? backup : undefined
}

function restoreBackup(vm: Vm, backup: Backup): void {
  const time = backup.date.toISOString().replace('.000', '')
  const script = `set -e
key=$(mktemp)
trap 'rm "$key"; pvesm remove restore' EXIT
echo "$BACKUP_KEY" >"$key"
pvesm add pbs restore --server backup --datastore homelab --namespace ${backup.server} \
--username ${backup.server}@pbs --password "$BACKUP_LOGIN" --fingerprint "${fingerprint}" --encryption-key "$key"
qm stop ${vm.number}
qmrestore restore:backup/vm/${backup.vmNumber}/${time} ${vm.number} --force --start --allow-identity-mismatch`
  const keys = {
    BACKUP_KEY: secret(backupKeysItem, backup.server),
    BACKUP_LOGIN: secret(backupLoginsItem, backup.server),
  }
  runWithKeys(vm.server, keys, script)
}

function longTime(date: Date): string {
  return date.toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })
}

function shortTime(date: Date): string {
  return date.toLocaleString('sv-SE').slice(0, 16).replace(' ', 'T')
}
