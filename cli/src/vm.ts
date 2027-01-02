import { existsSync, readdirSync } from 'node:fs'
import { fail, read } from './run.ts'

export interface Vm {
  server: string
  number: string
}

export function findVm(name: string): Vm {
  const server = readdirSync('servers').find((folder) => existsSync(`servers/${folder}/${name}.tf`))
  if (!server || name === 'server') fail(`There is no ${name}.tf in servers/`)
  const vms = read('ssh', `root@${server}`, 'qm', 'list').split('\n')
  const number = vms.map((line) => line.trim().split(/\s+/)).find((vm) => vm[1] === name)?.[0]
  if (!number) fail(`${name} isn't on ${server} yet. Run: homelab deploy ${server}`)
  return { server, number }
}
