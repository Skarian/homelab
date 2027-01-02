import { run } from './run.ts'
import { findVm } from './vm.ts'

export const backupOptions = "--storage backups --mode snapshot --notes-template '{{guestname}}'"

export function backUp(name: string, shutDown = false): void {
  const { server, number } = findVm(name)
  if (shutDown) {
    const turnOff = `qm status ${number} | grep -q stopped || qm shutdown ${number} --timeout 300`
    run('ssh', `root@${server}`, turnOff)
  }
  run('ssh', `root@${server}`, `vzdump ${number} ${backupOptions}`)
}
