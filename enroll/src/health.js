const minute = 60_000, day = 1440 * minute
const key = 'monitor'
const backupJobs = ['verify', 'gc']
const jobStates = ['ok', 'pending', 'failed', 'overdue', 'unknown', 'disabled']
const read = store => store.kv.get(key) ?? {
  enabled: false, since: Date.now(), reports: {}, jobs: {}, active: [], mailed: [], history: [],
}
const diff = (from, to) => [
  ...to.filter(id => !from.includes(id)).map(id => ({ id, open: true })),
  ...from.filter(id => !to.includes(id)).map(id => ({ id, open: false })),
]

export const overdue = (b, now) => b &&
  now - Math.min(Date.parse(b.at), Date.parse(b.lastSuccess ?? b.since ?? b.at)) >= 30 * 60 * minute

const jobId = id => ['maintenance/overdue', 'maintenance/failed', 'deployment/failed',
  'dispatch/failed', 'dispatch/expiring'].includes(id)

function packages(prefix, sample, previous, active) {
  if (sample.updates === null || sample.security === null) active.push(prefix + 'updates-unknown')
  if (sample.security || (sample.security === null && previous.includes(prefix + 'security')))
    active.push(prefix + 'security')
}

// A read-only GitHub call cannot prove that the token can dispatch Deploy.
// Check the exact workflow, with every job disabled, even during long quiet periods.
export async function checkDispatch(store, now, force = false) {
  const monitoring = store.env.MONITORING === 'true'
  if (!force && !monitoring) return
  const state = read(store)
  const previous = state.jobs.dispatch
  const identity = await store.dispatchIdentity()
  if (!force && previous && identity === state.dispatchIdentity && now - previous.at < (previous.ok ? 7 * day : 360 * minute))
    return previous?.ok
  let result
  try {
    result = await store.dispatchDeploy('dispatch check', true)
  } catch {
    console.error('dispatch check unconfirmed')
  }
  const ok = Number.isSafeInteger(result?.run) && result.run > 0
  if (monitoring) {
    // This value is private to the monitor and never part of an alert or export.
    state.dispatchIdentity = identity
    state.jobs.dispatch = {
      at: now, ok, run: ok ? String(result.run) : undefined,
      lastSuccess: ok ? now : previous?.lastSuccess,
      expires: ok ? result.expires : previous?.expires,
    }
    refresh(store, state, now)
  }
  return ok
}

function refresh(store, state, now) {
  const active = []
  const hosts = JSON.parse(store.env.HOSTS ?? '{}')
  // Retirement is not a recovery. Drop the old report and its pending mail.
  const tracked = id => jobId(id) || Object.hasOwn(hosts, id.split('/')[0])
  state.active = state.active.filter(tracked)
  state.mailed = state.mailed.filter(tracked)
  for (const name of Object.keys(state.reports)) if (!Object.hasOwn(hosts, name)) delete state.reports[name]
  state.backups = {}
  for (const [name, config] of Object.entries(hosts)) {
    const host = store.kv.get('host:' + name)
    if (!host && !state.reports[name]) continue
    if (state.reports[name]?.generation !== config.generation)
      state.reports[name] = { generation: config.generation, waiting: now }
    const report = state.reports[name]
    if (host?.generation !== config.generation || host?.state !== 'verified') {
      // Preserve incidents until a replacement has actually been verified.
      active.push(...state.active.filter(id => !jobId(id) && id.startsWith(name + '/') && id !== name + '/enrollment'))
      report.waiting ??= now
      if (now - report.waiting >= 15 * minute) active.push(name + '/enrollment')
      continue
    }
    const expiry = Date.parse(host.device_key_expiry)
    if (Number.isFinite(expiry) && expiry - now < 14 * day) active.push(name + '/device-key')
    if (host.backup) {
      state.backups[name] = host.backup
      if (host.backup.failed) active.push(name + '/backup-failed')
      if (overdue(host.backup, now)) active.push(name + '/backup-overdue')
    }
    if (now - (report.at ?? report.waiting) >= 15 * minute) active.push(name + '/offline')
    if (!report.at) continue
    delete report.waiting
    if (report.storage >= 90) active.push(name + '/storage')
    if (report.metadata >= 90) active.push(name + '/metadata')
    if (report.diskErrors) active.push(name + '/disk')
    const scan = name + '/spare-scan'
    if (['pending', undefined].includes(report.spareScan) ? state.active.includes(scan)
      : report.spareScan !== 'ok') active.push(scan)
    packages(name + '/', report, state.active, active)
    for (const [role, sample] of Object.entries(report.appliances ?? {})) {
      const prefix = name + '/' + role + '/'
      if (!sample?.ready) active.push(prefix + 'offline')
      if (!sample) {
        // Losing the guest agent does not repair a bad certificate or apply updates.
        active.push(...state.active.filter(id => id.startsWith(prefix) && id !== prefix + 'offline'))
        continue
      }
      packages(prefix, sample, state.active, active)
      if (role === 'backup') {
        for (const job of backupJobs) {
          const id = prefix + job
          // An in-progress retry or older collector cannot certify recovery.
          if (['pending', undefined].includes(sample[job]) ? state.active.includes(id)
            : !['ok', 'disabled'].includes(sample[job])) active.push(id)
        }
      }
      if (sample.expires === null
        ? !sample.ready && state.active.includes(prefix + 'certificate')
        : sample.expires * 1000 - now < 14 * day)
        active.push(prefix + 'certificate')
    }
  }
  for (const [name, job] of Object.entries(state.jobs)) if (!job.ok) active.push(name + '/failed')
  if (state.jobs.dispatch?.expires - now < 14 * day) active.push('dispatch/expiring')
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
const nullableCount = n => n === null || validCount(n)
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
const invalid = () => new Response('invalid report', { status: 400 })
const refused = () => new Response('unauthorized', { status: 401 })

export async function report(request, name) {
  if (this.env.MONITORING !== 'true') return refused()
  const host = this.kv.get('host:' + name)
  const generation = host?.generation
  if (!generation || !await this.reporter(request, name, generation)) return refused()
  const body = await request.json().catch(() => null)
  if (!body) return invalid()
  const { storage, metadata, diskErrors, diskUnknown, updates, security, spareScan } = body
  if (spareScan !== undefined && !['ok', 'pending', 'failed', 'unknown'].includes(spareScan)) return invalid()
  const at = Date.now()
  if (![storage, metadata].every(percent) || !validCount(diskErrors) ||
      (diskUnknown !== undefined && !validCount(diskUnknown)) ||
      ![updates, security].every(nullableCount)) return invalid()
  const appliances = {}
  if (body.appliances !== undefined) {
    if (!body.appliances || typeof body.appliances !== 'object' || Array.isArray(body.appliances)) return invalid()
    for (const [role, sample] of Object.entries(body.appliances)) {
      if (role !== 'management' && role !== 'backup') return invalid()
      if (sample === null) {
        appliances[role] = null
        continue
      }
      const { ready, updates, security, expires } = sample
      if (typeof ready !== 'boolean' || ![updates, security, expires].every(nullableCount)) return invalid()
      appliances[role] = { ready, updates, security, expires }
      if (role === 'backup' && backupJobs.some(job => job in sample)) {
        if (!backupJobs.every(job => jobStates.includes(sample[job]))) return invalid()
        for (const job of backupJobs) appliances[role][job] = sample[job]
      }
    }
  }
  const current = this.kv.get('host:' + name)
  if (current?.generation !== generation || !['joined', 'verified'].includes(current.state)) return refused()
  const state = read(this)
  const previous = state.reports[name]
  const waiting = previous?.generation === generation ? previous.waiting : undefined
  // An older collector cannot confirm recovery. New collectors send {} after removal.
  if (body.appliances === undefined && previous?.generation === generation)
    for (const role of Object.keys(previous.appliances ?? {})) appliances[role] = null
  state.reports[name] = { at, generation, waiting, storage, metadata, diskErrors, diskUnknown, spareScan, updates, security, appliances }
  refresh(this, state, at)
  return new Response('ok')
}

export async function event(request, name) {
  if (this.env.MONITORING !== 'true') return refused()
  if (!['deployment', 'maintenance'].includes(name)) return invalid()
  const body = await request.json().catch(() => null)
  if (typeof body?.ok !== 'boolean' || typeof body.run !== 'string' || !/^[1-9][0-9]{0,19}$/.test(body.run)) return invalid()
  const state = read(this), at = Date.now()
  if (state.jobs[name] && BigInt(body.run) < BigInt(state.jobs[name].run)) return new Response('superseded')
  const lastSuccess = body.ok ? at : state.jobs[name]?.lastSuccess
  state.jobs[name] = { at, ok: body.ok, run: body.run, lastSuccess }
  refresh(this, state, at)
  return new Response('ok')
}

function authorized(store, request) {
  return store.env.MONITORING === 'true' && store.env.OPERATIONS_TOKEN &&
    request.headers.get('Authorization') === 'Bearer ' + store.env.OPERATIONS_TOKEN
}

// Project only the public TLS anchor and tailnet address needed by the
// read-only PVE client. Never send the enrollment record or an old binding.
export function inventory(request) {
  if (!authorized(this, request)) return refused()
  const hosts = Object.entries(JSON.parse(this.env.HOSTS ?? '{}')).map(([name, { generation }]) => {
    const host = this.kv.get('host:' + name)
    if (host?.name !== name || host.generation !== generation)
      return { name, generation, state: 'pending' }
    const row = { name, generation, state: host.state }
    return host.state === 'verified' ? { ...row, address: host.address, ca: host.ca } : row
  })
  return Response.json({ domain: this.env.DOMAIN, hosts }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function alerts(request) {
  if (!authorized(this, request)) return refused()
  const body = request.method === 'PUT' ? await request.json().catch(() => null) : null
  const state = read(this)
  if (request.method === 'PUT') {
    if (typeof body?.enabled !== 'boolean') return invalid()
    if (body.enabled && !this.env.ALERT_TO) return new Response('email is not configured', { status: 409 })
    state.enabled = body.enabled
  }
  const { enabled, reports, backups, jobs, active, history } = refresh(this, state, Date.now())
  return Response.json({ enabled, reports, backups, jobs, active, history }, { headers: { 'Cache-Control': 'no-store' } })
}

// Only the scheduled handler can send. A refused handoff leaves the delta pending.
export async function tick(store, now, send) {
  if (store.env.MONITORING !== 'true') return
  const state = refresh(store, read(store), now)
  if (!state.enabled || !store.env.ALERT_TO) return
  const changes = diff(state.recipient === store.env.ALERT_TO ? state.mailed : [], state.active)
  if (!changes.length) return
  const text = changes.map(({ open, id }) => {
    const job = jobId(id) && state.jobs[id.split('/')[0]]
    const run = job?.run ? ' https://github.com/' + store.env.GITHUB_REPO + '/actions/runs/' + job.run : ''
    return (open ? 'Alert ' : 'Recovered ') + id + run
  }).join('\n')
  await send({ from: 'alerts@' + store.env.DOMAIN, to: store.env.ALERT_TO, subject: 'Home Lab status', text })
  const latest = read(store)
  latest.recipient = store.env.ALERT_TO
  latest.mailed = state.active
  store.kv.put(key, latest)
}
