// Only the owner workflow can claim a restore. The operations credential
// can read private history and prepare inert, short-lived requests.
const response = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const invalid = () => response({ error: 'invalid operation' }, 400)
const conflict = () => response({ error: 'stale operation or enrollment' }, 409)
const valid = (pattern, s) => typeof s === 'string' && pattern.test(s)
const host = s => valid(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/, s)
const vm = n => Number.isSafeInteger(n) && n >= 100 && n <= 999999999 && ![9001, 9002, 9003, 9101, 9102].includes(n)
const point = s => valid(/^vm\/[1-9]\d{2,8}\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, s) &&
  vm(Number(s.split('/')[1])) && Number.isFinite(Date.parse(s.split('/')[2]))
const runId = s => valid(/^[1-9]\d{0,19}$/, s)
const verified = (store, name, generation) => {
  const record = store.kv.get('host:' + name)
  return host(name) && record?.name === name && record.state === 'verified' &&
    Number.isSafeInteger(generation) && generation > 0 && record.generation === generation &&
    JSON.parse(store.env.HOSTS ?? '{}')[name]?.generation === generation
}
const read = store => store.kv.get('history') ?? []
const save = (store, rows) => store.kv.put('history', rows.slice(-512))
const add = (store, event) => save(store, [...read(store), { ...event, at: Date.now() }])

export function recordBackup(store, source, generation, body) {
  // Keep accepting old reporters until the first full deploy replaces them.
  let report
  if (['success', 'failed', 'failure', 'exit-code'].includes(body))
    report = { result: body === 'success' ? 'success' : 'failed', points: [] }
  else try { report = JSON.parse(body) } catch { return null }
  if (!['success', 'failed'].includes(report?.result) || !Array.isArray(report.points) ||
      report.points.length > 512 || !report.points.every(point)) return null
  const rows = read(store), at = Date.now()
  for (const snapshot of report.points) rows.push({ at, kind: 'backup', source, generation, snapshot, result: 'success' })
  if (!report.points.length || report.result === 'failed')
    rows.push({ at, kind: 'backup', source, generation, result: report.result })
  save(store, rows)
  return report.result
}

export async function history(request) {
  if (this.env.MONITORING !== 'true' || !this.env.OPERATIONS_TOKEN ||
      request.headers.get('Authorization') !== 'Bearer ' + this.env.OPERATIONS_TOKEN)
    return response({ error: 'unauthorized' }, 401)
  if (request.method === 'GET') return response(read(this))
  const { source, snapshot, destination, generation, target, storage } = await request.json().catch(() => null) ?? {}
  if (!host(source) || !point(snapshot) || !host(destination) || !vm(target) ||
      Number(snapshot.split('/')[1]) === target || !valid(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/, storage)) return invalid()
  if (!verified(this, destination, generation) || !this.kv.get('writer:' + source)) return conflict()
  const id = crypto.randomUUID().replaceAll('-', '')
  add(this, { kind: 'restore', id, source, snapshot, destination, generation, target, storage, result: 'requested' })
  return response({ id })
}

export async function writer(request, source) {
  const { machine, generation } = await request.json().catch(() => null) ?? {}
  if (!valid(/^[0-9a-f]{32}$/, machine) || !verified(this, source, generation)) return conflict()
  // A pointer to the currently commissioned vault item, never a credential.
  this.kv.put('writer:' + source, { machine, generation })
  return response({ recorded: true })
}

export async function retire(request, source) {
  const { snapshot, generation, result, run, commit } = await request.json().catch(() => null) ?? {}
  if (!point(snapshot) || !runId(run) || !valid(/^[a-f0-9]{40}$/, commit) ||
      !['prepared', 'deleted', 'unconfirmed'].includes(result)) return invalid()
  if (!verified(this, source, generation) || this.kv.get('writer:' + source)?.generation !== generation) return conflict()
  add(this, { kind: 'retire', source, generation, snapshot, result, run, commit })
  return response({ recorded: true })
}

export async function restore(request, step) {
  const { id, run, result } = await request.json().catch(() => null) ?? {}
  if (!valid(/^[0-9a-f]{32}$/, id) || !runId(run)) return invalid()
  // The claim and its durable write have no intervening await. Losing the
  // response consumes the request. Never replay an ambiguous operation.
  const rows = read(this)
  const job = rows.find(row => row.kind === 'restore' && row.id === id)
  if (!job) return conflict()
  const now = Date.now()
  if (step === 'claim') {
    const writer = this.kv.get('writer:' + job.source)
    if (!writer || job.result !== 'requested' || now < job.at || now - job.at > 3600000 ||
        !verified(this, job.destination, job.generation)) return conflict()
    Object.assign(job, { run, result: 'running', started: now })
    save(this, rows)
    return response({ job, writer })
  }
  if (step !== 'finish' || job.run !== run || job.result !== 'running' ||
      !['isolated', 'unconfirmed'].includes(result)) return conflict()
  Object.assign(job, { result, finished: now })
  save(this, rows)
  return response({ recorded: true })
}
