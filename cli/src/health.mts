import { providerMessage } from './diagnostics.mts'
import { allReads, check, safe, Stop, type Data } from './io.mts'
import { Lab } from './lab.mts'
import { badge, fields, heading, percent, relative, section, table, utc, type Result } from './output.mts'

const off = 'Monitoring is off for this lab. To collect reports and alerts, run homelab feature enable monitoring.'

function monitoring(state: Data) {
  if (state === null) throw new Stop(off, 'disabled')
  check(typeof state.enabled === 'boolean' && Array.isArray(state.active) &&
    state.active.every((a: unknown) => typeof a === 'string') && Array.isArray(state.history) &&
    state.jobs && state.reports && state.backups, 'Invalid Worker health response.')
  return state
}

const jobIncidents: Record<string, string> = {
  'deployment/failed': 'Deployment failed',
  'maintenance/failed': 'Maintenance check failed',
  'maintenance/overdue': 'Maintenance check overdue',
  'dispatch/failed': 'GitHub dispatch check failed',
  'dispatch/expiring': 'GitHub dispatch token expires soon',
}

const hostIncidents: Record<string, string> = {
  offline: 'offline',
  collection: 'health checks failing on the host',
  enrollment: 'enrollment waiting',
  'device-key': 'Tailscale key expires soon',
  'backup-failed': 'backup failed',
  'backup-overdue': 'backup overdue',
  storage: 'storage almost full',
  metadata: 'LVM metadata almost full',
  disk: 'disk errors',
  'spare-scan': 'spare disk scan failed',
  security: 'security updates pending',
  'updates-unknown': 'update status unknown',
}

const applianceIncidents: Record<string, string> = {
  offline: 'VM offline',
  certificate: 'HTTPS certificate expires soon',
  security: 'security updates pending',
  'updates-unknown': 'update status unknown',
  verify: 'verification failed',
  gc: 'garbage collection failed',
}

export function describeIncident(id: string): string {
  const clean = safe(id)
  if (Object.hasOwn(jobIncidents, clean)) return jobIncidents[clean]
  const parts = clean.split('/')
  if (parts.length === 2 && Object.hasOwn(hostIncidents, parts[1]))
    return `${parts[0]} ${hostIncidents[parts[1]]}`
  if (parts.length === 3 && (parts[1] === 'management' || parts[1] === 'backup') &&
      Object.hasOwn(applianceIncidents, parts[2]))
    return `${parts[0]} ${parts[1]} ${applianceIncidents[parts[2]]}`
  return clean
}

function statusBadge(status: string) {
  if (status === 'healthy' || status === 'online') return badge(status, 'good')
  if (status === 'degraded' || status === 'stale' || status === 'waiting' || status === 'starting') return badge(status, 'warn')
  if (status === 'unreachable') return badge(status, 'bad')
  return badge(status, 'muted')
}

export async function alerts(lab: Lab, command: string): Promise<Result> {
  let state = monitoring(await lab.worker('alerts'))
  if (command !== 'list') {
    const enabled = command === 'resume'
    if (enabled !== state.enabled) {
      await lab.io.confirm(
        enabled
          ? `Resume alert emails for ${lab.domain}?`
          : `Pause alert emails for ${lab.domain}? Monitoring stays on and alerts still appear here.`,
        { allowYes: true, active: enabled ? 'Yes, resume' : 'Yes, mute', inactive: 'No, cancel' },
      )
      monitoring(await lab.worker('alerts', { enabled }))
      state = monitoring(await lab.worker('alerts'))
      check(state.enabled === enabled, 'The Worker did not confirm the notification change.')
    }
  }
  const { enabled, active, history } = state
  const parts: string[] = [
    heading('Alerts for ' + safe(lab.domain)),
    fields({
      'Alert emails': enabled ? badge('on', 'good') : badge('muted', 'warn'),
      Active: active.length ? badge(String(active.length), 'bad') : badge('none', 'good'),
    }),
  ]
  if (active.length) parts.push(section('Active alerts', active.map((id: string) => '  ! ' + describeIncident(id))))
  if (command === 'list') {
    parts.push(section('Recent activity', [
      table(
        ['TIME', 'ALERT', 'STATE'],
        history.slice(-10).reverse().map((r: Data) => [utc(r.at), describeIncident(String(r.id ?? '')), r.open ? badge('opened', 'bad') : badge('resolved', 'good')]),
        'No alert history recorded yet.',
      ),
    ]))
  }
  return { data: { enabled, active, history }, text: parts.join('\n\n') }
}

export async function health(lab: Lab, command: string, live: boolean, name?: string): Promise<Result> {
  const spin = lab.io.spin(live ? `Checking ${lab.domain} and live host status...` : `Checking ${lab.domain}...`)
  let all: Awaited<ReturnType<Lab['hosts']>>, state: Data, resources: Data[] | undefined
  try {
    all = await lab.hosts()
    const hosts = all.filter(h => !name || h.name === name)
    check(!name || hosts.length, 'Unknown host. Run homelab host list' + lab.io.repoFlag + ' to see available hosts.')
    const reply = await lab.worker('alerts')
    const monitored = reply !== null
    state = monitored ? monitoring(reply) : { active: [], reports: {}, backups: {}, jobs: {} }
    // PDM can serve an old aggregate during a disconnect. Query each remote
    // directly as well, and make incomplete live coverage visible.
    let liveIssue = ''
    if (live) try { resources = await lab.pdm('resources/list?max-age=0') }
    catch (error) {
      if (error instanceof Stop && ['cancelled', 'input_required'].includes(error.code)) throw error
      // Reports from the Worker are still worth showing.
      liveIssue = 'Live check unavailable. ' + lab.io.diagnostics.capture('Read Proxmox Datacenter Manager', error)
    }
    const active = state.active.filter((id: string) => !name || id.startsWith(name + '/'))
    const rows = await allReads(hosts.map(async h => {
      const report = state.reports[h.name]
      const current = h.state === 'verified' && report?.generation === h.generation && report?.at
      const fresh = !!current && report.at <= Date.now() && Date.now() - report.at < 15 * 60_000
      const incidents = active.filter((id: string) => id.startsWith(h.name + '/'))
      // An alert opens only after 15 minutes. Do not call a VM healthy before then.
      const unready = Object.entries(report?.appliances ?? {}).filter(([, sample]) => !(sample as Data | null)?.ready)
        .map(([role]) => role).filter(role => !incidents.includes(`${h.name}/${role}/offline`))
      let online: boolean | undefined
      if (resources && h.state === 'verified') {
        const matches = resources.filter(r => r.remote === h.name)
        const action = 'Read Proxmox Datacenter Manager status for ' + h.name
        for (const match of matches) if (match.error)
          lab.io.diagnostics.failure(action, typeof match.error === 'string' ? match.error :
            providerMessage(JSON.stringify(match.error), lab.io.diagnostics) || 'The remote reported an unreadable error.')
        try {
          const nodes = await lab.pdm('pve/remotes/' + h.name + '/nodes')
          online = matches.length === 1 && !matches[0].error && !!matches[0].resources?.length &&
            nodes.length === 1 && nodes[0].node === h.name && nodes[0].status === 'online'
          if (!online && !matches.some(row => row.error))
            lab.io.diagnostics.failure(action, 'Expected one online node with resources. Found ' + matches.length +
              ' remote entries, ' + (matches[0]?.resources?.length ?? 0) + ' resources and ' + nodes.length +
              ' nodes. Status  ' + (nodes[0]?.status ?? 'unknown'))
        } catch (error) {
          lab.io.diagnostics.capture(action, error)
          online = false
        }
      }
      const status = h.state !== 'verified' ? h.state : !monitored ? online === undefined ? 'unmonitored' :
        online ? 'online' : 'unreachable' : !current ? 'waiting' : !fresh ? 'stale' :
        online === false ? 'unreachable' : incidents.length ? 'degraded' : unready.length ? 'starting' : 'healthy'
      return { name: h.name, generation: h.generation, status, online, incidents, unready: fresh ? unready : [],
        report: current ? report : null, backup: state.backups[h.name] ?? null }
    }))
    spin.clear()
    const good = ['healthy', ...(monitored ? [] : ['unmonitored', 'online'])]
    const passed = !!rows.length && !active.length && !liveIssue && rows.every(row => good.includes(row.status))
    // Without monitoring there is no evidence either way.
    const healthy = monitored || !passed ? passed : null
    const starting = rows.flatMap(h => h.unready.map(role =>
      safe(`${h.name} ${role} VM is not ready. It may still be starting. An alert opens after 15 minutes.`)))
    const issues = [
      ...(!rows.length ? ['No hosts are enrolled.'] : []),
      ...(liveIssue ? [liveIssue] : []),
      ...starting,
      ...rows.filter(h => !good.includes(h.status) && h.status !== 'starting').map(h => h.name + ' is ' + h.status +
        (h.report?.at ? '. Last report ' + utc(h.report.at) : '')),
      ...active.map(describeIncident),
    ]
    const urls = {
      management: 'https://home.' + lab.domain,
      backup: 'https://backup.' + lab.domain,
      enrollment: 'https://enroll.' + lab.domain + '/status',
    }
    const summaryBadge = healthy === null ? badge('not monitored', 'muted') : healthy
      ? badge('healthy', 'good')
      : rows.length
        ? badge('needs attention', 'warn')
        : badge('no hosts enrolled yet', 'muted')
    const emailState = !monitored ? 'Monitoring off' : state.enabled ? 'Alert emails on' : 'Alert emails muted'
    const lines: string[] = [
      heading(`${safe(lab.domain)}  ${summaryBadge.text}`, emailState),
      table(
        ['HOST', 'GEN', 'STATUS', 'LAST REPORT', 'STORAGE', 'SECURITY', 'LAST BACKUP'],
        rows.map(row => [
          row.name, row.generation, statusBadge(row.status), relative(row.report?.at),
          percent(row.report?.storage), row.report?.security, relative(row.backup?.lastSuccess),
        ]),
        'No machines are listed in hosts.json yet. Once you add a host and deploy, its status will appear here.',
      ),
    ]
    if (!monitored) lines.push(off)
    if (liveIssue) lines.push(liveIssue)
    if (starting.length) lines.push(section('Not ready', starting.map(line => '  ! ' + line)))
    if (active.length) lines.push(section('Active alerts', active.map((id: string) => '  ! ' + describeIncident(id))))
    const updates = active.filter((id: string) => id.split('/').length === 2 && id.endsWith('/security')).map((id: string) => safe(id.split('/')[0]))
    if (updates.length) lines.push(section('Install security updates', [
      ...updates.map((host: string) => `  ssh root@${host}.${safe(lab.domain)} 'apt-get update && apt-get dist-upgrade'`),
      '  Then reboot the host to load a new kernel. The alert clears after the next report.',
    ]))
    if (command === 'status') {
      const jobs = Object.entries(state.jobs as Record<string, Data>)
        .map(([k, j]) => [k, j.ok ? badge('ok', 'good') : badge('failed', 'bad'), relative(j.at)])
      if (jobs.length) lines.push(section('Recent jobs', [table(['JOB', 'RESULT', 'REPORTED'], jobs)]))
      lines.push(section('Links', [fields({ Management: urls.management, Backups: urls.backup, Enrollment: urls.enrollment }, '  ')]))
    }
    return {
      data: { domain: lab.domain, healthy, monitoring: monitored, emailEnabled: state.enabled ?? null, hosts: rows, active, issues,
        ...(name ? {} : { jobs: state.jobs }), ...(command === 'status' && { urls }) },
      text: lines.join('\n\n'),
      exit: command === 'health' && !passed ? 4 : 0,
    }
  } catch (err) {
    spin.fail('Could not check lab status')
    throw err
  }
}
