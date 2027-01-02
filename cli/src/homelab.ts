#!/usr/bin/env node
import { deploy } from './deploy.ts'
import { enroll } from './enroll.ts'
import { enterLabRepo } from './run.ts'

const [command, ...names] = process.argv.slice(2)

if (command === 'enroll' && names.length === 0) {
  enterLabRepo()
  enroll()
} else if (command === 'deploy' && names.length <= 1) {
  enterLabRepo()
  deploy(names[0])
} else {
  console.error(`homelab enroll            add newly installed servers
homelab deploy            deploy every server
homelab deploy <server>   deploy one server`)
  process.exit(1)
}
