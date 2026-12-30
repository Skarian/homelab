import { check, isId, sha256, usage, type Data } from './io.mts'
import { hostName, Lab, vmId, vmName } from './lab.mts'
import { GitHub } from './github.mts'
import { badge, fields, heading, section, table, utc, type Result } from './output.mts'
import { stable } from './vault.mts'

async function dispatched(gh: GitHub, workflow: string, inputs: Data, label: string): Promise<Result> {
  const run = await gh.dispatch(workflow, inputs)
  const url = gh.url(run)
  return {
    data: { workflow, run, url, status: 'dispatched' },
    text: `${label}\nTrack progress at ${url}`,
  }
}

const powerSwitches = ['LAB_ENABLED', 'LAB_PLATFORM', 'LAB_POWER']

// deploy/power.py uses Python's default JSON separators. The inputs here
// contain only validated ASCII identifiers, numeric strings and timestamps.
export function confirmation(request: string[], guests: string[], issued: number) {
  return issued + '-' + sha256(stable([request, [...guests].sort(), issued], true))
}

export async function power(lab: Lab, kind: string, verb: string, selector: string, args: Data): Promise<Result> {
  await lab.requireFeature('Power commands are', powerSwitches)
  const whole = kind === 'host'
  const action = verb === 'stop' ? 'shutdown' : verb
  const vm = whole ? undefined : await lab.vm(selector, args.host)
  const host = await lab.host(vm?.host ?? selector)
  const target = vm ? String(vm.id) : 'host'
  const guests = vm ? [vm] : await lab.guests(host, true)
  const observed: string[] = []
  const displayRows: unknown[][] = []
  for (const guest of guests) {
    check(!guest.locked && ['running', 'stopped'].includes(guest.status) && vmName.test(guest.name), 'Guest is locked or unavailable.')
    check(whole || guest.status === (action === 'start' ? 'stopped' : 'running'),
      action === 'start' ? `VM ${guest.name} is already running.` : `VM ${guest.name} is already stopped.`)
    const path = `${guest.type}/${guest.id}`
    const pending = await lab.pve(host, path + '/pending')
    check(!pending.some((row: Data) => 'pending' in row || row.delete), 'Review pending configuration changes before changing power.')
    let suffix = ''
    let onboot = 'no'
    if (whole) {
      const config = await lab.pve(host, path + '/config')
      check(!config.lock && [0, 1].includes(Number(config.onboot ?? 0)), 'Guest is locked or has unknown boot settings.')
      const bootFlag = Number(config.onboot ?? 0)
      suffix = ':onboot' + bootFlag
      onboot = bootFlag ? 'yes' : 'no'
    }
    observed.push(`${guest.id}:${guest.name}:${guest.status}${suffix}`)
    displayRows.push(whole
      ? [guest.id, guest.name, guest.status === 'running' ? badge('running', 'good') : badge('stopped', 'muted'), onboot]
      : [guest.id, guest.name, guest.status === 'running' ? badge('running', 'good') : badge('stopped', 'muted')])
  }
  const tasks = await lab.pve(host, 'tasks?source=active')
  check(!tasks.some((row: Data) => whole || String(row.id) === target || ['vzdump', 'qmrestore'].includes(row.type)),
    'A conflicting Proxmox task is currently active.')
  const generation = String(host.generation)
  const now = Math.floor(Date.now() / 1000)
  const issued = args.confirm ? Number(args.confirm.split('-')[0]) : now
  // The CLI approval belongs to the selected lab even when two labs have
  // identical guest inventories. The pinned workflow verifies its own receipt.
  const request = [host.name, generation, target, action]
  const confirm = confirmation([lab.repo?.toLowerCase() ?? '', lab.domain, ...request], observed, issued)
  const warning = whole
    ? 'Unresponsive guests can be forced off. Check the backup server for active jobs before continuing.'
    : 'Make sure no backup or restore is running for this VM.'
  const impact = { repo: lab.repo, domain: lab.domain, node: host.name, generation, target, action, guests: observed, warning }
  const actionTitle = whole
    ? (action === 'shutdown' ? `Shut down host ${host.name}` : `Reboot host ${host.name}`)
    : (action === 'shutdown' ? `Stop VM ${vm!.name}` : action === 'start' ? `Start VM ${vm!.name}` : `Reboot VM ${vm!.name}`)
  const guestGrid = table(
    whole ? ['ID', 'NAME', 'STATE', 'STARTS ON BOOT'] : ['ID', 'NAME', 'STATE'],
    displayRows,
    `No guests on ${host.name}.`,
  )
  const preview = [
    heading(actionTitle, `host ${host.name} · generation ${generation}`),
    fields({ Lab: lab.domain, Repository: lab.repo }),
    section(whole ? 'Affected guests' : 'Target VM', [guestGrid]),
    warning,
  ].join('\n\n')
  if (args['dry-run']) {
    usage(!args.confirm, 'Use either --dry-run or --confirm, not both.')
    const repoFlag = args.repo ? ' --repo ' + args.repo : ''
    const hostFlag = args.host ? ' --host ' + args.host : ''
    const cmd = `homelab ${kind} ${verb} ${selector}${repoFlag}${hostFlag} --confirm ${confirm}`
    return {
      data: { ...impact, confirm },
      text: preview + '\n\nPreview only. To approve this exact state within 15 minutes, run\n  ' + cmd,
    }
  }
  if (args.confirm) {
    check(isId(issued) && issued <= now && now - issued < 900 && confirm === args.confirm,
      'The confirmation expired, the selected lab changed or the host inventory changed. Run --dry-run again to review current state.')
  } else {
    lab.io.note(preview, 'Power change')
    await lab.io.confirm(`Send this ${action} request now?`, { active: `Yes, ${action}`, inactive: 'No, cancel' })
  }
  const gh = await lab.owner('power', powerSwitches)
  const label = whole
    ? `${action === 'shutdown' ? 'Shutdown' : 'Reboot'} request sent for host ${host.name}.`
    : `${action === 'shutdown' ? 'Stop' : action === 'start' ? 'Start' : 'Reboot'} request sent for VM ${vm!.name} (${vm!.id}).`
  return dispatched(gh, 'power', {
    node: host.name, generation, action, target, confirm: confirmation(request, observed, issued),
  }, label)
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

// A retired VM's last backup is recorded with its retirement, whatever
// happened to the VM afterwards.
const restorable = (e: Data) => !!e.snapshot && (e.kind === 'retire' ||
  (e.kind === 'backup' && e.result === 'success'))

function points(events: Data[]) {
  const unique = new Map<string, Data>()
  for (const e of events) {
    if (!restorable(e)) continue
    const key = e.source + '/' + e.snapshot
    unique.set(key, { source: e.source, generation: e.generation, snapshot: e.snapshot, at: unique.get(key)?.at ?? e.at,
      final: e.kind === 'retire' || !!unique.get(key)?.final })
  }
  return [...unique.values()]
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
    return {
      data: { events: rows },
      text: table(
        ['TIME', 'KIND', 'SOURCE', 'SNAPSHOT', 'DESTINATION', 'RESULT', 'RUN'],
        rows.map(r => [utc(r.at), r.kind, r.source, r.snapshot, r.destination && r.destination + '/' + r.target, r.result, r.run]),
        'No backup or restore events recorded yet.',
      ),
    }
  }
  const saved = points(rows).map(({ at, ...point }) => point)
  const note = 'Pruned snapshots may still appear in history. Proxmox Backup Server checks availability during restore.'
  return {
    data: { points: saved, note },
    text: [
      heading('Backup snapshots'),
      note,
      table(['SOURCE', 'GEN', 'SNAPSHOT', 'TYPE'], saved.map(p => [p.source, p.generation, p.snapshot, p.final ? 'final, VM retired' : 'scheduled']), 'No successful backups recorded yet.'),
    ].join('\n\n'),
  }
}

export async function restore(lab: Lab, selector: string, args: Data): Promise<Result> {
  usage(!args.prepare || !args['dry-run'], 'Use either --prepare or --dry-run, not both.')
  await lab.requireFeature('VM backups and restores are', restoreSwitches)
  let toHost = args.to as string | undefined
  if (!toHost && lab.io.interactive) {
    const verified = (await lab.hosts()).filter(h => h.state === 'verified')
    check(verified.length, 'No verified hosts available to receive a restore.')
    toHost = await lab.io.choose(
      'Choose the destination host for the restored VM',
      verified.map(h => ({ value: h.name, label: h.name, hint: `generation ${h.generation}` })),
    )
  }
  usage(!!toHost && hostName.test(toHost), 'Specify a destination host with --to HOST.')
  const host = await lab.host(toHost)
  const { id, source } = await sourceVm(lab, selector, args.source)
  check(id && vmId.test(id) && !reserved.has(Number(id)), 'Choose a workload VM name or numeric ID.')
  let snapshot = args.snapshot, from = source
  if (!snapshot || !from) {
    const found = points(await history(lab)).filter(r => r.snapshot.split('/')[1] === id &&
      (!from || from === r.source) && (!snapshot || snapshot === r.snapshot))
    check(found.length || (args.snapshot && args.source), 'No backup of VM ' + id + ' is recorded yet. Check homelab backup list' + lab.io.repoFlag +
      ', or supply both --source and --snapshot for an older one.')
    check(new Set(found.map(p => p.source)).size === 1,
      'Supply --source and --snapshot to identify the original host namespace and backup point.')
    from = found[0].source as string
    if (!snapshot) {
      const recent = found.slice(0, 12)
      const picked = await lab.io.choose(
        'Choose a backup snapshot to restore',
        [
          ...recent.map(p => ({ value: p.snapshot as string, label: p.snapshot as string, hint: (p.final ? 'final backup before retirement, ' : '') + utc(p.at) })),
          { value: '__custom__', label: 'Paste another snapshot ID' },
        ],
      )
      snapshot = picked === '__custom__'
        ? await lab.io.ask('Paste the exact vm/ID/timestamp snapshot', { placeholder: 'vm/202/2026-12-23T02:32:41Z' })
        : picked
    }
  }
  const match = snapshotPattern.exec(snapshot)
  usage(from && hostName.test(from) && match?.[1] === id && Number.isFinite(Date.parse(snapshot.split('/')[2])),
    'The source host and snapshot must match the original VM.')
  const raw = args.id ?? await lab.io.ask(`New unused VM ID on ${host.name}`, { placeholder: '402' })
  const storage = args.storage ?? await lab.io.ask(`Destination datastore on ${host.name}`, { placeholder: 'local-lvm' })
  const target = Number(raw)
  usage(vmId.test(raw) && target !== Number(id) && !reserved.has(target), 'Choose a different, non-reserved numeric VM ID.')
  usage(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(storage), 'Enter a valid Proxmox datastore name.')
  const job = { source: from, snapshot, destination: host.name, generation: host.generation, target, storage }
  const repoFlag = args.repo ? ' --repo ' + args.repo : ''
  const preview = [
    heading('Restore backup as an isolated VM copy'),
    fields({
      Lab: lab.domain,
      Repository: lab.repo,
      'From host': from,
      Snapshot: snapshot,
      'To host': `${host.name} (generation ${host.generation})`,
      'New VM ID': target,
      Storage: storage,
      State: 'powered off with network disconnected',
    }),
  ].join('\n\n')
  if (args['dry-run']) {
    const cmd = `homelab backup restore ${id}${repoFlag} --source ${from} --snapshot ${snapshot} --to ${host.name} --id ${target} --storage ${storage}`
    return { data: job, text: preview + '\n\nPreview only. To start this restore, run\n  ' + cmd }
  }
  lab.io.note(preview, args.prepare ? 'Prepare restore request' : 'Restore backup')
  await lab.io.confirm(
    args.prepare ? 'Save this restore request for approval (valid for 1 hour)?' : 'Start this isolated restore now?',
    { allowYes: true, active: args.prepare ? 'Yes, save request' : 'Yes, restore', inactive: 'No, cancel' },
  )
  const gh = args.prepare ? undefined : await lab.owner('restore', restoreSwitches)
  const ticket = await lab.worker('request-restore', job)
  check(typeof ticket.id === 'string' && requestId.test(ticket.id), 'No valid restore receipt was returned. Check homelab backup history' + lab.io.repoFlag + '.')
  if (!gh) {
    return {
      data: { request: ticket.id, status: 'prepared', ...job },
      text: 'Restore request saved for 1 hour.\nReview and start it with\n  homelab backup approve ' + ticket.id + repoFlag,
    }
  }
  // No private lab details in a public workflow. The worker consumes it once.
  return dispatched(gh, 'restore', { request: ticket.id }, `Restore request sent for VM ${target} on ${host.name}.`)
}

export async function approve(lab: Lab, request: string): Promise<Result> {
  usage(requestId.test(request), 'Pass the request ID returned by homelab backup restore --prepare.')
  const matches = (await history(lab)).filter(row => row.kind === 'restore' && row.id === request)
  const row = matches[0]
  check(matches.length === 1 && row.result === 'requested' && row.at <= Date.now() && Date.now() - row.at < 3600_000,
    'No current unclaimed restore request found. Check homelab backup history' + lab.io.repoFlag + ' before preparing another.')
  const { source, snapshot, destination, generation, target, storage } = row
  const host = await lab.host(destination)
  check(host.generation === generation, 'The destination host generation changed. Review the host before preparing a new restore.')
  const gh = await lab.owner('restore', restoreSwitches)
  lab.io.note(fields({
    'From host': source,
    Snapshot: snapshot,
    'To host': `${destination} (generation ${generation})`,
    'New VM ID': target,
    Storage: storage,
    State: 'powered off with network disconnected',
  }), 'Approve restore request')
  await lab.io.confirm('Approve and start this isolated restore now?', {
    allowYes: true, active: 'Yes, restore', inactive: 'No, cancel',
  })
  return dispatched(gh, 'restore', { request }, `Restore request approved for VM ${target} on ${destination}.`)
}

export async function staging(lab: Lab, command: string, args: Data): Promise<Result> {
  const gh = await lab.owner('staging', command === 'start' ? ['LAB_STAGING'] : [])
  const runs: Data[] = (await gh.api('actions/workflows/staging.yml/runs?branch=main&event=workflow_dispatch&per_page=100')).workflow_runs
  const active = runs.filter(r => r.status !== 'completed' && r.head_branch === 'main' && r.event === 'workflow_dispatch' &&
    r.path === '.github/workflows/staging.yml' && r.actor.login === gh.login && r.run_attempt === 1)
  if (command === 'status') {
    const sessions = active.map(r => ({ id: r.id, url: gh.url(r.id), status: r.status, started: r.created_at }))
    return {
      data: { sessions },
      text: table(
        ['RUN', 'STATE', 'STARTED', 'URL'],
        sessions.map(r => [r.id, badge(r.status, 'warn'), utc(r.started), r.url]),
        'No active staging rehearsals.',
      ),
    }
  }
  if (command === 'stop') {
    let matches = active.filter(r => !args.run || args.run === String(r.id))
    if (!args.run && matches.length > 1 && lab.io.interactive) {
      const picked = await lab.io.choose(
        'Choose which staging run to stop',
        matches.map(r => ({ value: String(r.id), label: 'Run ' + r.id, hint: `${r.status} · started ${utc(r.created_at)}` })),
      )
      matches = matches.filter(r => String(r.id) === picked)
    }
    check(matches.length === 1 && isId(matches[0].id), 'Choose one active session with --run ID. Check homelab staging status' + lab.io.repoFlag + '.')
    const run = matches[0].id
    await lab.io.confirm(`Stop staging run ${run} early and start cleanup?`, {
      allowYes: true, active: 'Yes, stop', inactive: 'No, cancel',
    })
    await gh.api('actions/runs/' + run + '/cancel', 'POST')
    return {
      data: { run, url: gh.url(run), status: 'cancellation_requested' },
      text: `Stop requested for staging run ${run}.\nConfirm teardown finishes at ${gh.url(run)}`,
    }
  }
  const minutes = Number(args.minutes ?? 300)
  usage(Number.isInteger(minutes) && minutes > 0 && minutes <= 300, 'Use --minutes between 1 and 300.')
  usage(args.revision === undefined || /^[0-9a-f]{40}$/.test(args.revision), 'Use a full 40-character commit SHA from main.')
  check(!active.length, 'A staging rehearsal is already active. Check homelab staging status' + lab.io.repoFlag + '.')
  await lab.io.confirm(`Start a backup staging rehearsal for up to ${minutes} minutes?`, {
    allowYes: true, active: 'Yes, start', inactive: 'No, cancel',
  })
  return dispatched(gh, 'staging', { minutes: String(minutes), ...(args.revision && { revision: args.revision }) },
    `Staging rehearsal requested (up to ${minutes} minutes).`)
}
