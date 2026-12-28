#!/usr/bin/env node
import { alerts, health } from './health.mts'
import { approve, backups, power, restore, staging } from './actions.mts'
import { completion, help, parse, versions } from './commands.mts'
import { doctor } from './doctor.mts'
import { enrollment } from './enrollment.mts'
import { credentials, options } from './setup/wizard.mts'
import { capacity, devices, hosts, inspectHost, inspectVm, ssh, vms } from './inventory.mts'
import { hostName, Lab, vmName } from './lab.mts'
import { instructions, IO, safe, safeStyled, Stop, usage } from './io.mts'
import { formatError } from './ui.mts'
import { update } from './update.mts'
import { usb } from './usb.mts'
import type { Result } from './output.mts'

async function run(io: IO, input: ReturnType<typeof parse>): Promise<Result> {
  const { name, args, parts } = input
  const [area, action] = name.split(' ')
  const [key] = parts
  if (input.help) return help(name)
  if (name === 'version') return { data: { version: versions.version }, text: 'homelab ' + versions.version }
  if (name === 'completion') return completion(key)
  if (name === 'update') return update(io, !!args.check)
  if (name === 'doctor') return doctor(io, args)
  if (area === 'usb') return usb(io, action, key, !!args['dry-run'])
  if (area === 'enrollment') return enrollment(io, action, args)
  if (name === 'init' || area === 'credentials') return credentials(io, options(name, args, parts))

  for (const h of [args.host, args.source, args.to, ...(area === 'host' && key ? [key] : [])])
    usage(h === undefined || hostName.test(h), 'Use an enrolled host name.')
  for (const id of [args.vm, ...((area === 'vm' || name === 'backup restore') && key ? [key] : [])])
    usage(id === undefined || vmName.test(id), 'Use a VM name or numeric ID.')
  const lab = new Lab(io, args.repo)
  switch (name) {
    case 'status': case 'health': return health(lab, name, !!args.live, args.host)
    case 'host list': return hosts(lab)
    case 'host inspect': return inspectHost(lab, key)
    case 'host capacity': return capacity(lab, key)
    case 'host devices': return devices(lab, key)
    case 'host shutdown': case 'host reboot':
    case 'vm start': case 'vm stop': case 'vm reboot': return power(lab, area, action, key, args)
    case 'vm list': return vms(lab, args.host)
    case 'vm inspect': return inspectVm(lab, key, args.host)
    case 'vm ssh': return ssh(lab, key, args)
    case 'backup list': case 'backup history': return backups(lab, action, args)
    case 'backup restore': return restore(lab, key, args)
    case 'backup approve': return approve(lab, key)
    case 'alerts list': case 'alerts resume': case 'alerts mute': return alerts(lab, action)
    case 'staging start': case 'staging status': case 'staging stop': return staging(lab, action, args)
    default: throw new Stop('Unknown command. Run homelab --help.', 'usage', 2)
  }
}

const io = new IO()
const argv = process.argv.slice(2)
io.json = argv.includes('--json')
let command = ''
try {
  const input = parse(argv)
  command = input.name
  io.nonInteractive = !!input.args['no-input']
  io.yes = !!input.args.yes
  const result = await run(io, input)
  process.exitCode = result.exit ?? 0
  if (io.json) console.log(JSON.stringify({ ok: !result.exit, command, data: result.data }))
  else if (result.text) console.log(safeStyled(result.text))
} catch (error) {
  const err = error instanceof Stop ? error : new Stop('Something went wrong reading a local file or service response. Run homelab doctor to check your setup.')
  process.exitCode = err.exit
  if (io.json) console.log(JSON.stringify({ ok: false, command, error: { code: err.code, message: safe(err.message), ...err.guidance } }))
  else console.error(safeStyled(formatError(err.message, err.guidance ? instructions(err.guidance) : undefined)))
}
