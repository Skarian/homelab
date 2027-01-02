#!/usr/bin/env node
import { deploy } from './deploy.ts'
import { enroll } from './enroll.ts'
import { enterLabRepo } from './lab.ts'
import { CommandFailed } from './run.ts'
import { setup } from './setup/setup.ts'

const [command, ...options] = process.argv.slice(2)
const [server, useDisk, disk] = options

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
  deploy(server)
} else if (command === 'deploy' && options.length === 3 && useDisk === '--use-disk') {
  enterLabRepo()
  deploy(server, disk)
} else {
  console.error(`homelab setup             connect your accounts and create your lab repo
homelab enroll            add newly installed servers
homelab deploy            deploy every server
homelab deploy <server>   deploy one server
homelab deploy <server> --use-disk <disk>
                          wipe a new blank disk and use it for VM storage`)
  process.exit(1)
}
