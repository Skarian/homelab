import { check, isId, sha256, usage, type Data } from './io.mts'
import { hostName, Lab, vmId, vmName } from './lab.mts'
import { GitHub } from './github.mts'
import { fields, table, utc, type Result } from './output.mts'
import { stable } from './vault.mts'

function dispatched(gh: GitHub, workflow: string, inputs: Data): Result {
  const run = gh.dispatch(workflow, inputs)
  const url = gh.url(run)
  return { data: { workflow, run, url, status: 'dispatched' }, text: 'Requested ' + workflow + ' on main. Follow the result at ' + url }
}

// deploy/power.py uses Python's default JSON separators. The inputs here
// contain only validated ASCII identifiers, numeric strings and timestamps.
export function confirmation(request: string[], guests: string[], issued: number) {
  return issued + '-' + sha256(stable([request, [...guests].sort(), issued], true))
}

export async function power(lab: Lab, kind: string, verb: string, selector: string, args: Data): Promise<Result> {
  const whole = kind === 'host'
  const action = verb === 'stop' ? 'shutdown' : verb
  const vm = whole ? undefined : await lab.vm(selector, args.host)
  const host = await lab.host(vm?.host ?? selector)
  const target = vm ? String(vm.id) : 'host'
  const guests = vm ? [vm] : await lab.guests(host, true)
  const observed: string[] = []
  for (const guest of guests) {
    check(!guest.locked && ['running', 'stopped'].includes(guest.status) && vmName.test(guest.name), 'Guest is busy or unavailable.')
    check(whole || guest.status === (action === 'start' ? 'stopped' : 'running'), 'The VM is already in the wrong state for this request.')
    const path = `${guest.type}/${guest.id}`
    const pending = await lab.pve(host, path + '/pending')
    check(!pending.some((row: Data) => 'pending' in row || row.delete), 'Review pending configuration changes before changing power.')
    let suffix = ''
    if (whole) {
      const config = await lab.pve(host, path + '/config')
      check(!config.lock && [0, 1].includes(Number(config.onboot ?? 0)), 'Guest is locked or has unknown boot settings.')
      suffix = ':onboot' + Number(config.onboot ?? 0)
    }
    observed.push(`${guest.id}:${guest.name}:${guest.status}${suffix}`)
  }
  const tasks = await lab.pve(host, 'tasks?source=active')
  check(!tasks.some((row: Data) => whole || String(row.id) === target || ['vzdump', 'qmrestore'].includes(row.type)),
    'A conflicting Proxmox task is active.')
  const generation = String(host.generation)
  const now = Math.floor(Date.now() / 1000)
  const issued = args.confirm ? Number(args.confirm.split('-')[0]) : now
  const confirm = confirmation([host.name, generation, target, action], observed, issued)
  const warning = whole ? 'Unresponsive guests can be forced off. Only onboot1 guests start on boot. Check PBS for active jobs.' :
    'Confirm no conflicting backup or recovery is active.'
  const impact = { node: host.name, generation, target, action, guests: observed, warning }
  const preview = fields({ Host: host.name, Generation: generation, Action: action, Target: target }) +
    '\n' + observed.join('\n') + '\n' + warning
  if (args['dry-run']) {
    usage(!args.confirm, 'Use --dry-run or --confirm, one at a time.')
    return { data: { ...impact, confirm }, text: preview + '\n\nTo approve this exact inventory within 15 minutes, repeat with --confirm ' + confirm }
  }
  if (args.confirm) {
    check(isId(issued) && issued <= now && now - issued < 900 && confirm === args.confirm,
      'The confirmation expired or inventory changed. Review a new --dry-run before requesting power.')
  } else {
    lab.io.log(preview)
    await lab.io.confirm('Request this power change once? For automation, review --dry-run and supply --confirm.')
  }
  const gh = lab.owner('power', ['LAB_ENABLED', 'LAB_PLATFORM', 'LAB_POWER'])
  return dispatched(gh, 'power', { node: host.name, generation, action, target, confirm })
}

const snapshotPattern = /^vm\/([1-9]\d{2,8})\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
const reserved = new Set([9001, 9002, 9003, 9101, 9102])
const requestId = /^[a-f0-9]{32}$/
const restoreSwitches = ['LAB_ENABLED', 'LAB_VM_BACKUP', 'LAB_MONITORING']

async function history(lab: Lab): Promise<Data[]> {
  const events = await lab.worker('history')
  check(Array.isArray(events) && events.every(e => isId(e.at) && hostName.test(e.source) &&
    (!e.snapshot || snapshotPattern.test(e.snapshot))), 'Invalid backup history.')
  return events.reverse()
}

async function sourceVm(lab: Lab, selector?: string, source?: string) {
  if (!selector || vmId.test(selector)) return { id: selector, source }
  const vm = await lab.vm(selector, source)
  return { id: String(vm.id), source: vm.host }
}

export async function backups(lab: Lab, command: string, args: Data): Promise<Result> {
  const { id, source } = await sourceVm(lab, args.vm, args.source)
  const rows = (await history(lab)).filter(e => (!source || e.source === source) &&
    (!id || e.snapshot?.split('/')[1] === id))
  if (command === 'history') {
    return { data: { events: rows }, text: table(['TIME', 'KIND', 'SOURCE', 'SNAPSHOT', 'DESTINATION', 'RESULT', 'RUN'],
      rows.map(r => [utc(r.at), r.kind, r.source, r.snapshot, r.destination && r.destination + '/' + r.target, r.result, r.run])) }
  }
  const unique = new Map<string, Data>()
  for (const e of rows) {
    if (!e.snapshot || e.result !== 'success' || e.kind !== 'backup') continue
    unique.set(e.source + '/' + e.snapshot, { source: e.source, generation: e.generation, snapshot: e.snapshot })
  }
  const points = [...unique.values()]
  const note = 'Reported restore points from private history. PBS checks availability at restore time. Pruned points may still appear.'
  return { data: { points, note }, text: note + '\n' + table(['SOURCE', 'GEN', 'SNAPSHOT'], points.map(p => [p.source, p.generation, p.snapshot])) }
}

export async function restore(lab: Lab, selector: string, args: Data): Promise<Result> {
  usage(!args.prepare || !args['dry-run'], 'Use --prepare or --dry-run, one at a time.')
  usage(!!args.to && hostName.test(args.to), 'Specify a destination with --to HOST.')
  const host = await lab.host(args.to)
  const { id, source } = await sourceVm(lab, selector, args.source)
  check(id && vmId.test(id) && !reserved.has(Number(id)), 'Choose a workload VM ID or name.')
  let snapshot = args.snapshot, from = source
  if (!snapshot || !from) {
    const points = (await history(lab)).filter(r => r.snapshot?.split('/')[1] === id &&
      (!from || from === r.source) && (!snapshot || snapshot === r.snapshot) && r.kind === 'backup' && r.result === 'success')
    check(points.length && new Set(points.map(p => p.source)).size === 1, 'Supply --source and --snapshot to identify the original PBS namespace and point.')
    from = points[0].source
    if (!snapshot) {
      lab.io.log(table(['REPORTED', 'SNAPSHOT'], points.slice(0, 12).map(p => [utc(p.at), p.snapshot])))
      snapshot = await lab.io.ask('Which snapshot? Paste the exact vm/ID/timestamp shown by backup list or use --snapshot.')
    }
  }
  const match = snapshotPattern.exec(snapshot)
  usage(from && hostName.test(from) && match?.[1] === id && Number.isFinite(Date.parse(snapshot.split('/')[2])),
    'The source and snapshot must identify the original VM.')
  const raw = args.id ?? await lab.io.ask('New unused VM ID on the destination (--id)')
  const storage = args.storage ?? await lab.io.ask('Destination datastore (--storage)')
  const target = Number(raw)
  usage(vmId.test(raw) && target !== Number(id) && !reserved.has(target), 'Use a different, non-reserved VM ID.')
  usage(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(storage), 'Invalid destination datastore.')
  const job = { source: from, snapshot, destination: host.name, generation: host.generation, target, storage }
  const preview = fields(job) + '\nThe recovery copy will be stopped and isolated.'
  if (args['dry-run']) return { data: job, text: preview }
  lab.io.log(preview)
  await lab.io.confirm(args.prepare ? 'Save this request for owner approval?' : 'Request this isolated restore?', true)
  const gh = args.prepare ? undefined : lab.owner('restore', restoreSwitches)
  const ticket = await lab.worker('request-restore', job)
  check(typeof ticket.id === 'string' && requestId.test(ticket.id), 'No valid restore receipt. Inspect backup history.')
  if (!gh) return { data: { request: ticket.id, status: 'prepared', ...job },
    text: 'Saved for one hour. The owner can review and dispatch with homelab backup approve ' + ticket.id }
  // No private lab details in a public workflow. The worker consumes it once.
  return dispatched(gh, 'restore', { request: ticket.id })
}

export async function approve(lab: Lab, request: string): Promise<Result> {
  usage(requestId.test(request), 'Use the request ID returned by homelab backup restore --prepare.')
  const matches = (await history(lab)).filter(row => row.kind === 'restore' && row.id === request)
  const row = matches[0]
  check(matches.length === 1 && row.result === 'requested' && row.at <= Date.now() && Date.now() - row.at < 3600_000,
    'No current unclaimed request. Check homelab backup history before preparing another.')
  const { source, snapshot, destination, generation, target, storage } = row
  const host = await lab.host(destination)
  check(host.generation === generation, 'The destination generation changed. Review the new host.')
  const gh = lab.owner('restore', restoreSwitches)
  lab.io.log(fields({ source, snapshot, destination, generation, target, storage }) +
    '\nThe recovery copy will be stopped and isolated.')
  await lab.io.confirm('Authorize this restore request?', true)
  return dispatched(gh, 'restore', { request })
}

export async function staging(lab: Lab, command: string, args: Data): Promise<Result> {
  const gh = lab.owner('staging', command === 'start' ? ['LAB_STAGING'] : [])
  const runs: Data[] = gh.api('actions/workflows/staging.yml/runs?branch=main&event=workflow_dispatch&per_page=100').workflow_runs
  const active = runs.filter(r => r.status !== 'completed' && r.head_branch === 'main' && r.event === 'workflow_dispatch' &&
    r.path === '.github/workflows/staging.yml' && r.actor.login === gh.login && r.run_attempt === 1)
  if (command === 'status') {
    const sessions = active.map(r => ({ id: r.id, url: gh.url(r.id), status: r.status, started: r.created_at }))
    return { data: { sessions }, text: table(['RUN', 'STATE', 'REQUESTED', 'ACTIONS'],
      sessions.map(r => [r.id, r.status, utc(r.started), r.url])) }
  }
  if (command === 'stop') {
    const matches = active.filter(r => !args.run || args.run === String(r.id))
    check(matches.length === 1 && isId(matches[0].id), 'Choose one active session with --run ID. See homelab staging status.')
    const run = matches[0].id
    await lab.io.confirm('Stop backup staging run ' + run + '?', true)
    gh.api('actions/runs/' + run + '/cancel', 'POST')
    return { data: { run, url: gh.url(run), status: 'cancellation_requested' },
      text: 'Cancellation requested. Check teardown and cleanup at ' + gh.url(run) }
  }
  const minutes = Number(args.minutes ?? 300)
  usage(Number.isInteger(minutes) && minutes > 0 && minutes <= 300, 'Use --minutes 1 to 300.')
  usage(args.revision === undefined || /^[0-9a-f]{40}$/.test(args.revision), 'Use a full reviewed main revision.')
  check(!active.length, 'A staging session is already active. Check homelab staging status.')
  await lab.io.confirm(`Start the backup rehearsal and hold it for up to ${minutes} minutes?`, true)
  return dispatched(gh, 'staging', { minutes: String(minutes), ...(args.revision && { revision: args.revision }) })
}
