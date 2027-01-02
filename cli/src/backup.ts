import { run } from './run.ts'
import { findVm } from './vm.ts'

export function backUp(name: string, shutDown = false): void {
  const { server, number } = findVm(name)
  if (shutDown) {
    const turnOff = `qm status ${number} | grep -q stopped || qm shutdown ${number} --timeout 300`
    run('ssh', `root@${server}`, turnOff)
  }
  const options = "--storage backups --mode snapshot --notes-template '{{guestname}}'"
  run('ssh', `root@${server}`, `vzdump ${number} ${options}`)
}
