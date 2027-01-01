#!/usr/bin/env node
import { alerts, health } from './health.mts'
import { approve, backups, power, restore, staging } from './actions.mts'
import { completion, help, parse, versions } from './commands.mts'
import { doctor } from './doctor.mts'
import { connect } from './setup/connect.mts'
import { addHost } from './setup/host.mts'
import { enrollment } from './enrollment.mts'
import { credentials, options } from './setup/wizard.mts'
import { capacity, devices, hosts, inspectHost, inspectVm, ssh, vms } from './inventory.mts'
import { featureEnable, featureList } from './features.mts'
import { hostName, Lab, vmName } from './lab.mts'
import { instructions, IO, safe, safeStyled, Stop, usage } from './io.mts'
import { formatError } from './ui.mts'
import { update } from './update.mts'
import { logs } from './logs.mts'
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
  if (name === 'connect') return connect(io, key, args)
  if (name === 'logs') return logs(io, args)
  if (area === 'usb') return usb(io, action, key, !!args['dry-run'])
  if (area === 'enrollment') return enrollment(io, action, args)
  if (name === 'host add') return addHost(io, key, args)
  if (name === 'init' || name === 'preflight' || name === 'activate' || area === 'credentials') return credentials(io, options(name, args, parts))

  for (const h of [args.host, args.source, args.to, ...(area === 'host' && key ? [key] : [])])
    usage(h === undefined || hostName.test(h), 'Use an enrolled host name.')
  for (const id of [args.vm, ...((area === 'vm' || name === 'backup restore') && key ? [key] : [])])
    usage(id === undefined || vmName.test(id), 'Use a VM name or numeric ID.')
  const lab = await Lab.open(io, args.repo)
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
    case 'feature list': return featureList(lab)
    case 'feature enable': return featureEnable(lab, key, args)
    case 'staging start': case 'staging status': case 'staging stop': return staging(lab, action, args)
    default: throw new Stop('Unknown command. Run homelab --help.', 'usage', 2)
  }
}

const io = new IO()
const trace = io.diagnostics
const argv = process.argv.slice(2)
io.json = argv.includes('--json')
let command = ''

// Record an ending that skips the normal path, then let Node end as usual.
process.on('uncaughtExceptionMonitor', error => { trace.failure(command || 'CLI', trace.describe(error, true)) })
process.on('exit', code => {
  if (!trace.open) return
  if (!trace.failures.length) trace.stopped('The process exited before the command finished.')
  trace.finish(Number(code))
})
for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]] as const)
  process.on(signal, () => {
    if (trace.open) {
      trace.stopped('Stopped by ' + signal + '.', { signal })
      trace.finish(128 + number)
    }
    process.removeAllListeners(signal)
    if (process.platform === 'win32') process.exit(128 + number)
    process.kill(process.pid, signal)
  })

function read() {
  try { return parse(argv) }
  catch (error) {
    // The words themselves can be pasted credentials. Keep only the reason.
    trace.start('unrecognized', versions.version)
    throw error
  }
}

try {
  const input = read()
  command = input.name
  const local = command === 'logs' && !input.args.run && !input.args.lab
  if (!input.help && command !== 'completion' && !local) trace.start(command, versions.version)
  io.nonInteractive = !!input.args['no-input']
  io.yes = !!input.args.yes
  const result = await run(io, input)
  process.exitCode = result.exit ?? 0
  if (result.exit) trace.failure(command, result.data.issues?.join?.('\n') ?? 'Exited with status ' + result.exit)
  if (io.json) console.log(JSON.stringify({ ok: !result.exit, command, data: result.data, ...diagnosticInfo() }))
  else {
    if (result.text) console.log(safeStyled(result.text))
    reportDiagnostics(result.text)
  }
} catch (error) {
  const err = error instanceof Stop ? error : new Stop(trace.describe(error), 'unexpected')
  const message = trace.clean(err.message)
  const expected = ['usage', 'input_required', 'cancelled'].includes(err.code)
  if (expected) trace.stopped(message, { code: err.code })
  else trace.failure(command || 'CLI', trace.describe(error, true), { code: err.code, exit: err.exit })
  process.exitCode = err.exit
  if (io.json) console.log(JSON.stringify({ ok: false, command, error: { code: err.code, message, ...err.guidance }, ...diagnosticInfo() }))
  else {
    console.error(formatError(message, err.guidance ? instructions(err.guidance) : undefined))
    reportDiagnostics(message)
  }
} finally { trace.finish(Number(process.exitCode ?? 0)) }

function diagnosticInfo() {
  return trace.failures.length || trace.problem ? { diagnostics: { id: trace.id, file: trace.path, problem: trace.problem, errors: trace.failures } } : {}
}

function reportDiagnostics(shown: string) {
  // Surface errors even when a higher layer has recovered or given more
  // specific guidance. Stack traces remain in the private file.
  for (const failure of new Set(trace.failures)) {
    const message = failure.slice(failure.indexOf('\n') + 1)
    if (!shown.includes(message) && !message.includes('\n    at ') && !failure.startsWith(command + '\n'))
      console.error(safe(failure))
  }
  if (trace.path && trace.failures.length) console.error('Private log  ' + safe(trace.path))
  if (trace.problem) console.error(safe(trace.problem))
}
