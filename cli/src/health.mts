import { check, type Data } from './io.mts'
import { Lab } from './lab.mts'
import { fields, percent, table, utc, type Result } from './output.mts'

function monitoring(state: Data) {
  check(typeof state.enabled === 'boolean' && Array.isArray(state.active) &&
    state.active.every((a: unknown) => typeof a === 'string') && Array.isArray(state.history) &&
    state.jobs && state.reports && state.backups, 'Invalid Worker health response.')
  return state
}

export async function alerts(lab: Lab, command: string): Promise<Result> {
  let state = monitoring(await lab.worker('alerts'))
  if (command !== 'list') {
    const enabled = command === 'resume'
    if (enabled !== state.enabled) {
      await lab.io.confirm((enabled ? 'Resume' : 'Mute') + ' alert email for ' + lab.domain + '?', true)
      monitoring(await lab.worker('alerts', { enabled }))
      state = monitoring(await lab.worker('alerts'))
      check(state.enabled === enabled, 'The Worker did not confirm the notification setting.')
    }
  }
  const { enabled, active, history } = state
  return { data: { enabled, active, history },
    text: [`Alert email ${enabled ? 'enabled' : 'muted'} · ${active.length} active`,
      ...active.map((id: string) => '  ' + id),
      ...(command === 'list' && history.length ? ['\nRecent changes', table(['TIME', 'INCIDENT', 'STATE'],
        history.slice(-10).reverse().map((r: Data) => [utc(r.at), r.id, r.open ? 'opened' : 'resolved']))] : [])].join('\n') }
}

export async function health(lab: Lab, command: string, live: boolean, name?: string): Promise<Result> {
  const all = await lab.hosts()
  const hosts = all.filter(h => !name || h.name === name)
  check(!name || hosts.length, 'Unknown host. Check homelab host list.')
  const state = monitoring(await lab.worker('alerts'))
  const active = state.active.filter((id: string) => !name || id.startsWith(name + '/'))
  // PDM can serve an old aggregate during a disconnect. Query each remote
  // directly as well, and make incomplete live coverage visible.
  const resources = live ? await lab.pdm('resources/list?max-age=0') : []
  const rows = await Promise.all(hosts.map(async h => {
    const report = state.reports[h.name]
    const current = h.state === 'verified' && report?.generation === h.generation && report?.at
    const fresh = !!current && report.at <= Date.now() && Date.now() - report.at < 15 * 60_000
    const incidents = active.filter((id: string) => id.startsWith(h.name + '/'))
    let online: boolean | undefined
    if (live && h.state === 'verified') {
      const matches = resources.filter(r => r.remote === h.name)
      try {
        const nodes = await lab.pdm('pve/remotes/' + h.name + '/nodes')
        online = matches.length === 1 && !matches[0].error && !!matches[0].resources?.length &&
          nodes.length === 1 && nodes[0].node === h.name && nodes[0].status === 'online'
      } catch { online = false }
    }
    const status = h.state !== 'verified' ? h.state : !current ? 'waiting' : !fresh ? 'stale' :
      online === false ? 'unreachable' : incidents.length ? 'degraded' : 'healthy'
    return { name: h.name, generation: h.generation, status, online, incidents,
      report: current ? report : null, backup: state.backups[h.name] ?? null }
  }))
  const healthy = !!rows.length && !active.length && rows.every(row => row.status === 'healthy')
  const urls = { management: 'https://home.' + lab.domain, backup: 'https://backup.' + lab.domain,
    enrollment: 'https://enroll.' + lab.domain + '/status' }
  const lines = [
    `${lab.domain} · ${healthy ? 'healthy' : rows.length ? 'needs attention' : 'no hosts declared'} · email ${state.enabled ? 'on' : 'muted'}`,
    table(['HOST', 'GEN', 'STATE', 'LAST REPORT', 'STORAGE', 'SECURITY', 'LAST BACKUP'],
      rows.map(row => [row.name, row.generation, row.status, utc(row.report?.at),
        percent(row.report?.storage), row.report?.security, utc(row.backup?.lastSuccess)])),
  ]
  if (active.length) lines.push('Active incidents\n  ' + active.join('\n  '))
  if (command === 'status') {
    const jobs = Object.entries(state.jobs as Record<string, Data>).map(([k, j]) => [k, j.ok ? 'ok' : 'failed', utc(j.at)])
    if (jobs.length) lines.push(table(['JOB', 'RESULT', 'REPORTED'], jobs))
    lines.push(fields(urls))
  }
  return { data: { domain: lab.domain, healthy, emailEnabled: state.enabled, hosts: rows, active,
      ...(name ? {} : { jobs: state.jobs }), ...(command === 'status' && { urls }) },
    text: lines.join('\n\n'), exit: command === 'health' && !healthy ? 4 : 0 }
}
