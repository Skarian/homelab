#!/usr/bin/env node
import { backUp } from './backup.ts'
import { deploy } from './deploy.ts'
import { enroll } from './enroll.ts'
import { enterLabRepo } from './lab.ts'
import { restore } from './restore.ts'
import { CommandFailed } from './run.ts'
import { setup } from './setup/setup.ts'
import { update } from './update.ts'

const [command, ...options] = process.argv.slice(2)
const [name = '', option] = options

process.on('uncaughtException', (error) => {
  if (!(error instanceof CommandFailed)) console.error(error)
  process.exit(error instanceof CommandFailed ? error.status : 1)
})

if (command === 'setup' && options.length === 0) {
  await setup()
} else if (command === 'enroll' && options.length === 0) {
  enterLabRepo()
  enroll()
} else if (command === 'deploy' && options.length <= 1) {
  enterLabRepo()
  deploy(name)
} else if (command === 'deploy' && options.length === 2 && option === '--use-new-disks') {
  enterLabRepo()
  deploy(name, true)
} else if (command === 'backup' && options.length === 1) {
  enterLabRepo()
  backUp(name)
} else if (command === 'backup' && options.length === 2 && option === '--shut-down') {
  enterLabRepo()
  backUp(name, true)
} else if (command === 'restore' && [1, 2].includes(options.length)) {
  enterLabRepo()
  await restore(name, option)
} else if (command === 'update' && options.length === 1) {
  enterLabRepo()
  await update(name)
} else if (command === 'update' && options.length === 2 && option === '--yes') {
  enterLabRepo()
  await update(name, true)
} else {
  console.error(`homelab setup             connect your accounts and create your lab repo
homelab enroll            add newly installed servers
homelab deploy            deploy every server
homelab deploy <server>   deploy one server
homelab deploy <server> --use-new-disks
                          wipe its new blank disks and use them for VM storage
homelab backup <vm>       back up a VM now
homelab backup <vm> --shut-down
                          turn a VM off, then back it up
homelab restore <vm>      choose a backup and restore it
homelab restore <vm> <time>
                          restore the backup from that time
homelab update <server>   back up its VMs, install updates and restart it
homelab update <server> --yes
                          update without asking first`)
  process.exit(1)
}
