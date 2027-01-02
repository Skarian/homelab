#!/usr/bin/env node
import { deploy } from './deploy.mjs'
import { enroll } from './enroll.mjs'
import { enterLabRepo } from './run.mjs'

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
