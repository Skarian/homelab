const minute = 60_000, day = 1440 * minute
const key = 'monitor'
const read = store => store.kv.get(key) ?? {
  enabled: false, since: Date.now(), reports: {}, jobs: {}, active: [], mailed: [], history: [],
}
const diff = (from, to) => [
  ...to.filter(id => !from.includes(id)).map(id => ({ id, open: true })),
  ...from.filter(id => !to.includes(id)).map(id => ({ id, open: false })),
]

function refresh(store, state, now) {
  const active = []
  for (const [name, config] of Object.entries(JSON.parse(store.env.HOSTS ?? '{}'))) {
    const host = store.kv.get('host:' + name)
    if (!host || host.generation !== config.generation || host.state !== 'verified') continue
    const expiry = Date.parse(host.device_key_expiry)
    if (Number.isFinite(expiry) && expiry - now < 14 * day) active.push(name + '/device-key')
    const report = state.reports[name]
    if (report?.generation !== host.generation) {
      state.reports[name] = { generation: host.generation, waiting: now }
      continue
    }
    if (now - (report.at ?? report.waiting) >= 15 * minute) active.push(name + '/offline')
    if (!report.at) continue
    if (report.storage >= 90) active.push(name + '/storage')
    if (report.metadata >= 90) active.push(name + '/metadata')
    if (report.diskErrors) active.push(name + '/disk')
    if (report.security) active.push(name + '/security')
    if (report.failed) active.push(name + '/backup-failed')
    if (report.lastBackup !== undefined && (!report.lastBackup || now - report.lastBackup >= 30 * 60 * minute))
      active.push(name + '/backup-overdue')
  }
  for (const [name, job] of Object.entries(state.jobs)) if (!job.ok) active.push(name + '/failed')
  if (now - (state.jobs.maintenance?.lastSuccess ?? state.since) >= 35 * day) active.push('maintenance/overdue')
  for (const event of diff(state.active, active)) {
    state.history.push({ ...event, at: now, muted: !state.enabled })
  }
  state.active = active
  state.history = state.history.slice(-100)
  store.kv.put(key, state)
  return state
}

const validCount = n => Number.isSafeInteger(n) && n >= 0
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
const invalid = () => new Response('invalid report', { status: 400 })
const refused = () => new Response('unauthorized', { status: 401 })

export async function report(request, name) {
  const host = this.kv.get('host:' + name)
  const generation = host?.generation
  if (!generation || !await this.reporter(request, name, generation)) return refused()
  const body = await request.json().catch(() => null)
  if (!body) return invalid()
  const { storage, metadata, diskErrors, diskUnknown, updates, security, lastBackup, failed } = body
  const at = Date.now()
  if (![storage, metadata].every(percent) || !validCount(diskErrors) ||
      (diskUnknown !== undefined && !validCount(diskUnknown)) ||
      ![updates, security].every(n => n === null || validCount(n)) ||
      (lastBackup !== undefined && (!validCount(lastBackup) || lastBackup > at)) ||
      (failed !== undefined && typeof failed !== 'boolean')) return invalid()
  const current = this.kv.get('host:' + name)
  if (current?.generation !== generation || !['joined', 'verified'].includes(current.state)) return refused()
  const state = read(this)
  const previous = state.reports[name]
  if (previous?.generation === generation && previous.lastBackup !== undefined && lastBackup === undefined)
    return invalid()
  state.reports[name] = { at, generation, storage, metadata, diskErrors, diskUnknown, updates, security, lastBackup, failed }
  refresh(this, state, at)
  return new Response('ok')
}

export async function event(request, name) {
  if (!['deployment', 'maintenance', 'credentials'].includes(name)) return invalid()
  const body = await request.json().catch(() => null)
  if (typeof body?.ok !== 'boolean' || typeof body.run !== 'string' || !/^[1-9][0-9]{0,19}$/.test(body.run)) return invalid()
  const state = read(this), at = Date.now()
  const lastSuccess = body.ok ? at : state.jobs[name]?.lastSuccess
  state.jobs[name] = { at, ok: body.ok, run: body.run, lastSuccess }
  refresh(this, state, at)
  return new Response('ok')
}

export async function alerts(request) {
  if (!this.env.OPERATIONS_TOKEN ||
      request.headers.get('Authorization') !== 'Bearer ' + this.env.OPERATIONS_TOKEN) return refused()
  const body = request.method === 'PUT' ? await request.json().catch(() => null) : null
  const state = read(this)
  if (request.method === 'PUT') {
    if (typeof body?.enabled !== 'boolean') return invalid()
    if (body.enabled && !this.env.ALERT_TO) return new Response('email is not configured', { status: 409 })
    state.enabled = body.enabled
  }
  const { enabled, reports, jobs, active, history } = refresh(this, state, Date.now())
  return Response.json({ enabled, reports, jobs, active, history }, { headers: { 'Cache-Control': 'no-store' } })
}

// Only the scheduled handler can send. A refused handoff leaves the delta pending.
export async function tick(store, now, send) {
  const state = refresh(store, read(store), now)
  if (!state.enabled || !store.env.ALERT_TO) return
  const changes = diff(state.mailed, state.active)
  if (!changes.length) return
  const text = changes.map(({ open, id }) => {
    const job = state.jobs[id.split('/')[0]]
    const run = job ? ' https://github.com/' + store.env.GITHUB_REPO + '/actions/runs/' + job.run : ''
    return (open ? 'Alert ' : 'Recovered ') + id + run
  }).join('\n')
  await send({ from: 'alerts@' + store.env.DOMAIN, to: store.env.ALERT_TO, subject: 'Home Lab status', text })
  const latest = read(store)
  latest.mailed = state.active
  store.kv.put(key, latest)
}
