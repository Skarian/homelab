#!/usr/bin/env node
import { deploy } from './deploy.ts'
import { enroll } from './enroll.ts'
import { enterLabRepo } from './lab.ts'
import { CommandFailed } from './run.ts'
import { setup } from './setup/setup.ts'

const [command, ...names] = process.argv.slice(2)

process.on('uncaughtException', (error) => {
  if (!(error instanceof CommandFailed)) console.error(error)
  process.exit(error instanceof CommandFailed ? error.status : 1)
})

if (command === 'setup' && names.length === 0) {
  await setup()
} else if (command === 'enroll' && names.length === 0) {
  enterLabRepo()
  enroll()
} else if (command === 'deploy' && names.length <= 1) {
  enterLabRepo()
  deploy(names[0])
} else {
  console.error(`homelab setup             connect your accounts and create your lab repo
homelab enroll            add newly installed servers
homelab deploy            deploy every server
homelab deploy <server>   deploy one server`)
  process.exit(1)
}
